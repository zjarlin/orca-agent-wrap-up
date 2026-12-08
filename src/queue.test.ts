import { assert, test } from 'orca/testing'
import type { CliAgent } from './orcaCli'
import {
  candidates,
  emptyQueue,
  normalizeQueue,
  notificationText,
  preview,
  reconcile,
  removeCard,
  restoreCard,
  withFullReply,
  worktreePath,
  workspaceIdOf,
  bareId,
  isHidden
} from './queue'

const settings = { hiddenWorkspaces: [] as string[], previewChars: 700 }
const SESSION = 'aaaaaaaa-1111-2222-3333-444444444444'
/** What one read of `agent list` would give, keyed the way reconcile expects. */
function listed(over: Partial<CliAgent>) {
  return candidates([agent(over)], null, settings)
}

function agent(over: Partial<CliAgent>): CliAgent {
  return {
    orcaSessionId: 'aaaaaaaa-1111-2222-3333-444444444444',
    kind: 'chat',
    agent: 'codex',
    state: 'done',
    title: '修一个 bug',
    lastAssistantMessage: '改好了，测试通过。',
    workspace: 'main',
    updatedAt: 1_000,
    ...over
  }
}

test('a finished turn with text becomes a card once', () => {
  const listed = candidates([agent({})], null, settings)
  const first = reconcile(emptyQueue(), listed, { ignoreExisting: false, firstRun: false, now: 2_000 })
  assert.equal(first.state.items.length, 1)
  assert.equal(first.added.length, 1)
  assert.equal(first.state.items[0].reply, '改好了，测试通过。')

  const second = reconcile(first.state, listed, { ignoreExisting: false, firstRun: false, now: 3_000 })
  assert.equal(second.added.length, 0, 'the same reply never pops twice')
  assert.equal(second.state.items.length, 1)
})

test('a new reply refreshes an open card and re-opens an archived one', () => {
  const listed = candidates([agent({})], null, settings)
  const first = reconcile(emptyQueue(), listed, { ignoreExisting: false, firstRun: false, now: 1 })
  const archived = removeCard(first.state, agent({}).orcaSessionId, true)
  assert.equal(archived.items.length, 0)
  assert.equal(archived.archived.length, 1)

  const next = candidates([agent({ lastAssistantMessage: '又补了一处。' })], null, settings)
  const again = reconcile(archived, next, { ignoreExisting: false, firstRun: false, now: 2 })
  assert.equal(again.added.length, 1)
  assert.equal(again.state.items[0].reply, '又补了一处。')
  assert.equal(again.state.archived.length, 1, 'the older archived copy stays for history')
})

test('the first run can swallow history without showing it', () => {
  const listed = candidates([agent({})], null, settings)
  const first = reconcile(emptyQueue(), listed, { ignoreExisting: true, firstRun: true, now: 1 })
  assert.equal(first.added.length, 0)
  assert.equal(first.state.items.length, 0)
  assert.equal(first.state.seen[agent({}).orcaSessionId], '改好了，测试通过。')
})

test('working, empty and self sessions are skipped', () => {
  const listed = candidates(
    [
      agent({ state: 'working' }),
      agent({ orcaSessionId: 'bbbbbbbb-1111-2222-3333-444444444444', lastAssistantMessage: '   ' }),
      agent({ orcaSessionId: 'cccccccc-1111-2222-3333-444444444444' })
    ],
    'cccccccc-1111-2222-3333-444444444444',
    settings
  )
  assert.equal(listed.size, 0)
})

test('blocked agents are cards that ask for a person', () => {
  const listed = candidates([agent({ state: 'blocked' })], null, settings)
  const result = reconcile(emptyQueue(), listed, { ignoreExisting: false, firstRun: false, now: 1 })
  assert.equal(result.state.items[0].signal, 'needs-person')
})

test('hidden workspaces are dropped, by substring', () => {
  assert.equal(isHidden('归档项目', ['归档']), true)
  assert.equal(isHidden('main', ['归档']), false)
  const listed = candidates([agent({ workspace: '归档项目' })], null, { hiddenWorkspaces: ['归档'], previewChars: 700 })
  assert.equal(listed.size, 0)
})

test('archive and restore round-trip a card', () => {
  const listed = candidates([agent({})], null, settings)
  const first = reconcile(emptyQueue(), listed, { ignoreExisting: false, firstRun: false, now: 1 })
  const removed = removeCard(first.state, agent({}).orcaSessionId, true)
  const restored = restoreCard(removed, agent({}).orcaSessionId)
  assert.equal(restored.items.length, 1)
  assert.equal(restored.archived.length, 0)
})

test('preview cuts on a boundary and says it truncated', () => {
  const long = 'a'.repeat(100) + ' ' + 'b'.repeat(100)
  const short = preview(long, 120)
  assert.equal(short.truncated, true)
  assert.ok(short.text.endsWith('…'))

  const whole = preview(long, 4000)
  assert.equal(whole.truncated, false)
  assert.equal(whole.text, long)
})

test('a notification keeps the ending of the reply, cut on a boundary', () => {
  const short = '改完了。'
  assert.equal(notificationText(short, 900), short)

  const long = `${'开场'.repeat(400)}\n\n## 结论\n\n三条路径都验过，可以合并。`
  const cut = notificationText(long, 120)
  assert.ok(cut.startsWith('…'))
  assert.ok(cut.endsWith('可以合并。'), 'the final sentence survives')
  assert.ok(cut.startsWith('…## 结论') || cut.includes('## 结论'), 'and it starts at a paragraph')
  assert.ok(cut.length <= 121)
})

test('a notification with no boundary still ends at the reply', () => {
  const cut = notificationText(`${'甲'.repeat(500)}乙`, 60)
  assert.equal(cut.slice(-1), '乙')
  assert.equal(cut.length, 61)
})

test('worktree ids give up their path half', () => {
  assert.equal(worktreePath({ worktreeId: '53b693c4::/repo' }), '/repo')
  assert.equal(worktreePath({ worktreeId: '/repo' }), '/repo')
  assert.equal(worktreePath({ worktreeId: '53b693c4::main' }), null)
  assert.equal(worktreePath({}), null)
})

test('folder workspaces name themselves; worktrees normalise their path', () => {
  // Real ids from a desktop host: a folder workspace, and a repo worktree.
  assert.equal(
    workspaceIdOf({ worktreeId: 'folder:370315df-6196-43f8-9849-f6a7761ea13d' }),
    'folder:370315df-6196-43f8-9849-f6a7761ea13d'
  )
  assert.equal(workspaceIdOf({ worktreeId: 'bf333448-6b12-4350-b8a1-7300dfcf2759::/Users/zjarlin' }),
    'bf333448-6b12-4350-b8a1-7300dfcf2759::/Users/zjarlin')
  assert.equal(workspaceIdOf({ worktreeId: 'bf333448::/repo/' }), 'bf333448::/repo', 'trailing slash trimmed')
  assert.equal(workspaceIdOf({ worktreeId: 'bf333448::C:\\repo\\' }), 'bf333448::C:\\repo', 'windows path kept')
  assert.equal(workspaceIdOf({ worktreeId: 'main' }), null, 'a bare name needs a lookup')
  assert.equal(workspaceIdOf({ worktreeId: 'bf333448::main' }), null, 'a branch is not a path')
  assert.equal(workspaceIdOf({}), null)
})

test('session ids normalise to one bare form', () => {
  assert.equal(bareId('orca_session_id:AAA-1'), 'aaa-1')
  assert.equal(bareId('chat:aaa-1'), 'aaa-1')
  assert.equal(bareId(' aaa-1 '), 'aaa-1')
  assert.equal(bareId(null), '')
})

test('a full reply replaces the teaser without touching the preview', () => {
  const listed = candidates([agent({})], null, settings)
  const first = reconcile(emptyQueue(), listed, { ignoreExisting: false, firstRun: false, now: 1 })
  const filled = withFullReply(first.state, agent({}).orcaSessionId, '  完整回复\n第二段  ')
  assert.equal(filled.items[0].replyFull, '完整回复\n第二段')
  assert.equal(filled.items[0].reply, '改好了，测试通过。', 'the preview stays what the list said')
  assert.equal(withFullReply(filled, agent({}).orcaSessionId, '   '), filled, 'blank text changes nothing')
})

test('a corrupt stored queue reads back as an empty one', () => {
  assert.deepEqual(normalizeQueue(null), emptyQueue())
  assert.deepEqual(normalizeQueue({ items: 'nope' }).items, [])
  const kept = normalizeQueue({ items: [{ sessionId: 'x', reply: 'hi' }], seen: { x: 'hi' } })
  assert.equal(kept.items.length, 1)
  assert.equal(kept.items[0].kind, 'unknown')
  assert.equal(kept.seen.x, 'hi')
})

test('a card that answers again drops the full text of the previous turn', () => {
  const first = reconcile(emptyQueue(), listed({ lastAssistantMessage: '第一轮' }), { ignoreExisting: false, firstRun: false, now: 1 })
  const withFull = withFullReply(first.state, SESSION, '第一轮的完整正文，比预览长')
  const again = reconcile(withFull, listed({ lastAssistantMessage: '第二轮' }), { ignoreExisting: false, firstRun: false, now: 2 })
  const card = again.state.items[0]
  assert.equal(card.reply, '第二轮')
  assert.equal(card.replyFull, null, 'the previous turn\'s body must not sit under the new preview')
})
