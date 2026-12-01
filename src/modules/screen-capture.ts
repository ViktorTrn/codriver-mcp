/**
 * ScreenCapture Module
 * Handles desktop and window screenshots using screenshot-desktop (macOS) + sharp.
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
import { winHelper } from './win-helper.js';
import { assertX11 } from './linux.js';
import type { ScreenshotOptions, ScreenshotResult, DisplayInfo, Region, Coordinate, WindowInfo } from '../types/index.js';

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

/** Monitor in virtual desktop coordinates (physical pixels) */
interface Monitor {
  /** Device name on Windows (`\\.\DISPLAY1`), xrandr output name on Linux (`eDP-1`) */
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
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
 * Capture one window on macOS by its window ID: only that window, also where others cover it,
 * without its shadow, at the display's backing scale (two pixels per point on Retina).
 */
function captureMacWindow(win: WindowInfo): Promise<Buffer> {
  // Tool calls can run in parallel, so the name must not depend on the time alone
  const imgPath = join(tmpdir(), `codriver_window_${randomUUID()}.png`);
  return new Promise((resolve, reject) => {
    execFile('screencapture', ['-x', '-o', '-l', String(win.id), '-t', 'png', imgPath], {
      timeout: 15000,
    }, (err, _stdout, stderr) => {
      try {
        // e.g. "could not create image from window" when it closed after the window list
        if (err) throw new Error(String(stderr ?? '').trim() || err.message);
        resolve(readFileSync(imgPath));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        reject(new Error(`Failed to capture window "${win.title}" (${win.processName}): ${reason}`));
      } finally {
        try { unlinkSync(imgPath); } catch { /* never written */ }
      }
    });
  });
}

/** Windows whose title contains windowTitle, ignoring case; throws if there is none */
function windowsTitled(windows: WindowInfo[], windowTitle: string): WindowInfo[] {
  const needle = windowTitle.toLowerCase();
  const matches = windows.filter((w) => w.title.toLowerCase().includes(needle));
  if (matches.length === 0) {
    throw new Error(`Window with title containing "${windowTitle}" not found`);
  }
  return matches;
}

/**
 * The one window among the matches that windowTitle means. A whole title (ignoring case) wins over
 * titles that merely contain it, and windows that cannot be captured drop out. Several remaining
 * windows with different titles are an error: capturing any one of them could show the caller a
 * window it did not mean, and a longer part of the title tells them apart. Windows with identical
 * titles cannot be told apart by title, so the focused one is taken, or else the first in the
 * window list, with a note naming the others.
 */
function pickWindow(
  matches: WindowInfo[],
  windowTitle: string,
  capturable: (win: WindowInfo) => boolean,
): { window: WindowInfo; note?: string } {
  const needle = windowTitle.toLowerCase();
  const exact = matches.filter((w) => w.title.toLowerCase() === needle);
  const pool = exact.length > 0 ? exact : matches;
  const candidates = pool.filter(capturable);
  if (candidates.length === 1) return { window: candidates[0]! };
  if (candidates.length === 0) {
    throw new Error(
      `Window "${pool[0]!.title}" is not visible on any display (minimized or on another workspace?)`
    );
  }

  const [first, ...others] = candidates as [WindowInfo, ...WindowInfo[]];
  if (others.every((w) => w.title.toLowerCase() === first.title.toLowerCase())) {
    // Per window on Windows and Linux; per app on macOS, where it singles out none of an app's windows
    const focused = candidates.filter((w) => w.isFocused);
    if (focused.length === 1) return { window: focused[0]! };
    const where = (w: WindowInfo) => `(${w.x}, ${w.y}), ${w.width}x${w.height}`;
    return {
      window: first,
      note:
        `${candidates.length} windows are titled exactly "${first.title}"; this is the first in the window list ` +
        `(the frontmost on macOS and Windows) at ${where(first)}. The others: ${others.map(where).join('; ')}. ` +
        'To capture another one, bring it to the front first, e.g. by clicking it.',
    };
  }
  const shown = candidates.slice(0, 10).map((w) => `"${w.title}" (${w.processName})`).join(', ');
  const rest = candidates.length > 10 ? ` and ${candidates.length - 10} more` : '';
  throw new Error(
    `Window title "${windowTitle}" matches ${candidates.length} windows: ${shown}${rest}. ` +
    'Pass the whole title or a longer part of it to pick one.'
  );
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
   * Uses screenshot-desktop for capture and sharp for processing.
   */
  async capture(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const { scale = 1.0, format = 'png', quality = 80, screen: screenId } = options;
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
    /** Desktop rectangle of the whole captured image, where its pixels are not desktop units (macOS) */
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
      }

      const imgPath = join(tmpdir(), `codriver_screenshot_${Date.now()}.png`);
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
      }

      try {
        buffer = await screenshot({ format: 'png', ...(output != null ? { screen: output } : {}) });
      } catch (error) {
        throw new Error(`Failed to capture screen: ${describeLinuxCaptureError(error)}`);
      }
    } else if (windowTitle != null) {
      // macOS lists on-screen windows only, and screencapture takes a covered window as it is
      ({ window, note } = pickWindow(windowsTitled(await windowManager.listWindows(), windowTitle), windowTitle, () => true));
      buffer = await captureMacWindow(window);
      frame = [window.x, window.y, window.width, window.height];
    } else {
      const captureOpts: { format: 'png'; screen?: number } = { format: 'png' };
      if (screenId != null) captureOpts.screen = screenId;
      buffer = await screenshot(captureOpts);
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

    // Scale down if requested
    if (scale < 1.0) {
      const newWidth = Math.round(width * scale);
      const newHeight = Math.round(height * scale);
      image = image.resize(newWidth, newHeight);
      width = newWidth;
      height = newHeight;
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
   * On Windows and Linux the id is the index to pass as desktop_screenshot's screen parameter.
   */
  async listDisplays(): Promise<DisplayInfo[]> {
    const monitors = await listMonitors();
    if (monitors) {
      return monitors.map((m, index) => ({
        id: index,
        name: m.name,
        x: m.x,
        y: m.y,
        width: m.width,
        height: m.height,
      }));
    }
    const displays = await screenshot.listDisplays();
    return displays.map((d) => ({ id: Number(d.id), name: d.name }));
  }

  /**
   * Convert a coordinate relative to a display (as in a full-size desktop_screenshot of that
   * screen) into virtual desktop coordinates for input injection.
   * Rejects points outside the display so a wrong guess never lands on a neighbouring monitor.
   */
  async toDesktopCoordinate(screenId: number, [x, y]: Coordinate): Promise<Coordinate> {
    const monitors = await listMonitors();
    if (!monitors) {
      throw new Error('Screen-relative coordinates are only supported on Windows and Linux.');
    }
    const monitor = monitors[screenId];
    if (!monitor) {
      throw new Error(`Display ${screenId} not found. Use desktop_displays to list available monitors.`);
    }
    if (x < 0 || y < 0 || x >= monitor.width || y >= monitor.height) {
      throw new Error(
        `Coordinate (${x}, ${y}) is outside display ${screenId} (${monitor.width}x${monitor.height}).`
      );
    }
    return [monitor.x + x, monitor.y + y];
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
