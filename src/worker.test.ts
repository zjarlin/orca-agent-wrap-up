import { assert, mockHost, mountWorker, test, beforeEach } from 'orca/testing'
import type { CliAdapter, CliAgent, CliEntry } from './orcaCli'
import * as worker from './worker'

const SESSION = 'aaaaaaaa-1111-2222-3333-444444444444'

beforeEach(() => {
  worker.__setAdapter(null)
  worker.__setForm(null)
  worker.__setForeground(null)
  worker.__setOpener(null)
})

/**
 * A stand-in for Orca's CLI. `agent read` answers with the same last assistant text `agent list`
 * showed, which is what the real one does — only untruncated.
 */
function fakeCli(agents: CliAgent[], detail?: string) {
  const calls: { send?: { sessionId: string; text: string } } = {}
  const adapter: CliAdapter = {
    available: true,
    async listAgents() {
      return agents
    },
    async readEntries(sessionId: string, _limit: number): Promise<CliEntry[]> {
      const agent = agents.find((entry) => entry.orcaSessionId === sessionId)
      const text = detail ?? agent?.lastAssistantMessage ?? '完整回复'
      return [{ kind: 'message', role: 'assistant', text }]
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

test('a long reply is read in full, and the notification carries its ending', async () => {
  const opening = 'A'.repeat(200) // what `agent list` keeps
  const full = `${opening}\n\n## 结论\n\n三条路径都验过，测试全绿，可以合并。`
  const cli = fakeCli([done({ lastAssistantMessage: opening })], full)
  worker.__setAdapter(cli.adapter)
  const mock = host()
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  const snapshot = await orca.request('wrapup.list', { refresh: true })

  assert.equal(snapshot.items.length, 1)
  assert.equal(snapshot.items[0].replyFull, full, 'the card keeps the whole reply')
  assert.equal(snapshot.items[0].replyTruncated, false, 'and no longer asks for 载入全文')
  assert.equal(
    (await orca.request('wrapup.list', {})).items[0].replyFull,
    full,
    'and it is persisted, so a reopened panel still has it'
  )

  const params = mock.callsOf('notifications.show')[0] as { title: string; body: string }
  assert.ok(params.body.includes('可以合并'), 'the notification ends where the reply ends')
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('the notification reads the ending, not the opening, of a long reply', async () => {
  const opening = `开头标记${'甲'.repeat(1_200)}`
  const ending = `${'乙'.repeat(1_200)}收尾标记`
  const full = `${opening}${ending}`
  const cli = fakeCli([done({ lastAssistantMessage: full.slice(0, 200) })], full)
  worker.__setAdapter(cli.adapter)
  const mock = host()
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })
  const body = (mock.callsOf('notifications.show')[0] as { body: string }).body
  assert.ok(!body.includes('开头标记'), 'the opening is not what the person is told about')
  assert.ok(body.includes('收尾标记'), 'the last line of the reply is')
  assert.ok(body.length <= 901, 'and the notification stays within its budget')
  assert.ok(body.startsWith('…'), 'a cut body says it was cut')
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('a card learns its workspace and can be revealed', async () => {
  const cli = fakeCli([done({ worktreeId: '53b693c4-9f6d-484a-9307-8d56def5d9fb::/repo/' })])
  worker.__setAdapter(cli.adapter)
  const mock = mockHost({
    capabilities: ['storage:own', 'agent:read', 'notifications:show', 'settings:own', 'workspace:read', 'workspace:write'],
    results: {
      'workspace.readContext': null,
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'folder',
            name: 'main',
            project: null,
            projectId: null,
            path: '/repo',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': { agents: [] },
      'workspace.open': { opened: true },
      'terminal.focus': { focused: true }
    }
  })
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  const snapshot = await orca.request('wrapup.list', { refresh: true })

  assert.equal(snapshot.items[0].repoPath, '/repo/', 'the path half of worktreeId is kept')
  assert.equal(
    snapshot.items[0].workspaceId,
    '53b693c4-9f6d-484a-9307-8d56def5d9fb::/repo',
    'a worktree id is already a workspace id, with the trailing slash trimmed'
  )

  const answer = await orca.request('wrapup.reveal', { sessionId: SESSION })
  assert.equal(answer.ok, true)
  const opened = mock.callsOf('workspace.open')
  assert.equal(opened.length, 1)
  assert.equal((opened[0] as { workspaceId: string }).workspaceId, '53b693c4-9f6d-484a-9307-8d56def5d9fb::/repo')
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('the status bar counts what waits on the person', async () => {
  const cli = fakeCli([done(), done({ orcaSessionId: 'bbbbbbbb-1111-2222-3333-444444444444', state: 'blocked' })])
  worker.__setAdapter(cli.adapter)
  const mock = mockHost({
    capabilities: ['storage:own', 'agent:read', 'notifications:show', 'settings:own', 'workspace:read', 'workspace:write'],
    results: { 'workspace.readContext': null, 'statusBar.update': { ok: true } }
  })
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  const updates = mock.callsOf('statusBar.update') as { text: string; tone: string; tooltip?: string }[]
  const last = updates[updates.length - 1]
  assert.equal(last.text, '收尾 2')
  assert.equal(last.tone, 'warning', 'a blocked session is urgent, not just new')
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

test('the native sheet is on by default and the setting persists', async () => {
  const cli = fakeCli([])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  assert.equal((await orca.request('wrapup.list', {})).settings.popup, true, 'on by default: a finished turn pops the sheet')
  const saved = await orca.request('wrapup.saveSettings', { popup: false })
  assert.equal(saved.popup, false)
  assert.equal((await orca.request('wrapup.list', {})).settings.popup, false)
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('popping a card that is gone says so instead of opening a stray window', async () => {
  const cli = fakeCli([])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  const answer = await orca.request('wrapup.popup', { sessionId: SESSION })
  assert.equal(answer.ok, false)
  assert.equal(answer.message, '这张卡片已经不在了')
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('asking for a window answers at once and leaves the card queued', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  const answer = await orca.request('wrapup.popup', { sessionId: SESSION })
  assert.equal(answer.ok, true, 'the request returns instead of blocking on a person')
  assert.equal(answer.message, '收尾窗口已弹出，答完即走')
  assert.equal((await orca.request('wrapup.list', {})).items.length, 1, 'the card stays until the person decides')
  await orca.deactivate()
  worker.__setAdapter(null)
})

test('answering 续发 in the sheet sends the text through `agent send`', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  let asked: { sessionId: string; allowContinue: boolean } | null = null
  worker.__setForm(async (input) => {
    asked = { sessionId: input.sessionId, allowContinue: input.allowContinue }
    return { decision: 'continue', text: '把 252 的 sshd 再核一遍' }
  })
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  assert.equal((await orca.request('wrapup.popup', { sessionId: SESSION })).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(asked, { sessionId: SESSION, allowContinue: true }, 'a chat session is offered 续发')
  assert.deepEqual(cli.calls.send, { sessionId: SESSION, text: '把 252 的 sshd 再核一遍' })
  assert.equal((await orca.request('wrapup.list', {})).items.length, 0, 'the card leaves once it is answered')
  await orca.deactivate()
  worker.__setAdapter(null)
  worker.__setForm(null)
})

test('answering 归档 in the sheet archives without sending anything', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  worker.__setForm(async () => ({ decision: 'archive', text: '' }))
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })

  await orca.request('wrapup.popup', { sessionId: SESSION })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(cli.calls.send, undefined, 'archive must never send')
  const after = await orca.request('wrapup.list', {})
  assert.equal(after.items.length, 0)
  assert.equal(after.archived.length, 1)
  await orca.deactivate()
  worker.__setAdapter(null)
  worker.__setForm(null)
})

test('a terminal session is not offered a follow-up in the sheet', async () => {
  const cli = fakeCli([done({ kind: 'terminal' })])
  worker.__setAdapter(cli.adapter)
  let asked: { allowContinue: boolean } | null = null
  worker.__setForm(async (input) => {
    asked = { allowContinue: input.allowContinue }
    return { decision: 'dismissed', text: '' }
  })
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })
  await orca.request('wrapup.popup', { sessionId: SESSION })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(asked, { allowContinue: false })
  assert.equal((await orca.request('wrapup.list', {})).items.length, 1, 'dismissing keeps the card')
  await orca.deactivate()
  worker.__setAdapter(null)
  worker.__setForm(null)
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

test('with the default settings, a turn that ends after the first read still pops a card', async () => {
  // The first read memorises what was already finished; that must not leave the worker in
  // "first run" forever, or every later turn would be memorised too and nothing would ever show.
  const before = done({ orcaSessionId: 'bbbbbbbb-1111-2222-3333-444444444444', lastAssistantMessage: '旧的一轮' })
  const cli = fakeCli([before])
  worker.__setAdapter(cli.adapter)
  const orca = await mountWorker(worker, { host: host() })
  await orca.request('wrapup.list', { refresh: true })
  let snapshot = await orca.request('wrapup.list', {})
  assert.equal(snapshot.items.length, 0, 'the turn that was already done stays quiet')

  // A turn ends while the worker keeps running.
  cli.adapter.listAgents = async () => [{ ...before, orcaSessionId: SESSION, lastAssistantMessage: '新的一轮' }]
  await orca.request('wrapup.list', { refresh: true })
  snapshot = await orca.request('wrapup.list', {})
  assert.equal(snapshot.items.length, 1, 'the new turn gets a card')
  assert.equal(snapshot.items[0].sessionId, SESSION)
})

test('the same foreground chat is not notified', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  worker.__setForeground({ chatId: SESSION, orcaFrontmost: true })
  const mock = host()
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  const snapshot = await orca.request('wrapup.list', { refresh: true })
  assert.equal(snapshot.items.length, 1, 'the card is still queued')
  assert.equal(mock.callsOf('notifications.show').length, 0, 'no desktop notification, so no sound')
  await orca.deactivate()
  worker.__setAdapter(null)
  worker.__setForeground(null)
})

test('a different foreground chat is notified, and 查看会话 opens the one that ended', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  worker.__setForeground({ chatId: 'bbbbbbbb-1111-2222-3333-444444444444', orcaFrontmost: true })
  const mock = host()
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })
  assert.equal(mock.callsOf('notifications.show').length, 1)

  const opened: string[] = []
  worker.__setOpener(async (sessionId) => {
    opened.push(sessionId)
    return { ok: true, sessionId, workspaceId: 'folder:1', message: '已打开刚结束的会话' }
  })
  const answer = await orca.request('wrapup.reveal', { sessionId: SESSION })
  assert.equal(answer.ok, true)
  assert.deepEqual(opened, [SESSION], 'the jump target is the ended chat, not the one on screen')
  await orca.deactivate()
  worker.__setAdapter(null)
  worker.__setForeground(null)
  worker.__setOpener(null)
})

test('an unknown foreground chat is notified', async () => {
  const cli = fakeCli([done()])
  worker.__setAdapter(cli.adapter)
  worker.__setForeground({ chatId: null, orcaFrontmost: null })
  const mock = host()
  const orca = await mountWorker(worker, { host: mock })
  await orca.request('wrapup.saveSettings', { ignoreExisting: false })
  await orca.request('wrapup.list', { refresh: true })
  assert.equal(mock.callsOf('notifications.show').length, 1, 'missing foreground must not be treated as already seen')
  await orca.deactivate()
  worker.__setAdapter(null)
  worker.__setForeground(null)
})
