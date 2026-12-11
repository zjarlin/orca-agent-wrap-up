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

/// Full mouse/keyboard tracing is for diagnosing "did the sheet answer itself": it is noisy, so it
/// only runs while the marker file exists. The one-line note per decision below is always on.
let verboseTrace = FileManager.default.fileExists(atPath: "/tmp/wrapup-trace")

func describe(_ event: NSEvent?) -> String {
  guard let event else { return "no event" }
  let delta = String(format: "%.3f", event.timestamp - startUptime)
  // `eventSourceUnixProcessID` is 0 for a real mouse/keyboard and the poster's pid for a
  // synthesized event (`CGEventPost`), which is how "who answered the sheet" is answered.
  let source = event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) ?? -1
  let pointer = NSEvent.mouseLocation
  return "type=\(event.type.rawValue) ts+\(delta)s win=\(event.windowNumber) at=\(Int(event.locationInWindow.x)),\(Int(event.locationInWindow.y)) srcPid=\(source) pointer=\(Int(pointer.x)),\(Int(pointer.y))"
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

/// The origin a sheet always takes: the centre of the screen's visible area. Kept pure so
/// `--selftest` can check the arithmetic without a window.
///
/// Historical note: on 2026-12-07 the sheet was moved to a corner away from the pointer because a
/// centred sheet had covered the editor behind it and taken the release of a click aimed there.
/// On 2026-12-10 the person asked for the sheet to sit in the middle of the screen every time;
/// the mis-click protection now lives entirely in the 0.45 s mouse lock and in the press/release
/// pairing below, not in where the window is placed.
func centeredOrigin(size: NSSize, visibleFrame: NSRect) -> NSPoint {
  NSPoint(x: visibleFrame.midX - size.width / 2, y: visibleFrame.midY - size.height / 2)
}

/// Does a release answer this control? Only when the press began on the control itself, or the
/// key equivalent was used. A release whose press went to another app (a click that started
/// before the sheet appeared, or a sheet that popped up under a click in flight) arrives here as
/// a bare mouse-up with no press on the control, and must be ignored rather than read as a
/// decision. Observed 2026-12-07: a centred sheet took the release of a click aimed at the editor
/// behind it and archived the card.
func releaseAnswers(press: NSPoint?, control: NSRect, isKeyEquivalent: Bool) -> Bool {
  if isKeyEquivalent { return true }
  guard let press else { return false }
  return control.contains(press)
}

/// Put the sheet in the exact centre of the main screen. Without a screen (no window server),
/// fall back to AppKit's own centring.
func centerOnScreen(_ panel: NSWindow) {
  guard let screen = NSScreen.main else {
    panel.center()
    return
  }
  panel.setFrameOrigin(centeredOrigin(size: panel.frame.size, visibleFrame: screen.visibleFrame))
}

final class FormController: NSObject, NSWindowDelegate {
  let window: NSPanel
  let field: NSTextField
  let viewButton: NSButton
  let archiveButton: NSButton
  let sendButton: NSButton
  let sessionId: String
  /// Terminal-backed sessions have no chat to send a follow-up to.
  let allowContinue: Bool
  /// Clicks that were already in flight when the sheet appeared must not answer for the person.
  let shownAt: TimeInterval
  var finished = false
  /// Where the last press landed, in window coordinates. A release on a button only counts when
  /// the press itself was on that button: a click that began in another app arrives here as a
  /// bare mouse-up, and must not answer "archive" for the person (observed 2026-12-07: a sheet
  /// centred on screen ate a click aimed at the editor behind it, twice).
  var pressAt: NSPoint? = nil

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
    // Do not take focus from the editor behind it: the sheet asks for an answer, it does not
    // interrupt typing. It can still be clicked and typed into (it activates on click).
    panel.styleMask.insert(.nonactivatingPanel)
    // Inserting `.nonactivatingPanel` after init turns `hidesOnDeactivate` on (AppKit's default
    // for a newly nonactivating panel). This process is an accessory app and never becomes
    // active, so that would hide the sheet as soon as it is ordered in — observed 2026-12-10 as
    // a window with a number and `kCGWindowIsOnscreen = false`. Keeping it visible does not take
    // focus: `.nonactivatingPanel` still decides that.
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    centerOnScreen(panel)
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

    let hintRow = NSTextField(labelWithString: allowContinue ? "Esc 关闭窗口，卡片留在列表里" : "这是终端会话，可以查看或归档")
    hintRow.font = .systemFont(ofSize: 11)
    hintRow.textColor = .tertiaryLabelColor
    hintRow.frame = NSRect(x: 20, y: 92, width: 300, height: 18)
    hintRow.autoresizingMask = [.maxXMargin, .minYMargin]
    content.addSubview(hintRow)

    let view = NSButton(title: "查看会话", target: nil, action: nil)
    self.viewButton = view
    view.frame = NSRect(x: 328, y: 86, width: 118, height: 32)
    view.bezelStyle = .rounded
    view.autoresizingMask = [.minXMargin, .minYMargin]
    content.addSubview(view)

    let archive = NSButton(title: "归档", target: nil, action: nil)
    self.archiveButton = archive
    archive.frame = NSRect(x: 454, y: 86, width: 100, height: 32)
    archive.bezelStyle = .rounded
    archive.autoresizingMask = [.minXMargin, .minYMargin]
    content.addSubview(archive)

    let send = NSButton(title: "续发", target: nil, action: nil)
    self.sendButton = send
    send.frame = NSRect(x: 562, y: 86, width: 138, height: 32)
    send.bezelStyle = .rounded
    send.keyEquivalent = "\r"
    send.keyEquivalentModifierMask = [.command]
    send.isEnabled = allowContinue
    send.autoresizingMask = [.minXMargin, .minYMargin]
    content.addSubview(send)

    super.init()

    panel.delegate = self
    view.target = self
    view.action = #selector(viewPressed)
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

  /// Track every press so a release can be tied to one. The monitor runs for the life of the
  /// sheet and costs one comparison per click.
  func note(_ event: NSEvent) {
    switch event.type {
    case .leftMouseDown:
      pressAt = event.window === window ? event.locationInWindow : nil
    case .leftMouseUp:
      // Cleared after AppKit has delivered the release and run the button's action.
      DispatchQueue.main.async { self.pressAt = nil }
    default:
      break
    }
  }

  /// True only for a click the person began on this very control.
  func pressed(_ view: NSView) -> Bool {
    let key = NSApp.currentEvent.map { $0.type == .keyDown } ?? false
    return releaseAnswers(press: pressAt, control: view.convert(view.bounds, to: nil), isKeyEquivalent: key)
  }

  /// The click is the user gesture that can raise Orca. Do it here, before the process exits.
  func raiseOrca() {
    NSRunningApplication.runningApplications(withBundleIdentifier: "com.stablyai.orca")
      .first?
      .activate(options: [.activateAllWindows])
  }

  @objc func viewPressed() {
    trace("TRACE view pressed by \(describe(NSApp.currentEvent))")
    if stale() {
      trace("TRACE ignored a click that predates the sheet")
      return
    }
    if !pressed(viewButton) {
      trace("TRACE ignored a release whose press was not on 查看会话")
      return
    }
    raiseOrca()
    finish(decision: "view", text: "")
  }

  @objc func archivePressed() {
    trace("TRACE archive pressed by \(describe(NSApp.currentEvent))")
    if stale() {
      trace("TRACE ignored a click that predates the sheet")
      return
    }
    if !pressed(archiveButton) {
      trace("TRACE ignored a release whose press was not on 归档")
      return
    }
    finish(decision: "archive", text: "")
  }

  @objc func sendPressed() {
    trace("TRACE send pressed by \(describe(NSApp.currentEvent))")
    if stale() {
      trace("TRACE ignored a click that predates the sheet")
      return
    }
    if !pressed(sendButton) {
      trace("TRACE ignored a release whose press was not on 续发")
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
    trace("TRACE window closing")
    finish(decision: "dismissed", text: "")
  }

  func finish(decision: String, text: String) {
    if finished { return }
    finished = true
    trace("TRACE finish \(decision)")
    let line = "{\"sessionId\":\"\(jsonString(sessionId))\",\"decision\":\"\(decision)\",\"text\":\"\(jsonString(text))\"}"
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
    exit(0)
  }
}

// `--selftest` proves the press/release rule and the always-centred placement, with no window and
// no display. Run by `orca plugin test` through a compiled copy.
if CommandLine.arguments.dropFirst().first == "--selftest" {
  var failures: [String] = []
  func check(_ ok: Bool, _ what: String) {
    if !ok { failures.append(what) }
  }
  let button = NSRect(x: 454, y: 86, width: 100, height: 32)
  let view = NSRect(x: 328, y: 86, width: 118, height: 32)
  check(!releaseAnswers(press: nil, control: button, isKeyEquivalent: false),
        "a bare mouse-up from another app answered 归档")
  check(!releaseAnswers(press: NSPoint(x: 380, y: 100), control: button, isKeyEquivalent: false),
        "a press on 查看会话 answered 归档")
  check(releaseAnswers(press: NSPoint(x: 380, y: 100), control: view, isKeyEquivalent: false),
        "a real click on 查看会话 was ignored")
  check(!releaseAnswers(press: NSPoint(x: 40, y: 300), control: button, isKeyEquivalent: false),
        "a release answered 归档 although the press was elsewhere in the sheet")
  check(!releaseAnswers(press: NSPoint(x: 500, y: 300), control: button, isKeyEquivalent: false),
        "a release answered 归档 although the press was above the button")
  check(releaseAnswers(press: NSPoint(x: 520, y: 100), control: button, isKeyEquivalent: false),
        "a real click on 归档 was ignored")
  check(releaseAnswers(press: nil, control: button, isKeyEquivalent: true),
        "the ⌘↩ key equivalent was ignored")

  let size = NSSize(width: 720, height: 592)
  let visible = NSRect(x: 0, y: 91, width: 2056, height: 1199)
  // 2026-12-10: the sheet is always centred. 2056x1199 with a 720x592 sheet puts its origin here.
  let expected = NSPoint(x: 668, y: 394.5)
  let centred = centeredOrigin(size: size, visibleFrame: visible)
  check(abs(centred.x - expected.x) < 0.001 && abs(centred.y - expected.y) < 0.001,
        "the centred origin was \(centred), expected \(expected)")
  // The old corner/pointer avoidance must never come back. Call placement again with the pointer
  // parked on the exact centre of the screen: it still returns that same centred origin, and the
  // resulting rectangle covers the pointer. The pure function takes no pointer input at all, so
  // the sheet deliberately sits under the pointer rather than dodging it.
  let pointerAtCentre = NSPoint(x: visible.midX, y: visible.midY)
  let again = centeredOrigin(size: size, visibleFrame: visible)
  check(abs(again.x - centred.x) < 0.001 && abs(again.y - centred.y) < 0.001,
        "placement moved away from the centre when the pointer sat there: \(again) vs \(centred)")
  check(NSRect(origin: again, size: size).contains(pointerAtCentre),
        "the centred sheet did not cover the pointer at the screen centre; placement must stay centred")

  if failures.isEmpty {
    FileHandle.standardError.write(Data("SELFTEST ok\n".utf8))
    exit(0)
  }
  for line in failures { FileHandle.standardError.write(Data("SELFTEST fail: \(line)\n".utf8)) }
  exit(1)
}

// `--selftest-appkit onscreen` proves the sheet reaches the window server at all — the regression
// observed on 2026-12-08, where the panel got a window number but `kCGWindowIsOnscreen = false`
// for the whole hour it stayed open, so a finished turn never showed a window.
func sheetIsOnScreen() -> Bool {
  let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
  return list.contains { window in
    (window[kCGWindowOwnerPID as String] as? Int32) == getpid()
      && (window[kCGWindowIsOnscreen as String] as? Bool) == true
  }
}

/// Showing the sheet reliably is not one call, and it has to happen *after* the application has
/// finished launching. Measured on 2026-12-08 against this binary, started the way the plugin
/// worker starts it (`execFile` from its Node process):
///
///   orderFrontRegardless() before run()      0/6 reached the screen (it had a window number)
///   + makeKey(), still before run()         ~4/6
///   makeKey() in didFinishLaunching + retry  30/30 direct, 20/20 via node, first at ~0.2 s
///
/// `makeKey()` is what actually surfaces a `nonactivatingPanel` built ahead of time; the retry
/// covers the remaining races where the window server still reports it off-screen. None of this
/// takes the keyboard: the frontmost app before and after stays the same, because
/// `.nonactivatingPanel` keeps the sheet from becoming active.
final class SheetPresenter: NSObject, NSApplicationDelegate {
  let window: NSWindow
  var tries = 0
  /// Called once the sheet is on screen, or after the last try.
  var settled: ((Bool) -> Void)? = nil

  init(window: NSWindow) {
    self.window = window
    super.init()
    // Join every Space and stay put, so the sheet is not filtered out by the current Space.
    window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
  }

  func present() {
    window.alphaValue = 0.995
    window.orderFrontRegardless()
    window.makeKey()
    window.alphaValue = 1
    window.displayIfNeeded()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    present()
    let timer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { timer in
      self.tries += 1
      let onScreen = sheetIsOnScreen()
      if onScreen || self.tries > 8 {
        timer.invalidate()
        if !onScreen {
          // Nothing left to try; the panel and the notification still carry the reply.
          trace("TRACE sheet never reached the screen after \(self.tries) tries")
        }
        self.settled?(onScreen)
        return
      }
      self.present()
    }
    RunLoop.main.add(timer, forMode: .common)
  }
}

// `--selftest-appkit frame` proves the sheet reaches the screen *and* sits in its exact centre:
// the placement rule the person asked for on 2026-12-10. It uses the same presenter as production,
// retries included, then compares the window centre with the main screen's visible-frame centre.
if CommandLine.arguments.dropFirst().first == "--selftest-appkit"
  && CommandLine.arguments.count > 2 && CommandLine.arguments[2] == "frame" {
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let controller = FormController(sessionId: "selftest", title: "t", hint: "h", reply: "r", allowContinue: true)
  controller.window.ignoresMouseEvents = true
  // `app.delegate` is weak, so keep the presenter alive for the life of the process.
  let presenter = SheetPresenter(window: controller.window)
  presenter.settled = { visible in
    let frame = controller.window.frame
    let screen = NSScreen.main?.visibleFrame ?? .zero
    FileHandle.standardOutput.write(Data("SELFTEST-FRAME \(frame) screen \(screen)\n".utf8))
    let dx = abs(frame.midX - screen.midX)
    let dy = abs(frame.midY - screen.midY)
    let ok = visible && dx <= 1 && dy <= 1
    if ok {
      FileHandle.standardOutput.write(Data("SELFTEST-FRAME ok\n".utf8))
    } else {
      FileHandle.standardOutput.write(Data("SELFTEST-FRAME off-centre dx=\(dx) dy=\(dy) visible=\(visible)\n".utf8))
    }
    exit(ok ? 0 : 1)
  }
  app.delegate = presenter
  withExtendedLifetime(presenter) { app.run() }
}

if CommandLine.arguments.dropFirst().first == "--selftest-appkit"
  && CommandLine.arguments.count > 2 && CommandLine.arguments[2] == "onscreen" {
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let controller = FormController(sessionId: "selftest", title: "t", hint: "h", reply: "r", allowContinue: true)
  controller.window.ignoresMouseEvents = true
  // `app.delegate` is weak, so keep the presenter alive for the life of the process.
  let presenter = SheetPresenter(window: controller.window)
  presenter.settled = { visible in
    FileHandle.standardOutput.write(Data("SELFTEST-ONSCREEN \(visible)\n".utf8))
    exit(visible ? 0 : 1)
  }
  app.delegate = presenter
  withExtendedLifetime(presenter) { app.run() }
}

// `--selftest-appkit bare|click|send` drives the real FormController with events posted into this
// process, so the monitor → press bookkeeping → button action chain is exercised, not just the
// pure rule. `bare` = a mouse-up with no press in the sheet (what a click aimed at another app
// looks like here): nothing may happen. `click` = press and release on 归档: it must archive.
if CommandLine.arguments.dropFirst().first == "--selftest-appkit" {
  let mode = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "bare"
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let controller = FormController(sessionId: "selftest", title: "t", hint: "h", reply: "r", allowContinue: true)
  NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { event in
    controller.note(event)
    return event
  }
  controller.window.ignoresMouseEvents = false
  controller.window.orderFrontRegardless()
  let target = mode == "send" ? controller.sendButton : controller.archiveButton
  if mode == "send" { controller.field.stringValue = "接着说" }
  let bounds = target.convert(target.bounds, to: nil)
  let point = NSPoint(x: bounds.midX, y: bounds.midY)
  func post(_ type: NSEvent.EventType) {
    let event = NSEvent.mouseEvent(
      with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: controller.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1
    )
    if let event { NSApp.postEvent(event, atStart: false) }
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
    if mode != "bare" { post(.leftMouseDown) }
    post(.leftMouseUp)
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
    let expected = mode == "click" || mode == "send"
    FileHandle.standardError.write(Data("SELFTEST-APPKIT \(mode) finished=\(controller.finished)\n".utf8))
    exit(controller.finished == expected ? 0 : 1)
  }
  app.run()
}

let arguments = CommandLine.arguments
let sessionId = arguments.count > 1 ? arguments[1] : ""
let title = arguments.count > 2 ? arguments[2] : "会话收尾"
let hint = arguments.count > 3 ? arguments[3] : "一个对话刚结束"
let replyPath = arguments.count > 4 ? arguments[4] : ""
let reply = (try? String(contentsOfFile: replyPath, encoding: .utf8)) ?? "（读不到这条回复）"
let allowContinue = (arguments.count > 5 ? arguments[5] : "1") != "0"

let startUptime = ProcessInfo.processInfo.systemUptime
trace("TRACE start pid=\(ProcessInfo.processInfo.processIdentifier) verbose=\(verboseTrace)")
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
if verboseTrace {
  // Screen and pointer positions, so where the sheet landed is visible in the log.
  trace("TRACE screen \(NSScreen.main.map { "\(Int($0.visibleFrame.origin.x)),\(Int($0.visibleFrame.origin.y)) \(Int($0.visibleFrame.width))x\(Int($0.visibleFrame.height))" } ?? "none") pointer \(NSEvent.mouseLocation)")
}
let controller = FormController(sessionId: sessionId, title: title, hint: hint, reply: reply, allowContinue: allowContinue)
NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { event in
  controller.note(event)
  return event
}
if verboseTrace {
  NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .keyDown, .flagsChanged]) { event in
    trace("TRACE local \(describe(event)) start=\(Int(event.locationInWindow.x)),\(Int(event.locationInWindow.y))")
    return event
  }
  trace("TRACE window \(controller.window.windowNumber) at \(Int(controller.window.frame.origin.x)),\(Int(controller.window.frame.origin.y)) size \(Int(controller.window.frame.width))x\(Int(controller.window.frame.height))")
}
// A click already in flight when the sheet appears is two events: the down went to whatever was
// under the pointer, and the up lands here. Ignore mouse input for a moment so that pair cannot
// press a button the person never aimed at.
controller.window.ignoresMouseEvents = true
// Give the text field focus inside our own window only; the app that had the keyboard keeps it
// until the person clicks the sheet.
controller.window.makeFirstResponder(controller.field)
DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
  controller.window.ignoresMouseEvents = false
}
// `NSApplication.delegate` is weak: without this reference the presenter is deallocated at once and
// nothing ever presents the sheet.
let presenter = SheetPresenter(window: controller.window)
app.delegate = presenter
withExtendedLifetime(presenter) { app.run() }
