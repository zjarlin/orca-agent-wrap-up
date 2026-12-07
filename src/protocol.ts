// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
/** One agent turn that ended and is waiting for the person's decision. */
export type WrapUpItem = {
  /** `orca_session_id:<uuid>`; what `orca agent read|send|show` take. */
  sessionId: string
  /** The agent kind (`codex`, `claude`, ...), when Orca knows it. */
  agent: string | null
  /** Chat tab title, or the terminal's title. */
  title: string
  /** Workspace display name, when the status event named one. */
  workspace: string | null
  /** The workspace id `workspace.list` gives it, for "open workspace". */
  workspaceId: string | null
  /** The terminal Orca runs this session in, so "去查看" can focus its pane. */
  terminalId: string | null
  /** The checked-out path from `agent list` (`<uuid>::<path>`), used to resolve `workspaceId`. */
  repoPath: string | null
  /** `agent list`'s `worktreeId` verbatim: `<repoId>::<path>` or `folder:<uuid>`. */
  worktreeId: string | null
  /** `done` = the agent finished a turn; `blocked`/`waiting` = it needs a person. */
  signal: 'done' | 'needs-person'
  /** Why the turn ended, for `done` when Orca reported it. */
  outcome: string | null
  /** The last assistant message, trimmed for the card. */
  reply: string
  /** True when `reply` was truncated and the panel should load the full text. */
  replyTruncated: boolean
  /**
   * The whole last assistant message, read with `orca agent read` the moment the turn ended.
   * `orca agent list` only keeps its first 200 characters, which is not enough to decide with.
   */
  replyFull: string | null
  /** When Orca saw the agent in this state (ms). */
  at: number
  /** Where the session is listed. */
  kind: 'chat' | 'terminal' | 'unknown'
  /** A follow-up the person queued earlier, so the card can show it. */
  queuedDraft: string | null
}

export type WrapUpSettings = {
  /** Show desktop notifications when a new card arrives. */
  notify: boolean
  /** Cut the reply preview at this many characters. */
  previewChars: number
  /** Workspaces to ignore, by display name. */
  hiddenWorkspaces: string[]
  /** Do not pop a card for sessions that were already done when the plugin started. */
  ignoreExisting: boolean
  /**
   * Pop the native answer sheet when a turn ends, so the decision arrives without opening the
   * panel. macOS only; the sheet is compiled from `native/wrapup-form.swift` on first use.
   */
  popup: boolean
}

export type WrapUpSnapshot = {
  /** Newest first. */
  items: WrapUpItem[]
  /** Cards the person already answered or archived, newest first. */
  archived: WrapUpItem[]
  settings: WrapUpSettings
  /** What went wrong the last time the worker read Orca, or null. */
  error: string | null
  /** When the list was last refreshed (ms). */
  refreshedAt: number
}

/** What the worker hands the panel after a decision. */
export type DecisionResult = {
  ok: boolean
  /** What to tell the person, in one line. */
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    /** The cards to show; `refresh` asks the worker to read Orca first. */
    'wrapup.list': { input: { refresh?: boolean }; output: WrapUpSnapshot }
    /** Sends `text` as a follow-up and takes the card off the queue. */
    'wrapup.reply': {
      input: { sessionId: string; text: string }
      output: DecisionResult
    }
    /** Removes the card from the queue without sending anything. */
    'wrapup.archive': { input: { sessionId: string }; output: DecisionResult }
    /** Puts an archived card back on the queue. */
    'wrapup.restore': { input: { sessionId: string }; output: DecisionResult }
    /** Saves one setting; `hiddenWorkspaces` takes a comma-separated string. */
    'wrapup.saveSettings': {
      input: {
        notify?: boolean
        previewChars?: number
        hiddenWorkspaces?: string
        ignoreExisting?: boolean
        popup?: boolean
      }
      output: WrapUpSettings
    }
    /** Opens the native answer sheet for one card now, as if its turn had just ended. */
    'wrapup.popup': { input: { sessionId: string }; output: DecisionResult }
    /** Reads the full last reply; the card only carries a preview. */
    'wrapup.replyDetail': { input: { sessionId: string }; output: { text: string; error: string | null } }
    /** Shows the session's workspace and focuses its terminal, the way clicking it does. */
    'wrapup.reveal': { input: { sessionId: string }; output: DecisionResult }
  }
  interface PluginPanelEvents {
    /** Posted after the queue or its settings change. */
    'wrapup.changed': WrapUpSnapshot
  }
}

export {}
