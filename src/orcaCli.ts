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
 * Resolve the CLI the way Orca itself does: the environment Orca gives its own sessions first,
 * then the desktop app's bundled binary, then the usual install locations.
 */
export function resolveOrcaExecutable(): string | null {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  const candidates: string[] = []
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
  }
  if (process.platform === 'darwin') candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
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

export function createCliAdapter(timeoutMs = 20_000): CliAdapter {
  const exe = resolveOrcaExecutable()

  function run(args: string[], timeout = timeoutMs): Promise<RunResult> {
    if (!exe) return Promise.resolve({ ok: false, result: null, error: '没有找到 orca CLI' })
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
            const typed = error as { message?: string }
            const message = (stderr || typed.message || '').trim()
            resolve({ ok: false, result: null, error: message.slice(0, 400) || 'orca CLI 调用失败' })
            return
          }
          resolve({ ok: true, result: parsed })
        }
      )
    })
  }

  return {
    available: exe !== null,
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
