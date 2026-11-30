/**
 * InputController Module
 * Mouse: Swift/CGEvent on macOS (robotjs moveMouse broken on Sequoia), robotjs on Windows
 *        and Linux (X11, via the XTest extension)
 * Keyboard: robotjs (cross-platform); text on Linux is typed with xdotool, because robotjs
 *        assumes a US keyboard layout there; arrow keys on macOS go through Swift/CGEvent,
 *        because robotjs leaves out the device flags that system shortcuts check
 */

import robot from '@jitsi/robotjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertX11, runToolWithInput } from './linux.js';
import type { ClickOptions, TypeOptions, KeyOptions, ScrollOptions, DragOptions } from '../types/index.js';

const execFileAsync = promisify(execFile);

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

const MAC_MODIFIER_FLAGS: Record<string, number> = {
  control: CG_FLAG.control,
  shift: CG_FLAG.shift,
  alt: CG_FLAG.alt,
  command: CG_FLAG.command,
};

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

/**
 * Execute a Swift snippet that posts CGEvents: mouse operations, and keys robotjs cannot
 * send correctly. The CGEvent API works reliably on macOS Sequoia and later.
 */
async function swiftEvents(code: string, timeoutMs = 10000): Promise<string> {
  const script = `import CoreGraphics\n${code}`;
  const { stdout } = await execFileAsync('swift', ['-e', script], { timeout: timeoutMs });
  return stdout.trim();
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
      robot.moveMouse(x, y);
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
    } else if (slowly) {
      for (const char of text) {
        robot.typeString(char);
        await sleep(50);
      }
    } else {
      robot.typeString(text);
    }
  }

  /**
   * Press a key or key combination (e.g. "ctrl+c", "enter", "alt+tab")
   */
  async key(options: KeyOptions): Promise<void> {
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
      return;
    }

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
      robot.moveMouse(sx, sy);
      robot.mouseToggle('down');
      robot.dragMouse(ex, ey);
      robot.mouseToggle('up');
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
      robot.moveMouse(x, y);
      switch (direction) {
        case 'up': robot.scrollMouse(0, amount); break;
        case 'down': robot.scrollMouse(0, -amount); break;
        case 'left': robot.scrollMouse(-horizontal, 0); break;
        case 'right': robot.scrollMouse(horizontal, 0); break;
      }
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

  // --- macOS Swift/CGEvent implementations ---

  /** Press a key with explicit device flags, like a physical key; all repeats in one Swift call */
  private async keyMacOS(keyCode: number, keyFlags: number, modifiers: string[], repeat: number): Promise<void> {
    const flags = modifiers.reduce((all, modifier) => all | (MAC_MODIFIER_FLAGS[modifier] ?? 0), keyFlags);
    // Per press: 10 ms after key down and after key up, 50 ms before the next press (as robotjs)
    const pressMs = 70;
    const code = `
let source = CGEventSource(stateID: .hidSystemState)
let flags = CGEventFlags(rawValue: ${flags})
for i in 0..<${repeat} {
    if i > 0 { usleep(50000) }
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: ${keyCode}, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
        usleep(10000)
    }
}
`;
    // The usual 10 s cover compiling the snippet; the presses come on top
    await swiftEvents(code, 10000 + repeat * pressMs);
  }

  private async clickMacOS(x: number, y: number, button: string, doubleClick: boolean): Promise<void> {
    const mouseButton = button === 'right' ? '.right' : button === 'middle' ? '.center' : '.left';
    const downType = button === 'right' ? '.rightMouseDown' : '.leftMouseDown';
    const upType = button === 'right' ? '.rightMouseUp' : '.leftMouseUp';
    const point = `CGPoint(x: ${x}, y: ${y})`;

    let code = `
CGWarpMouseCursorPosition(${point})
// Small delay for cursor to settle
usleep(10000)
let down = CGEvent(mouseEventSource: nil, mouseType: ${downType}, mouseCursorPosition: ${point}, mouseButton: ${mouseButton})
let up = CGEvent(mouseEventSource: nil, mouseType: ${upType}, mouseCursorPosition: ${point}, mouseButton: ${mouseButton})
down?.post(tap: .cghidEventTap)
up?.post(tap: .cghidEventTap)
`;

    if (doubleClick) {
      code += `
usleep(50000)
let down2 = CGEvent(mouseEventSource: nil, mouseType: ${downType}, mouseCursorPosition: ${point}, mouseButton: ${mouseButton})
let up2 = CGEvent(mouseEventSource: nil, mouseType: ${upType}, mouseCursorPosition: ${point}, mouseButton: ${mouseButton})
down2?.setIntegerValueField(.mouseEventClickState, value: 2)
up2?.setIntegerValueField(.mouseEventClickState, value: 2)
down2?.post(tap: .cghidEventTap)
up2?.post(tap: .cghidEventTap)
`;
    }

    await swiftEvents(code);
  }

  private async dragMacOS(sx: number, sy: number, ex: number, ey: number): Promise<void> {
    const code = `
let startPoint = CGPoint(x: ${sx}, y: ${sy})
let endPoint = CGPoint(x: ${ex}, y: ${ey})

CGWarpMouseCursorPosition(startPoint)
usleep(50000)

let mouseDown = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: startPoint, mouseButton: .left)
mouseDown?.post(tap: .cghidEventTap)
usleep(50000)

// Smooth drag in steps
let steps = 20
for i in 1...steps {
    let progress = Double(i) / Double(steps)
    let currentX = Double(startPoint.x) + (Double(endPoint.x) - Double(startPoint.x)) * progress
    let currentY = Double(startPoint.y) + (Double(endPoint.y) - Double(startPoint.y)) * progress
    let currentPoint = CGPoint(x: currentX, y: currentY)
    let drag = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: currentPoint, mouseButton: .left)
    drag?.post(tap: .cghidEventTap)
    usleep(10000)
}

let mouseUp = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: endPoint, mouseButton: .left)
mouseUp?.post(tap: .cghidEventTap)
`;

    await swiftEvents(code);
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

    const code = `
CGWarpMouseCursorPosition(CGPoint(x: ${x}, y: ${y}))
usleep(10000)
let scrollEvent = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(${dy}), wheel2: Int32(${dx}), wheel3: 0)
scrollEvent?.post(tap: CGEventTapLocation.cghidEventTap)
`;

    await swiftEvents(code);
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
