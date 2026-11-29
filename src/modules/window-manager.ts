/**
 * WindowManager Module
 * Handles window enumeration, focus, and management.
 * macOS: CoreGraphics (listing) + AppleScript (focus).
 * Windows: PowerShell + inline C# (Win32 P/Invoke).
 * Linux (X11): wmctrl (listing, focus) + xdotool (active window) + xwininfo/xprop (geometry).
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { PS_FLAGS, PS_UTF8_OUTPUT, escapePowerShell } from './powershell.js';
import { assertX11, exitCode, listX11Windows, runTool, windowIdArg } from './linux.js';
import type { ActiveWindow, WindowInfo } from '../types/index.js';

const execFileAsync = promisify(execFile);

/** Extents as [left, right, top, bottom], the order of _NET_FRAME_EXTENTS */
type Extents = [number, number, number, number];

/**
 * Parse `xwininfo -id`: absolute position and size of the client window, and whether it is mapped.
 * Used instead of `wmctrl -G` / `xdotool getwindowgeometry`, which both add the offset of the
 * client inside the window manager frame a second time (title bar height on most desktops).
 */
export function parseXwininfo(
  stdout: string,
): { x: number; y: number; width: number; height: number; viewable: boolean } | null {
  const num = (label: string): number | null => {
    const match = new RegExp(`^\\s*${label}:\\s+(-?\\d+)`, 'm').exec(stdout);
    return match ? Number(match[1]) : null;
  };
  const x = num('Absolute upper-left X');
  const y = num('Absolute upper-left Y');
  const width = num('Width');
  const height = num('Height');
  if (x == null || y == null || width == null || height == null) return null;
  return { x, y, width, height, viewable: /^\s*Map State:\s+IsViewable/m.test(stdout) };
}

/**
 * Parse an extents property from `xprop` output, e.g. `_NET_FRAME_EXTENTS(CARDINAL) = 3, 3, 24, 3`.
 * Returns zeros if the property is not set.
 */
export function parseExtents(stdout: string, property: string): Extents {
  const match = new RegExp(`^${property}\\(CARDINAL\\) = (\\d+), (\\d+), (\\d+), (\\d+)`, 'm').exec(stdout);
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
    : [0, 0, 0, 0];
}


export class WindowManager {
  /**
   * List all open windows with title, process name, position, and size.
   */
  async listWindows(): Promise<WindowInfo[]> {
    if (process.platform === 'darwin') return this.listWindowsMacOS();
    if (process.platform === 'win32') return this.listWindowsWindows();
    if (process.platform === 'linux') return this.listWindowsLinux();
    throw new Error(`Window listing not implemented for ${process.platform}.`);
  }

  /**
   * Focus a window by title (substring match) or window ID.
   * A numeric ID (as returned by listWindows) is only honoured on Linux.
   */
  async focusWindow(titleOrId: string | number): Promise<void> {
    if (process.platform === 'darwin') return this.focusWindowMacOS(String(titleOrId));
    if (process.platform === 'win32') return this.focusWindowWindows(String(titleOrId));
    if (process.platform === 'linux') return this.focusWindowLinux(titleOrId);
    throw new Error(`Window focus not implemented for ${process.platform}.`);
  }

  /**
   * The window that receives keyboard input, or null if none is active.
   * Cheap on Linux (two xdotool calls); macOS and Windows list all windows to find it.
   */
  async getActiveWindow(): Promise<ActiveWindow | null> {
    if (process.platform === 'linux') {
      assertX11();
      const id = await this.activeWindowIdLinux();
      return id === null ? null : { id, title: await this.windowTitleLinux(id) };
    }
    const focused = (await this.listWindows()).find((win) => win.isFocused);
    return focused ? { id: focused.id, title: focused.title } : null;
  }

  // --- macOS Implementation ---

  private async listWindowsMacOS(): Promise<WindowInfo[]> {
    const swiftCode = `
import CoreGraphics
import Foundation
import AppKit

let options: CGWindowListOption = [.optionOnScreenOnly]
guard let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
    print("[]")
    exit(0)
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

var results: [WindowEntry] = []
let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""

for w in windowList {
    let owner = w["kCGWindowOwnerName"] as? String ?? ""
    let name = w["kCGWindowName"] as? String ?? ""
    let layer = w["kCGWindowLayer"] as? Int ?? -1
    let windowId = w["kCGWindowNumber"] as? Int ?? 0
    let bounds = w["kCGWindowBounds"] as? [String: Any] ?? [:]

    // Only include normal windows (layer 0) with a title
    if layer == 0 && !name.isEmpty {
        let entry = WindowEntry(
            processName: owner,
            title: name,
            x: bounds["X"] as? Int ?? 0,
            y: bounds["Y"] as? Int ?? 0,
            width: Int(bounds["Width"] as? Double ?? 0),
            height: Int(bounds["Height"] as? Double ?? 0),
            isFocused: owner == frontApp,
            windowId: windowId
        )
        results.append(entry)
    }
}

let encoder = JSONEncoder()
if let data = try? encoder.encode(results), let json = String(data: data, encoding: .utf8) {
    print(json)
}
`;

    try {
      const { stdout } = await execFileAsync('swift', ['-e', swiftCode], {
        timeout: 30000,
      });

      const trimmed = stdout.trim();
      if (!trimmed || trimmed === '[]') return [];

      const entries = JSON.parse(trimmed) as Array<{
        processName: string;
        title: string;
        x: number;
        y: number;
        width: number;
        height: number;
        isFocused: boolean;
        windowId: number;
      }>;

      return entries.map((entry, index) => ({
        id: entry.windowId || index,
        processName: entry.processName,
        title: entry.title,
        x: entry.x,
        y: entry.y,
        width: entry.width,
        height: entry.height,
        isFocused: entry.isFocused,
      }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('not permitted') || msg.includes('permission denied')) {
        throw new Error(
          'Screen Recording permission not granted. ' +
          'Go to System Settings > Privacy & Security > Screen Recording and enable your terminal app.'
        );
      }
      throw new Error(`Failed to list windows: ${msg}`);
    }
  }

  private async focusWindowMacOS(title: string): Promise<void> {
    const escapedTitle = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    const script = `
      tell application "System Events"
        set allProcesses to every process whose visible is true
        repeat with proc in allProcesses
          try
            set allWindows to every window of proc
            repeat with win in allWindows
              try
                if name of win contains "${escapedTitle}" then
                  set frontmost of proc to true
                  perform action "AXRaise" of win
                  return "focused"
                end if
              end try
            end repeat
          end try
        end repeat
      end tell
      return "not found"
    `;

    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script]);
      if (stdout.trim() === 'not found') {
        throw new Error(`Window with title containing "${title}" not found`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('not allowed') || msg.includes('Berechtigung') || msg.includes('-25211')) {
        await this.focusByProcessName(title);
      } else if (msg.includes('not found')) {
        throw error;
      } else {
        throw new Error(`Failed to focus window: ${msg}`);
      }
    }
  }

  private async focusByProcessName(title: string): Promise<void> {
    const swiftCode = `
import AppKit
let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
let searchTerm = "${title.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}".lowercased()
for app in apps {
    let name = app.localizedName?.lowercased() ?? ""
    if name.contains(searchTerm) {
        app.activate()
        print("focused")
        exit(0)
    }
}
print("not found")
`;

    const { stdout } = await execFileAsync('swift', ['-e', swiftCode], { timeout: 10000 });
    if (stdout.trim() === 'not found') {
      throw new Error(`No app matching "${title}" found. Accessibility permission may be needed for window-level focus.`);
    }
  }

  // --- Windows Implementation ---

  private async listWindowsWindows(): Promise<WindowInfo[]> {
    // PowerShell + inline C# using P/Invoke for window enumeration
    const script = `
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class WindowEnum {
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    public static string ListWindows() {
        var results = new List<string>();
        IntPtr fg = GetForegroundWindow();

        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;

            var sb = new StringBuilder(256);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString();
            if (string.IsNullOrEmpty(title)) return true;

            RECT rect;
            GetWindowRect(hWnd, out rect);

            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string procName = "";
            try { procName = Process.GetProcessById((int)pid).ProcessName; } catch {}

            bool focused = hWnd == fg;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;

            results.Add(string.Format(
                "{{\\"processName\\":\\"{0}\\",\\"title\\":\\"{1}\\",\\"x\\":{2},\\"y\\":{3},\\"width\\":{4},\\"height\\":{5},\\"isFocused\\":{6},\\"windowId\\":{7}}}",
                procName.Replace("\\\\","\\\\\\\\").Replace("\\"","\\\\\\""),
                title.Replace("\\\\","\\\\\\\\").Replace("\\"","\\\\\\""),
                rect.Left, rect.Top, w, h,
                focused.ToString().ToLower(),
                (int)hWnd
            ));

            return true;
        }, IntPtr.Zero);

        return "[" + string.Join(",", results) + "]";
    }
}
'@
Write-Output ([WindowEnum]::ListWindows())
`;

    try {
      const { stdout } = await execFileAsync('powershell', [...PS_FLAGS, PS_UTF8_OUTPUT + script], {
        windowsHide: true,
        timeout: 30000,
      });

      const trimmed = stdout.trim();
      if (!trimmed || trimmed === '[]') return [];

      const entries = JSON.parse(trimmed) as Array<{
        processName: string;
        title: string;
        x: number;
        y: number;
        width: number;
        height: number;
        isFocused: boolean;
        windowId: number;
      }>;

      return entries.map((entry, index) => ({
        id: entry.windowId || index,
        processName: entry.processName,
        title: entry.title,
        x: entry.x,
        y: entry.y,
        width: entry.width,
        height: entry.height,
        isFocused: entry.isFocused,
      }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to list windows: ${msg}`);
    }
  }

  private async focusWindowWindows(title: string): Promise<void> {
    const safe = escapePowerShell(title);

    const script = `
Add-Type @'
using System;
using System.Runtime.InteropServices;

public class WindowFocus {
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    public const int SW_RESTORE = 9;
}
'@

$proc = Get-Process | Where-Object { $_.MainWindowTitle -like '*${safe}*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($proc) {
    [WindowFocus]::ShowWindow($proc.MainWindowHandle, [WindowFocus]::SW_RESTORE)
    [WindowFocus]::SetForegroundWindow($proc.MainWindowHandle)
    Write-Output 'focused'
} else {
    Write-Output 'not found'
}
`;

    try {
      const { stdout } = await execFileAsync('powershell', [...PS_FLAGS, PS_UTF8_OUTPUT + script], {
        windowsHide: true,
        timeout: 10000,
      });

      if (stdout.trim() === 'not found') {
        throw new Error(`Window with title containing "${title}" not found`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('not found')) {
        throw error;
      }
      throw new Error(`Failed to focus window: ${msg}`);
    }
  }

  // --- Linux (X11) Implementation ---

  private async listWindowsLinux(): Promise<WindowInfo[]> {
    assertX11();
    try {
      const [windows, activeId] = await Promise.all([listX11Windows(), this.activeWindowIdLinux()]);
      const listed = await Promise.all(
        windows.map(async (win): Promise<WindowInfo | null> => {
          const [bounds, processName] = await Promise.all([
            this.visibleBoundsLinux(win.id),
            this.processNameLinux(win.pid, win.wmClass),
          ]);
          // Closed since wmctrl listed it: leave it out instead of failing the whole listing
          if (!bounds) return null;
          return {
            id: win.id,
            processName,
            title: win.title,
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            isFocused: win.id === activeId,
            isVisible: bounds.viewable,
          };
        }),
      );
      return listed.filter((win): win is WindowInfo => win !== null);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to list windows: ${msg}`);
    }
  }

  /** ID of the active window, or null if none is (e.g. right after closing one) */
  private async activeWindowIdLinux(): Promise<number | null> {
    try {
      const { stdout } = await runTool('xdotool', ['getactivewindow']);
      const id = Number(stdout.trim());
      return Number.isInteger(id) && id > 0 ? id : null;
    } catch (error) {
      // xdotool exits 1 when no window is active; a missing binary must still surface
      if (typeof exitCode(error) === 'number') return null;
      throw error;
    }
  }

  /** Title of a window, or '' if it has none or was closed in the meantime */
  private async windowTitleLinux(id: number): Promise<string> {
    try {
      const { stdout } = await runTool('xdotool', ['getwindowname', String(id)]);
      return stdout.replace(/\r?\n$/, '');
    } catch (error) {
      if (typeof exitCode(error) === 'number') return '';
      throw error;
    }
  }

  /**
   * Bounds of the window as the user sees it, in desktop coordinates:
   * the client area plus the window manager frame (_NET_FRAME_EXTENTS), minus the invisible
   * shadow margin of client-side decorated GTK windows (_GTK_FRAME_EXTENTS).
   * Returns null if the window no longer exists.
   */
  private async visibleBoundsLinux(
    id: number,
  ): Promise<{ x: number; y: number; width: number; height: number; viewable: boolean } | null> {
    const idArg = windowIdArg(id);
    let info: { stdout: string };
    let props: { stdout: string };
    try {
      [info, props] = await Promise.all([
        runTool('xwininfo', ['-id', idArg]),
        runTool('xprop', ['-id', idArg, '_NET_FRAME_EXTENTS', '_GTK_FRAME_EXTENTS']),
      ]);
    } catch (error) {
      // Both tools exit 1 with an X error (BadWindow) for an ID that is gone;
      // a missing tool or a timeout carries no exit code and must still surface
      if (typeof exitCode(error) === 'number') return null;
      throw error;
    }
    const client = parseXwininfo(info.stdout);
    if (!client) throw new Error(`Could not read geometry of window ${idArg}`);

    const [frameLeft, frameRight, frameTop, frameBottom] = parseExtents(props.stdout, '_NET_FRAME_EXTENTS');
    const [gtkLeft, gtkRight, gtkTop, gtkBottom] = parseExtents(props.stdout, '_GTK_FRAME_EXTENTS');
    return {
      x: client.x - frameLeft + gtkLeft,
      y: client.y - frameTop + gtkTop,
      width: client.width + frameLeft + frameRight - gtkLeft - gtkRight,
      height: client.height + frameTop + frameBottom - gtkTop - gtkBottom,
      viewable: client.viewable,
    };
  }

  /** Process name as pgrep sees it; WM_CLASS if the window does not announce its PID */
  private async processNameLinux(pid: number, wmClass: string): Promise<string> {
    if (pid > 0) {
      try {
        return (await readFile(`/proc/${pid}/comm`, 'utf8')).trim();
      } catch {
        // Process of another user or host, or already gone
      }
    }
    return wmClass;
  }

  private async focusWindowLinux(titleOrId: string | number): Promise<void> {
    assertX11();
    // wmctrl -a matches the title as a case-insensitive substring; -i takes a window ID instead
    const args = typeof titleOrId === 'number'
      ? ['-i', '-a', windowIdArg(titleOrId)]
      : ['-a', titleOrId];
    try {
      await runTool('wmctrl', args);
    } catch (error) {
      // wmctrl exits 1 for an unknown title (silently) or an unknown ID (X BadWindow error)
      const stderr = String((error as { stderr?: unknown }).stderr ?? '');
      if (exitCode(error) === 1 && (!stderr.trim() || stderr.includes('BadWindow'))) {
        throw new Error(
          typeof titleOrId === 'number'
            ? `Window with ID ${titleOrId} not found`
            : `Window with title containing "${titleOrId}" not found`
        );
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to focus window: ${msg}`);
    }
  }
}

export const windowManager = new WindowManager();
