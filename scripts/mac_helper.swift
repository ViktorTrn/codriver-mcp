// macOS: CoDriver's native helper. src/modules/mac-helper.ts compiles it once with swiftc and
// keeps the binary in the user's cache; the swift -e snippets it replaces cost about 0.2 s per
// call, because they were compiled on every call. It runs in one of two ways:
//
// Without arguments, as a long-running helper for mouse and key events (CGEvent). One command
// per line on stdin, answered with one line on stdout once its events are posted: "ok", or
// "error <reason>". Exits when stdin is closed, so it never outlives the server.
//
//   click <x> <y> <left|right|middle> <clicks>    clicks: 1 or 2
//   drag <fromX> <fromY> <toX> <toY>
//   scroll <x> <y> <vertical> <horizontal>        in lines; up and right are positive
//   key <keyCode> <flags> <repeat>                 CGEventFlags as a number
//
// With arguments, once per query, printing the result:
//
//   windows            the on-screen windows as JSON
//   activate <name>    activates the first regular app whose name contains <name>: "focused" or "not found"
//
// Queries need a fresh process: AppKit refreshes the frontmost and running apps only on turns of
// the main run loop, which the event loop, waiting on stdin, never makes (measured on 27.2).
// The event sequences and pauses, the window list and the activation are those of the snippets.

import AppKit
import CoreGraphics
import Foundation

struct CommandError: Error {
    let reason: String
}

/// Answers must not sit in a buffer: the server waits for each one
setvbuf(stdout, nil, _IOLBF, 0)

let keySource = CGEventSource(stateID: .hidSystemState)

func number(_ parts: [Substring], _ index: Int) throws -> Double {
    guard index < parts.count, let value = Double(parts[index]), value.isFinite else {
        throw CommandError(reason: "expected a number as argument \(index) of \(parts.first ?? "")")
    }
    return value
}

func integer<T: BinaryInteger>(_ parts: [Substring], _ index: Int, as type: T.Type) throws -> T {
    guard let value = T(exactly: try number(parts, index)) else {
        throw CommandError(reason: "argument \(index) of \(parts.first ?? "") is out of range")
    }
    return value
}

func point(_ parts: [Substring], _ index: Int) throws -> CGPoint {
    CGPoint(x: try number(parts, index), y: try number(parts, index + 1))
}

func click(at point: CGPoint, button: Substring, clicks: Int) throws {
    guard ["left", "right", "middle"].contains(button) else {
        throw CommandError(reason: "unknown button \(button)")
    }
    guard clicks == 1 || clicks == 2 else {
        throw CommandError(reason: "clicks must be 1 or 2")
    }
    let mouseButton: CGMouseButton = button == "right" ? .right : button == "middle" ? .center : .left
    // As before: a middle click posts left-button event types with the center button
    let downType: CGEventType = button == "right" ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = button == "right" ? .rightMouseUp : .leftMouseUp

    CGWarpMouseCursorPosition(point)
    usleep(10000) // let the cursor settle
    CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: mouseButton)?
        .post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: mouseButton)?
        .post(tap: .cghidEventTap)

    if clicks == 2 {
        usleep(50000)
        let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: mouseButton)
        let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: mouseButton)
        down?.setIntegerValueField(.mouseEventClickState, value: 2)
        up?.setIntegerValueField(.mouseEventClickState, value: 2)
        down?.post(tap: .cghidEventTap)
        up?.post(tap: .cghidEventTap)
    }
}

func drag(from start: CGPoint, to end: CGPoint) {
    CGWarpMouseCursorPosition(start)
    usleep(50000)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left)?
        .post(tap: .cghidEventTap)
    usleep(50000)

    // Smooth drag in steps
    let steps = 20
    for step in 1...steps {
        let progress = CGFloat(step) / CGFloat(steps)
        let current = CGPoint(x: start.x + (end.x - start.x) * progress, y: start.y + (end.y - start.y) * progress)
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: current, mouseButton: .left)?
            .post(tap: .cghidEventTap)
        usleep(10000)
    }

    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left)?
        .post(tap: .cghidEventTap)
}

func scroll(at point: CGPoint, vertical: Int32, horizontal: Int32) {
    CGWarpMouseCursorPosition(point)
    usleep(10000)
    CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: vertical, wheel2: horizontal, wheel3: 0)?
        .post(tap: .cghidEventTap)
}

/// A key with explicit device flags, like a physical key (arrow keys need NumericPad and SecondaryFn)
func key(_ keyCode: CGKeyCode, flags: CGEventFlags, repeat count: Int) throws {
    guard count >= 1 else {
        throw CommandError(reason: "repeat must be at least 1")
    }
    for press in 0..<count {
        if press > 0 { usleep(50000) }
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: keySource, virtualKey: keyCode, keyDown: down)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
            usleep(10000)
        }
    }
}

struct WindowEntry: Codable {
    let processName: String
    let title: String
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let isFocused: Bool
    let windowId: Int
}

/// Normal windows (layer 0) with a title, as JSON
func windowListJSON() -> String {
    guard let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return "[]"
    }
    let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
    var results: [WindowEntry] = []
    for window in windowList {
        let owner = window["kCGWindowOwnerName"] as? String ?? ""
        let name = window["kCGWindowName"] as? String ?? ""
        let layer = window["kCGWindowLayer"] as? Int ?? -1
        let windowId = window["kCGWindowNumber"] as? Int ?? 0
        let bounds = window["kCGWindowBounds"] as? [String: Any] ?? [:]
        if layer == 0 && !name.isEmpty {
            results.append(WindowEntry(
                processName: owner,
                title: name,
                x: bounds["X"] as? Int ?? 0,
                y: bounds["Y"] as? Int ?? 0,
                width: Int(bounds["Width"] as? Double ?? 0),
                height: Int(bounds["Height"] as? Double ?? 0),
                isFocused: owner == frontApp,
                windowId: windowId
            ))
        }
    }
    guard let data = try? JSONEncoder().encode(results), let json = String(data: data, encoding: .utf8) else {
        return "[]"
    }
    return json
}

/// Activates the first regular app whose name contains the search term, ignoring case
func activate(_ searchTerm: String) -> String {
    let term = searchTerm.lowercased()
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        if (app.localizedName?.lowercased() ?? "").contains(term) {
            app.activate()
            return "focused"
        }
    }
    return "not found"
}

/// Answers are one line each; nothing in them may start a second one
func oneLine(_ text: String) -> String {
    text.components(separatedBy: CharacterSet(charactersIn: "\r\n\u{2028}\u{2029}")).joined(separator: " ")
}

func run(_ line: String) throws {
    let parts = line.split(separator: " ")
    switch parts.first {
    case "click":
        guard parts.count == 5 else { throw CommandError(reason: "click needs <x> <y> <button> <clicks>") }
        try click(at: try point(parts, 1), button: parts[3], clicks: try integer(parts, 4, as: Int.self))
    case "drag":
        guard parts.count == 5 else { throw CommandError(reason: "drag needs <fromX> <fromY> <toX> <toY>") }
        drag(from: try point(parts, 1), to: try point(parts, 3))
    case "scroll":
        guard parts.count == 5 else { throw CommandError(reason: "scroll needs <x> <y> <vertical> <horizontal>") }
        scroll(at: try point(parts, 1),
               vertical: try integer(parts, 3, as: Int32.self),
               horizontal: try integer(parts, 4, as: Int32.self))
    case "key":
        guard parts.count == 4 else { throw CommandError(reason: "key needs <keyCode> <flags> <repeat>") }
        try key(try integer(parts, 1, as: CGKeyCode.self),
                flags: CGEventFlags(rawValue: try integer(parts, 2, as: UInt64.self)),
                repeat: try integer(parts, 3, as: Int.self))
    default:
        throw CommandError(reason: "unknown command \(parts.first ?? "(empty)")")
    }
}

// One-shot query
let arguments = Array(CommandLine.arguments.dropFirst())
if let query = arguments.first {
    switch (query, arguments.count) {
    case ("windows", 1):
        print(windowListJSON())
    case ("activate", 2):
        print(activate(arguments[1]))
    default:
        FileHandle.standardError.write(Data("usage: mac_helper [windows | activate <name>]\n".utf8))
        exit(2)
    }
    exit(0)
}

// Long-running event loop
while let line = readLine() {
    do {
        try run(line)
        print("ok")
    } catch let error as CommandError {
        print("error \(oneLine(error.reason))")
    } catch {
        print("error \(oneLine("\(error)"))")
    }
}
