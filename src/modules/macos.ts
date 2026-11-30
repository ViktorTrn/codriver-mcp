/**
 * Shared helpers for the macOS implementations that run Swift: the compiled helper for input
 * and windows (mac-helper.ts, swiftc) and the activity border (activity-indicator.ts, run by
 * the Swift interpreter).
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
 * Fill Swift's module cache in the background at server start, for the activity border, which
 * runs interpreted. With an empty cache (after a Command Line Tools update, for instance) the
 * first swift run takes 24 to 36 s, with a warm one about 0.2 s (measured on macOS 27.2), so the
 * border would appear late. Input and window listing use the compiled helper instead, which
 * needs no compiler once it is in the cache.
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
