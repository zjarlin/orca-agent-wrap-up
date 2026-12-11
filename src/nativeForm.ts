// A native answer sheet for the decision "continue or archive".
//
// Orca's plugin API has no dialog: `notifications.show` takes a title and a body only, with no
// buttons and no click callback, and the manifest rejects dialog/modal/overlay keys. What a plugin
// *can* do is own a window of its own, which is what this module does: a small AppKit panel
// (native/wrapup-form.swift) that shows the whole last reply and writes the decision back as one
// JSON line on stdout.
//
// The Swift source ships with the plugin and is compiled on first use into the user's cache
// directory; later runs just exec that binary. Everything degrades to "no window" — the panel and
// the notification still work — so a machine without the Swift toolchain loses nothing but the
// popup.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

/** What the person did with the sheet. */
export type NativeDecision = 'continue' | 'archive' | 'view' | 'dismissed'

export type NativeFormResult = {
  decision: NativeDecision
  /** The follow-up the person typed; empty unless `decision === 'continue'`. */
  text: string
}

export type NativeFormInput = {
  sessionId: string
  title: string
  hint: string
  reply: string
  /** Terminal-backed sessions have no chat to send to, so the sheet only offers "归档". */
  allowContinue: boolean
}

/** Why a window did not appear, in words the panel can show. */
export type NativeFormUnavailable = { reason: string }

const COMPILE_TIMEOUT_MS = 180_000
/** A sheet nobody answers must not sit on screen forever. */
const WINDOW_TIMEOUT_MS = 60 * 60 * 1000

/** The Swift source sits next to `src/`, in the plugin folder the worker itself runs from. */
export function sourcePath(): string {
  const url = new URL('../native/wrapup-form.swift', import.meta.url)
  return decodeURIComponent(url.pathname)
}

function cacheRoot(): string {
  return path.join(os.homedir(), 'Library', 'Caches', 'agent-wrap-up', 'bin')
}

/** Cache name from the source bytes, so an edited sheet is recompiled, not reused. */
export function binaryName(source: string): string {
  return `${crypto.createHash('sha1').update(source).digest('hex').slice(0, 16)}-wrapup-form`
}

/** The argv the Swift sheet expects; pure so a test can check the contract without a window. */
export function formArgs(input: NativeFormInput, replyPath: string): string[] {
  return [input.sessionId, input.title, input.hint, replyPath, input.allowContinue ? '1' : '0']
}

/** Read the one JSON line the sheet wrote. Anything else is a dismissal, never a decision. */
export function parseDecision(stdout: string): NativeFormResult | null {
  const line = stdout
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('{'))
    .pop()
  if (!line) return null
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const decision = value.decision
  if (decision !== 'continue' && decision !== 'archive' && decision !== 'view' && decision !== 'dismissed') return null
  const text = typeof value.text === 'string' ? value.text : ''
  if (decision === 'continue' && text.trim() === '') return { decision: 'dismissed', text: '' }
  return { decision, text: decision === 'continue' ? text : '' }
}

function exec(file: string, args: readonly string[], timeout: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0
      resolve({ stdout, stderr, code })
    })
  })
}

/**
 * The argv for `xcrun` that compiles the sheet. Pure so a test can prove the SDK is named: without
 * `-sdk`, a machine with only the Command Line Tools tries a target whose standard library is not
 * installed (`unable to load standard library for target 'arm64-apple-macosx28.0'`).
 */
export function compileArgs(source: string, output: string, sdkPath: string | null): string[] {
  const args = ['swiftc', '-O', '-swift-version', '5']
  if (sdkPath) args.push('-sdk', sdkPath)
  args.push(source, '-o', output)
  return args
}

/** Compile the sheet once per source revision; returns the executable, or why there is none. */
export async function ensureBinary(log: (line: string) => void): Promise<string | NativeFormUnavailable> {
  // `orca plugin test` / `plugin check` run this code on a machine that may not have a display,
  // and a sheet nobody can click would hang the run. Refuse before compiling anything.
  if (process.env.ORCA_PLUGIN_TEST_ROOT || process.env.ORCA_CHECK__) {
    return { reason: '测试环境不弹窗口' }
  }
  if (process.platform !== 'darwin') return { reason: '原生窗口目前只在 macOS 上提供' }
  const source = sourcePath()
  if (!existsSync(source)) return { reason: `缺少窗口源码：${source}` }
  const root = cacheRoot()
  const target = path.join(root, binaryName(readFileSync(source, 'utf8')))
  if (existsSync(target)) return target

  try {
    mkdirSync(root, { recursive: true })
  } catch (caught) {
    return { reason: `建不了缓存目录：${caught instanceof Error ? caught.message : String(caught)}` }
  }
  const partial = `${target}.${process.pid}.tmp`
  log(`compiling the native sheet into ${target}`)
  // `xcrun swiftc` on a machine with only the Command Line Tools picks a target whose standard
  // library is not installed: `unable to load standard library for target 'arm64-apple-macosx28.0'`
  // (macOS 27 + CLT 26, seen 2026-12-08 — that machine has no Xcode). Naming the SDK explicitly
  // makes the SDK's own target the default and the compile succeeds.
  const sdk = await exec('/usr/bin/xcrun', ['--show-sdk-path'], 20_000)
  const sdkPath = sdk.code === 0 ? sdk.stdout.trim() : ''
  const built = await exec('/usr/bin/xcrun', compileArgs(source, partial, sdkPath || null), COMPILE_TIMEOUT_MS)
  if (built.code !== 0 || !existsSync(partial)) {
    try {
      if (existsSync(partial)) unlinkSync(partial)
    } catch {
      // Nothing to clean up.
    }
    const detail = (built.stderr || built.stdout).trim().split('\n').slice(-3).join(' ')
    if (/unable to load standard library for target/i.test(detail)) {
      return {
        reason: `编译窗口失败：找不到这个 macOS 版本的 Swift 标准库（这台机器只有 Command Line Tools）；装 Xcode 后重试。原始错误：${detail}`
      }
    }
    return { reason: detail ? `编译窗口失败：${detail}` : '编译窗口失败：这台机器没有 Swift 工具链（xcrun swiftc）' }
  }
  renameSync(partial, target)
  return target
}

/**
 * Test seam, mirroring `worker.__setAdapter`: when set, the decision comes from this function
 * instead of a window, so the routing from decision to action can be tested without a display.
 */
let formOverride: ((input: NativeFormInput) => Promise<NativeFormResult | NativeFormUnavailable>) | null = null
export function __setForm(next: typeof formOverride): void {
  formOverride = next
}

/** True while a test has taken over the decision, so the window itself must not open. */
export function formIsOverridden(): boolean {
  return formOverride !== null
}

let chain: Promise<unknown> = Promise.resolve()
/** One sheet at a time; `superseded` marks a sheet that a newer turn has made stale. */
type Running = { sessionId: string; superseded: boolean; kill: () => void }
let running: Running | null = null

/**
 * Show the sheet and wait for the answer. One window at a time: a second turn that ends while the
 * first sheet is open waits its turn instead of stacking windows on the person.
 */
export function askForm(input: NativeFormInput, log: (line: string) => void): Promise<NativeFormResult | NativeFormUnavailable> {
  const open = formOverride
    ? async (): Promise<NativeFormResult | NativeFormUnavailable> => formOverride!(input)
    : async (): Promise<NativeFormResult | NativeFormUnavailable> => show(input, log)
  const run = chain.then(open, open)
  chain = run.catch(() => undefined)
  return run
}

async function show(input: NativeFormInput, log: (line: string) => void): Promise<NativeFormResult | NativeFormUnavailable> {
  const binary = await ensureBinary(log)
  if (typeof binary !== 'string') return binary

  const replyPath = path.join(os.tmpdir(), `agent-wrap-up-${process.pid}-${crypto.randomBytes(4).toString('hex')}.txt`)
  try {
    writeFileSync(replyPath, input.reply, 'utf8')
  } catch (caught) {
    return { reason: `写不了临时文件：${caught instanceof Error ? caught.message : String(caught)}` }
  }

  log(`showing the sheet for ${input.sessionId}`)
  const slot: Running = { sessionId: input.sessionId, superseded: false, kill: () => undefined }
  const answer = await new Promise<NativeFormResult | NativeFormUnavailable>((resolve) => {
    const child = execFile(
      binary,
      formArgs(input, replyPath),
      { timeout: WINDOW_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (running === slot) running = null
        const detail = stderr.trim().split('\n').filter((line) => line.startsWith('TRACE')).slice(-3).join(' | ')
        if (detail) log(`sheet ${input.sessionId}: ${detail}`)
        const parsed = parseDecision(stdout)
        if (parsed) return resolve(parsed)
        // Closed on purpose: the session's turn ended again, so this text is no longer the last
        // reply. Saying so keeps it out of the "the sheet broke" bucket in the log.
        if (slot.superseded) return resolve({ reason: '这个会话又结束了一轮，窗口已换成新的' })
        if (error && /timed out|killed/i.test(String((error as Error).message))) {
          return resolve({ reason: '窗口开着没人回答，已收起；卡片还在列表里' })
        }
        resolve({ reason: `窗口没给出结果：${(error as Error | null)?.message ?? '空输出'}` })
      }
    )
    slot.kill = () => (child as unknown as { kill?: (signal?: string) => void }).kill?.('SIGTERM')
    running = slot
  })

  try {
    if (existsSync(replyPath)) unlinkSync(replyPath)
  } catch {
    // A stray temp file is harmless.
  }
  return answer
}

/**
 * A session answered again while its sheet was open: that sheet now shows an older reply, so close
 * it and let the caller pop a fresh one. Returns false when no sheet for that session is open.
 */
export function closeFormFor(sessionId: string): boolean {
  if (!running || running.sessionId !== sessionId) return false
  const slot = running
  slot.superseded = true
  running = null
  slot.kill()
  return true
}

/** Test seam: pretend a sheet is open, so the supersede rule can be checked without a window. */
export function __setRunning(next: Running | null): void {
  running = next
}

/** Orca is stopping this worker: close a sheet that is still open rather than orphaning it. */
export function closeForm(): void {
  running?.kill()
  running = null
}
