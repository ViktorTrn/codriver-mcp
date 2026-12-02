/**
 * WindowManager Module
 * Handles window enumeration, focus, and management.
 * macOS: CoreGraphics via the Swift helper (listing, fallback focus) + AppleScript (focus).
 * Windows: Win32 P/Invoke in the long-running C# helper (win-helper.ts).
 * Linux (X11): wmctrl (listing, focus) + xdotool (active window) + xwininfo/xprop (geometry).
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { assertX11, exitCode, listX11Windows, runTool, windowIdArg } from './linux.js';
import { macHelper } from './mac-helper.js';
import { winHelper } from './win-helper.js';
import type { ActiveWindow, WindowFrame, WindowInfo } from '../types/index.js';

const execFileAsync = promisify(execFile);

/** The helper answers "active" in well under 1 ms; this only catches a stuck one */
const IDLE_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * macOS answers in under 1 ms too (0.6 ms measured). Above the helper's 2 s Accessibility timeout,
 * so an app that does not answer gives an error answer instead of a stopped helper.
 */
const MAC_IDLE_LOOKUP_TIMEOUT_MS = 3_000;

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
   * Where a window lies now, by its ID in the window list, or null where it is not on screen
   * (closed, minimized, hidden, on another Space or virtual desktop). A ref click asks before every
   * click, so macOS asks the long-running helper (CoreGraphics answers fresh there, unlike AppKit's
   * frontmost app) instead of starting one for the whole list. Windows has its own command: the
   * window list keeps minimized windows and those on another virtual desktop.
   */
  async windowFrame(id: number): Promise<WindowFrame | null> {
    if (process.platform === 'darwin') {
      return JSON.parse(await macHelper.request(`frame ${id}`)) as WindowFrame | null;
    }
    if (process.platform === 'win32') {
      return JSON.parse(await winHelper.request('frame', [String(id)])) as WindowFrame | null;
    }
    const window = (await this.listWindows()).find((w) => w.id === id);
    return window ? { x: window.x, y: window.y, width: window.width, height: window.height } : null;
  }

  /**
   * The window that receives keyboard input, or null if none is active.
   * Cheap everywhere: two xdotool calls on Linux, one command of the long-running helper on
   * Windows and on macOS (Accessibility API).
   * ifIdle: on Windows and macOS, fail at once unless the helper can answer right away (isIdle).
   */
  async getActiveWindow({ ifIdle = false }: { ifIdle?: boolean } = {}): Promise<ActiveWindow | null> {
    if (process.platform === 'win32') {
      if (ifIdle) {
        // Only when it can answer at once: never wait for a start or a long UI Automation read
        if (!winHelper.isIdle()) {
          // Started in the background (at most once in 30 s), so a later lookup finds it running
          winHelper.wake();
          throw new Error('The Windows helper is not idle.');
        }
        return JSON.parse(await winHelper.request('active', [], IDLE_LOOKUP_TIMEOUT_MS)) as ActiveWindow | null;
      }
      // Same result as the focused entry of listWindows: visible and titled, or null
      return JSON.parse(await winHelper.request('active')) as ActiveWindow | null;
    }
    if (process.platform === 'linux') {
      assertX11();
      const id = await this.activeWindowIdLinux();
      return id === null ? null : { id, title: await this.windowTitleLinux(id) };
    }
    if (process.platform === 'darwin') {
      // The focused window of the app with the keyboard focus, through the Accessibility API, which
      // answers fresh in the long-running helper. The window list knew only the frontmost app, took
      // the first of its titled windows (not a dialog without a title in front of them) and showed
      // no titles without Screen Recording.
      if (ifIdle) {
        // As on Windows: never wait for a compile, a start or another command
        if (!macHelper.isIdle()) {
          macHelper.wake();
          throw new Error('The macOS helper is not idle.');
        }
        return JSON.parse(await macHelper.request('active', MAC_IDLE_LOOKUP_TIMEOUT_MS)) as ActiveWindow | null;
      }
      return JSON.parse(await macHelper.request('active')) as ActiveWindow | null;
    }
    throw new Error(`Active window lookup not implemented for ${process.platform}.`);
  }

  // --- macOS Implementation ---

  private async listWindowsMacOS(): Promise<WindowInfo[]> {
    try {
      // A fresh run per call: a long-running process would see a stale frontmost app
      const stdout = await macHelper.query(['windows']);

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
    // The title goes in as an argument, never into source code
    const answer = (await macHelper.query(['activate', title])).trim();
    if (answer === 'not found') {
      throw new Error(`No app matching "${title}" found. Accessibility permission may be needed for window-level focus.`);
    }
    if (answer.startsWith('several ')) {
      throw new Error(`Several apps match "${title}": ${answer.slice('several '.length)}. Name one of them exactly.`);
    }
  }

  // --- Windows Implementation ---

  private async listWindowsWindows(): Promise<WindowInfo[]> {
    try {
      const entries = JSON.parse(await winHelper.request('windows')) as Array<{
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
    let answer: string;
    try {
      // The title goes in as an argument, never into source code
      answer = await winHelper.request('focus', [title]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to focus window: ${msg}`);
    }
    if (answer === 'not found') {
      throw new Error(`Window with title containing "${title}" not found`);
    }
    // Windows may keep the foreground for the window the user works in ("refused <active window>")
    if (answer.startsWith('refused')) {
      const front = JSON.parse(answer.slice('refused'.length).trim() || 'null') as ActiveWindow | null;
      throw new Error(
        `Windows did not bring the window "${title}" to the front` +
        (front ? `; "${front.title}" stays active.` : '.'),
      );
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
