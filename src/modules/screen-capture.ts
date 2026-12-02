/**
 * ScreenCapture Module
 * Handles desktop and window screenshots: screencapture on macOS, screenshot-desktop on Linux, sharp
 * for processing.
 * On Windows, captures with GDI in CoDriver's Windows helper instead (win-helper.ts):
 * screenshot-desktop's screenCapture bat is quarantined by antivirus software
 * (ThreatDown/Malwarebytes: RiskWare.ScreenCapture).
 * On Linux (X11), screenshot-desktop captures through ImageMagick's `import` and lists the
 * outputs with xrandr.
 * A single window is cropped from its monitor on Windows and Linux; on macOS screencapture takes
 * it by its window ID.
 */

import screenshot from 'screenshot-desktop';
import sharp from 'sharp';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { windowManager } from './window-manager.js';
import { coverNote, pickWindow, windowsTitled } from './window-match.js';
import { winHelper } from './win-helper.js';
import { macHelper } from './mac-helper.js';
import { assertX11 } from './linux.js';
import { fitSize } from './image-size.js';
import type { ScreenshotOptions, ScreenshotResult, DisplayInfo, Region, WindowInfo } from '../types/index.js';

/** A 4K PNG takes about 0.2 s in the helper; leave room for a slow disk or antivirus scan */
const CAPTURE_TIMEOUT_MS = 30_000;

/**
 * Capture one display on Windows to a PNG file, through the Windows helper (GDI, per-monitor
 * DPI aware like screenshot-desktop's former screenCapture.exe, so bounds are physical pixels).
 * Without deviceName the primary display is captured.
 */
async function captureWindows(imgPath: string, deviceName?: string): Promise<void> {
  const answer = await winHelper.request('capture', [imgPath, deviceName ?? ''], CAPTURE_TIMEOUT_MS);
  // A display can disappear between listing and capturing
  if (answer === 'not found') {
    throw new Error(`Failed to capture display ${deviceName}`);
  }
}

/** How long to wait before removing a capture file again that was still held open */
const REMOVE_RETRY_MS = 2_000;

/**
 * Remove a capture file. After a failed capture (a timeout, for one) the helper may still be
 * ending: it can hold the file it was writing (EBUSY) or even write it yet, so then it is
 * removed once more a little later.
 */
function removeCapture(path: string, captureFailed: boolean): void {
  const remove = (): void => {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      if (!captureFailed) throw error;
    }
  };
  remove();
  if (!captureFailed) return;
  setTimeout(() => {
    try {
      remove();
    } catch (error) {
      console.error(`CoDriver: could not remove the screenshot file ${path}: ${(error as Error).message}`);
    }
  }, REMOVE_RETRY_MS).unref();
}

/** Monitor in virtual desktop coordinates: physical pixels on Windows and Linux, points on macOS */
interface Monitor {
  /** Device name on Windows (`\\.\DISPLAY1`), xrandr output name on Linux (`eDP-1`), display name on macOS */
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Linux and macOS; on Windows the primary monitor is the one at (0, 0) */
  primary?: boolean;
}

/** A monitor's rectangle as a region */
const rect = (m: Monitor): Region => [m.x, m.y, m.width, m.height];

/**
 * List displays on macOS through the Swift helper: the main one first, as screencapture -D counts
 * them, with bounds in points
 */
async function listMacDisplays(): Promise<Monitor[]> {
  const displays = JSON.parse(await macHelper.query(['displays'])) as Array<Monitor & { main: boolean }>;
  return displays.map(({ name, x, y, width, height, main }) => ({ name, x, y, width, height, primary: main }));
}

/** List monitors on Windows, in virtual desktop coordinates (physical pixels) */
async function listWindowsMonitors(): Promise<Monitor[]> {
  return JSON.parse(await winHelper.request('monitors')) as Monitor[];
}

/**
 * List monitors on Linux via screenshot-desktop (xrandr). The name is what its screen option expects.
 */
async function listLinuxMonitors(): Promise<Monitor[]> {
  assertX11();
  try {
    const displays = await screenshot.listDisplays();
    return displays.map((d) => ({
      name: String(d.id),
      x: d.offsetX ?? 0,
      y: d.offsetY ?? 0,
      width: d.width ?? 0,
      height: d.height ?? 0,
      primary: d.primary === true,
    }));
  } catch (error) {
    throw new Error(`Failed to list displays: ${describeLinuxCaptureError(error)}`);
  }
}

/** Monitors of the current platform, or null where their bounds are unknown (macOS) */
async function listMonitors(): Promise<Monitor[] | null> {
  if (process.platform === 'win32') return listWindowsMonitors();
  if (process.platform === 'linux') return listLinuxMonitors();
  return null;
}

/** Name the missing package when xrandr or ImageMagick's import is not installed */
function describeLinuxCaptureError(error: unknown): string {
  const err = error as { code?: unknown; path?: unknown } | null;
  if (err?.code === 'ENOENT' && err.path === 'import') {
    return 'ImageMagick is not installed. Install it with: sudo apt install imagemagick';
  }
  // screenshot-desktop runs xrandr through a shell, which reports a missing command as exit code 127
  if (err?.code === 127) {
    return 'xrandr is not installed. Install it with: sudo apt install x11-xserver-utils';
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run macOS's screencapture with these options (without sound, as PNG) and return the image.
 * what names the subject in the error.
 */
async function screencapture(options: string[], what: string): Promise<Buffer> {
  try {
    return await runScreencapture(options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to capture ${what}: ${reason}${await screenRecordingHint()}`);
  }
}

/** screencapture itself; fails with its reason, e.g. "could not create image from window" */
function runScreencapture(options: string[]): Promise<Buffer> {
  // Tool calls can run in parallel, so the name must not depend on the time alone
  const imgPath = join(tmpdir(), `codriver_screenshot_${randomUUID()}.png`);
  return new Promise((resolve, reject) => {
    execFile('screencapture', ['-x', ...options, '-t', 'png', imgPath], {
      timeout: 15000,
    }, (err, _stdout, stderr) => {
      try {
        // e.g. "could not create image from window" when it closed after the window list
        if (err) throw new Error(String(stderr ?? '').trim() || err.message);
        resolve(readFileSync(imgPath));
      } catch (error) {
        reject(error);
      } finally {
        try { unlinkSync(imgPath); } catch { /* never written */ }
      }
    });
  });
}

/**
 * What to add to a failed capture's reason where the Screen Recording permission is missing:
 * screencapture then says only "could not create image from display" (measured in Claude Desktop
 * on 2026-12-02). Asked only after a failure, since it starts the helper once more; where the
 * helper cannot tell, nothing is added.
 */
async function screenRecordingHint(): Promise<string> {
  try {
    if ((await macHelper.query(['screen-access'])).trim() !== 'denied') return '';
  } catch {
    return '';
  }
  return '. The Screen Recording permission is not granted to the app CoDriver runs in (a terminal, Claude, ...): ' +
    'enable it in System Settings > Privacy & Security > Screen Recording, then restart that app.';
}

/**
 * Capture one window on macOS by its window ID: only that window, also where others cover it,
 * without its shadow, at the display's backing scale (two pixels per point on Retina).
 */
function captureMacWindow(win: WindowInfo): Promise<Buffer> {
  return screencapture(['-o', '-l', String(win.id)], `window "${win.title}" (${win.processName})`);
}

/** Intersection of two rectangles, or null if they do not overlap */
function intersect(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/** The visible part of a window on the monitor showing most of it, or null if no monitor shows it */
function placeWindow(
  win: WindowInfo,
  monitors: Monitor[],
): { monitor: Monitor; area: { x: number; y: number; width: number; height: number } } | null {
  // X11 keeps the geometry of minimized windows, so they have to be skipped explicitly
  if (win.isVisible === false) return null;
  // Minimized windows on Windows (-32000) overlap no monitor
  let best: { monitor: Monitor; area: { x: number; y: number; width: number; height: number } } | null = null;
  for (const monitor of monitors) {
    const area = intersect(win, monitor);
    if (area && (!best || area.width * area.height > best.area.width * best.area.height)) {
      best = { monitor, area };
    }
  }
  return best;
}

/** A window found on a monitor, with its crop region relative to the monitor's top-left corner */
interface LocatedWindow {
  window: WindowInfo;
  monitor: Monitor;
  crop: Region;
  /** Why this window was taken, see pickWindow */
  note?: string;
}

/**
 * Region to cut from the monitor image and the desktop area it shows.
 * A requested region is relative to the window; monitor pixels are desktop units here.
 */
function cropToWindow({ monitor, crop }: LocatedWindow, region: Region | undefined): { region: Region; area: Region } {
  const cut: Region = region ? [crop[0] + region[0], crop[1] + region[1], region[2], region[3]] : crop;
  return { region: cut, area: [monitor.x + cut[0], monitor.y + cut[1], cut[2], cut[3]] };
}

export class ScreenCapture {
  /**
   * Take a screenshot of the desktop or a specific window.
   * Captures with each platform's tool (see the module comment) and processes with sharp.
   */
  async capture(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const { format = 'png', quality = 80, screen: screenId } = options;
    // An empty title would match every window; it means no title
    const windowTitle = options.windowTitle?.trim() ? options.windowTitle : undefined;
    let region = options.region;

    let buffer: Buffer;
    /** The window captured with windowTitle */
    let window: WindowInfo | undefined;
    /** Why that window was taken, see pickWindow */
    let note: string | undefined;
    /** Desktop area the final image shows */
    let area: Region | undefined;
    /**
     * Desktop rectangle the whole captured image shows, where it is known: a macOS window, or the
     * screen. Its pixels can differ from desktop units (points on a Retina display).
     */
    let frame: Region | undefined;

    if (process.platform === 'win32') {
      let deviceName: string | undefined;
      if (windowTitle != null) {
        // Capture the monitor holding (most of) the window, then crop to the window
        const located = await this.locateWindow(windowTitle, listWindowsMonitors);
        ({ window, note } = located);
        deviceName = located.monitor.name;
        ({ region, area } = cropToWindow(located, region));
      } else if (screenId != null) {
        const monitors = await listWindowsMonitors();
        const monitor = monitors[screenId];
        if (!monitor) {
          throw new Error(`Display ${screenId} not found. Use desktop_displays to list available monitors.`);
        }
        deviceName = monitor.name;
        frame = rect(monitor);
      } else {
        // The primary monitor, which the helper captures without a device name, lies at (0, 0).
        // Without the list the capture still works, only without the click conversion.
        const primary = await listWindowsMonitors()
          .then((monitors) => monitors.find((m) => m.x === 0 && m.y === 0))
          .catch(() => undefined);
        if (primary) frame = rect(primary);
      }

      // Tool calls can run in parallel; a name from the clock repeats within a millisecond
      const imgPath = join(tmpdir(), `codriver_screenshot_${randomUUID()}.png`);
      let captured = false;
      try {
        await captureWindows(imgPath, deviceName);
        buffer = readFileSync(imgPath);
        captured = true;
      } finally {
        // Also after a failed or timed-out capture: a partial file may hold screen content
        removeCapture(imgPath, !captured);
      }
    } else if (process.platform === 'linux') {
      assertX11();
      // Without screen or windowTitle screenshot-desktop captures the primary output
      let output: string | undefined;
      if (windowTitle != null) {
        const located = await this.locateWindow(windowTitle, listLinuxMonitors);
        ({ window, note } = located);
        output = located.monitor.name;
        ({ region, area } = cropToWindow(located, region));
      } else if (screenId != null) {
        const monitor = (await listLinuxMonitors())[screenId];
        if (!monitor) {
          throw new Error(`Display ${screenId} not found. Use desktop_displays to list available monitors.`);
        }
        output = monitor.name;
        frame = rect(monitor);
      } else {
        // screenshot-desktop takes the primary output, else the first one. Without the list (no
        // xrandr) the capture still works, only without the click conversion.
        const primary = await listLinuxMonitors()
          .then((monitors) => monitors.find((m) => m.primary) ?? monitors[0])
          .catch(() => undefined);
        if (primary) frame = rect(primary);
      }

      try {
        buffer = await screenshot({ format: 'png', ...(output != null ? { screen: output } : {}) });
      } catch (error) {
        throw new Error(`Failed to capture screen: ${describeLinuxCaptureError(error)}`);
      }
    } else if (windowTitle != null) {
      // macOS lists on-screen windows only, and screencapture takes a covered window as it is
      const windows = await windowManager.listWindows();
      ({ window, note } = pickWindow(windowsTitled(windows, windowTitle), windowTitle, () => true));
      // The image hides what covers the window; a click does not
      note = [note, coverNote(windows, window)].filter(Boolean).join('\n') || undefined;
      buffer = await captureMacWindow(window);
      frame = [window.x, window.y, window.width, window.height];
    } else {
      // A display by its index in the helper's list, which screencapture -D counts from 1 (the
      // main display). Without the list only the main display can be captured, without the click
      // conversion; a chosen display needs it.
      const displays = await listMacDisplays().catch((error: unknown) => {
        if (screenId != null) throw error;
        return undefined;
      });
      const index = screenId ?? 0;
      if (screenId != null && !displays?.[screenId]) {
        throw new Error(`Display ${screenId} not found. Use desktop_displays to list available monitors.`);
      }
      buffer = await screencapture(['-D', String(index + 1)], `display ${index}`);
      const display = displays?.[index];
      if (display) frame = rect(display);
    }

    let image = sharp(buffer);
    const metadata = await image.metadata();
    let width = metadata.width ?? 0;
    let height = metadata.height ?? 0;

    if (frame && width > 0 && height > 0) {
      // Image pixels per desktop unit, e.g. two pixels per point on a Retina display
      const [fx, fy, fw, fh] = frame;
      const sx = fw / width;
      const sy = fh / height;
      area = region ? [fx + region[0] * sx, fy + region[1] * sy, region[2] * sx, region[3] * sy] : frame;
    }

    // Crop to region if specified [x, y, width, height]
    if (region) {
      const [rx, ry, rw, rh] = region;
      image = image.extract({ left: rx, top: ry, width: rw, height: rh });
      width = rw;
      height = rh;
    }

    // A window or screen whose place is known comes at one pixel per desktop unit, so image pixels
    // add straight onto its position, and no larger than every model sees it unresized (fitSize),
    // unless a scale was asked for
    let size: [number, number] | undefined;
    if (width > 0 && height > 0) {
      if (options.scale === undefined && area) {
        size = fitSize(width, height, Math.min(1, area[2] / width));
      } else if (options.scale !== undefined && options.scale < 1) {
        // At least one pixel per side: a thin strip would round to none, which sharp refuses
        size = [Math.max(1, Math.round(width * options.scale)), Math.max(1, Math.round(height * options.scale))];
      }
    }
    if (size && (size[0] !== width || size[1] !== height)) {
      image = image.resize(size[0], size[1]);
      [width, height] = size;
    }

    // Output format: PNG (lossless) or JPEG (compressed, smaller for remote)
    let outputBuffer: Buffer;
    let mimeType: string;
    if (format === 'jpeg') {
      outputBuffer = await image.jpeg({ quality }).toBuffer();
      mimeType = 'image/jpeg';
    } else {
      outputBuffer = await image.png().toBuffer();
      mimeType = 'image/png';
    }

    const data = outputBuffer.toString('base64');

    return {
      data,
      mimeType,
      width,
      height,
      ...(window ? { window: { title: window.title, processName: window.processName } } : {}),
      ...(area ? { area } : {}),
      ...(note ? { note } : {}),
    };
  }

  /**
   * List all available displays/monitors.
   * The id is the index to pass as desktop_screenshot's screen parameter, on every platform.
   */
  async listDisplays(): Promise<DisplayInfo[]> {
    // On macOS in points, indexed as desktop_screenshot's screen counts them
    const monitors = (await listMonitors()) ?? (await listMacDisplays());
    return monitors.map((m, index) => ({
      id: index,
      name: m.name,
      x: m.x,
      y: m.y,
      width: m.width,
      height: m.height,
    }));
  }

  /**
   * Find the window a title means (see pickWindow) and the monitor showing most of it.
   * Returns the crop region relative to that monitor's top-left corner.
   */
  private async locateWindow(
    windowTitle: string,
    getMonitors: () => Promise<Monitor[]>,
  ): Promise<LocatedWindow> {
    // Not found is decided before the monitors are listed
    const matches = windowsTitled(await windowManager.listWindows(), windowTitle);
    const monitors = await getMonitors();
    const { window, note } = pickWindow(matches, windowTitle, (win) => placeWindow(win, monitors) !== null);
    const { monitor, area } = placeWindow(window, monitors)!;
    return {
      window,
      monitor,
      crop: [area.x - monitor.x, area.y - monitor.y, area.width, area.height],
      ...(note ? { note } : {}),
    };
  }
}

export const screenCapture = new ScreenCapture();
