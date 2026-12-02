# CoDriver MCP

**AI-powered Desktop Automation via Model Context Protocol**

CoDriver is an MCP server that gives Claude control over any desktop application. It captures screenshots, reads accessibility trees, performs OCR, and injects mouse/keyboard input - enabling real-time human-AI collaboration on the desktop.

> What "Claude in Chrome" is for the browser, CoDriver is for the entire desktop.

## Features

| Tool | Description |
|------|-------------|
| `desktop_screenshot` | Capture full desktop, window, or specific monitor (PNG/JPEG) |
| `desktop_click` | Click at coordinates or by element ref |
| `desktop_type` | Type text at cursor or into a specific element |
| `desktop_key` | Press key combinations (`ctrl+c`, `alt+tab`, `f5`) |
| `desktop_scroll` | Scroll in any direction at position |
| `desktop_drag` | Drag & drop between coordinates or element refs |
| `desktop_windows` | List and focus application windows |
| `desktop_read_ui` | Read accessibility tree with ref IDs |
| `desktop_find` | Find UI elements by name, role, or value |
| `desktop_launch` | Launch, quit, or check status of applications |
| `desktop_ocr` | Extract text from screen via OCR (tesseract.js) |
| `desktop_displays` | List connected monitors for multi-display capture |

## Platform Support

| Platform | Status | Mouse/Keyboard | Window Mgmt | Accessibility | Screenshots | OCR |
|----------|--------|---------------|-------------|---------------|-------------|-----|
| **macOS** | Supported | Swift/CGEvent + robotjs | Swift/CoreGraphics | Swift helper, Accessibility API | `screencapture` | tesseract.js |
| **Windows** | Supported | robotjs, cursor via Win32 `SetCursorPos`, text via `SendInput` | PowerShell + Win32 P/Invoke | PowerShell + UI Automation | PowerShell + GDI | tesseract.js |
| **Linux (X11)** | Supported | robotjs (XTest), xdotool for text | wmctrl + xdotool + xwininfo/xprop | AT-SPI via pyatspi | screenshot-desktop (ImageMagick) | tesseract.js |
| Linux (Wayland) | Not supported | - | - | - | - | - |

## Quick Start

### Prerequisites

- **Node.js** 22+ (tested on 22 and 24)
- **macOS**, **Windows 10/11** or **Linux with an X11 session** (developed on Linux Mint)
- **Windows only**: Visual Studio Build Tools (for robotjs native compilation)
- **Linux only**: the command line tools listed under [Linux Setup](#linux-setup-x11)

### macOS Permissions

CoDriver requires two system permissions. Grant them in **System Settings > Privacy & Security**:

| Permission | Required for | How to grant |
|------------|-------------|--------------|
| **Screen Recording** | Screenshots, window listing | Add your terminal/IDE app |
| **Accessibility** | Mouse clicks, keyboard input, scroll, UI tree reading | Add your terminal/IDE app |

> **Tip:** If you use CoDriver from an IDE (e.g. Windsurf, VS Code), add the **IDE app** to both permission lists, then fully restart it (Cmd+Q).

### Windows Permissions

| Permission | Required for | Notes |
|------------|-------------|-------|
| **None** | Screenshots, window listing, UI tree reading | Works out of the box |
| **Admin** (optional) | Reading UI of admin-elevated processes | Run terminal as Administrator |

> **Note:** robotjs requires **Visual Studio Build Tools** to compile native modules on Windows. Install via `npm install --global windows-build-tools` or download from [Visual Studio](https://visualstudio.microsoft.com/downloads/).

**`desktop_launch`** takes a program (`notepad`), the full path of a program or shortcut, or the
exact name of a Start menu entry (`AutoCAD MEP 2027 - Deutsch (German)`). A part of a name starts
nothing and lists the entries containing it, and an entry whose program is gone is reported as
such. Programs start with the environment the Start menu would give them, not with the few
variables an MCP client passes to the server: AutoCAD MEP's licensing agent crashed with those.

### Linux Setup (X11)

CoDriver drives the desktop through standard X11 tools. Install them once:

```bash
sudo apt install wmctrl xdotool x11-utils x11-xserver-utils imagemagick libgtk-3-bin python3-pyatspi
```

| Package | Provides | Used for |
|---------|----------|----------|
| `wmctrl` | `wmctrl` | Listing, focusing and closing windows |
| `xdotool` | `xdotool` | Active window, typing text (honours the keyboard layout) |
| `x11-utils` | `xwininfo`, `xprop` | Exact window geometry including the frame |
| `x11-xserver-utils` | `xrandr` | Listing displays (via screenshot-desktop) |
| `imagemagick` | `import` | Screenshots (via screenshot-desktop) |
| `libgtk-3-bin` | `gtk-launch` | Launching applications from their desktop entry |
| `python3-pyatspi` | pyatspi | Reading the accessibility tree (AT-SPI) |

If one of them is missing, the affected tool answers with the package to install.

**Wayland is not supported.** Wayland blocks global screenshots, window management and input
injection, so every tool rejects a Wayland session with an error. Choose an X11 session at the
login screen (e.g. "Cinnamon" instead of "Cinnamon on Wayland").

Notes:

- **Accessibility** works out of the box for GTK applications. Qt applications need
  `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`, Chromium/Electron applications `--force-renderer-accessibility`;
  without it they only expose their window. Use `desktop_ocr` or screenshots for those.
- **`desktop_read_ui` only returns elements that are currently showing** (closed menus,
  inactive tabs and minimized windows have no position to click), limited to 2000 elements per call.
- **`desktop_screenshot` without `screen`** captures the primary output; `screen` (from
  `desktop_displays`) picks another monitor. To click into the image, pass its image ID as `image`
  to the click (see Screenshots and Clicks below).
- **`desktop_screenshot` with `windowTitle`** crops the screen to the window's position, so a
  window covered by another one shows what is on top. Focus it first with `desktop_windows`.
- **`desktop_launch`** accepts the name from the application menu, a desktop file ID
  (`org.gnome.Calculator`) or an executable name. `quit` closes the application's windows like
  the close button does, so it can still ask to save.

### Activity border

While CoDriver is working, a bluish glow runs along the edges of the screen, so you can see
that the desktop is in use and keep your hands off mouse and keyboard. It appears with the
first tool call and stays until 15 seconds after the last one. Clicks pass through it and it
never takes the focus.

| Platform | Drawn by | Needs | In CoDriver's screenshots |
|----------|----------|-------|---------------------------|
| macOS | `scripts/activity_overlay.swift` (AppKit) | The Swift toolchain (`xcode-select --install`), which CoDriver's mouse control needs anyway | No, the border is marked as not capturable |
| Linux (X11) | `scripts/activity_overlay.py` (GTK 3) | `python3-gi` and `gir1.2-gtk-3.0`, both part of a standard Mint/Ubuntu desktop | Yes |
| Windows | `scripts/activity_overlay.ps1` (Win32 layered windows) | Windows PowerShell 5.1, part of Windows 10 and 11 | No, the border is excluded from capture (Windows 10 version 2004 or later) |

Without its requirements, or on Linux without a compositor's transparency, CoDriver works as
before (no border, or a thin solid one). The first border of a session appears after a short
delay while the helper is compiled: a few seconds on macOS (Swift), about a second on Windows
(PowerShell).

| Variable | Effect |
|----------|--------|
| `CODRIVER_INDICATOR=off` | Disable the border |
| `CODRIVER_INDICATOR_IDLE_MS=5000` | Keep it for 5 seconds after the last tool call instead of 15 |

### Installation

```bash
git clone https://github.com/ViktorTrn/codriver-mcp.git
cd codriver-mcp
npm install
npm run build
```

### Configure in Claude Code (Local)

Add to `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "codriver": {
      "command": "node",
      "args": ["/absolute/path/to/codriver-mcp/dist/index.js"]
    }
  }
}
```

### Remote Access (HTTP Transport)

```bash
node dist/index.js --http                           # localhost:3100
node dist/index.js --http --port 8080               # custom port
node dist/index.js --http --host 0.0.0.0            # all interfaces
node dist/index.js --http --api-key YOUR_SECRET      # with authentication
```

Remote Claude Code configuration:

```json
{
  "mcpServers": {
    "codriver-remote": {
      "url": "http://your-machine:3100/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```

## Usage Examples

```
"Take a screenshot of my desktop"
-> desktop_screenshot

"Show me the TextEdit document Notizen"
-> desktop_screenshot { windowTitle: "Notizen" }

"Read the UI tree of the frontmost app"
-> desktop_read_ui

"Find the Save button"
-> desktop_find { query: "Save" }

"Click the Save button"
-> desktop_click { ref: "ref_3" }

"Drag the file to the trash"
-> desktop_drag { startRef: "ref_5", endRef: "ref_12" }

"Type into the search field"
-> desktop_type { ref: "ref_5", text: "hello world" }

"Launch Safari"
-> desktop_launch { action: "launch", appName: "Safari" }

"Read text from this area of the screen"
-> desktop_ocr { x: 100, y: 200, width: 500, height: 100 }

"Which monitors are connected?"
-> desktop_displays
```

## Accessibility-Driven Workflow

The recommended workflow mirrors Chrome's accessibility approach:

1. **Read UI** - `desktop_read_ui` returns an element tree with ref IDs
2. **Find elements** - `desktop_find` searches by name, role, or value
3. **Interact by ref** - `desktop_click { ref: "ref_1" }` or `desktop_type { ref: "ref_3", text: "..." }`

This is more reliable than coordinate-based clicking since elements are identified semantically.

On macOS `desktop_read_ui` reads one window: the focused one, or the one `windowTitle` names. An
app name reads that app's focused window, also a minimized or hidden one, and needs no Screen
Recording permission; both the shown name and the English one work ("Systemeinstellungen" and
"System Settings"). Otherwise the text is matched against window titles, by the same rules as for
window screenshots below. The tree is read through the Accessibility API in CoDriver's Swift
helper, which asks for all attributes of an element at once; a TextEdit window of 49 elements
takes about 0.2 s, where the former AppleScript route took 35 s. As on Linux, a tree stops at 2000
elements, 500 children per element and 2000 characters of text per element.

The elements of a window that lies behind others are read in full, but a click on their refs
reaches whatever lies on top. The result then names the windows in front that overlap it, or says
that the window is not on screen at all (minimized, hidden, on another Space); bring it to the
front with `desktop_windows` before clicking into it.

## Screenshots and Clicks

`desktop_screenshot` with `windowTitle` captures a single window. A window whose whole title
matches wins over windows whose titles merely contain the text. If several windows with different
titles remain, the call fails and names them instead of capturing one of them at random. Windows
with identical titles (two terminals, two untitled documents) cannot be told apart by title: the
focused one is taken, or else the first in the window list, and the result says so and where the
others are.

The text next to a screenshot gives an image ID such as `shot_3`. Pass it as `image` to
`desktop_click`, `desktop_scroll` or `desktop_drag` with x/y as pixels of that image, and CoDriver
converts them into desktop coordinates: `desktop_click { image: "shot_3", x: 130, y: 75 }`. This
works for windows and whole screens, on every monitor and at any scale; the last 20 screenshots are
kept. The text also gives the conversion itself, for clicks in desktop coordinates. `image` replaces
the former `screen` parameter of the input tools, which took pixels of an unscaled screenshot; a
call that still passes `screen` is refused rather than clicking at the bare x/y.

Without `scale` a window or screen comes at one pixel per desktop unit, which is half the pixels of
a Retina display, and no larger than every Claude model sees it as it is. Models before Opus 4.7
resize an image before they see it if an edge is longer than 1568 pixels or it has more than 1568
visual tokens, patches of 28x28 pixels (from Opus 4.7: 2576 pixels and 4784 tokens), and pixels
read off a resized image would not match. For screens the token budget is what counts: a 4K or
1920x1080 monitor comes as 1456x819 pixels, the size the API itself would resize it to, where small
text is hard to read. Capture a window, or pass `scale: 1` to get every captured pixel; an image
that models would see resized gets no image ID.

On Windows the cursor is put on the converted point by CoDriver's helper (`SetCursorPos`), because
robotjs lands one pixel short there. A drag still moves with robotjs, as input: a cursor that was
only put somewhere did not start a drag-and-drop.

On macOS the window is taken by its window ID, so windows on top of it do not show. A click still
reaches whatever lies on top, so the result then names the windows in front that overlap it; bring
the window to the front with `desktop_windows` before clicking into it. On Windows and Linux it is
cut out of its monitor, so a window covering it shows; focus it first with `desktop_windows`.

On Windows `desktop_type` sends each character as a Unicode key press and release from CoDriver's
helper. robotjs presses without releasing there, so programs that ignore repeated keys dropped the
second of two equal letters ("AppData" arrived as "ApData" in AutoCAD MEP).

## Key Combinations

| Input | Action |
|-------|--------|
| `enter` | Press Enter |
| `ctrl+c` | Copy |
| `ctrl+v` | Paste |
| `ctrl+shift+s` | Save As |
| `cmd+a` | Select All (macOS) |
| `alt+tab` | Switch Window |
| `f5` | Refresh |
| `esc` | Escape |

## Development

```bash
npm run build        # Compile TypeScript
npm run dev          # Watch mode (tsx)
npm test             # Run tests
npm run typecheck    # Type-check without emit
```

## Architecture

```
CoDriver MCP Server (Node.js/TypeScript)
  |
  +-- Transport
  |     +-- stdio (local, default)
  |     +-- Streamable HTTP/SSE (remote, --http flag)
  |
  +-- Tools (12 total)
  |     +-- desktop_screenshot   PNG/JPEG capture, multi-monitor
  |     +-- desktop_click        Mouse click (coords or ref)
  |     +-- desktop_type         Keyboard input
  |     +-- desktop_key          Key combinations
  |     +-- desktop_scroll       Scroll wheel
  |     +-- desktop_drag         Drag & drop
  |     +-- desktop_windows      Window management
  |     +-- desktop_read_ui      Accessibility tree
  |     +-- desktop_find         Element search
  |     +-- desktop_launch       App lifecycle
  |     +-- desktop_ocr          Text recognition
  |     +-- desktop_displays     Monitor listing
  |
  +-- Modules
        +-- ScreenCapture       screencapture (macOS) | C# helper, GDI (Windows) | screenshot-desktop (Linux), sharp
        +-- InputController     Swift/CGEvent (macOS) | robotjs (Windows, Linux) + C# helper for the cursor and text (Windows) + xdotool for text (Linux)
        +-- WindowManager       Swift/CoreGraphics (macOS) | C# helper, Win32 (Windows) | wmctrl+xdotool (Linux)
        +-- AccessibilityReader Swift helper, AX API (macOS) | C# helper, UIA (Windows) | pyatspi helper (Linux)
        +-- AppLauncher         AppleScript (macOS) | PowerShell (Windows) | gtk-launch+pgrep+wmctrl (Linux)
        +-- OcrEngine           tesseract.js (cross-platform)
```

## Tech Stack

| Component | macOS | Windows | Linux (X11) |
|-----------|-------|---------|-------------|
| Runtime | Node.js 22 or 24 LTS, TypeScript 5.7+ strict | same | same |
| MCP SDK | @modelcontextprotocol/sdk v1.32 | same | same |
| Screenshots | `screencapture` (system tool) + sharp | GDI in `scripts/win_helper.cs`, compiled by PowerShell at start (no helper exe, antivirus-safe) + sharp | screenshot-desktop (ImageMagick `import`, xrandr) + sharp |
| Mouse Input | Swift/CGEvent | @jitsi/robotjs, cursor via `SetCursorPos` | @jitsi/robotjs (XTest) |
| Keyboard Input | @jitsi/robotjs for keys, Swift/CGEvent for arrow keys and text | @jitsi/robotjs for keys, `SendInput` in the C# helper for text | @jitsi/robotjs for keys, `xdotool type` for text |
| Accessibility | Accessibility API (AXUIElement) in the same Swift helper | UI Automation (System.Windows.Automation) in the same C# helper | AT-SPI via `scripts/atspi_tree.py` (pyatspi) |
| Window Management | Swift/CoreGraphics | Win32 P/Invoke in the same C# helper | wmctrl, xdotool, xwininfo, xprop |
| App Launcher | AppleScript / osascript | PowerShell (Start-Process / Stop-Process) | gtk-launch, pgrep, wmctrl |
| OCR | tesseract.js | same | same |
| HTTP Transport | Express + StreamableHTTPServerTransport | same | same |
| Testing | vitest | same | same |

## Roadmap

- [x] **Phase 1: MVP** - Screenshots, mouse, keyboard, windows (macOS)
- [x] **Phase 2: Accessibility** - UI tree reading, element refs, natural language find
- [x] **Phase 3: Remote** - HTTP/SSE transport, API-key auth, JPEG compression
- [x] **Phase 4: Polish** - OCR, drag & drop, app launch, multi-monitor
- [x] **Phase 5: Windows** - Full Windows 10/11 support
- [x] **Phase 6: Linux** - X11 desktops (wmctrl, xdotool, AT-SPI); Wayland is detected and rejected

### Future
- [x] npm package publishing (`npm install -g codriver-mcp`)
- [ ] GIF recording
- [ ] Wayland support

## License

MIT

## Author

Viktor Trncik - [IBT Ingenieurbüro Trncik](https://www.ibt-freiburg.de)
