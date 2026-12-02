/**
 * Window matching by title, shared by desktop_screenshot and desktop_read_ui so that both tools
 * pick the same window for the same title. (desktop_read_ui on macOS tries app names first, in
 * the Swift helper.)
 */

import type { WindowInfo } from '../types/index.js';

/**
 * Appended to "not found": on macOS a window list without any titled window usually means the
 * Screen Recording permission is missing, which hides the titles of other apps' windows
 */
export function emptyListHint(windows: WindowInfo[]): string {
  return windows.length > 0
    ? ''
    : '. No window with a title is listed at all; on macOS that usually means the Screen Recording ' +
      'permission is missing (System Settings > Privacy & Security > Screen Recording)';
}

/**
 * A note naming the windows in front of win that overlap it, or undefined. For macOS, where the
 * window list runs front to back and a window screenshot shows the window whole although a click
 * reaches whatever lies on top (measured: a click into a covered System Settings window brought
 * the Finder window over it to the front). win must be an element of windows.
 */
export function coverNote(
  windows: WindowInfo[],
  win: WindowInfo,
  seen = 'The image shows the window whole',
): string | undefined {
  const overlaps = (w: WindowInfo) =>
    w.x < win.x + win.width && win.x < w.x + w.width && w.y < win.y + win.height && win.y < w.y + w.height;
  const covering = windows.slice(0, Math.max(0, windows.indexOf(win))).filter(overlaps);
  if (covering.length === 0) return undefined;
  const shown = covering.slice(0, 3).map((w) => `"${w.title}" (${w.processName})`).join(', ');
  const rest = covering.length > 3 ? ` and ${covering.length - 3} more` : '';
  return (
    `In front of this window, and overlapping it: ${shown}${rest}. ${seen}, ` +
    'but a click where they overlap reaches them. Bring it to the front first, e.g. with desktop_windows focus.'
  );
}

/** Windows whose title contains windowTitle, ignoring case; throws if there is none */
export function windowsTitled(windows: WindowInfo[], windowTitle: string): WindowInfo[] {
  const needle = windowTitle.toLowerCase();
  const matches = windows.filter((w) => w.title.toLowerCase().includes(needle));
  if (matches.length === 0) {
    throw new Error(`Window with title containing "${windowTitle}" not found${emptyListHint(windows)}`);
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
export function pickWindow(
  matches: WindowInfo[],
  windowTitle: string,
  capturable: (win: WindowInfo) => boolean = () => true,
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
    // Per window on every platform; on macOS only with the Accessibility permission, without it
    // every window of the frontmost app is marked and none is singled out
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
