// Opens one Orca chat by its orca session id and raises the Orca window.
// Run under the app's Electron-as-Node so it can use the same RuntimeClient the CLI uses.
//
//   ELECTRON_RUN_AS_NODE=1 Orca.app/Contents/MacOS/Orca reveal-chat.mjs <sessionId> <Orca.app>
//
// Prints one JSON object. Does not claim success for a different session id.
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import path from 'node:path'

const mode = process.argv[2] ?? ''
const sessionId = mode === '--tabs' ? '' : mode.trim().toLowerCase()
const app = mode === '--tabs' ? (process.argv[3] ?? '') : (process.argv[3] ?? '')

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function frontmost() {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-e', 'tell application "System Events" to get bundle identifier of first process whose frontmost is true'],
      { timeout: 4000 },
      (error, stdout) => {
        if (error) resolve(null)
        else resolve(String(stdout).trim() || null)
      }
    )
  })
}

function raiseOrca() {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-e', 'tell application "Orca" to activate'], { timeout: 4000 }, () => resolve())
  })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

async function main() {
  if (mode === '--tabs') {
    if (!app) {
      emit({ tabs: null, error: '缺少应用路径' })
      return
    }
    const clientJs = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
    const require = createRequire(clientJs)
    const { RuntimeClient } = require(clientJs)
    const client = new RuntimeClient(undefined, 12000, null, null)
    const listed = (await client.call('session.tabs.listAll', null)).result
    const tabs = (listed?.snapshots ?? []).map((snap) => ({
      worktree: snap.worktree,
      activeTabId: snap.activeTabId ?? null,
      activeTabType: snap.activeTabType ?? null
    }))
    emit({ tabs })
    return
  }
  if (!UUID.test(sessionId) || !app) {
    emit({ ok: false, error: '打开会话缺少 Orca 会话 id 或应用路径' })
    return
  }
  const clientJs = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  const require = createRequire(clientJs)
  const { RuntimeClient } = require(clientJs)
  const client = new RuntimeClient(undefined, 15000, null, null)

  let revealed
  try {
    revealed = (await client.call('agentSession.reveal', { sessionId })).result
  } catch (error) {
    emit({ ok: false, sessionId, error: error instanceof Error ? error.message : String(error) })
    return
  }
  const opened = typeof revealed?.sessionId === 'string' ? revealed.sessionId.toLowerCase() : ''
  const workspaceId = typeof revealed?.workspaceId === 'string' ? revealed.workspaceId : null
  if (revealed?.ok !== true || opened !== sessionId || !workspaceId) {
    emit({
      ok: false,
      sessionId: opened || null,
      workspaceId,
      error: opened && opened !== sessionId ? '宿主打开了另一个会话' : '宿主没有打开这个会话'
    })
    return
  }

  const tabId = `agent-session:${sessionId}`
  try {
    await client.call('session.tabs.activate', { worktree: workspaceId, tabId, navigation: 'host' })
  } catch (error) {
    emit({
      ok: false,
      sessionId: opened,
      workspaceId,
      error: `选中会话标签失败：${error instanceof Error ? error.message : String(error)}`
    })
    return
  }

  // Git worktrees show in the window through worktree.activate (what host workspace.open calls).
  // Folder workspaces are not activatable from this client; the worker calls workspace.open for those.
  if (workspaceId.includes('::')) {
    try {
      await client.call('worktree.activate', { worktree: `id:${workspaceId}`, navigation: 'host' })
    } catch (error) {
      emit({
        ok: false,
        sessionId: opened,
        workspaceId,
        error: `切换到会话所在工作区失败：${error instanceof Error ? error.message : String(error)}`
      })
      return
    }
  }

  await raiseOrca()
  let active = false
  try {
    const listed = (await client.call('session.tabs.listAll', null)).result
    const row = (listed?.snapshots ?? []).find((snap) => snap.worktree === workspaceId)
    active = row?.activeTabType === 'agent-session' && String(row.activeTabId ?? '').toLowerCase() === tabId
  } catch (error) {
    emit({
      ok: false,
      sessionId: opened,
      workspaceId,
      active: false,
      frontmost: null,
      error: `无法确认当前聊天：${error instanceof Error ? error.message : String(error)}`
    })
    return
  }
  const front = await frontmost()
  emit({
    ok: true,
    sessionId: opened,
    workspaceId,
    active,
    frontmost: front === null ? null : front === 'com.stablyai.orca',
    error: null
  })
}

main().catch((error) => {
  emit({ ok: false, error: error instanceof Error ? error.message : String(error) })
  process.exitCode = 1
})
