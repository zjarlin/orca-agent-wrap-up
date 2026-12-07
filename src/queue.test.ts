import { assert, test } from 'orca/testing'
import type { CliAgent } from './orcaCli'
import {
  candidates,
  emptyQueue,
  normalizeQueue,
  preview,
  reconcile,
  removeCard,
  restoreCard,
  isHidden
} from './queue'

const settings = { hiddenWorkspaces: [] as string[], previewChars: 700 }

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

test('a corrupt stored queue reads back as an empty one', () => {
  assert.deepEqual(normalizeQueue(null), emptyQueue())
  assert.deepEqual(normalizeQueue({ items: 'nope' }).items, [])
  const kept = normalizeQueue({ items: [{ sessionId: 'x', reply: 'hi' }], seen: { x: 'hi' } })
  assert.equal(kept.items.length, 1)
  assert.equal(kept.items[0].kind, 'unknown')
  assert.equal(kept.seen.x, 'hi')
})
