// The queue is plain data and pure transitions, so `orca plugin test` can prove the rules
// without a running Orca: which sessions need the person, when a card is new, and what survives
// a restart.
import type { CliAgent } from './orcaCli'
import type { WrapUpItem, WrapUpSettings, WrapUpSnapshot } from './protocol'

export type QueueState = {
  /** Card by session id, newest first. */
  items: WrapUpItem[]
  /** Archived cards by session id; bounded. */
  archived: WrapUpItem[]
  /** Session id -> the last assistant text already turned into a card, so a card is new once. */
  seen: Record<string, string>
  /** Session id -> when its last turn ended, so the same turn is not re-queued. */
  lastTurnAt: Record<string, number>
}

export const MAX_ARCHIVED = 200
export const MAX_SEEN = 500

export function emptyQueue(): QueueState {
  return { items: [], archived: [], seen: {}, lastTurnAt: {} }
}

/** Read back what `orca plugin test` or an older version stored, without trusting its shape. */
export function normalizeQueue(raw: unknown): QueueState {
  const base = emptyQueue()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const value = raw as Record<string, unknown>
  const items = readItems(value.items)
  const archived = readItems(value.archived)
  const seen: Record<string, string> = {}
  if (isRecord(value.seen)) {
    for (const [key, text] of Object.entries(value.seen)) if (typeof text === 'string') seen[key] = text
  }
  const lastTurnAt: Record<string, number> = {}
  if (isRecord(value.lastTurnAt)) {
    for (const [key, at] of Object.entries(value.lastTurnAt)) if (typeof at === 'number' && Number.isFinite(at)) lastTurnAt[key] = at
  }
  return { items, archived, seen, lastTurnAt }
}

function readItems(raw: unknown): WrapUpItem[] {
  if (!Array.isArray(raw)) return []
  const out: WrapUpItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (typeof item.sessionId !== 'string' || typeof item.reply !== 'string') continue
    out.push({
      sessionId: item.sessionId,
      agent: typeof item.agent === 'string' ? item.agent : null,
      title: typeof item.title === 'string' ? item.title : '',
      workspace: typeof item.workspace === 'string' ? item.workspace : null,
      workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : null,
      terminalId: typeof item.terminalId === 'string' ? item.terminalId : null,
      worktreeId: typeof item.worktreeId === 'string' ? item.worktreeId : null,
      repoPath: typeof item.repoPath === 'string' ? item.repoPath : null,
      signal: item.signal === 'needs-person' ? 'needs-person' : 'done',
      outcome: typeof item.outcome === 'string' ? item.outcome : null,
      reply: item.reply,
      replyTruncated: item.replyTruncated === true,
      replyFull: typeof item.replyFull === 'string' ? item.replyFull : null,
      at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
      kind: item.kind === 'chat' || item.kind === 'terminal' ? item.kind : 'unknown',
      queuedDraft: typeof item.queuedDraft === 'string' ? item.queuedDraft : null
    })
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Cut a reply for the card, on a word boundary when it has one, and say whether it was cut. */
export function preview(text: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n/g, '\n').trim()
  if (clean.length <= maxChars) return { text: clean, truncated: false }
  const slice = clean.slice(0, maxChars)
  const boundary = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '))
  const cut = boundary > maxChars * 0.6 ? slice.slice(0, boundary) : slice
  return { text: `${cut.trimEnd()}…`, truncated: true }
}

/**
 * What a desktop notification can carry: the *ending* of the reply, because a finished turn is
 * judged by its conclusion. Cut on a paragraph or sentence boundary and mark the cut, so nobody
 * mistakes it for where the reply began.
 */
export function notificationText(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  if (clean.length <= maxChars) return clean
  let slice = clean.slice(clean.length - maxChars)
  // Prefer starting at a paragraph, then a line, then a sentence — whichever comes soonest.
  const limit = Math.floor(maxChars * 0.4)
  for (const marker of ['\n\n', '\n', '。', '. ']) {
    const at = slice.indexOf(marker)
    if (at >= 0 && at < limit) {
      slice = slice.slice(at + marker.length)
      break
    }
  }
  return `…${slice.trim()}`
}

/** Orca hands out ids both bare and as `orca_session_id:<uuid>`; the queue keeps one form. */
export function bareId(raw: string | null | undefined): string {
  return (raw ?? '').replace(/^orca_session_id:/i, '').replace(/^chat:/i, '').trim().toLowerCase()
}

/**
 * How `agent list` names where a session lives. Two shapes exist and both matter:
 * - a Git worktree, `<repoId>::<absolute path>`
 * - a folder workspace, `folder:<uuid>` — the id *is* the workspace id, there is no path.
 */
export function worktreePath(agent: Pick<CliAgent, 'worktreeId'>): string | null {
  const raw = agent.worktreeId
  if (!raw) return null
  const at = raw.indexOf('::')
  const path = at >= 0 ? raw.slice(at + 2) : raw
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? path : null
}

/**
 * The workspace id a session's `worktreeId` already carries, for the shapes where it is one:
 * `folder:<uuid>` and `<repoId>::<path>` are both what `workspace.list` calls `id`. Returns null
 * for anything that is only a name or a bare path, which needs a lookup instead.
 */
export function workspaceIdOf(agent: { worktreeId?: string | null }): string | null {
  const raw = (agent.worktreeId ?? '').trim()
  if (!raw) return null
  if (/^folder:[0-9a-fA-F-]{8,}$/.test(raw)) return raw
  const at = raw.indexOf('::')
  if (at < 0) return null
  const path = raw.slice(at + 2)
  // Orca ids keep the path as it was registered; drop a trailing slash so `/repo/` and `/repo`
  // name the same workspace instead of asking the host for one that does not exist.
  const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, '') : path
  if (!trimmed.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(trimmed)) return null
  return `${raw.slice(0, at)}::${trimmed}`
}

export function isHidden(workspace: string | null, hidden: readonly string[]): boolean {
  if (!workspace) return false
  return hidden.some((name) => name.length > 0 && workspace.includes(name))
}

/** Which sessions in `agents` deserve a card, keyed by session id, with their preview. */
export function candidates(
  agents: readonly CliAgent[],
  selfSessionId: string | null,
  settings: Pick<WrapUpSettings, 'hiddenWorkspaces' | 'previewChars'>
): Map<string, { agent: CliAgent; reply: string; truncated: boolean; signal: WrapUpItem['signal'] }> {
  const found = new Map<string, { agent: CliAgent; reply: string; truncated: boolean; signal: WrapUpItem['signal'] }>()
  for (const agent of agents) {
    const sessionId = bareId(agent.orcaSessionId)
    if (!sessionId) continue
    if (selfSessionId && sessionId === selfSessionId) continue
    if (agent.state !== 'done' && agent.state !== 'blocked' && agent.state !== 'waiting') continue
    if (isHidden(agent.workspace ?? null, settings.hiddenWorkspaces)) continue
    const { text, truncated } = preview(agent.lastAssistantMessage ?? '', settings.previewChars)
    // A turn that ended with nothing said is not a decision; a person needs words to answer.
    if (!text.trim()) continue
    found.set(sessionId, {
      agent,
      reply: text,
      truncated,
      signal: agent.state === 'done' ? 'done' : 'needs-person'
    })
  }
  return found
}

export type ReconcileOptions = {
  /** Sessions already done when the plugin first started are not popped again. */
  ignoreExisting: boolean
  /** True only for the very first read this worker ever did. */
  firstRun: boolean
  now: number
}

export type ReconcileResult = {
  state: QueueState
  /** Cards that appeared, oldest first, for notifications. */
  added: WrapUpItem[]
}

/**
 * Fold what Orca currently lists into the queue: add a card when a turn ended with a reply the
 * person has not seen, drop a card once its session is working again, and resurrect an archived
 * card only when its session produced a new reply.
 */
export function reconcile(
  previous: QueueState,
  listed: ReadonlyMap<string, { agent: CliAgent; reply: string; truncated: boolean; signal: WrapUpItem['signal'] }>,
  options: ReconcileOptions
): ReconcileResult {
  const state: QueueState = {
    items: previous.items.slice(),
    archived: previous.archived.slice(),
    seen: { ...previous.seen },
    lastTurnAt: { ...previous.lastTurnAt }
  }
  const added: WrapUpItem[] = []
  const now = options.now
  const liveIds = new Set<string>()

  for (const [sessionId, candidate] of listed) {
    liveIds.add(sessionId)
    const { agent, reply, truncated, signal } = candidate
    const queued = state.items.find((item) => item.sessionId === sessionId)
    if (queued) {
      // The same session answered again while its card was still open: refresh the card.
      if (queued.reply !== reply) {
        queued.reply = reply
        // The full text read for the previous turn is now about a different message; keeping it
        // made the panel and the sheet show the older reply's body next to the newer preview.
        queued.replyFull = null
        queued.replyTruncated = truncated
        queued.signal = signal
        queued.at = agent.updatedAt ?? now
      }
      state.seen[sessionId] = reply
      continue
    }
    if (state.seen[sessionId] === reply) continue
    if (options.firstRun && options.ignoreExisting) {
      // Quietly memorise, so these old turns never pop later.
      state.seen[sessionId] = reply
      state.lastTurnAt[sessionId] = agent.updatedAt ?? now
      continue
    }
    const item: WrapUpItem = {
      sessionId,
      agent: agent.agent ?? null,
      title: agent.title ?? '',
      workspace: agent.workspace ?? null,
      workspaceId: null,
      terminalId: null,
      worktreeId: agent.worktreeId ?? null,
      repoPath: worktreePath(agent),
      signal,
      outcome: null,
      reply,
      replyTruncated: truncated,
      replyFull: null,
      at: agent.updatedAt ?? now,
      kind: agent.kind === 'chat' ? 'chat' : agent.kind === 'terminal' ? 'terminal' : 'unknown',
      queuedDraft: null
    }
    state.items.unshift(item)
    state.seen[sessionId] = reply
    state.lastTurnAt[sessionId] = item.at
    added.push(item)
  }

  // A card whose session went back to work (or was closed) leaves the queue; the person answered
  // it, or the session is gone.
  state.items = state.items.filter((item) => liveIds.has(item.sessionId) || item.signal === 'needs-person')

  state.items.sort((a, b) => b.at - a.at)
  state.archived = state.archived.slice(0, MAX_ARCHIVED)
  state.seen = trimRecord(state.seen, MAX_SEEN)
  state.lastTurnAt = trimRecord(state.lastTurnAt, MAX_SEEN)
  return { state, added }
}

function trimRecord<T>(record: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(record)
  if (keys.length <= max) return record
  const keep = new Set(keys.slice(keys.length - max))
  const out: Record<string, T> = {}
  for (const key of keys) if (keep.has(key)) out[key] = record[key]
  return out
}

/** Take a card off the queue; `archive` keeps it in the archived list, otherwise it is dropped. */
export function removeCard(state: QueueState, sessionId: string, archive: boolean): QueueState {
  const item = state.items.find((entry) => entry.sessionId === sessionId)
  const items = state.items.filter((entry) => entry.sessionId !== sessionId)
  const archived =
    item && archive
      ? [{ ...item, queuedDraft: null }, ...state.archived.filter((entry) => entry.sessionId !== sessionId)].slice(
          0,
          MAX_ARCHIVED
        )
      : state.archived
  return { ...state, items, archived }
}

export function restoreCard(state: QueueState, sessionId: string): QueueState {
  const item = state.archived.find((entry) => entry.sessionId === sessionId)
  if (!item) return state
  const archived = state.archived.filter((entry) => entry.sessionId !== sessionId)
  if (state.items.some((entry) => entry.sessionId === sessionId)) return { ...state, archived }
  const items = [item, ...state.items].sort((a, b) => b.at - a.at)
  return { ...state, items, archived }
}

/** Record the whole reply `orca agent read` returned for a card, keeping the preview fields. */
export function withFullReply(state: QueueState, sessionId: string, text: string): QueueState {
  const clean = text.replace(/\r\n/g, '\n').trim()
  if (!clean) return state
  const items = state.items.map((item) =>
    item.sessionId === sessionId ? { ...item, replyFull: clean, replyTruncated: false } : item
  )
  return { ...state, items }
}

export function withDraft(state: QueueState, sessionId: string, draft: string | null): QueueState {
  const items = state.items.map((item) => (item.sessionId === sessionId ? { ...item, queuedDraft: draft } : item))
  return { ...state, items }
}

export function snapshotOf(
  state: QueueState,
  settings: WrapUpSettings,
  error: string | null,
  refreshedAt: number
): WrapUpSnapshot {
  return { items: state.items, archived: state.archived, settings, error, refreshedAt }
}
