// Everything this plugin does to an agent goes through Orca's own CLI, run from the plugin's
// worker. That is how a plugin reads a chat's history and sends a follow-up: the host API exposes
// agent status, but not chat text or `agent send`.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

/** One row of `orca agent list --json`. */
export type CliAgent = {
  orcaSessionId: string
  kind: string
  agent: string
  state: string
  worktreeId?: string
  workspace?: string
  repo?: string
  hostId?: string
  paneKey?: string
  title?: string
  lastAssistantMessage?: string
  updatedAt?: number
}

export type CliEntry = {
  kind: string
  role?: string
  name?: string
  state?: string
  text?: string
}

export type RunResult = { ok: boolean; result: unknown; error?: string }

export type CliAdapter = {
  readonly available: boolean
  /** `orca agent list --json`; every agent Orca lists on this host. */
  listAgents(): Promise<CliAgent[]>
  /** `orca agent read --json --limit 100`; the newest entries of one session. */
  readEntries(sessionId: string, limit: number): Promise<CliEntry[]>
  /** `orca agent send`; queues `text` behind the chat's current turn. */
  send(sessionId: string, text: string): Promise<RunResult>
}

/**
 * Every place the CLI may be, in the order Orca itself would find it: the binary the session
 * names, then the bundled one under the running app, then the usual install locations.
 *
 * `ORCA_CLI_COMMAND` comes first because it is the CLI of the *session's* own app: after an
 * in-place auto-update the path under `/Applications` is a new file, and a plugin that resolved
 * the old one once would keep spawning a name that no longer exists.
 */
export function candidateExecutables(): string[] {
  const candidates: string[] = []
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && fromEnv.trim() !== '') candidates.push(fromEnv)
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
    // A different install location (a second account, `~/Applications`, a mounted image).
    const home = process.env.HOME
    if (home) candidates.push(path.join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'))
  }
  candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')
  return [...new Set(candidates)]
}

/** The first candidate that is on disk right now, or null. */
export function resolveOrcaExecutable(): string | null {
  for (const candidate of candidateExecutables()) if (existsSync(candidate)) return candidate
  return null
}

/** Drop the caller's structured-session tokens so calls act as ordinary host calls. */
function cleanEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_AGENT_SESSION_TOOL_TOKEN
  return env
}

const BARE_ID = /^[0-9a-fA-F-]{16,}$/

export function formatSessionRef(sessionId: string): string {
  const clean = sessionId.trim()
  if (clean.startsWith('orca_session_id:')) return clean
  return BARE_ID.test(clean) ? `orca_session_id:${clean}` : clean
}

export function createCliAdapter(
  timeoutMs = 20_000,
  /** Injectable so a test can see the re-resolution without touching a real Orca. */
  resolve: () => string | null = resolveOrcaExecutable
): CliAdapter {
  /**
   * Resolved per call, not once per worker. An in-place update, a moved app or a temporarily
   * missing bundle must not leave the worker spawning a path that is gone — that failure surfaced
   * as `spawn /Applications/Orca.app/.../orca ENOENT` and froze the panel until a restart.
   * A path that still exists is reused, so the common case costs one `existsSync`.
   */
  let current: string | null = null
  function executable(): string | null {
    if (current && existsSync(current)) return current
    current = resolve()
    return current
  }

  function run(args: string[], timeout = timeoutMs): Promise<RunResult> {
    const exe = executable()
    if (!exe) {
      return Promise.resolve({
        ok: false,
        result: null,
        error: '没有找到 orca CLI（Orca 可能正在更新或不在 /Applications）'
      })
    }
    return new Promise((resolve) => {
      execFile(
        exe,
        args,
        { env: cleanEnv(), timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (error: unknown, stdout: string, stderr: string) => {
          let parsed: unknown = null
          try {
            parsed = stdout.trim() ? JSON.parse(stdout) : null
          } catch {
            parsed = null
          }
          const envelope = parsed as { ok?: boolean; result?: unknown; error?: { message?: string } } | null
          if (envelope && typeof envelope.ok === 'boolean') {
            resolve({
              ok: envelope.ok,
              result: envelope.result ?? null,
              error: envelope.ok ? undefined : (envelope.error?.message ?? 'orca 返回了失败')
            })
            return
          }
          if (error) {
            const typed = error as { message?: string; code?: string }
            // The binary vanished between the check and the spawn (an update replacing the
            // bundle). Drop the cached path so the next call resolves it again, and say so.
            if (typed.code === 'ENOENT') current = null
            const message = (stderr || typed.message || '').trim()
            resolve({
              ok: false,
              result: null,
              error: typed.code === 'ENOENT'
                ? '找不到 orca CLI（Orca 可能正在更新）；下次刷新会重新找一次'
                : message.slice(0, 400) || 'orca CLI 调用失败'
            })
            return
          }
          resolve({ ok: true, result: parsed })
        }
      )
    })
  }

  return {
    get available() {
      return executable() !== null
    },
    async listAgents() {
      const answer = await run(['agent', 'list', '--json'])
      if (!answer.ok) throw new Error(answer.error ?? '读取 agent 列表失败')
      const agents = (answer.result as { agents?: CliAgent[] } | null)?.agents
      return Array.isArray(agents) ? agents : []
    },
    async readEntries(sessionId, limit) {
      const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)))
      const answer = await run(
        ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', String(safeLimit)],
        12_000
      )
      if (!answer.ok) throw new Error(answer.error ?? '读取对话失败')
      const entries = (answer.result as { entries?: CliEntry[] } | null)?.entries
      return Array.isArray(entries) ? entries : []
    },
    async send(sessionId, text) {
      return run(['agent', 'send', '--json', '--id', formatSessionRef(sessionId), `--text=${text}`], 25_000)
    }
  }
}

/** The newest assistant message in `entries`, or ''. */
export function lastAssistantText(entries: readonly CliEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) return entry.text.trim()
  }
  return ''
}
