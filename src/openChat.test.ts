import { assert, test } from 'orca/testing'
import { appBundleFromCli, interpretReveal } from './openChat'

const ENDED = 'aaaaaaaa-1111-2222-3333-444444444444'
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444'

test('a reveal succeeds only for the chat that was asked for, in front', () => {
  const ok = interpretReveal(ENDED, {
    ok: true,
    sessionId: ENDED,
    workspaceId: 'folder:1',
    active: true,
    frontmost: true
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.sessionId, ENDED)
})

test('opening a different chat is a failure, not a jump to whatever is recent', () => {
  const wrong = interpretReveal(ENDED, {
    ok: true,
    sessionId: OTHER,
    workspaceId: 'folder:1',
    active: true,
    frontmost: true
  })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.sessionId, OTHER)
  assert.ok(wrong.message.includes('另一个会话'))
})

test('a selected chat that did not bring Orca forward is not reported as opened', () => {
  const behind = interpretReveal(ENDED, {
    ok: true,
    sessionId: ENDED,
    workspaceId: 'repo::/path',
    active: true,
    frontmost: false
  })
  assert.equal(behind.ok, false)
  assert.ok(behind.message.includes('前台'))
  const unknown = interpretReveal(ENDED, {
    ok: true,
    sessionId: ENDED,
    active: true,
    frontmost: null
  })
  assert.equal(unknown.ok, false, 'a failed frontmost check must not be counted as success')
})

test('the app bundle is the .app that owns the CLI, not a guess', () => {
  assert.equal(
    appBundleFromCli('/Applications/Orca.app/Contents/Resources/bin/orca'),
    '/Applications/Orca.app'
  )
  assert.equal(appBundleFromCli('/usr/local/bin/orca'), null)
})
