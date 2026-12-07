// The plugin's worker: watches agents through Orca's events, turns finished turns into cards,
// and runs the person's decision (follow up through the chat, or archive).
//
// Why the CLI: the host API reports agent *status* but not chat text, and has no `agent send`.
// `orca agent list` / `agent read` / `agent send` are Orca's own supported commands, so the worker
// runs them as the person would.
import type { OrcaWorkerApi } from 'orca/worker'
import { createCliAdapter, type CliAdapter, type CliAgent, type CliEntry } from './orcaCli'
import type { WrapUpItem, WrapUpSettings } from './protocol'
import {
  candidates,
  emptyQueue,
  normalizeQueue,
  preview,
  reconcile,
  removeCard,
  restoreCard,
  snapshotOf,
  type QueueState
} from './queue'

const QUEUE_KEY = 'wrapup-queue-v1'
const SETTINGS_KEY = 'wrapup-settings-v1'
const POLL_INTERVAL_MS = 20_000
const DEBOUNCE_MS = 600

export const DEFAULT_SETTINGS: WrapUpSettings = {
  notify: true,
  previewChars: 700,
  hiddenWorkspaces: [],
  ignoreExisting: true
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
    ignoreExisting: typeof value.ignoreExisting === 'boolean' ? value.ignoreExisting : DEFAULT_SETTINGS.ignoreExisting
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
        error = '没有找到 orca CLI'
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
      const { state: next, added } = reconcile(state, listed, {
        ignoreExisting: settings.ignoreExisting,
        firstRun,
        now: Date.now()
      })
      state = next
      refreshedAt = Date.now()
      // Only a run that actually applied "ignore existing" ends the first-run window; until then
      // a settings change can still let the next read show the queue.
      if (!settings.ignoreExisting) firstRun = false
      await persist()
      if (settings.notify && added.length > 0) await notifyNew(added)
      if (push) publish()
    } finally {
      // Nothing to undo: `refresh` owns the in-flight promise.
    }
  }

  async function notifyNew(added: readonly WrapUpItem[]): Promise<void> {
    try {
      if (added.length === 1) {
        const one = added[0]
        await orca.host.call('notifications.show', {
          title: one.signal === 'needs-person' ? `需要你决定：${one.title || '一个会话'}` : `会话结束：${one.title || '一个会话'}`,
          body: one.reply.replace(/\s+/g, ' ').slice(0, 180)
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
      ignoreExisting: typeof input.ignoreExisting === 'boolean' ? input.ignoreExisting : settings.ignoreExisting
    }
    settings = next
    await serial(persistSettings)
    publish()
    return settings
  })

  orca.panels.handle('wrapup.replyDetail', async ({ sessionId }) => {
    if (probing) return { text: '', error: '调试环境不读取对话' }
    try {
      const entries = await cli.readEntries(sessionId, 40)
      const text = lastAssistantText(entries)
      return { text: text || '', error: text ? null : '这条会话没有可读的助手回复' }
    } catch (caught) {
      return { text: '', error: caught instanceof Error ? caught.message : String(caught) }
    }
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
    if (debounce) clearTimeout(debounce)
    if (poll) clearInterval(poll)
    debounce = null
    poll = null
  }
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
