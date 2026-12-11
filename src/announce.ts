// Whether a finished turn should pop the sheet and the desktop notification.
// Pure: the worker supplies what the host and the OS actually reported, and this decides.
// Unknown is never treated as "already looking at it".

/** Orca session ids arrive bare or as `orca_session_id:` / `chat:`. The queue and the host use the bare uuid. */
export function bareChatId(raw: string | null | undefined): string {
  return (raw ?? '').replace(/^orca_session_id:/i, '').replace(/^chat:/i, '').trim().toLowerCase()
}

export type ForegroundChat = {
  /** The chat Orca is showing in the focused workspace, or null when that could not be read. */
  chatId: string | null
  /** True only when the OS says Orca is the frontmost app. Null when that check failed. */
  orcaFrontmost: boolean | null
}

export type TabRow = {
  worktree: string
  activeTabId: string | null
  activeTabType: string | null
}

/**
 * Announce unless we *know* the person is already looking at this chat in the foreground.
 * Orca in the background still announces, even if that chat is the selected tab behind another app.
 * A missing chat id or a failed frontmost check announces: guessing "don't notify" would hide a turn.
 */
export function shouldAnnounceTurn(endedChatId: string, foreground: ForegroundChat): boolean {
  if (foreground.orcaFrontmost !== true) return true
  const showing = bareChatId(foreground.chatId)
  const ended = bareChatId(endedChatId)
  if (!showing || !ended) return true
  return showing !== ended
}

/**
 * The chat a "查看会话" click must open. Always the turn that just ended, never whichever chat
 * happens to be on screen, and never a Codex thread id (the plugin does not have one).
 */
export function jumpTarget(endedChatId: string): string {
  return bareChatId(endedChatId)
}

/** `session.tabs.listAll` names a chat tab `agent-session:<orca session id>`. Anything else is not a chat. */
export function chatIdFromActiveTab(activeTabId: string | null, activeTabType: string | null): string | null {
  if (activeTabType !== 'agent-session' || !activeTabId) return null
  const prefix = 'agent-session:'
  if (!activeTabId.toLowerCase().startsWith(prefix)) return null
  const id = bareChatId(activeTabId.slice(prefix.length))
  return id || null
}

/**
 * The foreground chat is the active agent-session tab of the workspace `workspace.readContext`
 * names, and only when the OS says Orca is in front. Any hole in that evidence is "unknown".
 */
export function foregroundFrom(input: {
  workspaceId: string | null
  orcaFrontmost: boolean | null
  tabs: readonly TabRow[] | null
}): ForegroundChat {
  if (input.orcaFrontmost === null || input.tabs === null || !input.workspaceId) {
    return { chatId: null, orcaFrontmost: input.orcaFrontmost }
  }
  const row = input.tabs.find((tab) => tab.worktree === input.workspaceId)
  if (!row) return { chatId: null, orcaFrontmost: input.orcaFrontmost }
  return {
    chatId: chatIdFromActiveTab(row.activeTabId, row.activeTabType),
    orcaFrontmost: input.orcaFrontmost
  }
}
