// macOS: draws a bluish glow along the edges of every display while CoDriver is working.
//
// Controlled by the MCP server over stdin, one command per line: "show" or "hide".
// Exits when stdin is closed, so the border can never outlive the server.
//
// One borderless, transparent window per display, above the menu bar and full-screen apps:
// - it ignores the mouse, so every click passes through to whatever is underneath;
// - the process is background-only (.prohibited), so the border never takes the focus and
//   never becomes the frontmost application (desktop_windows reports that one);
// - its window level keeps it out of desktop_windows, which lists layer 0 only;
// - sharingType .none asks screen capture to leave it out of screenshots.
//
// Run by the Swift interpreter (`swift activity_overlay.swift`), like CoDriver's other
// macOS snippets, so nothing has to be compiled at install time.

import AppKit

let color = NSColor(srgbRed: 0.16, green: 0.47, blue: 1.0, alpha: 1) // same blue as on Linux
let glowWidth: CGFloat = 14 // points; fades from the screen edge inwards
let glowAlpha: CGFloat = 0.8

/// Four gradients along the edges, opaque-ish at the edge and clear towards the middle
final class GlowView: NSView {
    override func draw(_ dirtyRect: NSRect) {
        guard let gradient = NSGradient(
            starting: color.withAlphaComponent(glowAlpha),
            ending: color.withAlphaComponent(0)
        ) else { return }
        let b = bounds
        // NSGradient angles: 0 runs left to right, 90 bottom to top; it starts at the edge
        gradient.draw(in: NSRect(x: b.minX, y: b.minY, width: glowWidth, height: b.height), angle: 0)
        gradient.draw(in: NSRect(x: b.maxX - glowWidth, y: b.minY, width: glowWidth, height: b.height), angle: 180)
        gradient.draw(in: NSRect(x: b.minX, y: b.minY, width: b.width, height: glowWidth), angle: 90)
        gradient.draw(in: NSRect(x: b.minX, y: b.maxY - glowWidth, width: b.width, height: glowWidth), angle: 270)
    }
}

final class Overlay {
    private var windows: [NSWindow] = []
    private var visible = false

    func show() {
        guard !visible else { return }
        visible = true
        rebuild()
    }

    func hide() {
        visible = false
        rebuild()
    }

    /// Built on every show and whenever the displays change, so new or rearranged ones are covered
    func rebuild() {
        for window in windows { window.orderOut(nil) }
        windows = visible ? NSScreen.screens.map(Overlay.window(for:)) : []
    }

    private static func window(for screen: NSScreen) -> NSWindow {
        // Without a screen argument the content rect is in global coordinates
        let window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.level = .screenSaver
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        window.sharingType = .none
        window.isExcludedFromWindowsMenu = true
        window.isReleasedWhenClosed = false
        window.contentView = GlowView(frame: NSRect(origin: .zero, size: screen.frame.size))
        window.setFrame(screen.frame, display: true)
        // Shows the window without activating the app
        window.orderFrontRegardless()
        return window
    }
}

let app = NSApplication.shared
// Background-only: no Dock icon, no menu bar, and macOS never makes it the active app.
// Not .accessory: switching to it turns the process into a UI app, which macOS activates,
// so the border would take the keyboard focus (measured on macOS 27.2). An unbundled
// process starts as .prohibited anyway; set explicitly so this does not hang on a default.
app.setActivationPolicy(.prohibited)

let overlay = Overlay()

NotificationCenter.default.addObserver(
    forName: NSApplication.didChangeScreenParametersNotification,
    object: nil,
    queue: .main
) { _ in
    overlay.rebuild()
}

// stdin is read on its own thread; AppKit is only touched on the main thread
Thread.detachNewThread {
    while let line = readLine() {
        let command = line.trimmingCharacters(in: .whitespaces)
        DispatchQueue.main.async {
            switch command {
            case "show": overlay.show()
            case "hide": overlay.hide()
            default: break
            }
        }
    }
    // End of file: the server is gone, and the windows go with the process
    exit(0)
}

app.run()
