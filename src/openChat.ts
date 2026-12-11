// Opening the chat that just ended.
//
// Plugin host types (HostMethods, 55 methods as of Orca 1.4.304) have no chat.focus / chat.open.
// `orca --help` has no focus/open chat either: `chat` is only `rename`, `focus` is a browser
// element, `terminal switch` focuses a terminal, `bot chats open --focus` is a bot tab.
// The host's own runtime method that publishes and selects a chat is `agentSession.reveal`,
// the same RuntimeClient `orca chat rename` and `orca terminal switch` use. It takes the Orca
// session id (`orca agent list`'s `orcaSessionId`), not a Codex thread id. A git workspace is
// then shown with `worktree.activate` (navigation host) — the call `workspace.open` makes for a
// worktree. A folder workspace has no CLI activate; the worker also calls host `workspace.open`.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { bareChatId } from './announce'
import { resolveOrcaExecutable } from './orcaCli'

export type OpenChatResult = {
  ok: boolean
  /** Bare Orca chat id the host says it opened, when it named one. */
  sessionId: string | null
  workspaceId: string | null
  message: string
}

export type RevealReport = {
  ok?: boolean
  sessionId?: string | null
  workspaceId?: string | null
  /** True when that workspace's active tab is this chat after the call. */
  active?: boolean
  /** True when the OS says Orca is frontmost. Null when the check failed. */
  frontmost?: boolean | null
  error?: string | null
}

/**
 * A reveal only counts when the host names the chat we asked for, that tab is the active one,
 * and Orca is in front. A different id is a failure, not a success for "the recent chat".
 */
export function interpretReveal(asked: string, answered: RevealReport): OpenChatResult {
  const want = bareChatId(asked)
  const got = bareChatId(answered.sessionId)
  const workspaceId = typeof answered.workspaceId === 'string' ? answered.workspaceId : null
  if (!want) return { ok: false, sessionId: got || null, workspaceId, message: '没有可打开的会话 id' }
  if (answered.error && !answered.ok) {
    return { ok: false, sessionId: got || null, workspaceId, message: answered.error }
  }
  if (!answered.ok || !got) {
    return { ok: false, sessionId: got || null, workspaceId, message: answered.error || '宿主没有打开这个会话' }
  }
  if (got !== want) {
    return {
      ok: false,
      sessionId: got,
      workspaceId,
      message: `打开的是另一个会话，不是刚结束的这一个`
    }
  }
  if (answered.active !== true) {
    return { ok: false, sessionId: got, workspaceId, message: '会话标签没有成为当前聊天' }
  }
  if (answered.frontmost !== true) {
    return {
      ok: false,
      sessionId: got,
      workspaceId,
      message: answered.frontmost === false ? '聊天已选中，但 Orca 窗口没有到前台' : '无法确认 Orca 是否在前台，没有把它当成已打开'
    }
  }
  return { ok: true, sessionId: got, workspaceId, message: '已打开刚结束的会话' }
}

/** `/Applications/Orca.app` from the CLI path the worker already resolved. */
export function appBundleFromCli(cliPath: string): string | null {
  const marker = '.app/'
  const at = cliPath.indexOf(marker)
  if (at < 0) return null
  return cliPath.slice(0, at + marker.length - 1)
}

function scriptPath(): string {
  return decodeURIComponent(new URL('../scripts/reveal-chat.mjs', import.meta.url).pathname)
}

function exec(file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, env, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code })
    })
  })
}

/** Ask the host runtime to reveal this Orca chat and raise the Orca window. */
export async function revealChat(sessionId: string): Promise<OpenChatResult> {
  const want = bareChatId(sessionId)
  const cli = resolveOrcaExecutable()
  if (!cli) return { ok: false, sessionId: null, workspaceId: null, message: '找不到 orca CLI，打不开会话' }
  const app = appBundleFromCli(cli)
  if (!app) return { ok: false, sessionId: null, workspaceId: null, message: '找不到 Orca.app，打不开会话' }
  const electron = path.join(app, 'Contents', 'MacOS', 'Orca')
  const script = scriptPath()
  if (!existsSync(electron) || !existsSync(script)) {
    return { ok: false, sessionId: null, workspaceId: null, message: '打开会话的运行时脚本不在' }
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_AGENT_SESSION_ID
  const ran = await exec(electron, [script, want, app], env, 25_000)
  const line = ran.stdout
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('{'))
    .pop()
  if (!line) {
    const detail = (ran.stderr || ran.stdout).trim().split('\n').slice(-2).join(' ')
    return { ok: false, sessionId: null, workspaceId: null, message: detail || '打开会话没有返回结果' }
  }
  let parsed: RevealReport
  try {
    parsed = JSON.parse(line) as RevealReport
  } catch {
    return { ok: false, sessionId: null, workspaceId: null, message: '打开会话的返回无法解析' }
  }
  return interpretReveal(want, parsed)
}
