// The plugin's worker: watches agents through Orca's events, turns finished turns into cards,
// and runs the person's decision (follow up through the chat, or archive).
//
// Why the CLI: the host API reports agent *status* but not chat text, and has no `agent send`.
// `orca agent list` / `agent read` / `agent send` are Orca's own supported commands, so the worker
// runs them as the person would.
import type { OrcaWorkerApi } from 'orca/worker'
import { candidateExecutables, createCliAdapter, type CliAdapter, type CliAgent, type CliEntry } from './orcaCli'
import type { WrapUpItem, WrapUpSettings } from './protocol'
import {
  askForm,
  closeFormFor,
  closeForm,
  formIsOverridden,
  __setForm as setFormSource,
  type NativeFormResult,
  type NativeFormUnavailable
} from './nativeForm'
import {
  candidates,
  emptyQueue,
  normalizeQueue,
  notificationText,
  preview,
  reconcile,
  removeCard,
  restoreCard,
  snapshotOf,
  withFullReply,
  workspaceIdOf,
  type QueueState
} from './queue'
import { foregroundFrom, jumpTarget, shouldAnnounceTurn, type ForegroundChat, type TabRow } from './announce'
import { revealChat, type OpenChatResult } from './openChat'

const QUEUE_KEY = 'wrapup-queue-v1'
const SETTINGS_KEY = 'wrapup-settings-v1'
const POLL_INTERVAL_MS = 20_000
/** How much of the closing answer a desktop notification carries. */
const NOTIFY_CHARS = 900
/** Orca refuses a notification body over 1000 characters and a title over 120. */
const NOTIFY_TITLE_CHARS = 110
/**
 * Orca notifications cannot carry buttons or report a click, so the body has to say where the
 * decision lives. This tail is appended when there is room for it.
 */
const NOTIFY_HINT = '\n\n续发、归档，或点「查看会话」回到刚结束的那一个聊天。入口在收尾窗口，或状态栏「收尾」（⌘⌥U）。'
const DEBOUNCE_MS = 600

export const DEFAULT_SETTINGS: WrapUpSettings = {
  notify: true,
  previewChars: 700,
  hiddenWorkspaces: [],
  ignoreExisting: true,
  popup: true
}

/**
 * Test and `plugin check` hook: when set, activations use this adapter instead of the CLI. It is a
 * factory so two activations never share one adapter's state.
 */
let adapterFactory: (() => CliAdapter) | null = null
/** Set by `activate`; `deactivate` clears timers before Orca stops the worker. */
let cleanup: (() => void) | null = null
export function __setAdapter(adapter: CliAdapter | null): void {
  adapterFactory = adapter ? () => adapter : null
}

/**
 * Test hook, the sibling of `__setAdapter`: answer for the window so the decision-to-action
 * routing can be proven without a display. Pass null to restore the real sheet.
 */
export function __setForm(
  answer: ((input: { sessionId: string; allowContinue: boolean }) => Promise<NativeFormResult | NativeFormUnavailable>) | null
): void {
  setFormSource(answer ? (input) => answer(input) : null)
}

/**
 * Test hook: the foreground chat the host and the OS would report. `null` restores the live read,
 * which a plugin test treats as unknown (and therefore announces) instead of calling Orca.
 */
let foregroundOverride: ForegroundChat | null = null
export function __setForeground(value: ForegroundChat | null): void {
  foregroundOverride = value
}

/** Test hook: open a chat without the runtime. `null` restores the real reveal. */
let openerOverride: ((sessionId: string) => Promise<OpenChatResult>) | null = null
export function __setOpener(opener: ((sessionId: string) => Promise<OpenChatResult>) | null): void {
  openerOverride = opener
}

function parseHidden(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((value): value is string => typeof value === 'string' && value.trim() !== '')
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,，\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export function normalizeSettings(raw: unknown): WrapUpSettings {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const previewChars = typeof value.previewChars === 'number' && Number.isFinite(value.previewChars)
    ? Math.min(4000, Math.max(120, Math.trunc(value.previewChars)))
    : DEFAULT_SETTINGS.previewChars
  return {
    notify: typeof value.notify === 'boolean' ? value.notify : DEFAULT_SETTINGS.notify,
    previewChars,
    hiddenWorkspaces: parseHidden(value.hiddenWorkspaces),
    ignoreExisting: typeof value.ignoreExisting === 'boolean' ? value.ignoreExisting : DEFAULT_SETTINGS.ignoreExisting,
    popup: typeof value.popup === 'boolean' ? value.popup : DEFAULT_SETTINGS.popup
  }
}

/** The newest assistant message in `entries`, preferring one that is not an error stub. */
export function lastAssistantText(entries: readonly CliEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) return entry.text.trim()
  }
  return ''
}

export default function activate(orca: OrcaWorkerApi): void {
  cleanup?.()
  cleanup = null
  const cli = adapterFactory ? adapterFactory() : createCliAdapter()
  // Guard against touching a real Orca when `orca plugin test` or `plugin check` runs this file.
  const probing = adapterFactory === null && looksLikeTestRun()

  // `orca plugin test` and `plugin check` drive this file without a display, and a real sheet
  // would block them forever waiting for a person. They get the routing, not the window.
  // A test that supplies its own answer (`__setForm`) still wants the routing to run; only the
  // window itself is skipped.
  // `probing` means "there is no real Orca at the other end"; the window is a separate question,
  // answered at the moment a sheet would open (see `popupDecision`).
  const headless = looksLikeTestRun()

  let state: QueueState = emptyQueue()
  let settings: WrapUpSettings = { ...DEFAULT_SETTINGS }
  let error: string | null = null
  let refreshedAt = 0
  let firstRun = true
  let disposed = false
  let loaded = false
  let queue: Promise<unknown> = Promise.resolve()
  let debounce: ReturnType<typeof setTimeout> | null = null
  let poll: ReturnType<typeof setInterval> | null = null

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  let loadInFlight: Promise<void> | null = null

  async function load(): Promise<void> {
    if (loadInFlight) return loadInFlight
    loadInFlight = doLoad()
    return loadInFlight
  }

  async function doLoad(): Promise<void> {
    if (loaded) return
    loaded = true
    try {
      state = normalizeQueue(await orca.storage.get(QUEUE_KEY))
    } catch {
      state = emptyQueue()
    }
    // Read the same key `persist` wrote, so a settings change survives a worker restart.
    try {
      const stored = await orca.storage.get(SETTINGS_KEY)
      if (stored !== null) settings = normalizeSettings(stored)
    } catch {
      // Keep the defaults.
    }
  }

  async function persist(): Promise<void> {
    await orca.storage.set(QUEUE_KEY, state as unknown as Record<string, never>)
    await orca.storage.set(SETTINGS_KEY, settings as unknown as Record<string, never>)
  }

  /** Save settings alone: the queue does not need rewriting, and this must not race a refresh. */
  async function persistSettings(): Promise<void> {
    await orca.storage.set(SETTINGS_KEY, settings as unknown as Record<string, never>)
  }

  function publish(): void {
    orca.panels.post('wrapup.changed', snapshotOf(state, settings, error, refreshedAt))
    void paintStatusBar()
  }

  /**
   * Keep the status-bar badge honest: a number when cards wait, a warning tone when one asks
   * for a decision. Best effort — the item is cosmetic.
   */
  let statusText: string | null = null
  async function paintStatusBar(): Promise<void> {
    const count = state.items.length
    const urgent = state.items.some((item) => item.signal === 'needs-person')
    const text = count === 0 ? '收尾' : `收尾 ${count}`
    const tone: 'neutral' | 'accent' | 'warning' = count === 0 ? 'neutral' : urgent ? 'warning' : 'accent'
    const icon: 'check' | 'bell' = count === 0 ? 'check' : 'bell'
    if (statusText === `${text}|${tone}`) return
    statusText = `${text}|${tone}`
    try {
      await orca.host.call('statusBar.update', {
        id: 'pending',
        text,
        icon,
        tone,
        visible: true,
        tooltip:
          count === 0
            ? '没有等你决定的会话'
            : urgent
              ? `${count} 个会话等你决定，其中有的在等你拍板`
              : `${count} 个会话刚结束，等你决定续发还是归档`
      })
    } catch {
      // An older host, or the item is gone; the panel still shows the queue.
    }
  }

  /** Reads Orca once; concurrent callers join the run in flight instead of starting another. */
  let inFlight: Promise<void> | null = null
  let inFlightWantsPublish = false

  async function refresh(push: boolean): Promise<void> {
    if (inFlight) {
      if (push) inFlightWantsPublish = true
      return inFlight
    }
    inFlight = doRefresh(push).finally(function settle() {
      const publishWanted = inFlightWantsPublish
      inFlight = null
      inFlightWantsPublish = false
      if (publishWanted && !inFlight) void refresh(true)
    })
    return inFlight
  }

  async function doRefresh(push: boolean): Promise<void> {
    try {
      await load()
      if (probing) {
        refreshedAt = Date.now()
        if (push) publish()
        return
      }
      if (!cli.available) {
        // Usually an in-place update that has not finished replacing the bundle yet. The next
        // poll looks again, so this clears itself instead of needing a restart.
        error = '找不到 orca CLI（Orca 可能正在更新或不在 /Applications）；稍后会自动重试'
        try {
          // One line per outage, not per poll: this is what makes a `spawn … ENOENT` report
          // traceable to an update instead of looking like a broken plugin.
          orca.log('orca CLI 不在这些位置：' + candidateExecutables().join(', '))
        } catch {
          // Logging is a nicety.
        }
        refreshedAt = Date.now()
        if (push) publish()
        return
      }
      let agents: CliAgent[] = []
      try {
        agents = await cli.listAgents()
        error = null
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught)
        if (push) publish()
        return
      }
      const listed = candidates(agents, selfSessionId(), settings)
      // Kept before reconcile folds the new reply in, so a card that changed under an open sheet
      // can be told apart from one that did not.
      const shownBefore = new Map(state.items.map((entry) => [entry.sessionId, entry.reply]))
      const { state: next, added } = reconcile(state, listed, {
        ignoreExisting: settings.ignoreExisting,
        firstRun,
        now: Date.now()
      })
      state = next
      await resolvePlaces(state)
      // Cards whose session answered again while they waited: their preview moved on, so the full
      // text has to be re-read too (reconcile dropped the old one).
      const refreshed = state.items.filter(
        (item) => shownBefore.has(item.sessionId) && shownBefore.get(item.sessionId) !== item.reply
      )
      // `agent list` cuts the reply at 200 characters; read the rest so the card and the
      // notification carry the actual last answer, not a teaser.
      await fillFullReplies([...added, ...refreshed])
      refreshedAt = Date.now()
      // The first-run window is one read long: that read either memorised what was already done
      // (`ignoreExisting`) or showed it, and either way the next turn that ends must become a
      // card. Keeping it open while `ignoreExisting` was on (the default) memorised every later
      // turn too, so the queue stayed empty forever.
      firstRun = false
      await persist()
      const audible = await turnsToAnnounce(added)
      if (audible.length > 0 && settings.notify) await notifyNew(audible)
      if (push) publish()
      // After the queue is on disk and the panel is painted: the sheet is the last thing to show,
      // and answering it must not race the write that created the card.
      // A turn the person is already watching in the foreground is not in `audible`.
      if (audible.length > 0 && settings.popup && !headless) void popupNew(audible)
      // A session that answered again while its sheet was open: that sheet shows the previous
      // reply. Close it and show the new text instead of leaving a stale confirmation on screen.
      if (settings.popup && !headless) {
        for (const entry of refreshed) if (closeFormFor(entry.sessionId)) void popupDecision(entry)
      }
    } finally {
      // Nothing to undo: `refresh` owns the in-flight promise.
    }
  }

  /**
   * Ask Orca for the workspace and terminal a session lives in, so a card can offer "去查看".
   * Best effort: a failure just leaves the card without a jump target.
   */
  async function resolvePlaces(target: QueueState): Promise<void> {
    // Every refresh calls this; once each card knows where it lives there is nothing to ask.
    if (target.items.every((item) => item.workspaceId && item.terminalId)) return

    // `agent list`'s worktreeId is already a workspace id for both shapes Orca uses, so most
    // cards need no lookup at all.
    for (const item of target.items) {
      if (item.workspaceId) continue
      const id = workspaceIdOf({ worktreeId: item.worktreeId })
      if (id) item.workspaceId = id
    }

    // Terminals per session come from the host, which only lists the ones it can see; ask once
    // per workspace the cards actually name rather than only the focused one.
    if (target.items.some((item) => !item.terminalId)) {
      const workspaces = new Set(
        target.items.map((item) => item.workspaceId).filter((id): id is string => typeof id === 'string')
      )
      for (const workspaceId of workspaces) {
        try {
          const answer = await orca.host.call('agents.list', { workspaceId })
          for (const row of answer.agents) {
            const key = bareSessionId(row.sessionId)
            if (!key || !row.terminalId) continue
            const item = target.items.find((entry) => entry.sessionId === key)
            if (item && !item.terminalId) item.terminalId = row.terminalId
          }
        } catch {
          // Older host, or that workspace closed meanwhile.
        }
      }
      try {
        const focused = await orca.host.call('agents.list', {})
        for (const row of focused.agents) {
          const key = bareSessionId(row.sessionId)
          if (!key || !row.terminalId) continue
          const item = target.items.find((entry) => entry.sessionId === key)
          if (item && !item.terminalId) item.terminalId = row.terminalId
        }
      } catch {
        // Best effort only.
      }
    }

    // Anything still unresolved: match the path half against `workspace.list`.
    if (target.items.some((item) => !item.workspaceId)) {
      let byPath = new Map<string, string>()
      try {
        const listed = await orca.host.call('workspace.list', {})
        byPath = new Map(listed.workspaces.map((row) => [row.path.replace(/\/+$/, ''), row.id]))
      } catch {
        byPath = new Map()
      }
      for (const item of target.items) {
        if (item.workspaceId || !item.repoPath) continue
        const id = byPath.get(item.repoPath.replace(/\/+$/, ''))
        if (id) item.workspaceId = id
      }
    }
  }

  /** Read the whole last reply for cards that only have the 200-character list preview. */
  async function fillFullReplies(added: readonly WrapUpItem[]): Promise<void> {
    const fresh = added.filter((item) => !item.replyFull && item.kind === 'chat')
    // New cards first; when there are none, backfill older cards a few at a time.
    const pending = (fresh.length > 0 ? fresh : state.items.filter((item) => !item.replyFull && item.kind === 'chat')).slice(
      0,
      fresh.length > 0 ? 5 : 2
    )
    if (pending.length === 0) return
    for (const item of pending) {
      try {
        const entries = await cli.readEntries(item.sessionId, 40)
        const text = lastAssistantText(entries)
        // The caller persists immediately after, so one write covers both.
        if (text) state = withFullReply(state, item.sessionId, text)
      } catch {
        // Keep the preview; the card's 载入全文 still works.
      }
    }
  }

  async function notifyNew(added: readonly WrapUpItem[]): Promise<void> {
    try {
      if (added.length === 1) {
        const one = added[0]
        const live = state.items.find((item) => item.sessionId === one.sessionId) ?? one
        const text = live.replyFull ?? live.reply
        const prefix = live.signal === 'needs-person' ? '需要你决定：' : '会话结束：'
        const name = (live.title || '一个会话').replace(/\s+/g, ' ').trim()
        await orca.host.call('notifications.show', {
          title: `${prefix}${name}`.slice(0, NOTIFY_TITLE_CHARS),
          body: `${notificationText(text, NOTIFY_CHARS - NOTIFY_HINT.length)}${NOTIFY_HINT}`
        })
      } else {
        await orca.host.call('notifications.show', {
          title: `${added.length} 个会话等你决定`,
          body: added
            .slice(0, 3)
            .map((item) => item.title || item.sessionId)
            .join('、')
        })
      }
    } catch {
      // Notifications are best effort.
    }
  }

  /**
   * The native sheet: the person answers "continue or archive" without opening the panel. It
   * runs the same two paths the panel buttons run, so one code path owns each decision.
   */
  async function popupDecision(item: WrapUpItem): Promise<string> {
    const live = state.items.find((entry) => entry.sessionId === item.sessionId) ?? item
    const text = live.replyFull ?? live.reply
    const name = (live.title || '一个会话').replace(/\s+/g, ' ').trim()
    const hint =
      live.signal === 'needs-person'
        ? `${name} 停下来了，等你拍板。点「查看会话」回到这一个聊天。`
        : `${name} 刚结束这一回合，回复的结尾如下。点「查看会话」回到这一个聊天。`
    const log = (line: string): void => {
      try {
        orca.log(line)
      } catch {
        // Logging is a nicety.
      }
    }
    if (headless && !formIsOverridden()) {
      return '没弹出窗口：测试环境不弹窗口'
    }
    const answer = await askForm(
      { sessionId: live.sessionId, title: '会话收尾', hint, reply: text, allowContinue: live.kind !== 'terminal' },
      log
    )
    if ('reason' in answer) return `没弹出窗口：${answer.reason}`
    if (answer.decision === 'dismissed') return '窗口已关闭，卡片还在列表里'
    if (answer.decision === 'view') {
      const opened = await openEndedChat(live)
      if (!opened.ok) {
        // The sheet already closed on the click. Say why on a new one, instead of failing quietly.
        const retry = await askForm(
          {
            sessionId: live.sessionId,
            title: '会话收尾',
            hint: `查看会话失败：${opened.message}`,
            reply: text,
            allowContinue: live.kind !== 'terminal'
          },
          log
        )
        if ('reason' in retry) return `查看会话失败：${opened.message}`
        if (retry.decision === 'view') return openEndedChat(live).then((again) => again.message)
        if (retry.decision === 'archive') {
          state = removeCard(state, live.sessionId, true)
          await serial(persist)
          publish()
          return '已归档，不再打扰'
        }
        if (retry.decision === 'continue' && retry.text.trim()) {
          if (probing) return '调试环境不发送消息'
          const sent = await cli.send(live.sessionId, retry.text.trim())
          if (!sent.ok) return sent.error ?? '发送失败，卡片还在'
          state = removeCard(state, live.sessionId, false)
          await serial(persist)
          publish()
          scheduleRefresh()
          return '已发送，等它回答'
        }
        return `查看会话失败：${opened.message}`
      }
      return opened.message
    }
    if (answer.decision === 'archive') {
      state = removeCard(state, live.sessionId, true)
      await serial(persist)
      publish()
      return '已归档，不再打扰'
    }
    if (probing) return '调试环境不发送消息'
    const sent = await cli.send(live.sessionId, answer.text.trim())
    if (!sent.ok) return sent.error ?? '发送失败，卡片还在'
    state = removeCard(state, live.sessionId, false)
    await serial(persist)
    publish()
    scheduleRefresh()
    return '已发送，等它回答'
  }

  /**
   * Pop the sheet for the card that just arrived. When several turns ended at once (a restart, a
   * burst of agents) only the newest gets a window: stacking one sheet per session would fight
   * for the same pointer, and the rest are already counted in the status bar.
   */
  async function popupNew(added: readonly WrapUpItem[]): Promise<void> {
    if (disposed) return
    const newest = added[added.length - 1]
    if (!newest) return
    const card = state.items.find((entry) => entry.sessionId === newest.sessionId)
    // The person may have answered in the panel before the sheet got here.
    if (!card) return
    const message = await popupDecision(card)
    try {
      orca.log(
        added.length > 1
          ? `${added.length} 个回合同时结束，只为最新的一个弹窗；其余 ${added.length - 1} 个在面板里`
          : message
      )
    } catch {
      // Best effort.
    }
  }

  function bareSessionId(raw: string | null | undefined): string {
    return (raw ?? '').replace(/^orca_session_id:/i, '').replace(/^chat:/i, '').trim().toLowerCase()
  }

  function selfSessionId(): string | null {
    const raw = process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_STRUCTURED_SESSION
    if (!raw) return null
    const match = raw.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/)
    return match ? match[0] : null
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      void refresh(true)
    }, DEBOUNCE_MS)
  }

  orca.events.on('agent.status.changed', (event) => {
    if (event.state === 'working') {
      // The person answered (or the agent picked work up): the card leaves at once.
      if (event.sessionId && state.items.some((item) => item.sessionId === event.sessionId)) {
        state = removeCard(state, event.sessionId, false)
        void serial(persist)
        publish()
      }
      return
    }
    if (event.state === 'done' || event.state === 'blocked' || event.state === 'waiting') scheduleRefresh()
  })

  orca.commands.register('refresh', async () => {
    await refresh(true)
    return state.items.length === 0 ? '没有待收尾的会话' : `${state.items.length} 个会话等你决定`
  })

  // Both entry points start the sheet and return at once: the answer arrives minutes later, and
  // no command or panel request may stay open that long.
  orca.commands.register('view', async () => {
    await load()
    if (refreshedAt === 0) await refresh(false)
    const newest = state.items[0]
    if (!newest) return '没有待收尾的会话'
    if (probing) return '调试环境不切换工作区'
    const opened = await openEndedChat(newest)
    return opened.message
  })

  orca.commands.register('popup', async () => {
    await load()
    if (refreshedAt === 0) await refresh(false)
    const newest = state.items[0]
    if (!newest) return '没有待收尾的会话'
    if (probing) return '调试环境不弹窗口'
    void popupDecision(newest)
    return '收尾窗口已弹出，答完即走'
  })

  orca.panels.handle('wrapup.list', async (input) => {
    await load()
    if (input?.refresh || refreshedAt === 0) await refresh(false)
    return snapshotOf(state, settings, error, refreshedAt)
  })

  orca.panels.handle('wrapup.reply', async ({ sessionId, text }) => {
    const body = text.trim()
    if (!body) return { ok: false, message: '回复内容为空' }
    await load()
    if (probing) return { ok: false, message: '调试环境不发送消息' }
    const answer = await cli.send(sessionId, body)
    if (!answer.ok) return { ok: false, message: answer.error ?? '发送失败' }
    state = removeCard(state, sessionId, false)
    await serial(persist)
    publish()
    scheduleRefresh()
    return { ok: true, message: '已发送，等它回答' }
  })

  orca.panels.handle('wrapup.archive', async ({ sessionId }) => {
    await load()
    state = removeCard(state, sessionId, true)
    await serial(persist)
    publish()
    return { ok: true, message: '已归档，不再打扰' }
  })

  orca.panels.handle('wrapup.restore', async ({ sessionId }) => {
    await load()
    state = restoreCard(state, sessionId)
    await serial(persist)
    publish()
    return { ok: true, message: '已放回队列' }
  })

  orca.panels.handle('wrapup.saveSettings', async (input) => {
    await load()
    const next: WrapUpSettings = {
      notify: typeof input.notify === 'boolean' ? input.notify : settings.notify,
      previewChars:
        typeof input.previewChars === 'number' && Number.isFinite(input.previewChars)
          ? Math.min(4000, Math.max(120, Math.trunc(input.previewChars)))
          : settings.previewChars,
      hiddenWorkspaces:
        input.hiddenWorkspaces === undefined ? settings.hiddenWorkspaces : parseHidden(input.hiddenWorkspaces),
      ignoreExisting: typeof input.ignoreExisting === 'boolean' ? input.ignoreExisting : settings.ignoreExisting,
      popup: typeof input.popup === 'boolean' ? input.popup : settings.popup
    }
    settings = next
    await serial(persistSettings)
    publish()
    return settings
  })

  orca.panels.handle('wrapup.popup', async ({ sessionId }) => {
    await load()
    const item = state.items.find((entry) => entry.sessionId === sessionId)
    if (!item) return { ok: false, message: '这张卡片已经不在了' }
    if (probing) return { ok: false, message: '调试环境不弹窗口' }
    // Answer immediately: the person decides in a window that can stay open for minutes.
    void popupDecision(item)
    return { ok: true, message: '收尾窗口已弹出，答完即走' }
  })

  orca.panels.handle('wrapup.replyDetail', async ({ sessionId }) => {
    if (probing) return { text: '', error: '调试环境不读取对话' }
    try {
      const entries = await cli.readEntries(sessionId, 40)
      const text = lastAssistantText(entries)
      if (!text) return { text: '', error: '这条会话没有可读的助手回复' }
      // Keep it on the card: the panel may close, and this is what the notification reads.
      state = withFullReply(state, sessionId, text)
      await serial(persist)
      publish()
      return { text, error: null }
    } catch (caught) {
      return { text: '', error: caught instanceof Error ? caught.message : String(caught) }
    }
  })

  orca.panels.handle('wrapup.reveal', async ({ sessionId }) => {
    await load()
    const item = state.items.find((entry) => entry.sessionId === sessionId)
    if (!item) return { ok: false, message: '这张卡片已经不在了' }
    if (probing) return { ok: false, message: '调试环境不切换工作区' }
    return openEndedChat(item)
  })

  // In a test or check run the panel drives the worker; a timer would keep Node alive.
  if (!probing) {
    void (async () => {
      await load()
      await refresh(true)
      if (disposed) return
      const timer = setInterval(() => void refresh(true), POLL_INTERVAL_MS)
      // Node keeps the process alive for a timer; the worker should idle out instead.
      ;(timer as unknown as { unref?: () => void }).unref?.()
      poll = timer
    })()
  }

  cleanup = () => {
    disposed = true
    closeForm()
    if (debounce) clearTimeout(debounce)
    if (poll) clearInterval(poll)
    debounce = null
    poll = null
  }


/**
 * Drop turns the person is already watching. Unknown foreground announces: never guess silence.
 * The card is still queued either way; this only decides the sheet, the notification and the sound.
 */
async function turnsToAnnounce(added: readonly WrapUpItem[]): Promise<WrapUpItem[]> {
  if (added.length === 0) return []
  const foreground = await currentForeground()
  return added.filter((item) => shouldAnnounceTurn(item.sessionId, foreground))
}

async function currentForeground(): Promise<ForegroundChat> {
  if (foregroundOverride) return foregroundOverride
  if (inPluginTest()) return { chatId: null, orcaFrontmost: null }
  let workspaceId: string | null = null
  let tabs: TabRow[] | null = null
  let orcaFrontmost: boolean | null = null
  try {
    const context = await orca.host.call('workspace.readContext')
    workspaceId = context?.workspaceId ?? null
  } catch {
    workspaceId = null
  }
  try {
    tabs = await listedTabs()
  } catch {
    tabs = null
  }
  try {
    orcaFrontmost = await orcaIsFrontmost()
  } catch {
    orcaFrontmost = null
  }
  return foregroundFrom({ workspaceId, tabs, orcaFrontmost })
}

/** `session.tabs.listAll` via the same runtime the reveal script uses. A failure is unknown, not "no chat". */
async function listedTabs(): Promise<TabRow[] | null> {
  // `orca agent show` does not name the on-screen chat. This is the same runtime read the
  // reveal script uses; a failure stays unknown, so the turn is still announced.
  return readTabInventory()
}

async function readTabInventory(): Promise<TabRow[] | null> {
  const { execFile } = await import('node:child_process')
  const { resolveOrcaExecutable } = await import('./orcaCli')
  const { appBundleFromCli } = await import('./openChat')
  const path = await import('node:path')
  const cli = resolveOrcaExecutable()
  const app = cli ? appBundleFromCli(cli) : null
  if (!app) return null
  const electron = path.join(app, 'Contents', 'MacOS', 'Orca')
  const script = decodeURIComponent(new URL('../scripts/reveal-chat.mjs', import.meta.url).pathname)
  // A dedicated list is not a second protocol: ask the reveal script with `--tabs`.
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      electron,
      [script, '--tabs', app],
      { timeout: 15_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 2 * 1024 * 1024 },
      (error, out) => {
        if (error && !out) reject(error)
        else resolve(String(out ?? ''))
      }
    )
  })
  const line = stdout.split('\n').map((part) => part.trim()).filter((part) => part.startsWith('{')).pop()
  if (!line) return null
  const parsed = JSON.parse(line) as { tabs?: TabRow[] }
  return Array.isArray(parsed.tabs) ? parsed.tabs : null
}

async function orcaIsFrontmost(): Promise<boolean | null> {
  const { execFile } = await import('node:child_process')
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      '/usr/bin/osascript',
      ['-e', 'tell application "System Events" to get bundle identifier of first process whose frontmost is true'],
      { timeout: 4000 },
      (error, out) => {
        if (error) reject(error)
        else resolve(String(out ?? ''))
      }
    )
  })
  const id = stdout.trim()
  if (!id) return null
  return id === 'com.stablyai.orca'
}

/**
 * Bring the Orca window forward and focus the chat that just ended — that session id, not the
 * chat currently on screen and not a Codex thread id.
 */
async function openEndedChat(item: WrapUpItem): Promise<{ ok: boolean; message: string }> {
  const target = jumpTarget(item.sessionId)
  if (!target) return { ok: false, message: '这张卡片没有 Orca 会话 id' }
  if (openerOverride) {
    const opened = await openerOverride(target)
    if (opened.workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId: opened.workspaceId })
      } catch {
        // The override already decided; workspace.open is the official show-workspace step.
      }
    }
    const current = state.items.find((entry) => jumpTarget(entry.sessionId) === target)
    if (current && opened.workspaceId) current.workspaceId = opened.workspaceId
    return { ok: opened.ok, message: opened.message }
  }
  if (inPluginTest()) return legacyReveal(item)

  if (item.kind === 'terminal') return legacyReveal(item)

  const opened = await revealChat(target)
  if (opened.workspaceId) {
    const current = state.items.find((entry) => jumpTarget(entry.sessionId) === target)
    if (current) current.workspaceId = opened.workspaceId
    try {
      // Folder workspaces are not activatable from the CLI. This is the official host call:
      // a folder uses setActiveFolderWorkspace, a git worktree uses worktree.activate.
      await orca.host.call('workspace.open', { workspaceId: opened.workspaceId })
    } catch (caught) {
      return { ok: false, message: caught instanceof Error ? caught.message : '切换工作区失败' }
    }
    try {
      const context = await orca.host.call('workspace.readContext')
      if (context?.workspaceId && context.workspaceId !== opened.workspaceId) {
        return { ok: false, message: '工作区没有切到刚结束的这一个会话' }
      }
    } catch {
      if (!opened.ok) return opened
    }
    await serial(persist)
    publish()
  }
  if (!opened.ok && item.workspaceId) {
    // The runtime reveal failed. Still try the official workspace switch so the failure is the
    // chat focus, not a silent no-op, and say why.
    try {
      await orca.host.call('workspace.open', { workspaceId: item.workspaceId })
    } catch {
      // The message below is the one the person sees.
    }
  }
  return { ok: opened.ok, message: opened.message }
}

/** The pre-0.5 path: show the workspace and, for a terminal agent, focus its pane. */
async function legacyReveal(item: WrapUpItem): Promise<{ ok: boolean; message: string }> {
  let workspaceId = item.workspaceId
  if (!workspaceId) {
    await resolvePlaces(state)
    workspaceId = state.items.find((entry) => entry.sessionId === item.sessionId)?.workspaceId ?? null
  }
  if (!workspaceId) return { ok: false, message: '还没找到它所在的工作区，刷新一次再试' }
  try {
    await orca.host.call('workspace.open', { workspaceId })
  } catch (caught) {
    return { ok: false, message: caught instanceof Error ? caught.message : '切换工作区失败' }
  }
  if (item.terminalId) {
    try {
      const focused = await orca.host.call('terminal.focus', { terminalId: item.terminalId })
      if (item.kind === 'terminal' && focused.focused === false) {
        return { ok: false, message: '终端没有聚焦：窗口没有切过去' }
      }
    } catch (caught) {
      if (item.kind === 'terminal') {
        return { ok: false, message: caught instanceof Error ? caught.message : '聚焦终端失败' }
      }
    }
  }
  const current = state.items.find((entry) => entry.sessionId === item.sessionId)
  if (current) current.workspaceId = workspaceId
  await serial(persist)
  publish()
  return { ok: true, message: item.kind === 'terminal' ? '已打开那个终端' : '已切到它所在的工作区' }
}

}


function inPluginTest(): boolean {
  return Boolean(process.env.ORCA_PLUGIN_TEST_ROOT || process.env.ORCA_CHECK__)
}

function looksLikeTestRun(): boolean {
  // `orca plugin test` / `plugin check` run with the plugin folder as cwd and set these.
  return Boolean(process.env.ORCA_PLUGIN_TEST_ROOT || process.env.ORCA_CHECK__)
}

/** Orca awaits this (up to 2 s) before stopping the worker. */
export function deactivate(): void {
  cleanup?.()
  cleanup = null
}

/** `preview` is re-exported for the panel's "full text" toggle. */
export { preview }
