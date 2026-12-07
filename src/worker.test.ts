import { assert, mockHost, mountWorker, test, beforeEach } from 'orca/testing'
import type { CliAdapter, CliAgent, CliEntry } from './orcaCli'
import * as worker from './worker'

const SESSION = 'aaaaaaaa-1111-2222-3333-444444444444'

beforeEach(() => {
  worker.__setAdapter(null)
})

function fakeCli(agents: CliAgent[], detail = '完整回复') {
  const calls: { send?: { sessionId: string; text: string } } = {}
  const adapter: CliAdapter = {
    available: true,
    async listAgents() {
      return agents
    },
    async readEntries(_sessionId: string, _limit: number): Promise<CliEntry[]> {
      return [{ kind: 'message', role: 'assistant', text: detail }]
    },
    async send(sessionId: string, text: string) {
      calls.send = { sessionId, text }
      return { ok: true, result: {} }
    }
  }
  return { adapter, calls }
}

function done(over: Partial<CliAgent> = {}): CliAgent {
  return {
    orcaSessionId: SESSION,
    kind: 'chat',
    agent: 'codex',
    state: 'done',
    title: '修一个 bug',
    workspace: 'main',
    lastAssistantMessage: '改好了，测试通过。',
    updatedAt: 1_000,
    ...over
  }
}

const host = () =>
  mockHost({
    capabilities: ['storage:own', 'agent:read', 'notifications:show', 'settings:own'],
    results: { 'workspace.readContext': null }
  })

test('a finished turn becomes a card, and refresh keeps the same reply out', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  const snapshot = await orca.request('wrapup.list', { refresh: true })
  assert.equal(snapshot.items.length, 1)
  assert.equal(snapshot.items[0].reply, '改好了，测试通过。')
  assert.equal(snapshot.items[0].signal, 'done')

  const again = await orca.request('wrapup.list', { refresh: true })
  assert.equal(again.items.length, 1)
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('the reply goes through `agent send` and the card leaves the queue', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  const answer = await orca.request('wrapup.reply', { sessionId: SESSION, text: '再跑一次测试' })
  assert.equal(answer.ok, true)
  assert.deepEqual(cli.calls.send, { sessionId: SESSION, text: '再跑一次测试' })
  assert.equal((await orca.request('wrapup.list', {})).items.length, 0)
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('a send failure keeps the card, so the person can retry', async () => {
  const cli = fakeCli([done()])
  cli.adapter.send = async () => ({ ok: false, result: null, error: '会话已关闭' })
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  const answer = await orca.request('wrapup.reply', { sessionId: SESSION, text: 'hi' })
  assert.equal(answer.ok, false)
  assert.equal(answer.message, '会话已关闭')
  assert.equal((await orca.request('wrapup.list', {})).items.length, 1)
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('archive and restore move a card between the lists', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  await orca.request('wrapup.archive', { sessionId: SESSION })
  const archived = await orca.request('wrapup.list', {})
  assert.equal(archived.items.length, 0)
  assert.equal(archived.archived.length, 1)

  await orca.request('wrapup.restore', { sessionId: SESSION })
  assert.equal((await orca.request('wrapup.list', {})).items.length, 1)
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('a notification carries the tail of the reply', async () => {
  const cli = fakeCli([done({ lastAssistantMessage: '收尾：三条路径都验过了。' })])
  worker.__setAdapter(cli.adapter)
  const mock = host()
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  const sent = mock.callsOf('notifications.show')
  assert.equal(sent.length, 1)
  const params = sent[0] as { title: string; body: string }
  assert.ok(params.title.includes('修一个 bug'))
  assert.ok(params.body.includes('三条路径都验过了'))
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('status changes drop the card when the session goes back to work', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host(), events: ['agent.status.changed'] })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })
  assert.equal((await orca.request('wrapup.list', {})).items.length, 1)

  await orca.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: 'pane',
    state: 'working',
    receivedAt: Date.now(),
    sessionId: SESSION
  })
  assert.equal((await orca.request('wrapup.list', {})).items.length, 0)
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('replyDetail reads the whole last reply, not the preview', async () => {
  const cli = fakeCli([done()], '整段完整回复，后面还有很多字。')
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  const detail = await orca.request('wrapup.replyDetail', { sessionId: SESSION })
  assert.equal(detail.error, null)
  assert.equal(detail.text, '整段完整回复，后面还有很多字。')
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('settings persist and are trimmed to their bounds', async () => {
  const cli = fakeCli([])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  const saved = await orca.request('wrapup.saveSettings', {
    notify: false,
    previewChars: 9_999,
    hiddenWorkspaces: '草稿, 临时，归档'
  })
  assert.equal(saved.notify, false)
  assert.equal(saved.previewChars, 4000)
  assert.deepEqual(saved.hiddenWorkspaces, ['草稿', '临时', '归档'])
  await orca.deactivate()
  worker.__setAdapter(null)
})
