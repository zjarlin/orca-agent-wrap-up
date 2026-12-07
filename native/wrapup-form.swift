// The native answer sheet a finished turn pops up. Orca's host API has no dialog, so this is an
// AppKit window owned by the plugin worker: it reads the whole last reply from a file, and writes
// one JSON line to stdout with what the person decided.
//
//   wrapup-form <sessionId> <title> <hint> <replyFilePath> <allowContinue 1|0>
//
// Kept as a source file because it is compiled on first use into the plugin's cache directory.
import AppKit
import Foundation

func trace(_ text: String) {
  FileHandle.standardError.write(Data((text + "\n").utf8))
}

func jsonString(_ text: String) -> String {
  var out = ""
  for scalar in text.unicodeScalars {
    switch scalar {
    case "\"": out += "\\\""
    case "\\": out += "\\\\"
    case "\n": out += "\\n"
    case "\r": out += "\\r"
    case "\t": out += "\\t"
    default:
      if scalar.value < 0x20 {
        out += String(format: "\\u%04x", scalar.value)
      } else {
        out.unicodeScalars.append(scalar)
      }
    }
  }
  return out
}

/// Put the sheet somewhere the pointer is not. A window that appears under the cursor turns the
/// person's next click into a decision they did not make — the press lands on 归档 or 续发.
func placeAwayFromPointer(_ panel: NSWindow) {
  guard let screen = NSScreen.main else {
    panel.center()
    return
  }
  let visible = screen.visibleFrame
  let size = panel.frame.size
  let margin: CGFloat = 24
  let pointer = NSEvent.mouseLocation
  // Preferred order: centred, then the four corners, each inset from the edges.
  let candidates: [NSPoint] = [
    NSPoint(x: visible.midX - size.width / 2, y: visible.midY - size.height / 2),
    NSPoint(x: visible.maxX - size.width - margin, y: visible.maxY - size.height - margin),
    NSPoint(x: visible.minX + margin, y: visible.maxY - size.height - margin),
    NSPoint(x: visible.maxX - size.width - margin, y: visible.minY + margin),
    NSPoint(x: visible.minX + margin, y: visible.minY + margin)
  ]
  // A little slack around the pointer: the person may be about to click where they were aiming.
  let slack: CGFloat = 90
  for origin in candidates {
    let frame = NSRect(origin: origin, size: size)
    let guarded = frame.insetBy(dx: -slack, dy: -slack)
    if !guarded.contains(pointer) {
      panel.setFrameOrigin(origin)
      return
    }
  }
  panel.center()
}

final class FormController: NSObject, NSWindowDelegate {
  let window: NSPanel
  let field: NSTextField
  let sessionId: String
  /// Terminal-backed sessions have no chat to send a follow-up to.
  let allowContinue: Bool
  /// Clicks that were already in flight when the sheet appeared must not answer for the person.
  let shownAt: TimeInterval
  var finished = false

  init(sessionId: String, title: String, hint: String, reply: String, allowContinue: Bool) {
    self.sessionId = sessionId
    self.allowContinue = allowContinue
    self.shownAt = ProcessInfo.processInfo.systemUptime

    let panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 720, height: 560),
      styleMask: [.titled, .closable, .resizable],
      backing: .buffered,
      defer: false
    )
    panel.title = title
    panel.level = .floating
    panel.isReleasedWhenClosed = false
    placeAwayFromPointer(panel)
    self.window = panel

    let content = NSView(frame: NSRect(x: 0, y: 0, width: 720, height: 560))
    content.autoresizingMask = [.width, .height]
    panel.contentView = content

    let head = NSTextField(labelWithString: hint)
    head.font = .systemFont(ofSize: 12)
    head.textColor = .secondaryLabelColor
    head.lineBreakMode = .byTruncatingTail
    head.frame = NSRect(x: 20, y: 520, width: 680, height: 18)
    head.autoresizingMask = [.width, .minYMargin]
    content.addSubview(head)

    let scroll = NSScrollView(frame: NSRect(x: 20, y: 196, width: 680, height: 312))
    scroll.autoresizingMask = [.width, .height]
    scroll.hasVerticalScroller = true
    scroll.borderType = .bezelBorder
    let text = NSTextView(frame: scroll.bounds)
    text.string = reply
    text.isEditable = false
    text.isSelectable = true
    text.drawsBackground = true
    text.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
    text.textContainerInset = NSSize(width: 8, height: 8)
    scroll.documentView = text
    content.addSubview(scroll)

    let label = NSTextField(labelWithString: "续发内容")
    label.font = .systemFont(ofSize: 11, weight: .medium)
    label.frame = NSRect(x: 20, y: 168, width: 200, height: 18)
    label.autoresizingMask = [.maxXMargin, .minYMargin]
    content.addSubview(label)

    let input = NSTextField(frame: NSRect(x: 20, y: 124, width: 680, height: 34))
    input.placeholderString = "写一句让它接着做…（⌘↩ 发出去）"
    input.isEnabled = allowContinue
    input.autoresizingMask = [.width, .minYMargin]
    self.field = input
    content.addSubview(input)

    let hintRow = NSTextField(labelWithString: allowContinue ? "Esc 关闭窗口，卡片留在列表里" : "这是终端会话，只能归档")
    hintRow.font = .systemFont(ofSize: 11)
    hintRow.textColor = .tertiaryLabelColor
    hintRow.frame = NSRect(x: 20, y: 92, width: 380, height: 18)
    hintRow.autoresizingMask = [.maxXMargin, .minYMargin]
    content.addSubview(hintRow)

    let archive = NSButton(title: "归档", target: nil, action: nil)
    archive.frame = NSRect(x: 470, y: 86, width: 106, height: 32)
    archive.bezelStyle = .rounded
    archive.autoresizingMask = [.minXMargin, .minYMargin]
    content.addSubview(archive)

    let send = NSButton(title: "续发", target: nil, action: nil)
    send.frame = NSRect(x: 594, y: 86, width: 106, height: 32)
    send.bezelStyle = .rounded
    send.keyEquivalent = "\r"
    send.keyEquivalentModifierMask = [.command]
    send.isEnabled = allowContinue
    send.autoresizingMask = [.minXMargin, .minYMargin]
    content.addSubview(send)

    super.init()

    panel.delegate = self
    archive.target = self
    archive.action = #selector(archivePressed)
    send.target = self
    send.action = #selector(sendPressed)
    window.makeFirstResponder(input)
  }

  /// A click that started before the sheet was on screen belongs to whatever the person was
  /// doing in Orca; ignore it instead of reading it as "archive".
  func stale() -> Bool {
    guard let event = NSApp.currentEvent else { return false }
    return event.timestamp < shownAt + 0.35
  }

  @objc func archivePressed() {
    if stale() {
      trace("TRACE ignored a click that predates the sheet")
      return
    }
    finish(decision: "archive", text: "")
  }

  @objc func sendPressed() {
    if stale() {
      trace("TRACE ignored a click that predates the sheet")
      return
    }
    if !allowContinue {
      NSSound.beep()
      return
    }
    let body = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    if body.isEmpty {
      NSSound.beep()
      window.makeFirstResponder(field)
      return
    }
    finish(decision: "continue", text: body)
  }

  func windowWillClose(_ notification: Notification) {
    finish(decision: "dismissed", text: "")
  }

  func finish(decision: String, text: String) {
    if finished { return }
    finished = true
    let line = "{\"sessionId\":\"\(jsonString(sessionId))\",\"decision\":\"\(decision)\",\"text\":\"\(jsonString(text))\"}"
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
    exit(0)
  }
}

let arguments = CommandLine.arguments
let sessionId = arguments.count > 1 ? arguments[1] : ""
let title = arguments.count > 2 ? arguments[2] : "会话收尾"
let hint = arguments.count > 3 ? arguments[3] : "一个对话刚结束"
let replyPath = arguments.count > 4 ? arguments[4] : ""
let reply = (try? String(contentsOfFile: replyPath, encoding: .utf8)) ?? "（读不到这条回复）"
let allowContinue = (arguments.count > 5 ? arguments[5] : "1") != "0"

trace("TRACE start pid=\(ProcessInfo.processInfo.processIdentifier)")
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = FormController(sessionId: sessionId, title: title, hint: hint, reply: reply, allowContinue: allowContinue)
// A click already in flight when the sheet appears is two events: the down went to whatever was
// under the pointer, and the up lands here. Ignore mouse input for a moment so that pair cannot
// press a button the person never aimed at.
controller.window.ignoresMouseEvents = true
controller.window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
  controller.window.ignoresMouseEvents = false
}
app.run()
