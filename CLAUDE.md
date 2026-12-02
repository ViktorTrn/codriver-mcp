# CLAUDE.md - CoDriver MCP

## Project Overview

**CoDriver** is an MCP (Model Context Protocol) server that gives Claude control over any desktop application. It captures screenshots, reads accessibility trees, and injects mouse/keyboard input - enabling real-time human-AI collaboration on the desktop.

**Analogy:** What "Claude in Chrome" is for the browser, CoDriver is for the entire desktop.

**Current Status:** v0.6.2 - macOS + Windows + Linux (X11) Support

## Architecture

```
Claude Code (Mac/Windows/Linux)
  |
  | MCP Protocol (stdio local / HTTP remote)
  |
CoDriver MCP Server (macOS / Windows / Linux X11)
  |
  +-- ScreenCapture       - screencapture -D / -l (macOS) | C# helper, GDI (Windows) | screenshot-desktop (Linux), sharp
  +-- InputController     - Swift helper, CGEvent (macOS mouse, arrow keys and text) | robotjs (other keys; Windows, Linux) + C# helper SetCursorPos and SendInput (Windows cursor and text) + xdotool type (Linux)
  +-- WindowManager       - Swift helper, CoreGraphics + AppleScript (macOS) | C# helper, Win32 (Windows) | wmctrl+xdotool+xwininfo/xprop (Linux)
  +-- AccessibilityReader - Swift helper, AX API (macOS) | C# helper, UIA (Windows) | pyatspi helper script (Linux)
  +-- AppLauncher         - AppleScript (macOS) | PowerShell (Windows) | gtk-launch+pgrep+wmctrl (Linux)
  +-- OCR Engine          - tesseract.js (cross-platform)
  +-- ActivityIndicator   - blue border while tools run: AppKit helper (macOS) | Win32 helper via PowerShell (Windows) | GTK helper (Linux)
```

### Windows notes

- Every PowerShell child process needs `windowsHide: true`, otherwise Claude Desktop opens a console window for it. C# for `Add-Type` is C# 5 (no `?.`, no `$"..."`); its compiler also takes the char literals `' '`/`' '` for line breaks ("newline in constant"), so compare those numerically.
- Window list, active window, focus, monitors, screenshots, UI Automation, the cursor position and typed text go through one long-running C# helper, `scripts/win_helper.cs`, driven by `win-helper.ts`: Add-Type compiles it once in a hidden PowerShell (`winHelper.prepare()` at server start, about 0.4 s), then one command per line on stdin (arguments base64 encoded UTF-8), one answer per line (`ok <payload>` or `error <reason>`; other lines on stdout are ignored, so a native component that prints cannot shift the answers), exit on EOF. The PowerShell command reads the source with `[IO.File]::ReadAllText` instead of carrying it, for the command-line limit and the execution policy. Commands run one at a time; a timeout ends the helper and the next command starts a new one. `desktop_launch` (app-launcher.ts) still starts a PowerShell per call, and takes only the environment for it from the helper.
- Measured on Win-Dev (Windows 11, 3 monitors), per-call PowerShell before, helper after: window list 670-730 ms to 14-20 ms, active window about 700 ms (it listed all windows) to under 1 ms, monitor list 320-340 ms to under 2 ms, 4K screenshot 890-920 ms to 255-295 ms, UI tree at depth 3 610-1060 ms to 250-400 ms. The answers equal those of the former scripts (window list, active window, monitors and a UI tree compared key by key).
- Each helper command sets the DPI awareness its former script had: window list, active window, focus and UI Automation DPI-unaware (the default of a fresh powershell.exe, measured), monitors and capture per-monitor aware (`tests/win-helper.test.ts` checks the source). On scaled displays window rectangles are therefore logical and screenshots physical pixels, as before; not measured above 100 %.
- `desktop_windows` focus checks that the window really came to the front. While the user works in another app, Windows refuses `SetForegroundWindow` (foreground lock); the helper then retries attached to the input of the foreground window's thread (`AttachThreadInput`) and waits up to 0.5 s for the switch, which completes asynchronously (Chrome took over 0.1 s, with no foreground window in between). Measured with the user scrolling in Chrome: the former per-call script reported "focused" while Chrome stayed in front; the helper brought Total Commander to the front and Chrome back. A window the target owns counts as success too (anywhere in its owner chain, `GetWindow(GW_OWNER)`: a modal dialog, the main form of a Delphi program whose `MainWindowHandle` is the application window), also one that was in front already (a Find dialog): the program is in front, and `desktop_type` names the window it typed into. Not measured for focus; with a WinForms modal dialog Windows put the disabled owner itself in front. `GetAncestor(GA_ROOTOWNER)`, used before, follows the owners of `WS_POPUP` windows only (it walks `GetParent`): for an owned WinForms form, which is `WS_OVERLAPPED`, it returned the form itself, while `GW_OWNER` named the owner (measured). If it still fails (an elevated window in front, for instance), focus reports an error naming the window that stays active. Only a minimized window is restored; before, `SW_RESTORE` also un-maximized maximized ones.
- The active-window lookups around input actions (`server.ts`, `getActiveWindow({ ifIdle: true })`) only add information, so on Windows they run only while the helper is idle (started, nothing queued) and with a 2 s timeout: a click never waits for a helper start or a long UI Automation read. A lookup that finds no helper starts one in the background (`winHelper.wake()`), but at most once in 30 s, however the last start went, so a PowerShell that cannot start (Constrained Language Mode) or keeps being ended (antivirus) is not started on every click. `expectWindow` waits for the answer.
- A process started with `windowsHide` gets `SW_HIDE` for its first `ShowWindow` call on one of its own windows (STARTUPINFO): a WinForms test form stayed invisible until that call was used up. The border helper shows its strips with `SetWindowPos(SWP_SHOWWINDOW)`, which this does not affect. A window of another process is not affected: a freshly started helper restored a minimized window with its first `ShowWindow(SW_RESTORE)` (measured).
- The activity border helper (`scripts/activity_overlay.ps1`) is passed to `powershell -Command` as text, not run with `-File`: an execution policy set by group policy blocks script files regardless of `-ExecutionPolicy Bypass`, but not commands. The script therefore has to stay well below the Windows command-line limit of 32,767 characters.
- Its strips are layered windows with `WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST`, no title, shown with `SetWindowPos(SWP_NOACTIVATE | SWP_SHOWWINDOW)`. Measured on Windows 11 (3 monitors): the foreground window and the `[*]` in `desktop_windows` stay unchanged, the strips do not appear in `desktop_windows`, `WindowFromPoint` and a real click at x=5 reach the window underneath.
- `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` keeps the border out of the GDI screenshots (`CopyFromScreen`): edge pixels are identical with and without the border; without the affinity call they turn blue.
- A 1-second timer puts the strips back on top of windows that became topmost later (e.g. the taskbar after a click); measured with a topmost test window.
- Measured with a variant without the affinity call, so the border shows in pixels: it is drawn above a borderless fullscreen window in the foreground, also a topmost one, and the fullscreen window stays in the foreground. The strips belong to no virtual desktop, so they stay visible after Win+Ctrl+Right (never cloaked). Exclusive DirectX fullscreen is not measured.
- The cursor goes to a click, scroll or drag point through the helper (`move`, `SetCursorPos`, per-monitor DPI aware like the screenshots, checked with `GetCursorPos`); robotjs only presses buttons and turns the wheel there. robotjs moves the cursor with `SendInput` coordinates normalized to 0..65535 over the virtual desktop, which Windows maps back one pixel short: `moveMouse(0, 0)` put it at (-1, 0), (1700, 900) at (1699, 899), only the left edge of the virtual desktop came out exact (measured on Win-Dev, 3 monitors). Clicks by image pixels then landed one unit off the converted point; with the helper they land on it (measured end to end through the server, on all three monitors). A drag moves with robotjs as input and the helper corrects the last pixel before the release: with `SetCursorPos` alone a WinForms drag source never started its drag-and-drop (no mouse move with the button down arrived), with robotjs's move it did, and the drop came at (1900, 900) instead of (1899, 899). As with the active-window lookups, the helper places the cursor only while it is idle; otherwise, or if it fails (a point on no monitor, a cursor confined by `ClipCursor`), robotjs moves it as before, one pixel short.
- `desktop_type` types through the helper (`type`, `SendInput` with `KEYEVENTF_UNICODE`), each character pressed and released, a surrogate pair in one call, `slowly` as a 50 ms pause between characters on the helper's side. robotjs's `typeString` only presses (`unicodeTap` in its `keypress.c` sends no key-up on Windows), so Windows marked every character after the first as an auto-repeat (bit 30 of `lParam` set on `WM_KEYDOWN` and `WM_CHAR`), also when typed one at a time; a program that ignores repeated keys then dropped the second of two equal letters: AutoCAD MEP took "AppData" as "ApData" and accepted "ApPData". Measured with a test window logging the key messages: with the helper every character arrives as a fresh key-down, and "Grüße 🎉 AppData" arrived whole, fast and slow. Typing waits for the helper and never falls back to robotjs, which would mistype, and after a failure partway type the text twice; a failed `SendInput` reports how many characters went out. robotjs also decodes UTF-8 to whole code points and puts each into the 16-bit `wScan`, so 🎉 (U+1F389) went out as U+F389 (`keypress.c`, read, not measured); its macOS branch truncated the same way (`(UniChar)value`; measured there, see the macOS notes, where text now goes through the Swift helper too).
- `desktop_launch` starts programs with the environment a Start menu launch gives them: the helper's `environment` builds it with `CreateEnvironmentBlock` from the process token, not inherited. An MCP client starts a stdio server with a few variables only (the MCP SDK's `getDefaultEnvironment()`, 12 on Windows; the Codex harness does so), and programs inherited them: AutoCAD MEP started so crashed its licensing agent (`AdskLicensingAgent.exe`, C++ exception 0xE06D7363, Autodesk CER report dialogs) four times; with the full environment, and through the new launcher from such a stripped process, it started without one (measured on Win-Dev). The block has 72 variables there, the session 111, the rest being Claude Code's and Git Bash's. Without the helper the launch uses the server's own environment and says so on stderr.
- A name `Start-Process` does not take goes to the Start menus of all users and of the user, found with `[Environment]::GetFolderPath` because `$env:ProgramData` may be missing from the server's environment. Only an entry with exactly that name (case ignored) starts (`pickShortcut`, those for all users first); the first entry containing the name used to start, and "Einstellungen" would have reset AutoCAD's settings. Otherwise the error lists up to 10 entries containing it, those starting with it first. Before a shortcut starts, its target is checked: Win-Dev's "Einstellungen" of a label program points to a gone file on a network drive, and `Start-Process` hung past the 15 s timeout on it; for a gone local target it returned after 3.4 s with no error, as if launched (measured). Searching 890 entries takes about 0.7 s.
- `desktop_type` with `expectWindow` still refuses a dialog of the expected window, since an unasked "Save changes?" would take typed letters as its shortcuts, but names the window the dialog belongs to and, if that one matches, says to pass part of the dialog's own title. `active` carries it as `owner` on Windows: the farthest window in the owner chain that is visible and titled (a Delphi main form's owner is its hidden application window). Measured with an owned WinForms form in front: `{"title":"CoDriver Dialog-Test","owner":"CoDriver Besitzer-Test"}`. macOS and Linux have no `owner` yet.
- `desktop_key` with `ctrl+win+right`/`left` switches virtual desktops (measured: desktop 0 to 1 and back). robotjs sends correct events: `SendInput` with scan codes, the extended flag on arrows and the Win key. A program that claims Ctrl+Win for itself breaks it: with a dictation tool (IBT-Diktat, `handy.exe`) using Ctrl+Win as push-to-talk, the shell saw Win+Right and snapped the foreground window instead. Its tell in a low-level keyboard hook: an injected `0xE8` right after Win goes down. Check other programs' global shortcuts before suspecting CoDriver's key events.

### macOS notes

- The activity border helper (`scripts/activity_overlay.swift`) runs with activation policy `.prohibited`. Never `.accessory`: switching to it makes macOS activate the helper, so it takes the keyboard focus and becomes the frontmost app (measured on macOS 27.2), which breaks `desktop_type` and the `[*]` in `desktop_windows`.
- Its windows have `sharingType = .none`, so `screencapture` leaves the border out of screenshots (measured: with `.readOnly` it shows up). Level `.screenSaver` (1000) keeps it out of `desktop_windows`, which lists layer 0 only.
- Native macOS work goes through one Swift helper, `scripts/mac_helper.swift`, driven by `mac-helper.ts`. It is compiled once with `swiftc -swift-version 5 -O` into `~/Library/Caches/codriver-mcp/mac-helper-<script hash>-<arch>` (temp file, then rename) and needs no toolchain once cached; `macHelper.prepare()` compiles it in the background at server start. Each server sets its helper's modification time when it starts and removes `mac-helper-*` files (and partial `.tmp` compiles) unused for a day, at start and after a compile; not sooner, because an npm install and a checkout may run side by side and would otherwise delete each other's helper. Before it, every call ran a `swift -e` snippet at about 0.2 s, 24 to 36 s with an empty module cache.
- Mouse input, arrow keys, modifier releases and typed text (`macHelper.send`) go to one long-running instance: one command per line on stdin (`click`, `drag`, `scroll`, `key`, `release`, numbers and a button name only, and `type` with its text base64 encoded), one answer per line (`ok` or `error <reason>`), exit on EOF. The same instance answers `active` (`macHelper.request`) with `ok <json>`. About 3 ms per command plus its own pauses (measured on 27.2). Commands run strictly one at a time, so a command's timeout (its pauses plus 5 s) starts when it is written; a timeout ends the helper, lines from a helper that was given up are ignored, and the next command starts a new one.
- The window list, the app activation fallback and the accessibility tree (`macHelper.query`) run a fresh instance per call (`mac_helper windows`, `mac_helper activate <name>`, `mac_helper ui <depth> [<windowId> | app <name>]`, about 35 to 80 ms to start). Never move them into the long-running instance: AppKit refreshes `frontmostApplication` and `runningApplications` only on turns of the main run loop, so a process waiting on stdin keeps reporting the app that was frontmost when it started (measured). The Accessibility API does not have that problem, which is why `active` may run there: a process polling without a run loop saw the system-wide focus move from loginwindow to Terminal the moment the screen was unlocked, while `NSWorkspace` in the same process kept reporting loginwindow for the next ten minutes (214 of 214 samples). The JSON equals the old snippet's output, compared key by key on 27.2.
- The window list takes a window's bounds through `cgBounds` (`wholeBounds`, origin rounded down). `kCGWindowBounds` holds CGFloats, and read as `Int` a value with a fraction came out nil, so the window stood at (0, 0) and a click by image pixels on its screenshot went that far off (`mac_helper selftest` covers it). Not seen live: AppKit puts windows on whole points (TextEdit moved to (607.5, 150.5) through the Accessibility API stood at (607, 151), Chrome likewise), and none of 26 on-screen windows had a fraction (27.2).
- `desktop_screenshot` with `windowTitle` runs `screencapture -x -o -l <windowId>` (the CGWindowID from the window list): only that window, also where others cover it, without shadow, at the backing scale (586x488 points gave 1172x976 pixels on 27.2, so the image maps exactly onto the window frame). An ID that no longer exists ends with exit 1 and "could not create image from window". Title resolution (`pickWindow`) is shared with Windows and Linux: a whole title wins, uncapturable windows drop out, several left over with different titles is an error; with identical titles the focused one wins (per window on all three; on macOS only with the Accessibility permission, see the active window below), else the first in the list, with a note. The temp file name carries a UUID: tool calls can run in parallel. Without an explicit `scale` (the server passes it on unset) a window or screen image whose desktop area is known is resized to one pixel per desktop unit, but no larger than every model sees it unresized (`fitSize` in `image-size.ts`), on all three platforms: the API resizes an image whose edge exceeds 1568 pixels or which has more than 1568 visual tokens, ⌈width/28⌉·⌈height/28⌉ (before Opus 4.7; from it 2576 pixels and 4784 tokens; platform.claude.com vision docs, read 2026-12-02), and pixels read off a resized image would not match. For screens the token budget decides: a 4K or 1920x1080 screen comes as 1456x819, the size the docs give for the API's own resize of 1920x1080; the first version fitted to the edge alone, and its 1568x882 has 1792 tokens. Callers that need every pixel pass `scale: 1` (`desktop_ocr` does; fitted, a 4K screen would reach Tesseract as 1456x819). Screens: macOS lists displays through `mac_helper displays` (bounds in points, main first) and captures with `screencapture -D <index+1>` (measured on 27.2: one display, 1800x1169 points as 3600x2338 pixels, `-D 2` fails with "Invalid display specified"; the order with several displays is not measured); Windows takes the monitor at (0, 0) as the primary one, Linux the one xrandr marks primary. Without the list a default capture still works, only without area. The list needs the compiled helper: right after a change to the script the first screen screenshot waits for the compile, and without the Command Line Tools a screen screenshot gets no image ID and `screen` by index fails, while clicks fail there anyway. Every screenshot with an area gets an image ID (`shot_<n>`, the last 20 kept in `createServer`), unless models would see its image resized (`seenUnresized`; an explicit `scale` can ask for such an image, and the text then says why it has no ID); `desktop_click`, `desktop_scroll` and `desktop_drag` take `image` and x/y as pixels of it and convert them (`toDesktop`, to the desktop unit under the centre of the pixel x/y lies in; rounding the corner put the last pixel of a Retina image at scale 1 one point outside), so a model does no arithmetic. They no longer take `screen` (pixels of an unscaled screenshot, which fitted screens turned into silent misclicks); their schemas are strict (`placedInput` in `server.ts`), so a caller that still passes it gets an error instead of a click at the bare x/y, which zod's default of dropping unknown keys would have made. Measured end to end through the MCP tools: a System Settings window came as 845x625 pixels, the search field read off the image converted to (903, 510), inside its AX bounds (783, 496, 245x28), and a click there gave it the keyboard focus (AXFocusedUIElement). The first try went to a Finder window that lay in front: the image shows a covered window whole, a click reaches the window on top, so `coverNote` (`window-match.ts`) names the windows in front that overlap it (macOS only, where the list runs front to back and the image hides them).
- The active window (`getActiveWindow`, behind `expectWindow` and the window-change notes of `desktop_type`) is `active` in the long-running helper: the focused window (`kAXFocusedWindowAttribute`) of the app the system-wide element names (`kAXFocusedApplicationAttribute`), its title from the Accessibility API (no Screen Recording needed) and its CGWindowID by pairing it with the app's on-screen windows (`onScreenWindow`, `matchOnScreen`); without a pairing it has no `id`, and `sameWindow` (`server.ts`) compares title and app instead. A window without a title in the Accessibility API takes the paired window's title from the window list (`shownTitle`): TextEdit's save sheet has none there but is "Sichern" in the list and in `desktop_windows`. Otherwise the two titles can differ, but the Accessibility one contained the listed one wherever they did, so part of a title from `desktop_windows` passes `expectWindow`: of 16 on-screen windows on 27.2, 12 had the same title, Chrome added " - Google Chrome – <profile>" and Mail the message count, 2 could not be paired (two maximized Cursor windows). 0.6 ms per request, measured over 200. Before, macOS listed all windows and took the first titled one of the frontmost app: a dialog without a title in front of it did not count, and without Screen Recording no window had a title, so `expectWindow` refused everything. `kAXErrorNoValue` means nothing has the focus (null, "no window is active"; measured with Tailscale, a menu bar app, frontmost), any other error that it cannot be told (`expectWindow` refuses). On the lock screen the answer is loginwindow's window (measured). Because the lookup is cheap now, macOS tracks the active window around every input action like Windows and Linux, and with the same rule: a lookup that only adds information runs only while the helper is idle (`macHelper.isIdle()`: running, nothing queued) and gives up after 3 s, above the helper's 2 s Accessibility timeout, so an app that does not answer costs an error answer, not a stopped helper; otherwise `wake()` starts the helper in the background, at most once in 30 s. That holds for an app that stops answering before the lookup: its first request fails after 2 s and `active` answers with an error. `active` asks the app up to six times (focused window, title, app title, position and size for the pairing), 2 s each, so an app that stops partway or answers each request slowly can take the 3 s, and the server ends the helper; the next action starts a new one. Not measured, and left so: a deadline across the requests would need the frame read as one request. Before that rule (caught by the review), every click waited for the round trip, and `desktop_key` or `desktop_type` right after a script change waited for the compile. The window list marks only that window as focused (`isFocused` in the Swift helper); where the Accessibility API cannot tell (no permission), every window of the frontmost app, as before. The first system-wide request of a process fails with `kAXErrorCannotComplete` until the process has a WindowServer connection (measured on the lock screen, with Tailscale frontmost and with Terminal in front: 100 of 100 tries over 1.2 s failed without one each time; after a `CGWindowListCopyWindowInfo` or `NSApplication.shared` the first try succeeded, after `NSWorkspace` not), so `systemWideElement()` opens one first. `focusedWindow()` (`desktop_read_ui` without a name) makes the same request and so always fell back to `NSWorkspace`'s frontmost app; it uses `systemWideElement()` now too. A focused window's title that cannot be read (other than empty, `kAXErrorNoValue` or unsupported) is an error, not a window without a title. Measured live on 27.2 with the new helper: with TextEdit's save sheet open, `kAXFocusedWindowAttribute` returns the sheet (`AXSheet`, its own CG window), not the document, so `expectWindow` naming the document refuses; with Spotlight open, the focus is in a title-less `AXSystemDialog` of the process "Siri", while `NSWorkspace` and the topmost window still named TextEdit: the old logic would have reported TextEdit's document and let `expectWindow` naming it pass. Not measured yet: the first request to a freshly launched app against the 2 s (helper) and 1 s (window list mark) timeouts.
- `desktop_read_ui`/`desktop_find` read one window with `mac_helper ui`: `AXUIElementCopyMultipleAttributeValues` fetches all attributes of an element in one request, where osascript sent one Apple Event per attribute through System Events. Same TextEdit window of 49 elements, measured on 27.2: JXA 35 to 36 s, the helper about 0.2 s (0.3 s with the window list). Without a name it reads the focused window of the app with the keyboard focus. A name goes first to the helper as an app name (`ui <depth> app <name>`, `matchApp`: exact name, then the one app containing it, several different apps refused in both steps; regular apps first, accessory ones such as "PandaCode Web Content" only when no regular one matches). Each app answers to its shown name and to its bundle and executable names (`appNames`): the shown one is localized ("Systemeinstellungen"), the others stay English ("System Settings"), as the process names of the old System Events route were. Names are compared without invisible characters (`comparable`): macOS 27.2 shows "System\u{AD}einstellungen" with a soft hyphen, so a typed "Systemeinstellungen" matched nothing. The helper reads that app's focused, main or first window: also a minimized, hidden or other-Space one, and without Screen Recording (the window list hides titles without it). Exit code 4 means no app has the name; only then is it a window title, resolved in TypeScript against the window list (`pickWindow` in `window-match.ts`, the note on identical titles kept in `accessibilityReader.lastNote`), and the helper gets the CGWindowID. The public AX API has no window IDs, so `matchWindow` pairs it by title and frame. `mac_helper selftest` covers `matchWindow` and `matchApp` (VS Code runs as "Code", next to "Code - Insiders"). Limits as on Linux: 2000 elements, 500 children each, 2000 characters of text, 20 s; a cut tree is noted on stderr, which `query` logs. Exit code 3 means the Accessibility permission is missing; a root element that cannot be read is an error with its AX code, not a tree of one empty element. The window lookup keeps the default AX timeout of 6 s and only the tree read gets 2 s per request: once, right after compiling the helper, the window list came back empty under 2 s (not reproduced in three fresh builds; cause unknown, the error now names the AX error code). TextEdit adds one element lazily on the second read (48, then 49), app behaviour. As with window screenshots, a click on a ref of a covered window reaches the window on top, and the refs of a window off screen keep their old positions, where something else lies now. For a named read `lastNote` names the windows in front (`coverNote`) or says the window is not on screen. For a window the helper chose by app name it decides that itself (`placement`): minimized (`kAXMinimizedAttribute`) or app hidden means off screen; otherwise it looks for an on-screen CoreGraphics window of the app's pid with the AX frame (`matchOnScreen`, never by title alone), across all layers so a floating panel counts, and frames and owners need no Screen Recording. The tree's root then carries `onScreen` and, if on screen, `windowId`, which TypeScript looks up in the window list by ID; a window not in the layer-0 list (a floating panel) gets no cover note. Where several of the app's windows have the frame and no title tells them apart (two maximized windows without Screen Recording) the root carries neither and the read gets no note: the window may be either, or lie on another Space behind both. Before, it counted as off screen, and a model was told the frontmost window could not be clicked. A first version matched by title and frame in TypeScript against the layer-0 list and called a focused floating panel "not on screen"; the review caught it. The focused window gets no such check, it lies in front. `activate` (the focus fallback where System Events may not look at windows) chooses the app with `matchApp` too, and refuses a name several apps contain with their names; it used to take the first regular app containing the name, which is the one that has run longest ("Cod" now answers "several Code, T3 Code (Beta), Code - Insiders, PandaCode", measured on 27.2).
- `desktop_key` sends arrow keys with the NumericPad and SecondaryFn flags a physical arrow key carries; robotjs sets the modifiers only, and system shortcuts such as ctrl+left/right (switch Space) then ignore the key (measured on macOS 27.2). Other keys stay on robotjs; add one to `MAC_FLAGGED_KEYS` only after measuring it.
- A key press leaves its flags in the state of the tap it went to, and every event made without a source takes them: robotjs sets the modifiers on the key's own events and never releases them, so after `cmd+n` the session's state stayed at Command; the helper's `shift+left` left Shift, NumericPad and SecondaryFn in the session's and the HID system's state. Measured on 27.2 (`CGEventSource.flagsState`, a listen-only event tap): every character `desktop_type` typed through robotjs after `cmd+n` arrived as a Command shortcut, so nothing was typed while the tool reported success, and a click after `cmd+a` arrived as a Command click. Three measures, each measured on its own: after a robotjs combination `desktop_key` sends `release <flags>` (a `flagsChanged` per modifier at robotjs's session tap, the last without flags); the helper's `key` releases its modifiers at the HID tap the same way, and a bare arrow key's device flags with a Shift release (not an fn release, which could set off the globe key); clicks, drags and scrolls set their flags to none (`postPlain`). A failed release is logged, not thrown, since the key went out already. ctrl+left/right still switch Spaces with the release after them (measured on 27.2 through the MCP tools, a full-screen TextEdit window as the second Space: ctrl+left showed the desktop's 15 windows, ctrl+right the full-screen one alone, and the session's and the HID system's flags were clear after each).
- `desktop_type` types through the helper (`type`): one Unicode scalar per key press and release, a surrogate pair in one event, no flags, at the session tap with key code 0 as robotjs did, `slowly` as a 50 ms pause on the helper's side, never falling back to robotjs. robotjs cut characters beyond U+FFFF to 16 bits. Measured: "Grüße 🎉 AppData, ApData und Zürich: 1234567890 äöüß ÄÖÜ é ñ 😀👍🏽 Ende." arrived whole in TextEdit, also right after a raw robotjs `cmd+a`; through the MCP tools, `desktop_key cmd+n` and then `desktop_type` put "Grüße 🎉 AppData" into the new document, and image-ID clicks after it arrived without flags. A process that posts events and exits at once loses those not yet delivered (a test script that ended with its helper got 3 of 26 letters through); the server's helper runs on, so experiments with the built modules must keep their process alive for a moment. Typing therefore needs the compiled helper like the mouse: without the Command Line Tools `desktop_type` fails on macOS, deliberately with no robotjs fallback (it typed nothing after a combination and cut emoji), and `desktop_key` still presses its keys with robotjs and logs the failed release. A helper that does not answer is named by its command only ("type"), never with the text.
- A middle click needs `.otherMouseDown`/`.otherMouseUp`; with left-button types and the center button it arrives as a plain left click (measured with a listen-only event tap on 27.2, the behaviour until the fix). `mac_helper selftest` checks the button-to-event mapping without a screen and runs in CI; extend it for logic of the helper that needs no WindowServer.
- Interpreted Swift (`swift file.swift`, as the activity border runs) costs about 0.2 s with a warm module cache, but 24 to 36 s with an empty one (after a Command Line Tools update, for instance). `prewarmSwift()` (`macos.ts`) compiles `import AppKit` in the background at server start for that reason; the compiled helper does not warm the cache once its binary is cached. Anything that runs `swift` or `swiftc` checks `hasSwiftToolchain()` first, because without the Command Line Tools they open an install dialog that takes the focus.
- Overlay experiments do not work inside the Claude Code Bash sandbox: it blocks the WindowServer connection, so windows never appear and `CGWindowListCopyWindowInfo` returns nothing.

### Linux (X11) notes

- Every Linux code path starts with `assertX11()` (`src/modules/linux.ts`); Wayland sessions are rejected with a clear error.
- Window geometry comes from `xwininfo`/`xprop`, never from `wmctrl -G` or `xdotool getwindowgeometry`: both add the frame offset twice.
- Text is typed with `xdotool type` (stdin), not robotjs: robotjs assumes a US layout on X11 (`@` becomes `q` on a German keyboard).
- robotjs scrolls horizontally with the opposite sign on X11; `InputController.scroll` compensates.
- `scripts/atspi_tree.py`, `scripts/activity_overlay.py`, (macOS) `scripts/activity_overlay.swift` and `scripts/mac_helper.swift`, and (Windows) `scripts/activity_overlay.ps1` and `scripts/win_helper.cs` are shipped in the npm package (`files`) and resolved relative to `src/modules` / `dist/modules`.
- The activity border (`activity-indicator.ts`) is created in `index.ts` and passed to `createServer`; tests call `createServer()` without it, so no overlay appears during test runs. It consists of override-redirect windows, so it never shows up in `wmctrl` listings or as the active window.

### Tech Stack

| Layer | Technology |
|-------|------------|
| Runtime | Node.js 22+ (engines; @types/node follows the minimum), CI on 22 and 24, TypeScript 5.7+ |
| MCP SDK | @modelcontextprotocol/sdk v1.32 (package.json ^1.26) |
| Screenshots | screencapture (macOS) / GDI in the C# helper (Windows) / screenshot-desktop (Linux) + sharp |
| Input Control | @jitsi/robotjs v0.6.21 (+ xdotool for text on Linux, the C# helper for text and the cursor on Windows, the Swift helper for mouse, arrow keys and text on macOS) |
| Window Mgmt | AppleScript/osascript (macOS), C# helper via PowerShell (Windows), wmctrl/xdotool (Linux) |
| Accessibility | Platform-native (Windows UIA, macOS AX, Linux AT-SPI via pyatspi) |
| OCR Fallback | tesseract.js |
| Testing | vitest |
| Transport | stdio (local) / WebSocket (remote) |

### Directory Structure

```
src/
  index.ts                    # Entry point (stdio transport)
  server.ts                   # McpServer setup + tool registration (registerTool API)
  modules/                    # Core engine modules
    screen-capture.ts         # Screenshot engine (screencapture / C# helper GDI / screenshot-desktop + sharp)
    input-controller.ts       # Mouse + keyboard (@jitsi/robotjs; macOS mouse, arrow keys and text via mac-helper.ts, Windows cursor and text via win-helper.ts)
    image-size.ts             # Image sizes every Claude model sees unresized (edge and visual-token limits)
    window-match.ts           # Window choice by title (pickWindow) and the note on windows in front (coverNote)
    mac-helper.ts             # macOS: compiles and runs the Swift helper (scripts/mac_helper.swift)
    win-helper.ts             # Windows: runs the C# helper (scripts/win_helper.cs) in one long-running PowerShell
    window-manager.ts         # Window enumeration + control (macOS: Swift helper + AppleScript)
    accessibility.ts          # UI Automation bridge (Phase 2)
    app-launcher.ts           # Launch / quit / is-running
    powershell.ts             # Shared helpers for the Windows implementations
    linux.ts                  # Shared helpers for the Linux implementations (X11 check, tool runner)
    macos.ts                  # Shared helpers for the macOS Swift calls (toolchain check, cache prewarm)
    ocr-engine.ts             # Tesseract wrapper (Phase 4)
    activity-indicator.ts     # Blue screen border while tools run (starts scripts/activity_overlay.swift / .py / .ps1)
  transport/                  # MCP transport layers
    websocket.ts              # Remote WebSocket transport (Phase 3)
  types/
    index.ts                  # Shared type definitions
    screenshot-desktop.d.ts   # Type declarations for screenshot-desktop
scripts/
  atspi_tree.py               # Linux: dumps the AT-SPI accessibility tree as JSON (pyatspi)
  activity_overlay.py         # Linux: draws the activity border (GTK 3), controlled over stdin
  activity_overlay.swift      # macOS: draws the activity border (AppKit), same stdin protocol
  activity_overlay.ps1        # Windows: draws the activity border (Win32 via Add-Type C#), same stdin protocol
  mac_helper.swift            # macOS: mouse/key events (long-running) and window list, app activation (one-shot)
  win_helper.cs               # Windows: window list, focus, monitors, screenshots, UI Automation (long-running)
tests/                        # Test files (vitest)
  helpers/linux.ts            # Fake Linux session + shell commands routed by name
  screen-capture.test.ts      # ScreenCapture tests
  input-controller.test.ts    # InputController tests
  window-manager.test.ts      # WindowManager tests
```

## MCP Tools Reference

### Phase 1 (MVP)
| Tool | Description |
|------|-------------|
| `desktop_screenshot` | Screenshot of desktop or specific window |
| `desktop_click` | Mouse click at coordinate |
| `desktop_type` | Type text (optionally into specific element) |
| `desktop_key` | Press key combination (Ctrl+C, Enter, etc.) |
| `desktop_scroll` | Scroll at position |
| `desktop_windows` | List, focus, manage windows |

### Phase 2 (Accessibility)
| Tool | Description |
|------|-------------|
| `desktop_read_ui` | Read accessibility tree of window |
| `desktop_find` | Find UI element by natural language |

### Phase 3 (Remote)
- WebSocket transport for cross-machine usage
- SSH tunnel setup

### Phase 4 (Polish)
| Tool | Description |
|------|-------------|
| `desktop_ocr` | OCR for apps without accessibility |
| `desktop_drag` | Drag and drop |
| `desktop_launch` | Launch application |

## Development Guidelines

### Code Style
- TypeScript strict mode (all flags enabled)
- ES Modules (type: "module")
- Clean Code, SOLID principles
- German + English comments where helpful

### Testing
- vitest for unit tests
- Test each tool + module independently
- Mock robotjs/screenshot-desktop in tests
- Mock shell commands (execFile/spawn) per platform; stub `process.platform` so every test runs on every host

### MCP SDK Patterns
- Use `server.registerTool()` with Zod schemas
- Return `CallToolResult` with `content: [{ type: 'text' | 'image', ... }]`
- Screenshots returned as base64 PNG in `{ type: 'image', data: base64, mimeType: 'image/png' }`

### Build & Run
```bash
npm run build        # Compile TypeScript
npm run dev          # Watch mode (tsx)
npm start            # Run compiled server
npm test             # Run tests
npm run typecheck    # Type-check without emit
```

## Agent-OS Workflow

This project uses Agent-OS for spec-driven development:

| Command | Purpose |
|---------|---------|
| `/plan-product` | Define product mission and roadmap |
| `/shape-spec` | Refine requirements |
| `/write-spec` | Create detailed specification |
| `/create-tasks` | Generate task list from spec |
| `/implement-tasks` | Execute implementation |

Outputs stored in `.agent-os/product/` and `.agent-os/specs/`.

## Important Files

| File | Purpose |
|------|---------|
| `.agent-os/product/roadmap.md` | Current progress and milestones |
| `.agent-os/product/mission.md` | Product vision |
| `.agent-os/product/tech-stack.md` | Technology decisions |
| `CODRIVER-HANDOFF.md` | Original handoff from IBT-AVA instance |
