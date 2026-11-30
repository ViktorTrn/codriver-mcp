/**
 * Shared helpers for the macOS implementations that run Swift: mouse and arrow keys
 * (input-controller.ts, swift -e) and the activity border (activity-indicator.ts).
 */

import { execFileSync, spawn } from 'node:child_process';

/**
 * Whether a Swift toolchain is installed. Without the Command Line Tools, /usr/bin/swift is a
 * shim that opens an install dialog, which takes the focus from the application being
 * automated; xcode-select -p never does.
 */
export function hasSwiftToolchain(): boolean {
  try {
    execFileSync('xcode-select', ['-p'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fill Swift's module cache in the background at server start. With an empty cache (after a
 * Command Line Tools update, for instance) the first swift run takes about 24 s, beyond the 10 s
 * a click or key press waits; with a warm one about 0.2 s (both measured on macOS 27.2).
 * AppKit pulls in CoreGraphics, so this covers the activity border as well as mouse and keys.
 */
export function prewarmSwift(): void {
  if (process.platform !== 'darwin' || !hasSwiftToolchain()) return;
  try {
    const child = spawn('swift', ['-e', 'import AppKit'], { stdio: 'ignore' });
    child.on('error', () => {});
    // Only a head start: it must not keep the server alive
    child.unref();
  } catch {
    // The first real Swift call reports any problem itself
  }
}
