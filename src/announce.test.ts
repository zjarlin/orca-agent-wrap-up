import { assert, test } from 'orca/testing'
import { chatIdFromActiveTab, foregroundFrom, jumpTarget, shouldAnnounceTurn } from './announce'

const ENDED = 'aaaaaaaa-1111-2222-3333-444444444444'
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444'

test('the same foreground chat is not announced', () => {
  assert.equal(shouldAnnounceTurn(ENDED, { chatId: ENDED, orcaFrontmost: true }), false)
  assert.equal(
    shouldAnnounceTurn(`orca_session_id:${ENDED}`, { chatId: ENDED.toUpperCase(), orcaFrontmost: true }),
    false,
    'the prefix and the case do not make it a different chat'
  )
})

test('a different chat is announced, and the jump target is the one that ended', () => {
  assert.equal(shouldAnnounceTurn(ENDED, { chatId: OTHER, orcaFrontmost: true }), true)
  assert.equal(jumpTarget(ENDED), ENDED)
  assert.notEqual(jumpTarget(ENDED), OTHER, '查看会话 must not open whichever chat is already on screen')
  assert.equal(jumpTarget(`orca_session_id:${ENDED}`), ENDED, 'the host opens the Orca chat id, not a prefixed alias')
})

test('a missing foreground chat is announced — never guessed as already seen', () => {
  assert.equal(shouldAnnounceTurn(ENDED, { chatId: null, orcaFrontmost: true }), true)
  assert.equal(shouldAnnounceTurn(ENDED, { chatId: '', orcaFrontmost: true }), true)
  assert.equal(
    shouldAnnounceTurn(ENDED, { chatId: null, orcaFrontmost: null }),
    true,
    'a failed frontmost check is not "Orca is in front"'
  )
})

test('Orca in the background still announces, even when that chat is the selected tab', () => {
  assert.equal(shouldAnnounceTurn(ENDED, { chatId: ENDED, orcaFrontmost: false }), true)
  assert.equal(shouldAnnounceTurn(ENDED, { chatId: ENDED, orcaFrontmost: null }), true)
})

test('the foreground chat is the active agent-session tab of the focused workspace', () => {
  const tabs = [
    { worktree: 'folder:other', activeTabId: `agent-session:${OTHER}`, activeTabType: 'agent-session' },
    { worktree: 'folder:here', activeTabId: `agent-session:${ENDED}`, activeTabType: 'agent-session' }
  ]
  assert.deepEqual(foregroundFrom({ workspaceId: 'folder:here', orcaFrontmost: true, tabs }), {
    chatId: ENDED,
    orcaFrontmost: true
  })
  assert.equal(
    foregroundFrom({ workspaceId: 'folder:missing', orcaFrontmost: true, tabs }).chatId,
    null,
    'a workspace the tab list does not name is unknown, so the turn is announced'
  )
  assert.equal(chatIdFromActiveTab('0bfeb0e5::leaf', 'terminal'), null, 'a terminal tab is not a chat')
  assert.equal(foregroundFrom({ workspaceId: null, orcaFrontmost: true, tabs }).chatId, null)
  assert.equal(foregroundFrom({ workspaceId: 'folder:here', orcaFrontmost: true, tabs: null }).chatId, null)
})
