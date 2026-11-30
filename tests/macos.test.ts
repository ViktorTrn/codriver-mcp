import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

import { execFileSync, spawn } from 'node:child_process';
import { hasSwiftToolchain, prewarmSwift } from '../src/modules/macos.js';

const mockExecFileSync = vi.mocked(execFileSync);
const mockSpawn = vi.mocked(spawn);

/** Stand-in for the background swift process */
function fakeChild() {
  const child = { on: vi.fn(), unref: vi.fn() };
  mockSpawn.mockReturnValue(child as never);
  return child;
}

describe('macOS helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('hasSwiftToolchain', () => {
    it('should ask xcode-select, which never opens the install dialog', () => {
      expect(hasSwiftToolchain()).toBe(true);
      expect(mockExecFileSync).toHaveBeenCalledWith('xcode-select', ['-p'], expect.anything());
    });

    it('should report a missing toolchain', () => {
      mockExecFileSync.mockImplementationOnce(() => {
        throw new Error('xcode-select: error: unable to get active developer directory');
      });

      expect(hasSwiftToolchain()).toBe(false);
    });
  });

  describe('prewarmSwift', () => {
    it('should compile the AppKit module in the background without keeping the server alive', () => {
      const child = fakeChild();

      prewarmSwift();

      expect(mockSpawn).toHaveBeenCalledWith('swift', ['-e', 'import AppKit'], { stdio: 'ignore' });
      expect(child.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(child.unref).toHaveBeenCalled();
    });

    it('should not run swift without the Command Line Tools', () => {
      mockExecFileSync.mockImplementationOnce(() => {
        throw new Error('xcode-select: error: unable to get active developer directory');
      });

      prewarmSwift();

      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it.each(['linux', 'win32'])('should do nothing on %s', (platform) => {
      vi.stubGlobal('process', { ...process, platform });

      prewarmSwift();

      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should never fail the server start', () => {
      mockSpawn.mockImplementationOnce(() => {
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
      });

      expect(() => prewarmSwift()).not.toThrow();
    });
  });
});
