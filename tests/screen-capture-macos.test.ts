import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A window is captured by its CGWindowID with the screencapture tool (execFile)
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(() => Buffer.from('png')),
    unlinkSync: vi.fn(),
  };
});

vi.mock('screenshot-desktop', () => ({ default: vi.fn(async () => Buffer.from('desktop')) }));

vi.mock('../src/modules/window-manager.js', () => ({
  windowManager: { listWindows: vi.fn() },
}));

// screencapture delivers the window at the display's backing scale: 586x488 points -> 1172x976 pixels
const mockSharpInstance = {
  metadata: vi.fn(async () => ({ width: 1172, height: 976 })),
  extract: vi.fn().mockReturnThis(),
  resize: vi.fn().mockReturnThis(),
  png: vi.fn().mockReturnThis(),
  jpeg: vi.fn().mockReturnThis(),
  toBuffer: vi.fn(async () => Buffer.from('out')),
};

vi.mock('sharp', () => ({
  default: vi.fn(() => mockSharpInstance),
}));

import { execFile } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import screenshot from 'screenshot-desktop';
import { windowManager } from '../src/modules/window-manager.js';
import { ScreenCapture } from '../src/modules/screen-capture.js';

const mockExecFile = vi.mocked(execFile);
const mockListWindows = vi.mocked(windowManager.listWindows);

function win(id: number, title: string, processName = 'TextEdit', x = 195, y = 92, width = 586, height = 488, isFocused = false) {
  return { id, title, processName, x, y, width, height, isFocused };
}

/** Let screencapture succeed, or fail with exit code 1 and the given stderr */
function mockScreencapture(stderr?: string) {
  mockExecFile.mockImplementation(((...call: unknown[]) => {
    const cb = call.at(-1) as Function;
    if (stderr === undefined) cb(null, '', '');
    else cb(Object.assign(new Error('Command failed: screencapture'), { code: 1 }), '', stderr);
  }) as never);
}

describe('ScreenCapture on macOS', () => {
  let capture: ScreenCapture;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    mockSharpInstance.extract.mockReturnThis();
    mockSharpInstance.resize.mockReturnThis();
    mockSharpInstance.png.mockReturnThis();
    mockSharpInstance.jpeg.mockReturnThis();
    mockScreencapture();
    capture = new ScreenCapture();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('capture with windowTitle', () => {
    it('should capture only that window by its id, without shadow and without sound', async () => {
      mockListWindows.mockResolvedValue([win(1142, 'CoDriver-MCP', 'Terminal'), win(1043, 'Tab M. A. - 2.rtf')]);

      await capture.capture({ windowTitle: 'tab m. a.' });

      expect(mockExecFile).toHaveBeenCalledTimes(1);
      const [command, args] = mockExecFile.mock.calls[0]!;
      expect(command).toBe('screencapture');
      expect(args).toEqual(['-x', '-o', '-l', '1043', '-t', 'png', expect.stringMatching(/\.png$/)]);
      expect(screenshot).not.toHaveBeenCalled();
    });

    it('should name the window and the desktop area the image shows', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

      const result = await capture.capture({ windowTitle: 'Tab M. A.' });

      expect(result.width).toBe(1172);
      expect(result.height).toBe(976);
      expect(result.window).toEqual({ title: 'Tab M. A. - 2.rtf', processName: 'TextEdit' });
      // In points, as desktop_click expects; the image has two pixels per point
      expect(result.area).toEqual([195, 92, 586, 488]);
    });

    it('should apply a region in image pixels and report the area it covers in points', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

      const result = await capture.capture({ windowTitle: 'Tab M. A.', region: [100, 50, 200, 100] });

      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 100, top: 50, width: 200, height: 100 });
      expect(result.area).toEqual([245, 117, 100, 50]);
    });

    it('should remove the temporary image file', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

      await capture.capture({ windowTitle: 'Tab M. A.' });

      const path = (mockExecFile.mock.calls[0]![1] as string[]).at(-1);
      expect(unlinkSync).toHaveBeenCalledWith(path);
    });

    it('should throw instead of falling back to the whole screen when the window is not found', async () => {
      mockListWindows.mockResolvedValue([win(1142, 'CoDriver-MCP', 'Terminal')]);

      await expect(capture.capture({ windowTitle: 'TextEdit' })).rejects.toThrow('not found');
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(screenshot).not.toHaveBeenCalled();
    });

    it('should refuse a title that matches several windows and name them', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Unbenannt'), win(1044, 'Unbenannt 2'), win(1045, 'Unbenannt 3')]);

      const error = await capture.capture({ windowTitle: 'benannt' }).catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('matches 3 windows');
      expect((error as Error).message).toContain('"Unbenannt 2" (TextEdit)');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should name at most ten candidates and count the rest', async () => {
      mockListWindows.mockResolvedValue(Array.from({ length: 12 }, (_, i) => win(2000 + i, `Dokument ${i + 1}`)));

      await expect(capture.capture({ windowTitle: 'Dokument' })).rejects.toThrow(
        /"Dokument 10" \(TextEdit\) and 2 more\. Pass the whole title/
      );
    });

    it('should prefer the window whose whole title matches, ignoring case', async () => {
      mockListWindows.mockResolvedValue([win(1044, 'Unbenannt 2'), win(1043, 'Unbenannt')]);

      await capture.capture({ windowTitle: 'unbenannt' });

      expect(mockExecFile.mock.calls[0]![1]).toContain('1043');
    });

    it('should report a failed capture with the window and the reason, and remove the file', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);
      mockScreencapture('could not create image from window');

      await expect(capture.capture({ windowTitle: 'Tab M. A.' })).rejects.toThrow(
        'Failed to capture window "Tab M. A. - 2.rtf" (TextEdit): could not create image from window'
      );
      expect(unlinkSync).toHaveBeenCalledWith((mockExecFile.mock.calls[0]![1] as string[]).at(-1));
    });

    it('should give parallel captures in the same millisecond their own files', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);
      vi.spyOn(Date, 'now').mockReturnValue(1_764_590_000_000);

      await Promise.all([capture.capture({ windowTitle: 'Tab M. A.' }), capture.capture({ windowTitle: 'Tab M. A.' })]);

      const [first, second] = mockExecFile.mock.calls.map((call) => (call[1] as string[]).at(-1));
      expect(first).not.toBe(second);
      vi.mocked(Date.now).mockRestore();
    });

    describe('windows with identical titles', () => {
      // Both belong to the frontmost app, so on macOS both count as focused
      const twins = [
        win(1043, 'Unbenannt', 'TextEdit', 195, 92, 586, 488, true),
        win(1044, 'Unbenannt', 'TextEdit', 600, 300, 500, 400, true),
      ];

      it('should capture the first in the window list, the frontmost, instead of refusing', async () => {
        mockListWindows.mockResolvedValue(twins);

        const result = await capture.capture({ windowTitle: 'Unbenannt' });

        expect(mockExecFile.mock.calls[0]![1]).toContain('1043');
        expect(result.note).toContain('2 windows are titled exactly "Unbenannt"');
        // The other one, so the caller can tell which one it got
        expect(result.note).toContain('(600, 300), 500x400');
      });

      it('should take the one that has the focus where that tells them apart', async () => {
        mockListWindows.mockResolvedValue([{ ...twins[0]!, isFocused: false }, twins[1]!]);

        const result = await capture.capture({ windowTitle: 'Unbenannt' });

        expect(mockExecFile.mock.calls[0]![1]).toContain('1044');
        expect(result.note).toBeUndefined();
      });

      it('should still refuse a partial title that matches differently titled windows', async () => {
        mockListWindows.mockResolvedValue([...twins, win(1045, 'Unbenannt 2')]);

        await expect(capture.capture({ windowTitle: 'benannt' })).rejects.toThrow('matches 3 windows');
      });
    });
  });

  it('should treat an empty windowTitle like none and capture the whole screen', async () => {
    const result = await capture.capture({ windowTitle: '' });

    expect(screenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(mockListWindows).not.toHaveBeenCalled();
    expect(result.window).toBeUndefined();
  });

  it('should capture the whole screen without windowTitle', async () => {
    const result = await capture.capture();

    expect(screenshot).toHaveBeenCalledWith({ format: 'png' });
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(result.area).toBeUndefined();
    expect(result.window).toBeUndefined();
  });
});
