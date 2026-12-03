/**
 * InputController Module
 * Mouse: CGEvent on macOS through the Swift helper (mac-helper.ts; robotjs moveMouse is
 *        broken on Sequoia), robotjs on Windows and Linux (X11, via the XTest extension); on
 *        Windows the C# helper puts the cursor (win-helper.ts), because robotjs lands one pixel short
 * Keyboard: robotjs (cross-platform); text on Linux is typed with xdotool, because robotjs
 *        assumes a US keyboard layout there, on Windows by the C# helper, because robotjs
 *        never releases the characters it types there, and on macOS by the Swift helper, because
 *        robotjs's characters took the modifiers a combination left in the session; arrow keys
 *        on macOS go through the Swift helper, because robotjs leaves out the device flags that
 *        system shortcuts check, and the helper releases the modifiers of robotjs's combinations
 */

import robot from '@jitsi/robotjs';
import { assertX11, runToolWithInput } from './linux.js';
import { macHelper } from './mac-helper.js';
import { winHelper } from './win-helper.js';
import type { ClickOptions, TypeOptions, KeyOptions, ScrollOptions, DragOptions } from '../types/index.js';

// Map user-friendly key names to robotjs key names
const KEY_MAP: Record<string, string> = {
  // Modifiers (used in combinations like "ctrl+c")
  ctrl: 'control',
  cmd: 'command',
  win: 'command',
  meta: 'command',
  super: 'command',
  control: 'control',
  command: 'command',
  alt: 'alt',
  shift: 'shift',

  // Navigation
  enter: 'enter',
  return: 'enter',
  tab: 'tab',
  escape: 'escape',
  esc: 'escape',
  space: 'space',
  backspace: 'backspace',
  delete: 'delete',
  del: 'delete',

  // Arrow keys
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',

  // Page navigation
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',

  // Function keys
  f1: 'f1', f2: 'f2', f3: 'f3', f4: 'f4',
  f5: 'f5', f6: 'f6', f7: 'f7', f8: 'f8',
  f9: 'f9', f10: 'f10', f11: 'f11', f12: 'f12',

  // Special
  printscreen: 'printscreen',
  insert: 'insert',
  capslock: 'capslock',
  numlock: 'numlock',
  // "+" separates the parts of a combination, so the key itself needs a name
  plus: '+',
};

/**
 * Longest wait for the end of a virtual desktop switch on Windows (0.5 to 1.0 s measured on
 * Win-Dev); queued switches get as much again each (they ended 1.2 to 1.6 s apart)
 */
const DESKTOP_SWITCH_TIMEOUT_MS = 2000;

// Modifier keys that robotjs treats as modifiers in keyTap
const MODIFIER_KEYS = new Set(['control', 'command', 'alt', 'shift']);

// Key names robotjs understands as they are, beyond the aliases in KEY_MAP
const NATIVE_KEYS = new Set([
  'right_shift',
  'f13', 'f14', 'f15', 'f16', 'f17', 'f18', 'f19', 'f20', 'f21', 'f22', 'f23', 'f24',
  'audio_mute', 'audio_vol_down', 'audio_vol_up',
  'audio_play', 'audio_stop', 'audio_pause', 'audio_prev', 'audio_next',
  'numpad_0', 'numpad_1', 'numpad_2', 'numpad_3', 'numpad_4',
  'numpad_5', 'numpad_6', 'numpad_7', 'numpad_8', 'numpad_9',
]);

/** CGEventFlags bits, as in CoreGraphics' CGEventTypes.h */
const CG_FLAG = {
  shift: 0x20000,
  control: 0x40000,
  alt: 0x80000,
  command: 0x100000,
  numericPad: 0x200000,
  secondaryFn: 0x800000,
} as const;

/**
 * macOS keys whose physical events carry device flags that robotjs leaves out (it sets the
 * modifiers only). Without them, system shortcuts such as ctrl+left/right (switch Space) ignore
 * the key; a CGEvent with the flags of a real arrow key switches at once (measured on macOS 27.2).
 * Other keys are added here only once their behaviour has been measured.
 */
const MAC_FLAGGED_KEYS: Record<string, { keyCode: number; flags: number }> = {
  left: { keyCode: 123, flags: CG_FLAG.numericPad | CG_FLAG.secondaryFn },
  right: { keyCode: 124, flags: CG_FLAG.numericPad | CG_FLAG.secondaryFn },
  down: { keyCode: 125, flags: CG_FLAG.numericPad | CG_FLAG.secondaryFn },
  up: { keyCode: 126, flags: CG_FLAG.numericPad | CG_FLAG.secondaryFn },
};

/** A cursor move takes well under a millisecond in the helper */
const WIN_MOVE_TIMEOUT_MS = 2_000;

/** Pause between characters when typing slowly */
const SLOW_TYPING_DELAY_MS = 50;

const MAC_MODIFIER_FLAGS: Record<string, number> = {
  control: CG_FLAG.control,
  shift: CG_FLAG.shift,
  alt: CG_FLAG.alt,
  command: CG_FLAG.command,
};

/** ctrl+win+left/right, in any order of the modifiers: switches the virtual desktop on Windows */
function isDesktopSwitch(modifiers: string[], mainKey: string): boolean {
  return (mainKey === 'left' || mainKey === 'right') &&
    modifiers.length === 2 && modifiers.includes('control') && modifiers.includes('command');
}

/**
 * Resolve a user-friendly key name to robotjs key name.
 * Unknown names are rejected: passing them on would drop them silently, and "super+v"
 * would arrive as a bare "v".
 */
function resolveKey(name: string, combination: string): string {
  const lower = name.toLowerCase().trim();
  const mapped = KEY_MAP[lower];
  if (mapped) return mapped;
  // A single character (letter, digit, punctuation) is a key of its own
  if ([...lower].length === 1 || NATIVE_KEYS.has(lower)) return lower;
  throw new Error(
    lower
      ? `Unknown key "${name.trim()}" in "${combination}". Use a single character, a named key ` +
        '(enter, tab, escape, space, backspace, delete, up, down, left, right, home, end, pageup, ' +
        'pagedown, f1-f24, insert, printscreen, plus) or a modifier (ctrl, alt, shift, super/win/cmd/meta).'
      : `Empty key in "${combination}". Write the plus key as "plus", e.g. "ctrl+plus".`,
  );
}

export class InputController {
  /**
   * Click at a screen coordinate.
   * Uses Swift/CGEvent for reliable mouse control on macOS Sequoia.
   */
  async click(options: ClickOptions): Promise<void> {
    const { coordinate, button = 'left', doubleClick = false } = options;
    const [x, y] = coordinate;
    ensureInputSupported();

    if (process.platform === 'darwin') {
      await this.clickMacOS(x, y, button, doubleClick);
    } else {
      await this.moveTo(x, y);
      if (doubleClick) {
        robot.mouseClick(button, true);
      } else {
        robot.mouseClick(button);
      }
    }
  }

  /**
   * Type text at the current cursor position
   */
  async type(options: TypeOptions): Promise<void> {
    const { text, slowly = false } = options;
    ensureInputSupported();

    if (process.platform === 'linux') {
      await this.typeLinux(text, slowly);
    } else if (process.platform === 'win32') {
      await this.typeWindows(text, slowly);
    } else {
      await this.typeMacOS(text, slowly);
    }
  }

  /**
   * robotjs presses the characters it types on Windows without releasing them, so Windows marks
   * every one after the first as an auto-repeat, and a program that ignores repeated keys drops
   * the second of two equal letters (AutoCAD MEP took "AppData" as "ApData"). The helper presses
   * and releases each one. Unlike a cursor move this waits for the helper and never falls back to
   * robotjs: robotjs would mistype, and after a failure partway it would type the text twice.
   */
  private async typeWindows(text: string, slowly: boolean): Promise<void> {
    const delayMs = slowly ? SLOW_TYPING_DELAY_MS : 0;
    // A character takes well under a millisecond in the helper, plus its pause
    const timeout = 10_000 + text.length * (delayMs + 1) * 2;
    await winHelper.request('type', [text, String(delayMs)], timeout);
  }

  /**
   * Press a key or key combination (e.g. "ctrl+c", "enter", "alt+tab"). Returns a note where the
   * press has more to report: on Windows how long a virtual desktop switch took to end.
   */
  async key(options: KeyOptions): Promise<string | undefined> {
    const { key, repeat = 1 } = options;
    ensureInputSupported();

    const parts = key.split('+').map((p) => resolveKey(p, key));
    const modifiers: string[] = [];
    let mainKey = '';

    for (const part of parts) {
      if (MODIFIER_KEYS.has(part)) {
        modifiers.push(part);
      } else if (mainKey) {
        throw new Error(`"${key}" names more than one non-modifier key ("${mainKey}" and "${part}").`);
      } else {
        mainKey = part;
      }
    }

    if (!mainKey && modifiers.length > 0) {
      mainKey = modifiers.pop()!;
    }

    const flaggedKey = process.platform === 'darwin' ? MAC_FLAGGED_KEYS[mainKey] : undefined;
    if (flaggedKey) {
      await this.keyMacOS(flaggedKey.keyCode, flaggedKey.flags, modifiers, repeat);
      return undefined;
    }

    if (process.platform === 'win32' && isDesktopSwitch(modifiers, mainKey)) {
      return this.switchDesktop(mainKey, modifiers, repeat);
    }

    await this.pressKeys(mainKey, modifiers, repeat);
    if (process.platform === 'darwin' && modifiers.length > 0) {
      await this.releaseMacOS(modifiers);
    }
    return undefined;
  }

  private async pressKeys(mainKey: string, modifiers: string[], repeat: number): Promise<void> {
    for (let i = 0; i < repeat; i++) {
      if (modifiers.length > 0) {
        robot.keyTap(mainKey, modifiers);
      } else {
        robot.keyTap(mainKey);
      }

      if (repeat > 1 && i < repeat - 1) {
        await sleep(50);
      }
    }
  }

  /** Settles once the last virtual desktop switch has ended, or would have had time to end */
  private switchesDone: Promise<void> = Promise.resolve();

  /**
   * ctrl+win+left/right on Windows: read where the switch starts, press, and wait for its end. One
   * switch after another: the registry names the desktop before a switch that is still running, and
   * Windows queues the next press behind it, so a switch read while another runs would aim one
   * desktop short and report the end of the other. A press that could not wait holds the next
   * switch for as long as its switches may take; other keys never wait for a switch.
   */
  private async switchDesktop(mainKey: string, modifiers: string[], repeat: number): Promise<string> {
    const previous = this.switchesDone;
    let done: () => void = () => {};
    this.switchesDone = new Promise((resolve) => { done = resolve; });
    let holdMs = 0;
    try {
      await previous;
      const before = await this.beforeSwitch();
      await this.pressKeys(mainKey, modifiers, repeat);
      if (before instanceof Error) holdMs = DESKTOP_SWITCH_TIMEOUT_MS * repeat;
      return await this.awaitDesktopSwitch(before, mainKey, repeat);
    } finally {
      if (holdMs > 0) {
        setTimeout(done, holdMs).unref();
      } else {
        done();
      }
    }
  }

  /**
   * Where a desktop switch starts, as the helper's beforeswitch gives it ("desktop <index> <ids>"
   * or "windows <handles>"), or why that is not known. Like the active-window lookups, only while
   * the helper is idle: the press is what was asked for, so it never waits behind a long UI
   * Automation read or a helper start; wake() starts a missing helper for the next press, at most
   * once in 30 s.
   */
  private async beforeSwitch(): Promise<string | Error> {
    if (!winHelper.isIdle()) {
      winHelper.wake();
      return new Error('the helper was busy or not started');
    }
    return winHelper.request('beforeswitch')
      .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  }

  /**
   * Wait for the end of a virtual desktop switch. Windows cloaks the windows of the desktop left
   * behind only when the switch animation ends, 0.5 to 1.0 s after the press (measured on Win-Dev);
   * until then a ref of one of them passes the frame check of locateRef, and the click lands on the
   * desktop switched to. Never throws: the keys went out.
   */
  private async awaitDesktopSwitch(before: string | Error, mainKey: string, repeat: number): Promise<string> {
    const cannotWait = (reason: string) =>
      `CoDriver could not wait for the end of the desktop switch (${reason}); ` +
      'wait about a second before clicking a ref read before it.';
    if (before instanceof Error) return cannotWait(before.message);
    const desktop = /^desktop (\d+) ([0-9A-F]{32}(?:,[0-9A-F]{32})*)$/.exec(before);
    if (desktop) {
      const ids = desktop[2]!.split(',');
      const index = Number(desktop[1]);
      if (index >= ids.length) return cannotWait(`unexpected answer "${before}"`);
      return this.awaitDesktop(index, ids, mainKey, repeat, cannotWait);
    }
    // An empty list comes as "windows " (the answer line keeps its trailing space)
    const windows = /^windows(?: (.*))?$/.exec(before);
    if (!windows) return cannotWait(`unexpected answer "${before}"`);
    return this.awaitCloak(windows[1] ?? '', repeat, cannotWait);
  }

  /**
   * Wait until the registry names the desktop the presses go to as the current one, by its ID.
   * Windows queues the presses (two from the first desktop landed on the third) and a press with no
   * desktop in its direction switches nothing, so that desktop is known before the press. The value
   * changed within 40 ms after the last window of the desktop left behind was cloaked in every
   * measured switch, also when that desktop had no window of its own.
   */
  private async awaitDesktop(
    index: number, ids: string[], mainKey: string, repeat: number, cannotWait: (reason: string) => string,
  ): Promise<string> {
    const count = ids.length;
    const target = Math.min(count - 1, Math.max(0, index + (mainKey === 'right' ? repeat : -repeat)));
    const switches = Math.abs(target - index);
    if (switches === 0) {
      return `There is no desktop to the ${mainKey} of this one (desktop ${index + 1} of ${count}); nothing switched.`;
    }
    const goal = `desktop ${target + 1} of ${count}`;
    const timeoutMs = DESKTOP_SWITCH_TIMEOUT_MS * switches;
    try {
      const answer = await winHelper.request('awaitdesktop', [String(timeoutMs), ids[target]!], timeoutMs + 5000);
      const switched = /^switched (\d+)$/.exec(answer);
      if (switched) {
        const which = switches === 1 ? 'the desktop switch was' : `the ${switches} desktop switches were`;
        const unused = repeat - switches;
        const rest = unused === 0 ? ''
          : ` The other ${unused === 1 ? 'press' : `${unused} presses`} had no desktop to go to.`;
        return `Waited ${(Number(switched[1]) / 1000).toFixed(1)} s until ${which} complete; now on ${goal}.${rest}`;
      }
      // The position and count Windows has now: a desktop added or removed during the wait changes both
      const timedOut = /^timeout (-?\d+) (\d+)$/.exec(answer);
      if (!timedOut) return cannotWait(`unexpected answer "${answer}"`);
      const named = Number(timedOut[1]);
      const where = named >= 0
        ? `Windows names desktop ${named + 1} of ${timedOut[2]} as the current one`
        : 'Windows names none of its desktops as the current one';
      return `The desktop switch to ${goal} did not end within ${timeoutMs / 1000} s: ${where}. ` +
        'Take a screenshot before pressing again.';
    } catch (error) {
      return cannotWait(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Where the registry does not name the current desktop: wait until one of the windows shown before
   * the switch is cloaked, which happens when the first switch ends
   */
  private async awaitCloak(shown: string, repeat: number, cannotWait: (reason: string) => string): Promise<string> {
    if (!shown) return cannotWait('no window was shown before it');
    try {
      const answer = await winHelper.request(
        'awaitcloak', [String(DESKTOP_SWITCH_TIMEOUT_MS), shown], DESKTOP_SWITCH_TIMEOUT_MS + 5000,
      );
      const cloaked = /^cloaked (\d+)$/.exec(answer);
      if (cloaked) {
        const waited = `Waited ${(Number(cloaked[1]) / 1000).toFixed(1)} s until the`;
        // The windows shown before the first press cloak when the first switch ends
        return repeat > 1
          ? `${waited} first desktop switch was complete; the others may still be running.`
          : `${waited} desktop switch was complete.`;
      }
      if (answer !== 'timeout') return cannotWait(`unexpected answer "${answer}"`);
      return `No window shown before the switch was hidden within ${DESKTOP_SWITCH_TIMEOUT_MS / 1000} s. ` +
        'The desktop left behind may have had no window of its own (only minimized ones, or ones shown on all desktops), ' +
        'there may be no desktop in that direction, or the switch took longer; take a screenshot before pressing again.';
    } catch (error) {
      return cannotWait(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Drag from one coordinate to another.
   * Uses Swift/CGEvent on macOS.
   */
  async drag(options: DragOptions): Promise<void> {
    const { startCoordinate, endCoordinate } = options;
    const [sx, sy] = startCoordinate;
    const [ex, ey] = endCoordinate;
    ensureInputSupported();

    if (process.platform === 'darwin') {
      await this.dragMacOS(sx, sy, ex, ey);
    } else if (process.platform === 'linux') {
      await this.dragLinux(sx, sy, ex, ey);
    } else {
      await this.dragWindows(sx, sy, ex, ey);
    }
  }

  /**
   * Scroll at a screen position.
   * Uses Swift/CGEvent on macOS for mouse positioning.
   */
  async scroll(options: ScrollOptions): Promise<void> {
    const { coordinate, direction, amount = 3 } = options;
    const [x, y] = coordinate;
    ensureInputSupported();

    if (process.platform === 'darwin') {
      await this.scrollMacOS(x, y, direction, amount);
    } else {
      // robotjs maps a positive x to wheel button 6 (left) on X11, the opposite of Windows
      const horizontal = process.platform === 'linux' ? -amount : amount;
      await this.moveTo(x, y);
      switch (direction) {
        case 'up': robot.scrollMouse(0, amount); break;
        case 'down': robot.scrollMouse(0, -amount); break;
        case 'left': robot.scrollMouse(-horizontal, 0); break;
        case 'right': robot.scrollMouse(horizontal, 0); break;
      }
    }
  }

  /**
   * Put the cursor on x/y. Windows: robotjs moves it with SendInput's coordinates normalized to
   * 0..65535, which Windows maps back one pixel short (moveMouse(1450, 1125) clicked at
   * (1449, 1124), measured on Windows 11), so the helper puts it with SetCursorPos, exactly. As
   * with the active-window lookups, only while the helper is idle: input must not wait for a
   * helper start or a long UI Automation read, and then lands one pixel short as before.
   */
  private async moveTo(x: number, y: number): Promise<void> {
    if (process.platform === 'win32') {
      if (!winHelper.isIdle()) {
        winHelper.wake();
      } else {
        try {
          // The desktop pixel a fraction lies in
          await winHelper.request('move', [String(Math.floor(x)), String(Math.floor(y))], WIN_MOVE_TIMEOUT_MS);
          return;
        } catch (error) {
          // A point on no monitor, a cursor confined by a program (ClipCursor), no access to the
          // input desktop: robotjs behaves as it did before the helper
          console.error(`${error instanceof Error ? error.message : String(error)} Moving the cursor with robotjs.`);
        }
      }
    }
    robot.moveMouse(x, y);
  }

  // --- Windows implementation ---

  /**
   * Drag with robotjs's move as input: a cursor put by SetCursorPos alone did not start a
   * drag-and-drop in a WinForms drag source (measured on Windows 11), robotjs's did. The helper
   * puts the cursor on the start and corrects the last pixel of robotjs's move before release:
   * the drop came at (1900, 900) instead of (1899, 899).
   */
  private async dragWindows(sx: number, sy: number, ex: number, ey: number): Promise<void> {
    await this.moveTo(sx, sy);
    robot.mouseToggle('down');
    try {
      robot.dragMouse(ex, ey);
      await this.moveTo(ex, ey);
    } finally {
      // Never leave the button held down, even if a step fails
      robot.mouseToggle('up');
    }
  }

  // --- Linux (X11) implementation ---

  /**
   * Type text with xdotool. robotjs picks keys as if the layout were US: on a German layout
   * "@" arrives as "q" and "/" as "7", and characters such as umlauts are dropped entirely.
   * xdotool looks keys up in the active layout and maps characters it lacks temporarily.
   */
  private async typeLinux(text: string, slowly: boolean): Promise<void> {
    if (!text) return;
    const delayMs = slowly ? 50 : 12;
    // Typing takes delayMs per character, so the timeout has to grow with the text
    const timeout = 10000 + [...text].length * delayMs * 2;
    await runToolWithInput('xdotool', ['type', '--delay', String(delayMs), '--file', '-'], text, timeout);
  }

  /**
   * Drag in small steps: X11 toolkits only start a drag once the pointer has travelled
   * past their drag threshold, which a single jump to the target does not trigger.
   */
  private async dragLinux(sx: number, sy: number, ex: number, ey: number): Promise<void> {
    const steps = 20;
    robot.moveMouse(sx, sy);
    robot.mouseToggle('down');
    try {
      for (let i = 1; i <= steps; i++) {
        const progress = i / steps;
        robot.dragMouse(Math.round(sx + (ex - sx) * progress), Math.round(sy + (ey - sy) * progress));
        await sleep(10);
      }
    } finally {
      // Never leave the button held down, even if a step fails
      robot.mouseToggle('up');
    }
  }

  // --- macOS: commands for the long-running Swift helper (scripts/mac_helper.swift) ---
  // The second argument of send() is how long the helper pauses between the events.

  /**
   * Press a key with explicit device flags, like a physical key; all repeats in one command. The
   * helper releases the modifiers afterwards, or the flags would stay in the session's state.
   */
  private async keyMacOS(keyCode: number, keyFlags: number, modifiers: string[], repeat: number): Promise<void> {
    const flags = modifiers.reduce((all, modifier) => all | (MAC_MODIFIER_FLAGS[modifier] ?? 0), keyFlags);
    // Per press: 10 ms after key down and after key up, 50 ms before the next press (as robotjs),
    // and up to four modifier releases of 10 ms
    await macHelper.send(`key ${keyCode} ${flags} ${repeat}`, repeat * 70 + 40);
  }

  /**
   * Release the modifiers of a combination robotjs pressed. robotjs sets them on the key's own
   * events and never releases them, so the session's state kept them (Command after cmd+n), and
   * every event made later without a source took them: typed characters arrived as Command
   * shortcuts and clicks as Command clicks (measured on macOS 27.2). The key went out already,
   * so a failure is logged, not thrown: a model would press it again.
   */
  private async releaseMacOS(modifiers: string[]): Promise<void> {
    const flags = modifiers.reduce((all, modifier) => all | (MAC_MODIFIER_FLAGS[modifier] ?? 0), 0);
    try {
      await macHelper.send(`release ${flags}`, 40);
    } catch (error) {
      console.error(`CoDriver: the modifiers of the key combination may still count as held: ${(error as Error).message}`);
    }
  }

  /**
   * Type through the helper: each character pressed and released with no modifier flags, also
   * characters beyond U+FFFF (robotjs cut them to 16 bits), the text base64 encoded because the
   * helper reads a line of words. It never falls back to robotjs, which typed nothing after a
   * combination (see releaseMacOS) and would type a partly typed text twice.
   */
  private async typeMacOS(text: string, slowly: boolean): Promise<void> {
    if (text === '') return;
    const delayMs = slowly ? SLOW_TYPING_DELAY_MS : 0;
    // A character takes well under a millisecond in the helper, plus its pause; twice that and
    // 5 s on top of send's own 5 s, as on Windows, so a late timer does not end the helper midway
    const characters = [...text].length;
    await macHelper.send(
      `type ${Buffer.from(text, 'utf8').toString('base64')} ${delayMs}`,
      5_000 + characters * (delayMs + 1) * 2,
    );
  }

  private async clickMacOS(x: number, y: number, button: string, doubleClick: boolean): Promise<void> {
    // 10 ms for the cursor to settle, 50 ms before the second click of a double click
    await macHelper.send(`click ${x} ${y} ${button} ${doubleClick ? 2 : 1}`, doubleClick ? 60 : 10);
  }

  private async dragMacOS(sx: number, sy: number, ex: number, ey: number): Promise<void> {
    // 50 ms after moving there, 50 ms after pressing, 20 steps of 10 ms
    await macHelper.send(`drag ${sx} ${sy} ${ex} ${ey}`, 300);
  }

  private async scrollMacOS(x: number, y: number, direction: string, amount: number): Promise<void> {
    let dy = 0;
    let dx = 0;
    switch (direction) {
      case 'up': dy = amount; break;
      case 'down': dy = -amount; break;
      case 'left': dx = -amount; break;
      case 'right': dx = amount; break;
    }
    // Whole lines: the schema allows fractions, which the earlier Int32() conversion truncated
    await macHelper.send(`scroll ${x} ${y} ${Math.trunc(dy)} ${Math.trunc(dx)}`, 10);
  }
}

/**
 * Reject input injection where it cannot work: XTest events do not reach Wayland clients.
 */
function ensureInputSupported(): void {
  if (process.platform === 'linux') assertX11();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const inputController = new InputController();
