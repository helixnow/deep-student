import AppKit
import ApplicationServices
import ScreenCaptureKit
import CoreGraphics

// A single request on stdin. There is no listening socket or scripting interface.
// Each observation and each action resolves the process and window again.
typealias Object = [String: Any]

struct Problem: Error {
    let reason: String
    init(_ reason: String) { self.reason = reason }
}

func intField(_ object: Object, _ key: String) throws -> Int {
    guard let value = object[key] as? Int else { throw Problem("invalid_argument") }
    return value
}

func trusted(_ ask: Bool = false) -> Bool {
    if !ask { return AXIsProcessTrusted() }
    return AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
}

func locked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? Object else { return true }
    return (session["CGSSessionScreenIsLocked"] as? Bool == true)
        || (session["kCGSSessionOnConsoleKey"] as? Bool == false)
}

// NSRunningApplication.launchDate is absent for some running GUI processes.
func birthTime(_ pid: pid_t) -> String? {
    var process = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.size
    var query: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&query, 4, &process, &size, nil, 0) == 0, size > 0 else { return nil }
    let stamp = process.kp_proc.p_starttime
    return "\(stamp.tv_sec).\(stamp.tv_usec)"
}

struct Target {
    let pid: pid_t
    let number: CGWindowID
    let app: NSRunningApplication
    let frame: CGRect
    let title: String
    let token: String

    var description: Object {
        ["id": token, "app": app.localizedName ?? "", "title": title,
         "width": Int(frame.width), "height": Int(frame.height)]
    }

    init?(_ info: Object, excluding owner: Int) {
        guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid != owner,
              let number = info[kCGWindowNumber as String] as? CGWindowID,
              (info[kCGWindowLayer as String] as? Int) == 0,
              let raw = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: raw), rect.width > 0, rect.height > 0,
              let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular,
              let birth = birthTime(pid) else { return nil }
        self.pid = pid
        self.number = number
        self.app = app
        frame = rect
        title = info[kCGWindowName as String] as? String ?? ""
        token = "\(pid)-\(birth)-\(number)"
    }

    static func all(_ args: Object) throws -> [Target] {
        let owner = try intField(args, "owner")
        guard !locked() else { throw Problem("locked") }
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Object] ?? []
        return list.compactMap { Target($0, excluding: owner) }
    }

    static func resolve(_ args: Object) throws -> Target {
        let list = try all(args)
        guard let id = args["target"] as? String, let target = list.first(where: { $0.token == id })
        else { throw Problem("window_closed") }
        return target
    }

    func verify(_ args: Object, front: Bool = false) throws {
        let current = try Target.resolve(args)
        guard frame == current.frame else { throw Problem("window_changed") }
        if front && (!current.app.isActive || (try? Target.all(args).first?.token) != token) {
            throw Problem("focus_changed")
        }
    }

    func accessibilityWindow() throws -> AXUIElement {
        guard trusted() else { throw Problem("accessibility") }
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, 1.2)
        let windows = attr(application, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let matches = windows.filter { window in
            guard let bounds = elementFrame(window) else { return false }
            return abs(bounds.minX - frame.minX) < 2 && abs(bounds.minY - frame.minY) < 2 &&
                abs(bounds.width - frame.width) < 2 && abs(bounds.height - frame.height) < 2
        }
        if matches.count == 1 { return matches[0] }
        let exact = matches.filter { !title.isEmpty && attr($0, kAXTitleAttribute) as? String == title }
        guard exact.count == 1 else { throw Problem("window_ambiguous") }
        return exact[0]
    }
}


func attr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func elementFrame(_ element: AXUIElement) -> CGRect? {
    guard let p = attr(element, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
          let s = attr(element, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var position = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &position),
          AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: position, size: size)
}

func label(_ element: AXUIElement, _ key: String) -> String {
    String((attr(element, key) as? String ?? "").prefix(240))
}

func secure(_ element: AXUIElement) -> Bool {
    label(element, kAXSubroleAttribute) == "AXSecureTextField"
}

// Paths identify children within this window, never global elements. Re-read role and label
// on dispatch so a reused list position cannot silently address a replacement control.
func controlInfo(_ element: AXUIElement, path: String) -> Object {
    let title = label(element, kAXTitleAttribute)
    var info: Object = ["path": path, "role": label(element, kAXRoleAttribute),
                        "name": title.isEmpty ? label(element, kAXDescriptionAttribute) : title]
    if secure(element) { info["name"] = ""; info["protected"] = true; return info }
    let value = label(element, kAXValueAttribute)
    if !value.isEmpty { info["value"] = value }
    if attr(element, kAXFocusedAttribute) as? Bool == true { info["focused"] = true }
    var settable = DarwinBoolean(false)
    if AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        info["editable"] = true
    }
    var actions: CFArray?
    if AXUIElementCopyActionNames(element, &actions) == .success,
       (actions as? [String])?.contains(kAXPressAction) == true { info["pressable"] = true }
    return info
}

func outline(_ window: AXUIElement) -> [Object] {
    var results: [Object] = []
    var pending = [(window, "")]
    // Bound AX traversal, including unlabelled layout groups, to keep the UI responsive.
    let end = ProcessInfo.processInfo.systemUptime + 2
    var visited = 0
    while let (item, path) = pending.popLast(), visited < 900, results.count < 160,
          ProcessInfo.processInfo.systemUptime < end {
        visited += 1
        let info = controlInfo(item, path: path)
        if !path.isEmpty && info["protected"] == nil && (info["name"] as? String != "" || info["value"] != nil ||
            info["pressable"] != nil || info["editable"] != nil || info["focused"] != nil) {
            results.append(info)
        }
        if secure(item) { continue }
        let children = attr(item, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for index in children.indices.prefix(900 - visited).reversed() {
            pending.append((children[index], path.isEmpty ? String(index) : path + "." + String(index)))
        }
    }
    return results
}

func control(_ window: AXUIElement, _ reference: Object) throws -> AXUIElement {
    var current = window
    guard let path = reference["path"] as? String, !path.isEmpty else { throw Problem("invalid_control") }
    for part in path.split(separator: ".") {
        guard !secure(current), let n = Int(part),
              let children = attr(current, kAXChildrenAttribute) as? [AXUIElement],
              children.indices.contains(n) else { throw Problem("stale_control") }
        current = children[n]
    }
    let actual = controlInfo(current, path: path)
    guard !secure(current), actual["role"] as? String == reference["role"] as? String,
          actual["name"] as? String == reference["name"] as? String else { throw Problem("stale_control") }
    return current
}

@available(macOS 14, *)
func image(_ target: Target, preview: Bool) async throws -> Object {
    guard CGPreflightScreenCaptureAccess() else { throw Problem("screenRecording") }
    let available = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let window = available.windows.first(where: {
        $0.windowID == target.number && $0.owningApplication?.processID == target.pid
    }) else { throw Problem("window_closed") }
    let filter = SCContentFilter(desktopIndependentWindow: window)
    let config = SCStreamConfiguration()
    let scale = min(CGFloat(filter.pointPixelScale), (preview ? 760 : 1728) / max(target.frame.width, target.frame.height))
    config.width = max(1, Int((target.frame.width * scale).rounded()))
    config.height = max(1, Int((target.frame.height * scale).rounded()))
    config.ignoreShadowsSingleWindow = true
    config.showsCursor = false
    let bitmap = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    let rep = NSBitmapImageRep(cgImage: bitmap)
    guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: preview ? 0.64 : 0.90]) else {
        throw Problem("capture_failed")
    }
    return ["width": bitmap.width, "height": bitmap.height, "jpeg": jpeg.base64EncodedString()]
}

@MainActor
func highlight(_ frame: CGRect, point: CGPoint?) -> NSPanel? {
    guard let screen = NSScreen.screens.first else { return nil }
    let bounds = NSRect(x: frame.minX, y: screen.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
    let panel = NSPanel(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
    panel.level = .floating
    panel.isOpaque = false
    panel.ignoresMouseEvents = true
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.sharingType = .none
    let view = NSView(frame: NSRect(origin: .zero, size: frame.size))
    view.wantsLayer = true
    view.layer?.borderWidth = 3
    view.layer?.borderColor = NSColor.controlAccentColor.cgColor
    view.layer?.cornerRadius = 10
    if let point {
        let halo = CALayer()
        halo.frame = CGRect(x: point.x - frame.minX - 12, y: frame.maxY - point.y - 12, width: 24, height: 24)
        halo.cornerRadius = 12
        halo.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.35).cgColor
        halo.borderWidth = 2
        halo.borderColor = NSColor.controlAccentColor.cgColor
        view.layer?.addSublayer(halo)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let pulse = CABasicAnimation(keyPath: "transform.scale")
            pulse.fromValue = 1.8
            pulse.toValue = 1
            pulse.duration = 0.22
            halo.add(pulse, forKey: "pointer")
        }
    }
    panel.contentView = view
    panel.orderFrontRegardless()
    return panel
}

func pixelPoint(_ action: Object, x: String, y: String, target: Target) throws -> CGPoint {
    let px = try intField(action, x), py = try intField(action, y)
    let w = try intField(action, "imageWidth"), h = try intField(action, "imageHeight")
    guard w > 0, h > 0, (0..<w).contains(px), (0..<h).contains(py) else { throw Problem("invalid_point") }
    return CGPoint(x: target.frame.minX + (CGFloat(px) + 0.5) * target.frame.width / CGFloat(w),
                   y: target.frame.minY + (CGFloat(py) + 0.5) * target.frame.height / CGFloat(h))
}

func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, count: Int = 1) throws {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    else { throw Problem("input_failed") }
    event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
    event.post(tap: .cghidEventTap)
}

func assertVisible(_ point: CGPoint, _ target: Target) throws {
    // WindowServer also includes click-through overlays. Hit-test the actual receiving AX window.
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
          let hit else { throw Problem("obscured") }
    var pid: pid_t = 0
    guard AXUIElementGetPid(hit, &pid) == .success, pid == target.pid else { throw Problem("obscured") }
    let window = try target.accessibilityWindow()
    guard CFEqual(hit, window) || attr(hit, kAXWindowAttribute).map({ CFEqual($0, window) }) == true
    else { throw Problem("obscured") }
}

func keyPress(_ keys: [String]) throws {
    let codes: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,
        "b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,
        "5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,"]":30,"o":31,"u":32,"[":33,"i":34,"p":35,
        "enter":36,"l":37,"j":38,"'":39,"k":40,";":41,",":43,"/":44,"n":45,"m":46,".":47,"tab":48,
        "space":49,"backspace":51,"escape":53,"home":115,"pageup":116,"delete":117,"end":119,
        "pagedown":121,"left":123,"right":124,"down":125,"up":126]
    var flags: CGEventFlags = []
    for mod in keys.dropLast() {
        switch mod {
        case "cmd","meta": flags.insert(.maskCommand)
        case "ctrl": flags.insert(.maskControl)
        case "alt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: throw Problem("invalid_key")
        }
    }
    guard let k = keys.last, let code = codes[k],
          let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    else { throw Problem("invalid_key") }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
}

// Only watch the lifetime of one gesture. No keystrokes, pointer coordinates or other
// applications' content are stored. Ignore events generated by this helper itself.
@MainActor
final class UserActivity {
    private var monitor: Any?
    private var active = false
    init() {
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown,
            .otherMouseDown, .mouseMoved, .leftMouseDragged, .scrollWheel]) { [weak self] event in
            if event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid()) {
                self?.active = true
            }
        }
    }
    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }
    func check() throws {
        try Task.checkCancellation()
        if active { throw Problem("user_active") }
    }
}

@MainActor
func activate(_ target: Target, args: Object, activity: UserActivity) async throws {
    let window = try target.accessibilityWindow()
    try activity.check()
    try target.verify(args)
    guard target.app.activate(options: []), AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
    else { throw Problem("activate_failed") }
    // Activation is asynchronous. Only continue once this precise window has the foreground.
    try await Task.sleep(nanoseconds: 160_000_000)
    try activity.check()
    try target.verify(args, front:true)
}

@MainActor
func act(_ args: Object, _ target: Target) async throws {
    guard trusted() else { throw Problem("accessibility") }
    guard let action = args["action"] as? Object, let kind = action["kind"] as? String,
          let width = action["windowWidth"] as? Int, width == Int(target.frame.width),
          let height = action["windowHeight"] as? Int, height == Int(target.frame.height)
    else { throw Problem("window_changed") }
    let activity = UserActivity()
    defer { activity.stop() }
    let semantic = kind == "press" || kind == "setValue"
    let foreground = !semantic && kind != "activate"
    if !semantic {
        let modifiers = NSEvent.modifierFlags.intersection([.control, .option, .command, .shift])
        guard NSEvent.pressedMouseButtons == 0, modifiers.isEmpty else { throw Problem("user_active") }
        if kind == "activate" { try await activate(target, args:args, activity:activity); return }
        if !target.app.isActive || (try? Target.all(args).first?.token) != target.token {
            // Approval moves focus to our own window. Never reclaim it from a third application.
            let owner = try intField(args, "owner")
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(owner)
            else { throw Problem("focus_changed") }
            try await activate(target, args:args, activity:activity)
        }
    }
    let pointer = ["click", "doubleClick", "rightClick", "drag", "scroll"].contains(kind)
    let location = pointer ? try pixelPoint(action, x:"x", y:"y", target:target) : nil
    var item: AXUIElement?
    if semantic {
        guard let reference = action["control"] as? Object else { throw Problem("invalid_control") }
        item = try control(target.accessibilityWindow(), reference)
    }
    let point = location ?? item.flatMap(elementFrame).map { CGPoint(x:$0.midX, y:$0.midY) }
    let panel = args["animate"] as? Bool == true ? highlight(target.frame, point: point) : nil
    defer { panel?.orderOut(nil) }
    if panel != nil { try await Task.sleep(nanoseconds: 200_000_000) }
    panel?.orderOut(nil)
    try activity.check()
    try target.verify(args, front: foreground)
    if let p = location { try assertVisible(p, target) }
    switch kind {
    case "press","setValue":
        guard let item, let reference = action["control"] as? Object,
              CFEqual(item, try control(target.accessibilityWindow(), reference)) else { throw Problem("stale_control") }
        try activity.check()
        if kind == "press" {
            guard AXUIElementPerformAction(item, kAXPressAction as CFString) == .success else { throw Problem("not_pressable") }
        } else {
            guard let text = action["text"] as? String,
                  AXUIElementSetAttributeValue(item, kAXValueAttribute as CFString, text as CFString) == .success
            else { throw Problem("not_editable") }
        }
    case "click","doubleClick","rightClick":
        let p = location!
        let right = kind == "rightClick"
        for n in 1...(kind == "doubleClick" ? 2 : 1) {
            if n > 1 { try target.verify(args, front:true); try assertVisible(p, target) }
            try mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, count:n)
            try mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, count:n)
        }
    case "scroll":
        let delta = try intField(action, "delta")
        guard (-3000...3000).contains(delta),
              let event = CGEvent(scrollWheelEvent2Source:nil, units:.pixel, wheelCount:1, wheel1:Int32(-delta), wheel2:0, wheel3:0)
        else { throw Problem("invalid_scroll") }
        try mouse(.mouseMoved, location!)
        event.location = location!
        event.post(tap:.cghidEventTap)
    case "drag":
        let start = location!, end = try pixelPoint(action, x:"toX", y:"toY", target:target)
        try assertVisible(end, target)
        var current = start
        try mouse(.leftMouseDown, start)
        defer { try? mouse(.leftMouseUp, current) }
        for step in 1...16 {
            try activity.check()
            try target.verify(args, front:true)
            let t = CGFloat(step) / 16
            let next = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
            try assertVisible(next, target)
            try mouse(.leftMouseDragged, next)
            current = next
            try await Task.sleep(nanoseconds: 12_000_000)
        }
    case "type","key":
        let window = try target.accessibilityWindow()
        let application = AXUIElementCreateApplication(target.pid)
        guard let focused = attr(application, kAXFocusedWindowAttribute), CFEqual(focused, window),
              let field = attr(application, kAXFocusedUIElementAttribute),
              CFGetTypeID(field) == AXUIElementGetTypeID(), !secure(field as! AXUIElement)
        else { throw Problem("focus_changed") }
        try target.verify(args, front:true)
        try activity.check()
        if kind == "key" { try keyPress(action["keys"] as? [String] ?? []) }
        else {
            guard let text = action["text"] as? String else { throw Problem("invalid_text") }
            // Use the focused selection directly. Never change the user's system clipboard.
            guard AXUIElementSetAttributeValue(field as! AXUIElement, kAXSelectedTextAttribute as CFString, text as CFString) == .success
            else { throw Problem("not_editable") }
        }
    default: throw Problem("invalid_action")
    }
    if panel != nil { try await Task.sleep(nanoseconds: 110_000_000) }
}

@MainActor
func dispatch(_ args: Object) async throws -> Object {
    guard let op = args["op"] as? String else { throw Problem("invalid_request") }
    guard #available(macOS 14, *) else { throw Problem("unsupported") }
    if op == "status" || op == "request" {
        if op == "request" {
            let permission = args["permission"] as? String
            if permission == "accessibility" { _ = trusted(true) }
            else if permission == "screenRecording" { _ = CGRequestScreenCaptureAccess() }
            else { throw Problem("invalid_permission") }
        }
        return ["platform":"macos", "accessibility":trusted(),
                "screenRecording":CGPreflightScreenCaptureAccess(), "locked":locked()]
    }
    if op == "windows" { return ["windows":try Target.all(args).map(\.description)] }
    let target = try Target.resolve(args)
    if op == "act" { try await act(args, target); return ["dispatched":true] }
    guard op == "observe" || op == "preview" else { throw Problem("invalid_request") }
    var result = try await image(target, preview:op == "preview")
    if op == "observe" {
        result["window"] = target.description
        result["front"] = target.app.isActive && (try? Target.all(args).first?.token) == target.token
        result["controls"] = (try? target.accessibilityWindow()).map(outline) ?? []
    }
    try target.verify(args)
    return result
}

@main
struct DesktopBridge {
    @MainActor static func main() async {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let input = FileHandle.standardInput.readDataToEndOfFile()
        let task = Task { @MainActor in
            guard let args = try JSONSerialization.jsonObject(with: input) as? Object else { throw Problem("invalid_request") }
            return try await dispatch(args)
        }
        // Give in-flight gestures the opportunity to release their buttons on Stop.
        signal(SIGTERM, SIG_IGN)
        let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        stop.setEventHandler { task.cancel() }
        stop.resume()
        let reply: Object
        do { reply = try await task.value }
        catch let failure as Problem { reply = ["error":failure.reason] }
        catch is CancellationError { reply = ["error":"cancelled"] }
        catch { reply = ["error":"native_failure", "message":error.localizedDescription] }
        stop.cancel()
        if let data = try? JSONSerialization.data(withJSONObject: reply) { FileHandle.standardOutput.write(data) }
    }
}
