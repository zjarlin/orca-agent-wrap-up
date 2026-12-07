// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
import { defineCheck } from 'orca/testing'
import type { WrapUpSnapshot } from './protocol'

function snapshot(over: Partial<WrapUpSnapshot> = {}): WrapUpSnapshot {
  return {
    items: [],
    archived: [],
    settings: { notify: true, previewChars: 700, hiddenWorkspaces: [], ignoreExisting: true },
    error: null,
    refreshedAt: Date.UTC(2026, 11, 7, 4, 0, 0),
    ...over
  }
}

const card = {
  sessionId: 'aaaaaaaa-1111-2222-3333-444444444444',
  agent: 'codex',
  title: '修一个 bug',
  workspace: 'main',
  workspaceId: null,
  terminalId: null,
  repoPath: null,
  signal: 'done' as const,
  outcome: null,
  reply: '改好了，三条路径都验过，测试全绿。',
  replyTruncated: false,
  replyFull: null,
  at: 1_000,
  kind: 'chat' as const,
  queuedDraft: null
}

export default defineCheck({
  empty: { requests: { 'wrapup.list': () => snapshot() } },
  waiting_on_person: {
    requests: {
      'wrapup.list': () =>
        snapshot({
          items: [
            { ...card, signal: 'needs-person' },
            { ...card, sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', title: '另一个会话', reply: '要你选一个方案。' }
          ]
        })
    }
  },
  read_error: {
    requests: { 'wrapup.list': () => snapshot({ error: '没有找到 orca CLI' }) }
  }
})
