// Local acceptance fixture. It contains no user documents or network sources.
import AppKit

// No system-wide event monitor. This view reports only events AppKit delivered to its own bounds.
class GesturePad: NSView {
    var report: ((String) -> Void)?
    var origin: NSPoint?
    var moved = false
    override func draw(_ dirtyRect: NSRect) {
        NSColor.controlAccentColor.withAlphaComponent(0.14).setFill()
        bounds.fill()
    }
    override func scrollWheel(with event: NSEvent) {
        if event.scrollingDeltaY < 0 { report?("Scrolled down") }
    }
    override func mouseDown(with event: NSEvent) {
        origin = event.locationInWindow
        moved = false
        if event.clickCount == 2 { report?("Double clicked") }
    }
    override func mouseDragged(with event: NSEvent) {
        if let start = origin, start.x < frame.midX && event.locationInWindow.x > frame.midX { moved = true }
    }
    override func mouseUp(with event: NSEvent) {
        if moved && event.locationInWindow.x > frame.midX { report?("Dragged right") }
        origin = nil
        moved = false
    }
    override func rightMouseDown(with event: NSEvent) { report?("Right clicked") }
}

class Fixture: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var ready = false
    var window: NSWindow!
    let field = NSTextField(string: "sample")
    let status = NSTextField(labelWithString: "Waiting")
    var hits = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 80, y: 160, width: 420, height: 240),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "DeepStudent Desktop Test \(getpid())"
        window.delegate = self
        window.collectionBehavior = [.canJoinAllSpaces]
        field.frame = NSRect(x: 40, y: 165, width: 340, height: 28)
        let button = NSButton(title: "Apply sample", target: self, action: #selector(apply))
        button.frame = NSRect(x: 130, y: 95, width: 160, height: 40)
        status.frame = NSRect(x: 40, y: 40, width: 340, height: 32)
        if CommandLine.arguments.contains("--study") {
            let lines = ["认知心理学  ·  第 6 页", "合上书，用自己的话复述概念。",
                         "把复习分散到不同的日子。", "轮换练习容易混淆的题型。"]
            for (i, line) in lines.enumerated() {
                let label = NSTextField(labelWithString: line)
                label.frame = NSRect(x: 32, y: 184 - i * 39, width: 355, height: 30)
                label.font = i == 0 ? .boldSystemFont(ofSize: 17) : .systemFont(ofSize: 15)
                window.contentView?.addSubview(label)
            }
        } else if CommandLine.arguments.contains("--gestures") {
            let pad = GesturePad(frame: NSRect(x: 30, y: 88, width: 360, height: 128))
            pad.report = { [weak self] message in
                self?.status.stringValue = message
                print(message)
                fflush(stdout)
            }
            window.contentView?.addSubview(pad)
        } else {
            window.contentView?.addSubview(field)
            window.contentView?.addSubview(button)
        }
        window.contentView?.addSubview(status)
        window.makeKeyAndOrderFront(nil)
        if field.window != nil { field.selectText(nil) }
        NSApplication.shared.activate(ignoringOtherApps: true)
        Timer.scheduledTimer(withTimeInterval: 600, repeats: false) { _ in NSApplication.shared.terminate(nil) }
    }
    private func reportReady() {
        guard !ready, NSApp.isActive, window?.isKeyWindow == true, window.isVisible else { return }
        ready = true
        FileHandle.standardError.write(Data("READY\n".utf8))
    }
    func applicationDidBecomeActive(_ notification: Notification) { reportReady() }
    func windowDidBecomeKey(_ notification: Notification) { reportReady() }

    @objc func apply() {
        hits += 1
        status.stringValue = "\(field.stringValue) => \(hits)"
        print(status.stringValue)
        fflush(stdout)
    }
}

// Only used when the isolated app owns the accelerator and the fixture is frontmost.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--stop-sharing" {
    guard let pid = Int32(CommandLine.arguments[2]),
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          AXIsProcessTrusted(), let source = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(keyboardEventSource: source, virtualKey: 111, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: 111, keyDown: false) else { exit(1) }
    // macOS marks a hardware function key with maskSecondaryFn. Without it the event
    // reaches the focused window as an ordinary key and bypasses system accelerators.
    down.flags = [.maskCommand, .maskShift, .maskSecondaryFn]
    up.flags = down.flags
    down.post(tap: .cghidEventTap)
    usleep(35_000)
    up.post(tap: .cghidEventTap)
    usleep(35_000)
    exit(0)
}

let app = NSApplication.shared
let owner = Fixture()
app.delegate = owner
app.setActivationPolicy(.regular)
app.run()
