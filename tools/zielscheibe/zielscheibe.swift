// Zielscheibe: a test window with named square targets from 32 down to 6 points. Every left mouse
// down in the window becomes one JSON line in the log: time, point in window coordinates (top-left
// origin, points), the target hit and the offset from its centre. Any driver (CoDriver, Computer
// Use, a human) can then be scored on the same targets, for accuracy and for pace.
//
// A press through the Accessibility API (AXPress, as Computer Use's app mode clicks) has no point;
// it is logged as its own event with the target pressed.
//
// Build it with build.sh, which wraps it in an app bundle (see README.md), or run it directly:
// swift zielscheibe.swift <log.jsonl> [lifetime seconds, default 2700]
import AppKit

let arguments = CommandLine.arguments
let logPath = arguments.count > 1 ? arguments[1] : "zielscheibe.jsonl"
let lifetime = arguments.count > 2 ? Double(arguments[2]) ?? 2700 : 2700

FileManager.default.createFile(atPath: logPath, contents: nil)
let log = FileHandle(forWritingAtPath: logPath)!
func write(_ object: [String: Any]) {
    var line = object
    line["t"] = Int(Date().timeIntervalSince1970 * 1000)
    let data = try! JSONSerialization.data(withJSONObject: line, options: [.sortedKeys])
    log.write(data)
    log.write("\n".data(using: .utf8)!)
}

struct Target { let name: String; let frame: NSRect }

// Six size classes A (32 pt) to F (6 pt), three targets each, at random places on every start, so
// a driver cannot know the layout from this source: it is in the log only. Each target keeps a
// margin around itself and its label above it, so no two overlap.
let sizes: [CGFloat] = [32, 24, 16, 12, 8, 6]
var targets: [Target] = []
var occupied: [NSRect] = []
for (row, size) in sizes.enumerated() {
    for column in 0..<3 {
        let name = "\(Character(UnicodeScalar(65 + row)!))\(column + 1)"
        var frame = NSRect.zero
        repeat {
            let x = CGFloat(Int.random(in: 20...(600 - Int(size))))
            let y = CGFloat(Int.random(in: 30...(385 - Int(size))))
            frame = NSRect(x: x, y: y, width: size, height: size)
        } while occupied.contains(where: { $0.intersects(frame.insetBy(dx: -12, dy: -12).union(NSRect(x: frame.minX, y: frame.minY - 16, width: 32, height: 16))) })
        occupied.append(frame.union(NSRect(x: frame.minX, y: frame.minY - 16, width: 32, height: 16)))
        targets.append(Target(name: name, frame: frame))
    }
}

final class Board: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
    }
}

final class TargetView: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(calibratedRed: 0.1, green: 0.3, blue: 0.8, alpha: 1).setFill()
        bounds.fill()
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    // Computer Use's app mode presses a button through the Accessibility API (AXPress), which sends
    // no mouse event; logged on its own, without a point, so such a run can be scored too
    override func accessibilityPerformPress() -> Bool {
        write(["event": "press", "hit": accessibilityLabel() ?? ""])
        return true
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate()
app.delegate = delegate

let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
    styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
window.title = "CoDriver Zielscheibe"
window.isReleasedWhenClosed = false
let board = Board(frame: NSRect(x: 0, y: 0, width: 640, height: 400))
window.contentView = board
for target in targets {
    let view = TargetView(frame: target.frame)
    view.setAccessibilityLabel(target.name)
    board.addSubview(view)
    let label = NSTextField(labelWithString: target.name)
    label.font = NSFont.systemFont(ofSize: 10)
    label.textColor = .black
    label.frame = NSRect(x: target.frame.minX, y: target.frame.minY - 15, width: 30, height: 13)
    board.addSubview(label)
}
window.center()

func screenFrame() -> [CGFloat] {
    // Content area in global points with a top-left origin, as CoDriver and the AX API use them
    let content = window.contentRect(forFrameRect: window.frame)
    let height = NSScreen.screens.first?.frame.height ?? 0
    return [content.minX, height - content.maxY, content.width, content.height]
}
write(["event": "start", "content": screenFrame(),
       "targets": targets.map { ["name": $0.name, "frame": [$0.frame.minX, $0.frame.minY, $0.frame.width, $0.frame.height]] }])
NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: window, queue: .main) { _ in
    write(["event": "moved", "content": screenFrame()])
}

NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { event in
    guard event.window === window else { return event }
    let point = board.convert(event.locationInWindow, from: nil)
    var entry: [String: Any] = ["event": "click", "x": point.x, "y": point.y]
    if let hit = targets.first(where: { $0.frame.contains(point) }) {
        entry["hit"] = hit.name
    }
    // The nearest target and the offset from its centre, also for a miss
    if let nearest = targets.min(by: {
        hypot(point.x - $0.frame.midX, point.y - $0.frame.midY) < hypot(point.x - $1.frame.midX, point.y - $1.frame.midY)
    }) {
        entry["nearest"] = nearest.name
        entry["dx"] = point.x - nearest.frame.midX
        entry["dy"] = point.y - nearest.frame.midY
    }
    write(entry)
    return event
}

DispatchQueue.main.asyncAfter(deadline: .now() + lifetime) { app.terminate(nil) }
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
