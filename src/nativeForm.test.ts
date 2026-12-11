import { assert, test } from 'orca/testing'
import * as nodeChild from 'node:child_process'
import * as nodeFs from 'node:fs'
import { __setRunning, binaryName, closeFormFor, compileArgs, formArgs, parseDecision, ensureBinary } from './nativeForm'

test('the sheet gets the session, the texts and the reply file, in that order', () => {
  const args = formArgs(
    { sessionId: 'orca_session_id:abc', title: '会话收尾', hint: '刚结束', reply: 'x', allowContinue: true },
    '/tmp/reply.txt'
  )
  assert.deepEqual(args, ['orca_session_id:abc', '会话收尾', '刚结束', '/tmp/reply.txt', '1'])
})

test('a terminal session is told it cannot continue', () => {
  const args = formArgs({ sessionId: 's', title: 't', hint: 'h', reply: '', allowContinue: false }, '/tmp/r.txt')
  assert.equal(args[args.length - 1], '0')
})

test('the decision line is read off stdout, whatever the sheet traced before it', () => {
  const stdout = 'TRACE start\n{"sessionId":"s","decision":"continue","text":"再来一次"}\n'
  assert.deepEqual(parseDecision(stdout), { decision: 'continue', text: '再来一次' })
})

test('archive carries no text even if the sheet put some there', () => {
  assert.deepEqual(parseDecision('{"decision":"archive","text":"stray"}'), { decision: 'archive', text: '' })
})

test('查看会话 is a decision, not a dismissal', () => {
  assert.deepEqual(parseDecision('{"decision":"view","text":""}'), { decision: 'view', text: '' })
})

test('an empty follow-up is a dismissal, not a send', () => {
  assert.deepEqual(parseDecision('{"decision":"continue","text":"   "}'), { decision: 'dismissed', text: '' })
})

test('garbage, a crash or a truncated line never reads as a decision', () => {
  assert.equal(parseDecision(''), null)
  assert.equal(parseDecision('Segmentation fault'), null)
  assert.equal(parseDecision('{"decision":"delete"}'), null)
  assert.equal(parseDecision('{"sessionId":"s","decision":'), null)
  assert.equal(parseDecision('[]'), null)
})

test('the compile names the SDK, so a Command Line Tools-only Mac can build the sheet', () => {
  // 2026-12-08: without `-sdk`, `xcrun swiftc` on macOS 27 with only the CLT picked
  // `arm64-apple-macosx28.0`, whose standard library is not installed, so no sheet was ever built.
  const sdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  assert.deepEqual(compileArgs('/p/wrapup-form.swift', '/tmp/out', sdk), [
    'swiftc',
    '-O',
    '-swift-version',
    '5',
    '-sdk',
    sdk,
    '/p/wrapup-form.swift',
    '-o',
    '/tmp/out'
  ])
  // Nothing to name (xcrun failed): fall back to the old shape rather than passing an empty path.
  assert.deepEqual(compileArgs('/p/s.swift', '/tmp/o', null).slice(0, 4), ['swiftc', '-O', '-swift-version', '5'])
  assert.ok(!compileArgs('/p/s.swift', '/tmp/o', null).includes('-sdk'))
})

test('the cached binary is named after the source, so an edited sheet recompiles', () => {
  const one = binaryName('print("a")')
  assert.equal(one, binaryName('print("a")'))
  assert.notEqual(one, binaryName('print("b")'))
  assert.ok(/^[0-9a-f]{16}-wrapup-form$/.test(one))
})

test('a test run never compiles or opens a sheet', async () => {
  const previous = process.env.ORCA_PLUGIN_TEST_ROOT
  process.env.ORCA_PLUGIN_TEST_ROOT = '/tmp/some-plugin'
  const answer = await ensureBinary(() => undefined)
  if (previous === undefined) delete process.env.ORCA_PLUGIN_TEST_ROOT
  else process.env.ORCA_PLUGIN_TEST_ROOT = previous
  assert.ok(!(typeof answer === 'string'), 'no binary is produced under a test run')
  assert.ok('reason' in answer && answer.reason.includes('测试环境'), 'and it says why')
})

test('the sheet refuses to answer for a click that began elsewhere, and always opens centred', async () => {
  if (process.platform !== 'darwin') return
  // Three regressions from 2026-12-07, all provable without a display:
  // - a bare mouse-up (its press went to the editor behind the sheet) archived a card;
  // - a centred sheet ate the release of a click aimed at the editor, so the sheet ignores mouse
  //   input for 0.45 s and pairs every release with its press (2026-12-10: placement is always
  //   screen-centred again by request, so that pairing is the protection that remains);
  // - an edit crashed on launch while still compiling.
  // The Swift file carries a `--selftest` for the click rule and the centred placement; this
  // compiles it and runs it.
  const { execFileSync } = nodeChild
  const { unlinkSync } = nodeFs
  const source = decodeURIComponent(new URL('../native/wrapup-form.swift', import.meta.url).pathname)
  const built = `${process.env.TMPDIR ?? '/tmp'}wrapup-form-probe-${process.pid}`
  try {
    execFileSync('xcrun', ['swiftc', '-O', '-swift-version', '5', '-o', built, source], { stdio: 'pipe' })
  } catch {
    return // No Swift toolchain here: the sheet is optional, so nothing to prove.
  }
  try {
    execFileSync(built, ['--selftest'], { stdio: 'pipe', timeout: 30_000 })
    // The pure rule is not enough: the chain monitor -> press bookkeeping -> button action is
    // what actually runs. Post real AppKit events into the process and check the outcome.
    // Does the sheet actually reach the screen? `orderFrontRegardless()` alone did not: on
    // 2026-12-08 the panel had a window number but `kCGWindowIsOnscreen = false` for the whole
    // hour it stayed open, so a finished turn never showed a window. This one needs a window
    // server and is skipped (like the modes below) when there is none.
    let reachedScreen = false
    try {
      reachedScreen = String(
        execFileSync(built, ['--selftest-appkit', 'onscreen'], { stdio: 'pipe', timeout: 30_000 })
      ).includes('SELFTEST-ONSCREEN true')
    } catch (caught) {
      // No window server for this process (a headless runner): nothing to prove here.
      if (/Unable to (open|connect)|NSApplication|window server/i.test(String(caught))) return
      throw caught
    }
    assert.equal(reachedScreen, true, 'the sheet had a window number but never reached the screen')
    for (const mode of ['bare', 'click', 'send']) {
      let output = ''
      try {
        output = String(
          execFileSync(built, ['--selftest-appkit', mode], { stdio: 'pipe', timeout: 30_000 })
        )
      } catch (caught) {
        // No window server for this process (a headless runner): nothing to drive.
        if (/Unable to (open|connect)|NSApplication|window server/i.test(String(caught))) return
        throw caught
      }
      if (mode === 'bare') {
        assert.ok(!output.includes('"decision"'), 'a bare mouse-up answered for the person')
      } else if (mode === 'click') {
        assert.ok(output.includes('"decision":"archive"'), 'a real click on 归档 did not archive')
      } else {
        assert.ok(output.includes('"decision":"continue"'), 'a real click on 续发 did not send')
        assert.ok(output.includes('接着说'), 'the typed follow-up was lost')
      }
    }
  } finally {
    unlinkSync(built)
  }
})


test('a sheet is only replaced for the session whose turn ended again', () => {
  const killed: string[] = []
  let slot: { sessionId: string; superseded: boolean; kill: () => void } | null = null
  __setRunning((slot = { sessionId: 'aaa', superseded: false, kill: () => killed.push('aaa') }))
  assert.equal(closeFormFor('bbb'), false, 'another session must not close this sheet')
  assert.deepEqual(killed, [])
  assert.equal(closeFormFor('aaa'), true, 'the session that answered again closes its own sheet')
  assert.equal(slot!.superseded, true, 'and it is marked stale rather than answered')
  assert.equal(closeFormFor('aaa'), false, 'the same sheet is not killed twice')
  __setRunning(null)
  assert.equal(closeFormFor('aaa'), false, 'no sheet open, nothing to close')
})
