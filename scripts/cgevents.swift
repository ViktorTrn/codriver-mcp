// macOS: posts CoDriver's mouse and key events (CGEvent) as a long-running helper.
//
// One command per line on stdin, answered with one line on stdout once its events are posted:
// "ok", or "error <reason>". Exits when stdin is closed, so it never outlives the server.
//
//   click <x> <y> <left|right|middle> <clicks>    clicks: 1 or 2
//   drag <fromX> <fromY> <toX> <toY>
//   scroll <x> <y> <vertical> <horizontal>        in lines; up and right are positive
//   key <keyCode> <flags> <repeat>                 CGEventFlags as a number
//
// src/modules/mac-events.ts compiles it once with swiftc and keeps the binary in the user's
// cache. The swift -e snippets it replaces cost about 0.2 s per call, because they were
// compiled on every call. The event sequences and pauses are the ones those snippets used.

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

while let line = readLine() {
    do {
        try run(line)
        print("ok")
    } catch let error as CommandError {
        print("error \(error.reason)")
    } catch {
        print("error \(error)")
    }
}
