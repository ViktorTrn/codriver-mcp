// macOS: CoDriver's native helper. src/modules/mac-helper.ts compiles it once with swiftc and
// keeps the binary in the user's cache; the swift -e snippets it replaces cost about 0.2 s per
// call, because they were compiled on every call. It runs in one of two ways:
//
// Without arguments, as a long-running helper for mouse and key events (CGEvent). One command
// per line on stdin, answered with one line on stdout once its events are posted: "ok" (or
// "ok <answer>"), or "error <reason>". Exits when stdin is closed, so it never outlives the server.
//
//   click <x> <y> <left|right|middle> <clicks>    clicks: 1 or 2
//   drag <fromX> <fromY> <toX> <toY>
//   scroll <x> <y> <vertical> <horizontal>        in lines; up and right are positive
//   key <keyCode> <flags> <repeat>                 CGEventFlags as a number; releases its modifiers
//   release <flags>                                releases the modifiers robotjs pressed (session tap)
//   type <base64 text> <delayMs>                   UTF-8 text; delayMs pauses between characters
//   active                                        "ok" and the active window as the query below
//                                                  prints it: the Accessibility API stays fresh in
//                                                  this process, unlike AppKit (measured)
//
// With arguments, once per query, printing the result:
//
//   windows            the on-screen windows as JSON
//   active             the window with the keyboard focus as JSON ({id?, title, processName}), or
//                      null where the app with the focus has no focused window; exit code 3
//                      without the Accessibility permission
//   displays           the active displays as JSON, main first, bounds in points
//   activate <name>    activates the regular app that <name> means (matchApp): "focused", "not found"
//                      or "several <names>"
//   ui <depth> [<id> | app <name>]
//                      the accessibility tree of the focused window, of the window with that
//                      CGWindowID, or of an app's window, as JSON; exit code 3 without the
//                      Accessibility permission, 4 when no app has that name
//   selftest           checks the logic that needs no screen (run by CI): "ok" or the failures
//
// Queries need a fresh process: AppKit refreshes the frontmost and running apps only on turns of
// the main run loop, which the event loop, waiting on stdin, never makes (measured on 27.2).
// The event sequences and pauses, the window list and the activation are those of the earlier
// swift -e snippets, except the middle click, which posted left-button types there.

import AppKit
import ApplicationServices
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

struct ButtonEvents {
    let down: CGEventType
    let up: CGEventType
    let button: CGMouseButton
}

/// Event types and button number of a click with that button; nil for an unknown button
func buttonEvents(_ button: Substring) -> ButtonEvents? {
    switch button {
    case "left": return ButtonEvents(down: .leftMouseDown, up: .leftMouseUp, button: .left)
    case "right": return ButtonEvents(down: .rightMouseDown, up: .rightMouseUp, button: .right)
    case "middle": return ButtonEvents(down: .otherMouseDown, up: .otherMouseUp, button: .center)
    default: return nil
    }
}

func click(at point: CGPoint, button: Substring, clicks: Int) throws {
    guard let events = buttonEvents(button) else {
        throw CommandError(reason: "unknown button \(button)")
    }
    guard clicks == 1 || clicks == 2 else {
        throw CommandError(reason: "clicks must be 1 or 2")
    }
    let mouseButton = events.button
    let downType = events.down
    let upType = events.up

    CGWarpMouseCursorPosition(point)
    usleep(10000) // let the cursor settle
    postPlain(CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: mouseButton))
    postPlain(CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: mouseButton))

    if clicks == 2 {
        usleep(50000)
        let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: mouseButton)
        let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: mouseButton)
        down?.setIntegerValueField(.mouseEventClickState, value: 2)
        up?.setIntegerValueField(.mouseEventClickState, value: 2)
        postPlain(down)
        postPlain(up)
    }
}

func drag(from start: CGPoint, to end: CGPoint) {
    CGWarpMouseCursorPosition(start)
    usleep(50000)
    postPlain(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left))
    usleep(50000)

    // Smooth drag in steps
    let steps = 20
    for step in 1...steps {
        let progress = CGFloat(step) / CGFloat(steps)
        let current = CGPoint(x: start.x + (end.x - start.x) * progress, y: start.y + (end.y - start.y) * progress)
        postPlain(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: current, mouseButton: .left))
        usleep(10000)
    }

    postPlain(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left))
}

func scroll(at point: CGPoint, vertical: Int32, horizontal: Int32) {
    CGWarpMouseCursorPosition(point)
    usleep(10000)
    postPlain(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: vertical, wheel2: horizontal, wheel3: 0))
}

/// Posts a mouse or scroll event without modifier flags. Made without a source, an event takes
/// the modifier flags of the session's state, which a key combination can leave set: a click
/// after cmd+a arrived as a Command click (measured on 27.2 with a listen-only event tap)
func postPlain(_ event: CGEvent?) {
    event?.flags = []
    event?.post(tap: .cghidEventTap)
}

/// A key with explicit device flags, like a physical key (arrow keys need NumericPad and SecondaryFn),
/// its modifiers released afterwards at the same tap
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
    release(flags, at: .cghidEventTap)
}

/// The modifier keys and their key codes, in the order a combination releases them
let modifierKeys: [(flag: CGEventFlags, keyCode: CGKeyCode)] = [
    (.maskCommand, 55), (.maskShift, 56), (.maskAlternate, 58), (.maskControl, 59),
]

/// The flagsChanged events that release the modifiers of these flags, one per modifier, each with
/// the flags still held, the last with none. Flags without a modifier (an arrow key's numeric pad
/// and fn) get a Shift release that clears them: a lone fn release could set off the globe key.
func releaseSteps(_ flags: CGEventFlags) -> [(keyCode: CGKeyCode, flags: CGEventFlags)] {
    var held = flags.intersection(CGEventFlags(modifierKeys.map(\.flag)))
    var steps: [(keyCode: CGKeyCode, flags: CGEventFlags)] = []
    for modifier in modifierKeys where held.contains(modifier.flag) {
        held.remove(modifier.flag)
        steps.append((modifier.keyCode, held))
    }
    if steps.isEmpty && !flags.intersection([.maskNumericPad, .maskSecondaryFn]).isEmpty {
        steps.append((56, []))
    }
    return steps
}

/// Releases the modifiers of a key press, as a physical keyboard does. Without it the flags of the
/// last key event stay in the state of the tap the press went to (robotjs's cmd+a left Command in
/// the session's state, the helper's shift+left Shift, numeric pad and fn in the HID system's as
/// well), and events made without a source take them. A release at the same tap clears them
/// (measured on 27.2 for both taps).
func release(_ flags: CGEventFlags, at tap: CGEventTapLocation) {
    for step in releaseSteps(flags) {
        guard let event = CGEvent(keyboardEventSource: keySource, virtualKey: step.keyCode, keyDown: false) else { continue }
        event.type = .flagsChanged
        event.flags = step.flags
        event.post(tap: tap)
        usleep(10000)
    }
}

/// The key events that type a text: one Unicode scalar each, in UTF-16, so a character beyond
/// U+FFFF goes as its surrogate pair in one event (robotjs cut it to 16 bits: 🎉 came as U+F389)
func typingUnits(_ text: String) -> [[UInt16]] {
    text.unicodeScalars.map { Array(String($0).utf16) }
}

/// Types a text as key presses and releases without modifier flags, at the session tap robotjs
/// used. Made without explicit flags, its events took the session's modifier state: after cmd+n
/// every character arrived as a Command shortcut and nothing was typed (measured on 27.2).
func type(_ text: String, delayMs: UInt32) throws {
    let presses = typingUnits(text)
    for (index, units) in presses.enumerated() {
        if index > 0 && delayMs > 0 { usleep(delayMs * 1000) }
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else {
                throw CommandError(reason: "typed \(index) of \(presses.count) characters, then no key event could be made")
            }
            event.flags = []
            units.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress) }
            event.post(tap: .cgSessionEventTap)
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
    // The mark is secondary: an app that does not answer the Accessibility API must not hold up the
    // list for the default 6 s per request. Without an answer, or without the Accessibility
    // permission, the list marks as before.
    _ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1)
    let focus = Result<ActiveEntry?, Error> { try activeWindow() }
    var results: [WindowEntry] = []
    for window in windowList {
        let owner = window["kCGWindowOwnerName"] as? String ?? ""
        let name = window["kCGWindowName"] as? String ?? ""
        let layer = window["kCGWindowLayer"] as? Int ?? -1
        let windowId = window["kCGWindowNumber"] as? Int ?? 0
        if layer == 0 && !name.isEmpty {
            let bounds = wholeBounds(window)
            results.append(WindowEntry(
                processName: owner,
                title: name,
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
                isFocused: isFocused(windowId: windowId, owner: owner, focus: focus, frontApp: frontApp),
                windowId: windowId
            ))
        }
    }
    guard let data = try? JSONEncoder().encode(results), let json = String(data: data, encoding: .utf8) else {
        return "[]"
    }
    return json
}

struct DisplayEntry: Codable {
    let name: String
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let main: Bool
}

/// The active displays as JSON, the main one first as screencapture -D counts them (-D 1 is the
/// main display), with bounds in points: the space of window bounds and mouse events
func displaysJSON() -> String {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return "[]" }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return "[]" }
    var names: [CGDirectDisplayID: String] = [:]
    for screen in NSScreen.screens {
        if let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
            names[number.uint32Value] = screen.localizedName
        }
    }
    let active = ids.prefix(Int(count))
    let ordered = active.filter { CGDisplayIsMain($0) != 0 } + active.filter { CGDisplayIsMain($0) == 0 }
    let entries = ordered.map { id -> DisplayEntry in
        let bounds = CGDisplayBounds(id)
        return DisplayEntry(name: names[id] ?? "Display \(id)", x: Int(bounds.minX), y: Int(bounds.minY),
                            width: Int(bounds.width), height: Int(bounds.height), main: CGDisplayIsMain(id) != 0)
    }
    guard let data = try? JSONEncoder().encode(entries) else { return "[]" }
    return String(decoding: data, as: UTF8.self)
}

/// Activates the regular app a name means, as matchApp chooses it
func activate(_ searchTerm: String) -> String {
    // Chosen as desktop_read_ui chooses (matchApp): the first app containing the term brought
    // "Code - Insiders" to the front for "Code" whenever it ran longer than VS Code
    let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
    switch matchApp(apps.map(appNames), searchTerm) {
    case .found(let index):
        apps[index].activate()
        return "focused"
    case .none:
        return "not found"
    case .several(let names):
        return "several \(names.joined(separator: ", "))"
    }
}

// MARK: - Accessibility tree

/// Limits of one tree, the same as those of the Linux helper (scripts/atspi_tree.py)
let maxTreeElements = 2000
let maxChildrenPerElement = 500
let maxTextLength = 2000
/// Reading stops here and returns what it has; mac-helper.ts gives the query 30 s
let treeReadSeconds: TimeInterval = 20

/// One element in the shape accessibility.ts reads (RawUIElement); missing attributes are left out
struct TreeElement: Encodable {
    let role: String?
    let title: String?
    let description: String?
    let value: String?
    let enabled: Bool?
    let position: [Double]?
    let size: [Double]?
    var children: [TreeElement]
    /// Root only, for a window chosen by app name: whether it is on screen, and its CoreGraphics
    /// window ID if it is (see placement), so the caller can tell which windows lie in front
    var onScreen: Bool? = nil
    var windowId: Int? = nil
}

/// Asked for in one call per element; osascript asked for each attribute with its own Apple Event
let treeAttributes = [
    kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
    kAXEnabledAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
] as CFArray

final class TreeBudget {
    var left = maxTreeElements
    var truncated = false
    let deadline = Date().addingTimeInterval(treeReadSeconds)
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

/// The values of treeAttributes, in that order; nil where the element lacks one
func treeValues(_ element: AXUIElement) -> [AnyObject?] {
    let none = [AnyObject?](repeating: nil, count: CFArrayGetCount(treeAttributes))
    var values: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, treeAttributes, [], &values) == .success,
          let array = values as? [AnyObject], array.count == none.count else {
        return none
    }
    return array.map { value in
        // A missing attribute comes back as an AXValue that holds its error
        if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError { return nil }
        return value
    }
}

func limited(_ text: String) -> String {
    text.count > maxTextLength ? String(text.prefix(maxTextLength)) : text
}

func nonEmptyText(_ value: AnyObject?) -> String? {
    guard let text = value as? String, !text.isEmpty else { return nil }
    return limited(text)
}

/// A value as text: strings as they are, numbers (a checkbox's 0 or 1 too) as digits, others left out
func valueText(_ value: AnyObject?) -> String? {
    if let text = value as? String { return limited(text) }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func pointValue(_ value: AnyObject?) -> CGPoint? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
}

func sizeValue(_ value: AnyObject?) -> CGSize? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
}

func readElement(_ element: AXUIElement, depth: Int, maxDepth: Int, budget: TreeBudget) -> TreeElement? {
    if budget.left <= 0 || Date() > budget.deadline {
        budget.truncated = true
        return nil
    }
    budget.left -= 1
    let values = treeValues(element)
    var entry = TreeElement(
        role: nonEmptyText(values[0]),
        title: nonEmptyText(values[1]),
        description: nonEmptyText(values[2]),
        value: valueText(values[3]),
        enabled: (values[4] as? NSNumber)?.boolValue,
        position: pointValue(values[5]).map { [Double($0.x), Double($0.y)] },
        size: sizeValue(values[6]).map { [Double($0.width), Double($0.height)] },
        children: []
    )
    if depth < maxDepth, let children = values[7] as? [AXUIElement] {
        if children.count > maxChildrenPerElement { budget.truncated = true }
        for child in children.prefix(maxChildrenPerElement) {
            if let read = readElement(child, depth: depth + 1, maxDepth: maxDepth, budget: budget) {
                entry.children.append(read)
            }
        }
    }
    return entry
}

/// Whether this process has a connection to the WindowServer yet
var windowServerConnected = false

/// The system-wide accessibility element, which answers questions about the keyboard focus. Its
/// requests fail with kAXErrorCannotComplete until the process has a WindowServer connection:
/// measured on macOS 27.2, 100 of 100 tries over 1.3 s failed without one, and the first try
/// succeeded after a window list query (or NSApplication.shared; NSWorkspace did not help).
func systemWideElement() -> AXUIElement {
    if !windowServerConnected {
        _ = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
        windowServerConnected = true
    }
    return AXUIElementCreateSystemWide()
}

/// What an accessibility request about the keyboard focus says by its error: kAXErrorNoValue that
/// nothing has it, any other error that it cannot be told. Measured on 27.2 with Tailscale, a menu
/// bar app without windows, frontmost: the system-wide element answered kAXErrorNoValue for the
/// focused app.
enum FocusKind: Equatable {
    case found
    case nothing
    case unknown
}

func focusKind(_ error: AXError) -> FocusKind {
    switch error {
    case .success: return .found
    case .noValue: return .nothing
    default: return .unknown
    }
}

/// The focused window of the app that has the keyboard focus, else its main or first window
func focusedWindow() -> AXUIElement? {
    var app: AXUIElement?
    if let focused = attribute(systemWideElement(), kAXFocusedApplicationAttribute),
       CFGetTypeID(focused) == AXUIElementGetTypeID() {
        app = (focused as! AXUIElement)
    } else if let front = NSWorkspace.shared.frontmostApplication {
        app = AXUIElementCreateApplication(front.processIdentifier)
    }
    guard let app else { return nil }
    for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
        if let window = attribute(app, name), CFGetTypeID(window) == AXUIElementGetTypeID() {
            return (window as! AXUIElement)
        }
    }
    return (attribute(app, kAXWindowsAttribute) as? [AXUIElement])?.first
}

struct WindowCandidate {
    let title: String
    let frame: CGRect
}

/// Index of the accessibility window that is the CoreGraphics window with this title and frame:
/// title and frame first, then the title if only one window has it, then the frame if only one
/// window has it (a maximized window shares its frame with others). The public Accessibility API
/// has no window IDs to compare.
func matchWindow(_ candidates: [WindowCandidate], title: String, frame: CGRect) -> Int? {
    func near(_ other: CGRect) -> Bool {
        abs(other.minX - frame.minX) <= 1 && abs(other.minY - frame.minY) <= 1
            && abs(other.width - frame.width) <= 1 && abs(other.height - frame.height) <= 1
    }
    if let index = candidates.firstIndex(where: { $0.title == title && near($0.frame) }) { return index }
    let titled = candidates.indices.filter { candidates[$0].title == title }
    if titled.count == 1 { return titled[0] }
    let placed = candidates.indices.filter { near(candidates[$0].frame) }
    return placed.count == 1 ? placed[0] : nil
}

/// Which CoreGraphics window shows an accessibility window: its index, none, or several that the
/// frame does not tell apart
enum OnScreenMatch: Equatable {
    case window(Int)
    case none
    case several
}

/// The CoreGraphics window that shows an accessibility window: title and frame first, then the
/// frame if only one window has it. Unlike matchWindow never by title alone, which would count a
/// minimized window as on screen next to an on-screen one of the same title.
func matchOnScreen(_ candidates: [WindowCandidate], title: String, frame: CGRect) -> OnScreenMatch {
    func near(_ other: CGRect) -> Bool {
        abs(other.minX - frame.minX) <= 1 && abs(other.minY - frame.minY) <= 1
            && abs(other.width - frame.width) <= 1 && abs(other.height - frame.height) <= 1
    }
    if let index = candidates.firstIndex(where: { $0.title == title && near($0.frame) }) { return .window(index) }
    let placed = candidates.indices.filter { near(candidates[$0].frame) }
    switch placed.count {
    case 0: return .none
    case 1: return .window(placed[0])
    default: return .several
    }
}

func cgBounds(_ info: [String: Any]) -> CGRect {
    (info[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
}

/// A window's bounds in whole points, as the window list reports them. The values are CGFloats;
/// read as Int, one with a fraction came out nil and so 0. The origin is rounded down, also left
/// of or above the main display, where it is negative
func wholeBounds(_ info: [String: Any]) -> (x: Int, y: Int, width: Int, height: Int) {
    let frame = cgBounds(info)
    return (Int(frame.minX.rounded(.down)), Int(frame.minY.rounded(.down)), Int(frame.width), Int(frame.height))
}

/// The one of the app's on-screen CoreGraphics windows that shows an accessibility window
/// (matchOnScreen): its window ID and its title in the window list (empty without Screen
/// Recording), nil where none does. Throws where the window's frame or the window list cannot be
/// read, and where several of the app's windows have the frame and no title tells them apart
/// (two maximized windows without Screen Recording): the window may be either, or lie on another
/// Space behind both. The list holds all layers, so a floating panel counts, and frames and owners
/// need no Screen Recording permission, only titles do.
func onScreenWindow(of window: AXUIElement, title: String, pid: pid_t) throws -> (id: Int, title: String)? {
    guard let origin = pointValue(attribute(window, kAXPositionAttribute)),
          let size = sizeValue(attribute(window, kAXSizeAttribute)),
          let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        throw CommandError(reason: "the window's frame or the window list cannot be read")
    }
    let own = list.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }
    let candidates = own.map { WindowCandidate(title: $0[kCGWindowName as String] as? String ?? "", frame: cgBounds($0)) }
    switch matchOnScreen(candidates, title: title, frame: CGRect(origin: origin, size: size)) {
    case .window(let index):
        guard let id = own[index][kCGWindowNumber as String] as? Int else { return nil }
        return (id, candidates[index].title)
    case .none:
        return nil
    case .several:
        throw CommandError(reason: "several of the app's windows have the window's frame")
    }
}

/// The title active reports: the Accessibility API's, else the paired window's in the window list,
/// which desktop_windows shows. TextEdit's save sheet has none in the Accessibility API, but the
/// window list calls it "Sichern" (measured on 27.2).
func shownTitle(ax: String, listed: String?) -> String {
    ax.isEmpty ? listed ?? "" : ax
}

/// Whether an app's accessibility window is on screen, and its CoreGraphics window ID if so; nil
/// where that cannot be told. Not on screen: minimized, its app hidden, or on another Space (no
/// on-screen window of the app has its frame).
func placement(of window: AXUIElement, app: NSRunningApplication) -> (onScreen: Bool, windowId: Int?)? {
    if app.isHidden { return (false, nil) }
    if (attribute(window, kAXMinimizedAttribute) as? NSNumber)?.boolValue == true { return (false, nil) }
    let title = attribute(window, kAXTitleAttribute) as? String ?? ""
    do {
        let shown = try onScreenWindow(of: window, title: title, pid: app.processIdentifier)
        return (shown != nil, shown?.id)
    } catch {
        return nil
    }
}

struct ActiveEntry: Encodable {
    /// The CoreGraphics window ID, where an on-screen window of the app shows the window
    let id: Int?
    /// Empty for a window without a title, such as many dialogs
    let title: String
    let processName: String
}

/// The window that receives keyboard input: the focused window of the app the system-wide element
/// names as having the keyboard focus. nil where nothing has the focus or the app with it has no
/// focused window (a menu bar app). Throws where it cannot be told, so a caller that guards input
/// refuses instead of guessing. On the lock screen it is loginwindow's window (measured). The
/// public Accessibility API has no window IDs; the ID comes from pairing the window with the app's
/// on-screen windows (onScreenWindow). Measured on 27.2: with TextEdit's save sheet open the
/// focused window is the sheet (AXSheet), not the document; with Spotlight open it is a system
/// dialog of the process "Siri", while NSWorkspace and the topmost window still named TextEdit.
func activeWindow() throws -> ActiveEntry? {
    var app: AnyObject?
    let appError = AXUIElementCopyAttributeValue(systemWideElement(), kAXFocusedApplicationAttribute as CFString, &app)
    switch focusKind(appError) {
    case .nothing: return nil
    case .unknown: throw CommandError(reason: "the app with the keyboard focus cannot be read (AX error \(appError.rawValue))")
    case .found: break
    }
    guard let app, CFGetTypeID(app) == AXUIElementGetTypeID() else {
        throw CommandError(reason: "the app with the keyboard focus cannot be read")
    }
    let appElement = app as! AXUIElement
    var focused: AnyObject?
    let windowError = AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focused)
    switch focusKind(windowError) {
    case .nothing: return nil
    case .unknown: throw CommandError(reason: "the focused window cannot be read (AX error \(windowError.rawValue))")
    case .found: break
    }
    guard let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else {
        throw CommandError(reason: "the focused window cannot be read")
    }
    let window = focused as! AXUIElement
    var pid: pid_t = 0
    AXUIElementGetPid(appElement, &pid)
    // A window without a title has an empty one, none (kAXErrorNoValue) or no such attribute; any
    // other error (an app that stopped answering) must not pass for a window without a title
    var titleValue: AnyObject?
    let titleError = AXUIElementCopyAttributeValue(window, kAXTitleAttribute as CFString, &titleValue)
    if focusKind(titleError) == .unknown && titleError != .attributeUnsupported {
        throw CommandError(reason: "the focused window's title cannot be read (AX error \(titleError.rawValue))")
    }
    let title = titleValue as? String ?? ""
    let processName = attribute(appElement, kAXTitleAttribute) as? String
        ?? NSRunningApplication(processIdentifier: pid)?.localizedName ?? "process \(pid)"
    // Without a paired window it still guards input by its title from the Accessibility API
    let shown = try? onScreenWindow(of: window, title: title, pid: pid)
    return ActiveEntry(id: shown?.id, title: shownTitle(ax: title, listed: shown?.title), processName: processName)
}

/// `frame <windowId>`: where a window lies now, in whole points as the window list gives them, or
/// null where it is not on screen (closed, minimized, its app hidden, on another Space). A ref click
/// compares it with the frame at the read, to follow a window that moved. CoreGraphics answers fresh
/// in the long-running helper (active pairs windows through it there); only AppKit's NSWorkspace
/// keeps a stale state without a run loop, and this does not touch it.
func frameJSON(_ id: CGWindowID) -> String {
    guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first,
          (info[kCGWindowIsOnscreen as String] as? Bool) == true else { return "null" }
    let bounds = wholeBounds(info)
    return "{\"x\":\(bounds.x),\"y\":\(bounds.y),\"width\":\(bounds.width),\"height\":\(bounds.height)}"
}

/// `active`: the window with the keyboard focus as JSON, or null
func activeJSON() throws -> String {
    guard let entry = try activeWindow() else { return "null" }
    return String(decoding: try JSONEncoder().encode(entry), as: UTF8.self)
}

/// Whether the window list marks a window as focused: the window with the keyboard focus where the
/// Accessibility API tells it, so none where no window has the focus or the focused one is not a
/// listed window (a dialog without a title). Where it cannot tell (no permission), every window of
/// the frontmost app, as the list did before.
func isFocused(windowId: Int, owner: String, focus: Result<ActiveEntry?, Error>, frontApp: String) -> Bool {
    switch focus {
    case .success(let active): return active?.id == windowId
    case .failure: return owner == frontApp
    }
}

/// The accessibility window behind a CoreGraphics window ID, as the window list reports it
func window(withId id: CGWindowID) throws -> AXUIElement {
    guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first,
          let pid = info[kCGWindowOwnerPID as String] as? Int else {
        throw CommandError(reason: "window \(id) no longer exists")
    }
    let owner = info[kCGWindowOwnerName as String] as? String ?? "process \(pid)"
    let title = info[kCGWindowName as String] as? String ?? ""
    let bounds = cgBounds(info)

    var listed: AnyObject?
    let listError = AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid_t(pid)), kAXWindowsAttribute as CFString, &listed)
    let windows = listed as? [AXUIElement] ?? []
    let candidates = windows.map { window in
        WindowCandidate(
            title: attribute(window, kAXTitleAttribute) as? String ?? "",
            frame: CGRect(
                origin: pointValue(attribute(window, kAXPositionAttribute)) ?? .zero,
                size: sizeValue(attribute(window, kAXSizeAttribute)) ?? .zero
            )
        )
    }
    guard let index = matchWindow(candidates, title: title, frame: bounds) else {
        let found = listError == .success ? "\(windows.count) windows there" : "AX error \(listError.rawValue)"
        throw CommandError(reason: "window \"\(title)\" of \(owner) is not in its accessibility tree (\(found))")
    }
    return windows[index]
}

/// What a name means among running apps
enum AppMatch: Equatable {
    case found(Int)
    case none
    case several([String])
}

/// The app a name means, each app given by the names it answers to (its shown name first): an app
/// with exactly that name (ignoring case), else the one app with a name containing it. Several
/// instances of one app count as one; several different apps are refused, also for an exact name
/// that apps share (executables named "Electron").
func matchApp(_ apps: [[String]], _ name: String) -> AppMatch {
    let needle = comparable(name)
    // Every name contains the empty string
    guard !needle.isEmpty else { return .none }
    func pick(_ indices: [Int]) -> AppMatch? {
        guard let first = indices.first else { return nil }
        var distinct: [String] = []
        for index in indices where !distinct.contains(apps[index].first ?? "") { distinct.append(apps[index].first ?? "") }
        return distinct.count == 1 ? .found(first) : .several(distinct)
    }
    return pick(apps.indices.filter { apps[$0].contains { comparable($0) == needle } })
        ?? pick(apps.indices.filter { apps[$0].contains { comparable($0).contains(needle) } })
        ?? .none
}

/// A name as compared: lowercased, without invisible characters such as the soft hyphen that
/// macOS 27.2 puts into "System\u{AD}einstellungen" or zero-width spaces and joiners
func comparable(_ name: String) -> String {
    let visible = name.unicodeScalars.filter { scalar in
        switch scalar.value {
        case 0xAD, 0x200B...0x200F, 0x202A...0x202E, 0x2060, 0x2066...0x2069, 0xFEFF: return false
        default: return true
        }
    }
    return String(String.UnicodeScalarView(visible)).lowercased()
}

/// The names an app answers to: the shown one, then those of its bundle and executable, which
/// stay English where the shown one is localized (System Events showed "System Settings")
func appNames(_ app: NSRunningApplication) -> [String] {
    var names: [String] = []
    let candidates = [
        app.localizedName,
        app.bundleURL?.deletingPathExtension().lastPathComponent,
        app.executableURL?.lastPathComponent,
    ]
    for case let name? in candidates where !name.isEmpty && !names.contains(name) { names.append(name) }
    return names
}

/// A running app's focused window, else its main or first one; minimized and hidden windows count.
/// Regular apps first: accessory ones, such as an app's "Web Content" or "Networking" helpers,
/// only when no regular app matches, so they neither crowd an error nor win over a real app.
/// Exit code 4 when no app has the name, so the caller can try it as a window title.
func appWindow(named name: String) throws -> (window: AXUIElement, app: NSRunningApplication) {
    let running = NSWorkspace.shared.runningApplications
    var apps = running.filter { $0.activationPolicy == .regular }
    var names = apps.map(appNames)
    if matchApp(names, name) == .none {
        apps = running.filter { $0.activationPolicy == .accessory }
        names = apps.map(appNames)
    }
    switch matchApp(names, name) {
    case .none:
        fail("no running app named \"\(name)\"", code: 4)
    case .several(let found):
        throw CommandError(reason: "App name \"\(name)\" matches \(found.count) apps: "
            + found.map { "\"\($0)\"" }.joined(separator: ", ") + ". Pass the whole app name or a window title.")
    case .found(let index):
        let app = AXUIElementCreateApplication(apps[index].processIdentifier)
        for attributeName in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            if let window = attribute(app, attributeName), CFGetTypeID(window) == AXUIElementGetTypeID() {
                return (window as! AXUIElement, apps[index])
            }
        }
        if let first = (attribute(app, kAXWindowsAttribute) as? [AXUIElement])?.first { return (first, apps[index]) }
        throw CommandError(reason: "\(names[index].first ?? name) has no window")
    }
}

/// Which window `ui` reads
enum TreeTarget {
    case focused
    case window(CGWindowID)
    case app(String)
}

/// The tree of one window as a JSON array
func uiTreeJSON(depth: Int, target: TreeTarget) throws -> String {
    // Finding the window keeps the default timeout of 6 s per request: the first requests to an app
    // took up to about 2 s once, and with the tree's 2 s below the window list came back empty
    let root: AXUIElement?
    var owner: NSRunningApplication?
    switch target {
    case .focused: root = focusedWindow()
    case .window(let id): root = try window(withId: id)
    case .app(let name): (root, owner) = try appWindow(named: name)
    }
    guard let root else { return "[]" }
    // A window that cannot be read at all is an error, not a tree of one empty element
    var probe: CFArray?
    let rootError = AXUIElementCopyMultipleAttributeValues(root, treeAttributes, [], &probe)
    guard rootError == .success else {
        throw CommandError(reason: "the window cannot be read (AX error \(rootError.rawValue))")
    }
    // Then a hung app must not stall the read for 6 s per element
    _ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2)

    let budget = TreeBudget()
    var tree = readElement(root, depth: 0, maxDepth: depth, budget: budget)
    // The window's ID in the window list, so a ref click can look up where the window lies now
    switch target {
    case .focused:
        // Paired with the app's on-screen windows as active pairs it; none where that fails
        var pid: pid_t = 0
        AXUIElementGetPid(root, &pid)
        let title = attribute(root, kAXTitleAttribute) as? String ?? ""
        tree?.windowId = (try? onScreenWindow(of: root, title: title, pid: pid))?.id
    case .window(let id):
        tree?.windowId = Int(id)
    case .app:
        // A window the helper chose itself: the caller cannot know where it lies
        if let owner, let placed = placement(of: root, app: owner) {
            tree?.onScreen = placed.onScreen
            tree?.windowId = placed.windowId
        }
    }
    if budget.truncated {
        FileHandle.standardError.write(Data("mac_helper: tree truncated, not all elements are included\n".utf8))
    }
    let data = try JSONEncoder().encode(tree.map { [$0] } ?? [])
    return String(decoding: data, as: UTF8.self)
}

/// Print the reason on stderr and end with this exit code
func fail(_ reason: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data("\(reason)\n".utf8))
    exit(code)
}

/// `ui <depth> [<windowId> | app <name>]`
func runTreeQuery(_ arguments: [String]) -> Never {
    guard let depth = Int(arguments[1]), (1...50).contains(depth) else {
        fail("depth must be a whole number from 1 to 50", code: 2)
    }
    var target = TreeTarget.focused
    if arguments.count == 3 {
        guard let id = CGWindowID(arguments[2]) else { fail("window ID must be a number", code: 2) }
        target = .window(id)
    } else if arguments.count == 4 {
        guard arguments[2] == "app", !arguments[3].isEmpty else { fail("expected app <name>", code: 2) }
        target = .app(arguments[3])
    }
    // Without the permission every request fails without saying why
    guard AXIsProcessTrusted() else { fail("accessibility permission not granted", code: 3) }
    do {
        print(try uiTreeJSON(depth: depth, target: target))
        exit(0)
    } catch let error as CommandError {
        fail(error.reason, code: 1)
    } catch {
        fail("\(error)", code: 1)
    }
}

/// Checks of the parts that need no screen, run by CI: `mac_helper selftest` prints "ok" or the failures
func selftest() -> [String] {
    var failures: [String] = []
    func expect(_ button: Substring, _ down: CGEventType, _ up: CGEventType, _ number: CGMouseButton) {
        guard let events = buttonEvents(button) else {
            failures.append("\(button) click is not known")
            return
        }
        if events.down != down || events.up != up || events.button != number {
            failures.append("\(button) click posts types \(events.down.rawValue)/\(events.up.rawValue) with button \(events.button.rawValue), expected \(down.rawValue)/\(up.rawValue) with button \(number.rawValue)")
        }
    }
    expect("left", .leftMouseDown, .leftMouseUp, .left)
    expect("right", .rightMouseDown, .rightMouseUp, .right)
    // A middle click needs the "other" event types; with left ones it arrives as a left click
    expect("middle", .otherMouseDown, .otherMouseUp, .center)
    if buttonEvents("thumb") != nil {
        failures.append("unknown button thumb is accepted")
    }

    // Which accessibility window is the CoreGraphics window with this title and frame
    let left = CGRect(x: 0, y: 39, width: 900, height: 1000)
    let right = CGRect(x: 900, y: 39, width: 900, height: 1000)
    func expectMatch(_ what: String, _ candidates: [WindowCandidate], _ title: String, _ frame: CGRect, _ expected: Int?) {
        let found = matchWindow(candidates, title: title, frame: frame)
        if found != expected {
            failures.append("window match \(what): got \(found.map(String.init) ?? "none"), expected \(expected.map(String.init) ?? "none")")
        }
    }
    let twins = [WindowCandidate(title: "Unbenannt", frame: left), WindowCandidate(title: "Unbenannt", frame: right)]
    expectMatch("identical titles, told apart by frame", twins, "Unbenannt", right, 1)
    expectMatch("identical titles, frame matching none", twins, "Unbenannt", .zero, nil)
    expectMatch("moved since the window list", [WindowCandidate(title: "Notizen", frame: left)], "Notizen",
                right.offsetBy(dx: 5, dy: 5), 0)
    expectMatch("title changed, frame unique", [WindowCandidate(title: "Notizen - Bearbeitet", frame: left),
                                                WindowCandidate(title: "Bericht", frame: right)], "Notizen", left, 0)
    let maximized = [WindowCandidate(title: "a.md", frame: left), WindowCandidate(title: "b.md", frame: left)]
    expectMatch("shared frame, other title", maximized, "c.md", left, nil)
    expectMatch("shared frame, matching title", maximized, "b.md", left, 1)
    expectMatch("within a point of the frame", [WindowCandidate(title: "x", frame: left)], "x",
                left.offsetBy(dx: 0.5, dy: -0.5), 0)

    // Which running app a name means. Each app answers to its localized name and its bundle or
    // executable name: VS Code runs as "Code" next to "Code - Insiders", both from an executable
    // named "Electron", and System Settings shows as "Systemeinstellungen" on a German system.
    func expectApp(_ what: String, _ apps: [[String]], _ name: String, _ expected: AppMatch) {
        let found = matchApp(apps, name)
        if found != expected { failures.append("app match \(what): got \(found), expected \(expected)") }
    }
    let apps = [["Code", "Electron"], ["Code - Insiders", "Electron"], ["TextEdit"], ["Systemeinstellungen", "System Settings"]]
    expectApp("exact name before a longer one", apps, "code", .found(0))
    expectApp("part of two names", apps, "Cod", .several(["Code", "Code - Insiders"]))
    expectApp("part of one name", apps, "insiders", .found(1))
    expectApp("no such app", apps, "Excel", .none)
    expectApp("two instances of one app", [["Code"], ["Code"], ["TextEdit"]], "Cod", .found(0))
    expectApp("the English name of a localized app", apps, "system settings", .found(3))
    expectApp("part of the English name", apps, "Settings", .found(3))
    expectApp("an executable name that two apps share", apps, "Electron", .several(["Code", "Code - Insiders"]))
    // macOS 27.2 shows it with a soft hyphen: "System\u{AD}einstellungen"
    expectApp("a name with a soft hyphen in it", [["System\u{AD}einstellungen", "System Settings"]],
              "systemeinstellungen", .found(0))
    expectApp("a name with a direction mark in it", [["\u{200E}TextEdit"]], "textedit", .found(0))
    expectApp("a name of invisible characters only", apps, "\u{AD}\u{200B}", .none)

    // Whether an accessibility window is on screen: one of the app's on-screen CoreGraphics windows
    // (all layers) has its frame. A title alone must not do: a minimized "Unbenannt" next to an
    // on-screen "Unbenannt" would count as on screen.
    func expectOnScreen(_ what: String, _ candidates: [WindowCandidate], _ title: String, _ frame: CGRect, _ expected: OnScreenMatch) {
        let found = matchOnScreen(candidates, title: title, frame: frame)
        if found != expected { failures.append("on screen \(what): got \(found), expected \(expected)") }
    }
    expectOnScreen("same title elsewhere", [WindowCandidate(title: "Unbenannt", frame: right)], "Unbenannt", left, .none)
    expectOnScreen("title and frame", twins, "Unbenannt", right, .window(1))
    expectOnScreen("frame without titles (no Screen Recording)",
                   [WindowCandidate(title: "", frame: left), WindowCandidate(title: "", frame: right)], "Notizen", right, .window(1))
    // Two maximized windows of one app without Screen Recording: the window may be either, or lie on
    // another Space behind both, so whether it is on screen cannot be told
    expectOnScreen("a frame two untitled windows share", [WindowCandidate(title: "", frame: left),
                                                          WindowCandidate(title: "", frame: left)], "Notizen", left, .several)

    // A window's bounds in the window list are CGFloats: read as Int, a value with a fraction
    // becomes nil, and so 0, which puts an image-ID click on a window screenshot far off
    func expectWhole(_ what: String, _ frame: CGRect, _ expected: (Int, Int, Int, Int)) {
        let found = wholeBounds([kCGWindowBounds as String: frame.dictionaryRepresentation])
        if found != expected { failures.append("window bounds \(what): got \(found), expected \(expected)") }
    }
    expectWhole("in whole points", CGRect(x: 224, y: 121, width: 586, height: 488), (224, 121, 586, 488))
    expectWhole("on half points", CGRect(x: 607.5, y: 150.5, width: 586.5, height: 488.5), (607, 150, 586, 488))
    expectWhole("left of the main display", CGRect(x: -1200.5, y: -0.5, width: 800, height: 600), (-1201, -1, 800, 600))

    // How a key press releases its modifiers: one flagsChanged per modifier, the last with no flags
    func expectRelease(_ what: String, _ flags: CGEventFlags, _ expected: [(CGKeyCode, UInt64)]) {
        let found = releaseSteps(flags).map { ($0.keyCode, $0.flags.rawValue) }
        if !found.elementsEqual(expected, by: ==) { failures.append("release \(what): got \(found), expected \(expected)") }
    }
    let arrow: CGEventFlags = [.maskNumericPad, .maskSecondaryFn]
    expectRelease("of cmd", .maskCommand, [(55, 0)])
    expectRelease("of cmd+shift", [.maskCommand, .maskShift], [(55, CGEventFlags.maskShift.rawValue), (56, 0)])
    expectRelease("of ctrl+left", arrow.union(.maskControl), [(59, 0)])
    expectRelease("of a bare arrow key", arrow, [(56, 0)])
    expectRelease("of a key without flags", [], [])

    // Which key events type a text: one scalar each, a surrogate pair in one event
    let units = typingUnits("Gü🎉")
    if units != [[0x47], [0xFC], [0xD83C, 0xDF89]] { failures.append("typing units of Gü🎉: got \(units)") }

    // Malformed type lines are refused before any event is made
    func expectRefused(_ line: String, _ reason: String) {
        do {
            _ = try run(line)
            failures.append("\"\(line)\" was accepted")
        } catch let error as CommandError {
            if !error.reason.contains(reason) { failures.append("\"\(line)\": \(error.reason)") }
        } catch {
            failures.append("\"\(line)\": \(error)")
        }
    }
    expectRefused("type QQ==", "type needs")
    expectRefused("type !!! 0", "base64")
    expectRefused("type QQ== 4294968", "at most 1000 ms")
    expectRefused("type QQ== -1", "out of range")

    // What an answer about the keyboard focus means: nothing focused only for kAXErrorNoValue;
    // every other error must make a guarded input refuse, not pass
    func expectFocus(_ error: AXError, _ expected: FocusKind) {
        let found = focusKind(error)
        if found != expected { failures.append("focus answer \(error.rawValue): got \(found), expected \(expected)") }
    }
    expectFocus(.success, .found)
    expectFocus(.noValue, .nothing)
    expectFocus(.cannotComplete, .unknown)
    expectFocus(.apiDisabled, .unknown)

    // Which listed windows the window list marks as focused: one, not every window of the app
    let dialogFocused = ActiveEntry(id: 7, title: "", processName: "TextEdit")
    func expectFocused(_ what: String, _ windowId: Int, _ owner: String, _ focus: Result<ActiveEntry?, Error>, _ expected: Bool) {
        if isFocused(windowId: windowId, owner: owner, focus: focus, frontApp: "TextEdit") != expected {
            failures.append("focused mark \(what): expected \(expected)")
        }
    }
    expectFocused("the focused window", 7, "TextEdit", .success(dialogFocused), true)
    expectFocused("another window of the focused app", 8, "TextEdit", .success(dialogFocused), false)
    expectFocused("nothing focused", 8, "TextEdit", .success(nil), false)
    expectFocused("a focused window without an ID", 0, "TextEdit",
                  .success(ActiveEntry(id: nil, title: "", processName: "TextEdit")), false)
    expectFocused("no answer, a window of the frontmost app", 8, "TextEdit", .failure(CommandError(reason: "no permission")), true)
    expectFocused("no answer, a window of another app", 9, "Safari", .failure(CommandError(reason: "no permission")), false)

    // The title active reports: TextEdit's save sheet has none in the Accessibility API, but the
    // window list, and so desktop_windows, calls it "Sichern" (measured on 27.2)
    func expectTitle(_ what: String, _ ax: String, _ listed: String?, _ expected: String) {
        let found = shownTitle(ax: ax, listed: listed)
        if found != expected { failures.append("title \(what): got \"\(found)\", expected \"\(expected)\"") }
    }
    expectTitle("of a sheet, from the window list", "", "Sichern", "Sichern")
    expectTitle("from the Accessibility API first", "Ohne Titel", "Ohne Titel - Bearbeitet", "Ohne Titel")
    expectTitle("without a paired window", "", nil, "")
    expectTitle("without Screen Recording (no listed titles)", "", "", "")
    return failures
}

/// Answers are one line each; nothing in them may start a second one
func oneLine(_ text: String) -> String {
    text.components(separatedBy: CharacterSet(charactersIn: "\r\n\u{2028}\u{2029}")).joined(separator: " ")
}

/// Run one command of the long-running helper; returns the answer of a question (active, frame), nil for events
func run(_ line: String) throws -> String? {
    let parts = line.split(separator: " ")
    switch parts.first {
    case "active":
        guard parts.count == 1 else { throw CommandError(reason: "active takes no arguments") }
        return try activeJSON()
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
    case "frame":
        guard parts.count == 2 else { throw CommandError(reason: "frame needs <windowId>") }
        return frameJSON(try integer(parts, 1, as: CGWindowID.self))
    case "release":
        guard parts.count == 2 else { throw CommandError(reason: "release needs <flags>") }
        release(CGEventFlags(rawValue: try integer(parts, 1, as: UInt64.self)), at: .cgSessionEventTap)
    case "type":
        guard parts.count == 3 else { throw CommandError(reason: "type needs <base64 text> <delayMs>") }
        guard let data = Data(base64Encoded: String(parts[1])), let text = String(data: data, encoding: .utf8) else {
            throw CommandError(reason: "type needs its text as base64 encoded UTF-8")
        }
        // CoDriver pauses 0 or 50 ms; a larger number would overflow usleep's microseconds
        let delayMs = try integer(parts, 2, as: UInt32.self)
        guard delayMs <= 1000 else { throw CommandError(reason: "type pauses at most 1000 ms between characters") }
        try type(text, delayMs: delayMs)
    default:
        throw CommandError(reason: "unknown command \(parts.first ?? "(empty)")")
    }
    return nil
}

// One-shot query
let arguments = Array(CommandLine.arguments.dropFirst())
if let query = arguments.first {
    switch (query, arguments.count) {
    case ("windows", 1):
        print(windowListJSON())
    case ("active", 1):
        // Without the permission every request fails without saying why
        guard AXIsProcessTrusted() else { fail("accessibility permission not granted", code: 3) }
        do {
            print(try activeJSON())
        } catch let error as CommandError {
            fail(error.reason, code: 1)
        } catch {
            fail("\(error)", code: 1)
        }
    case ("activate", 2):
        print(activate(arguments[1]))
    case ("displays", 1):
        print(displaysJSON())
    case ("screen-access", 1):
        // Whether the app CoDriver runs in may record the screen; asks nothing, unlike
        // CGRequestScreenCaptureAccess, which would put up the system's dialog
        print(CGPreflightScreenCaptureAccess() ? "granted" : "denied")
    case ("ui", 2), ("ui", 3), ("ui", 4):
        runTreeQuery(arguments)
    case ("selftest", 1):
        let failures = selftest()
        print(failures.isEmpty ? "ok" : failures.joined(separator: "\n"))
        exit(failures.isEmpty ? 0 : 1)
    default:
        FileHandle.standardError.write(Data("usage: mac_helper [windows | active | displays | screen-access | activate <name> | ui <depth> [<windowId> | app <name>] | selftest]\n".utf8))
        exit(2)
    }
    exit(0)
}

// Long-running event loop
// The server waits 5 s for an answer; an app that does not answer the Accessibility API must not
// take all of it (the default timeout is 6 s per request). 2 s, as the tree read uses.
_ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2)
while let line = readLine() {
    do {
        if let answer = try run(line) {
            print("ok \(oneLine(answer))")
        } else {
            print("ok")
        }
    } catch let error as CommandError {
        print("error \(oneLine(error.reason))")
    } catch {
        print("error \(oneLine("\(error)"))")
    }
}
