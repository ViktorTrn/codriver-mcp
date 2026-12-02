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

// The displays come from the Swift helper, in points, the main display first (measured on 27.2)
vi.mock('../src/modules/mac-helper.js', () => ({
  macHelper: { query: vi.fn() },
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
import { macHelper } from '../src/modules/mac-helper.js';
import { ScreenCapture } from '../src/modules/screen-capture.js';

const mockExecFile = vi.mocked(execFile);
const mockListWindows = vi.mocked(windowManager.listWindows);
const mockQuery = vi.mocked(macHelper.query);

/** The MacBook's Retina display and an external monitor to its right */
const DISPLAYS = JSON.stringify([
  { name: 'Built-in Retina Display', x: 0, y: 0, width: 1800, height: 1169, main: true },
  { name: 'DELL U2720Q', x: 1800, y: 0, width: 1920, height: 1080, main: false },
]);

/** The screencapture arguments of the capture call */
const captureArgs = () => mockExecFile.mock.calls[0]![1] as string[];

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
    mockQuery.mockResolvedValue(DISPLAYS);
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

      expect(result.window).toEqual({ title: 'Tab M. A. - 2.rtf', processName: 'TextEdit' });
      // In points, as desktop_click expects
      expect(result.area).toEqual([195, 92, 586, 488]);
    });

    describe('windows in front', () => {
      // The window list runs front to back, as measured on 27.2
      const finder = win(500, 'Coding', 'Finder', 798, 95, 920, 857);
      const terminal = win(1142, '~/Coding/CoDriver-MCP — claude', 'Terminal', 0, 39, 888, 1067);
      const settings = win(1013, 'Festplattenvollzugriff', 'Systemeinstellungen', 773, 435, 845, 625);

      it('should name the windows in front that overlap it, since a click there reaches them', async () => {
        mockListWindows.mockResolvedValue([finder, terminal, win(9, 'Weit weg', 'Notes', 2000, 0, 300, 300), settings]);

        const result = await capture.capture({ windowTitle: 'Festplattenvollzugriff' });

        expect(result.note).toContain('"Coding" (Finder)');
        expect(result.note).toContain('"~/Coding/CoDriver-MCP — claude" (Terminal)');
        expect(result.note).not.toContain('Weit weg');
        expect(result.note).toContain('desktop_windows');
      });

      it('should say nothing about windows behind it or beside it', async () => {
        mockListWindows.mockResolvedValue([settings, finder, terminal]);

        const result = await capture.capture({ windowTitle: 'Festplattenvollzugriff' });

        expect(result.note).toBeUndefined();
      });
    });

    describe('image size', () => {
      it('should deliver a window at one pixel per point, half its Retina pixels', async () => {
        mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

        const result = await capture.capture({ windowTitle: 'Tab M. A.' });

        expect(mockSharpInstance.resize).toHaveBeenCalledWith(586, 488);
        expect([result.width, result.height]).toEqual([586, 488]);
      });

      it('should keep a large window within 1568 pixels and 1568 visual tokens, which models see unresized', async () => {
        // A maximized window of 1800x1066 points comes as 3600x2132 pixels
        mockListWindows.mockResolvedValue([win(71, 'page.tsx — MASY', 'Code', 0, 39, 1800, 1066)]);
        mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3600, height: 2132 });

        const result = await capture.capture({ windowTitle: 'page.tsx' });

        expect(mockSharpInstance.resize).toHaveBeenCalledWith(1419, 840);
        expect(result.area).toEqual([0, 39, 1800, 1066]);
      });

      it('should keep the Retina pixels when scale 1 is asked for explicitly', async () => {
        mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

        const result = await capture.capture({ windowTitle: 'Tab M. A.', scale: 1 });

        expect(mockSharpInstance.resize).not.toHaveBeenCalled();
        expect([result.width, result.height]).toEqual([1172, 976]);
      });

      it('should apply an explicit scale to the captured pixels as before', async () => {
        mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

        await capture.capture({ windowTitle: 'Tab M. A.', scale: 0.25 });

        expect(mockSharpInstance.resize).toHaveBeenCalledWith(293, 244);
      });

    });

    it('should apply a region in image pixels and report the area it covers in points', async () => {
      mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);

      const result = await capture.capture({ windowTitle: 'Tab M. A.', region: [100, 50, 200, 100] });

      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 100, top: 50, width: 200, height: 100 });
      expect(result.area).toEqual([245, 117, 100, 50]);
      // The 200x100 pixels cover 100x50 points
      expect(mockSharpInstance.resize).toHaveBeenCalledWith(100, 50);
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
        // The focus decided, so nothing about the twin; it does lie in front and overlap, though
        expect(result.note).not.toContain('titled exactly');
        expect(result.note).toContain('In front of this window');
      });

      it('should still refuse a partial title that matches differently titled windows', async () => {
        mockListWindows.mockResolvedValue([...twins, win(1045, 'Unbenannt 2')]);

        await expect(capture.capture({ windowTitle: 'benannt' })).rejects.toThrow('matches 3 windows');
      });
    });
  });

  it('should treat an empty windowTitle like none and capture the whole screen', async () => {
    const result = await capture.capture({ windowTitle: '' });

    expect(captureArgs()).toContain('-D');
    expect(mockListWindows).not.toHaveBeenCalled();
    expect(result.window).toBeUndefined();
  });

  describe('whole screen', () => {
    it('should capture the main display with screencapture and say where it lies, in points', async () => {
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3600, height: 2338 });

      const result = await capture.capture();

      expect(captureArgs()).toEqual(['-x', '-D', '1', '-t', 'png', expect.stringMatching(/\.png$/)]);
      expect(screenshot).not.toHaveBeenCalled();
      expect(result.area).toEqual([0, 0, 1800, 1169]);
      expect(result.window).toBeUndefined();
    });

    it('should fit it like a window: one pixel per point, at most what models see unresized', async () => {
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3600, height: 2338 });

      await capture.capture();

      expect(mockSharpInstance.resize).toHaveBeenCalledWith(1372, 891);
    });

    it('should keep every pixel with scale 1', async () => {
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3600, height: 2338 });

      const result = await capture.capture({ scale: 1 });

      expect(mockSharpInstance.resize).not.toHaveBeenCalled();
      expect(result.width).toBe(3600);
    });

    it('should capture another display by its index, numbered as screencapture -D counts', async () => {
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 1920, height: 1080 });

      const result = await capture.capture({ screen: 1 });

      expect(captureArgs()).toEqual(['-x', '-D', '2', '-t', 'png', expect.stringMatching(/\.png$/)]);
      expect(result.area).toEqual([1800, 0, 1920, 1080]);
    });

    it('should refuse a display that is not there', async () => {
      await expect(capture.capture({ screen: 5 })).rejects.toThrow('Display 5 not found');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should still capture the main display when the display list fails, only without the conversion', async () => {
      mockQuery.mockRejectedValue(new Error('helper failed'));

      const result = await capture.capture();

      expect(captureArgs()).toContain('1');
      expect(result.area).toBeUndefined();
      expect(mockSharpInstance.resize).not.toHaveBeenCalled();
    });

    describe('a capture without the Screen Recording permission', () => {
      /** The helper's answers: the displays, and whether the app CoDriver runs in may record the screen */
      function mockHelper(access: string | Error) {
        mockQuery.mockImplementation(async (args: string[]) => {
          if (args[0] !== 'screen-access') return DISPLAYS;
          if (access instanceof Error) throw access;
          return access;
        });
      }

      // Measured in Claude Desktop on 2026-12-02, which had no Screen Recording permission: the
      // error named only the display
      it('should name the missing permission and where to grant it', async () => {
        mockHelper('denied\n');
        mockScreencapture('could not create image from display');

        const failure = capture.capture();

        await expect(failure).rejects.toThrow('Failed to capture display 0: could not create image from display');
        await expect(failure).rejects.toThrow('Screen Recording permission is not granted');
        await expect(failure).rejects.toThrow('Privacy & Security > Screen Recording');
        expect(mockQuery).toHaveBeenCalledWith(['screen-access']);
      });

      it('should name it for a window too', async () => {
        mockHelper('denied\n');
        mockListWindows.mockResolvedValue([win(1043, 'Tab M. A. - 2.rtf')]);
        mockScreencapture('could not create image from window');

        await expect(capture.capture({ windowTitle: 'Tab M. A.' })).rejects.toThrow('Screen Recording permission is not granted');
      });

      it('should give only the reason where the permission is there', async () => {
        mockHelper('granted\n');
        mockScreencapture('could not create image from display');

        await expect(capture.capture()).rejects.toThrow(/^Failed to capture display 0: could not create image from display$/);
      });

      it('should give only the reason where the permission cannot be told', async () => {
        mockHelper(new Error('CoDriver could not build its macOS helper'));
        mockScreencapture('could not create image from display');

        await expect(capture.capture()).rejects.toThrow(/^Failed to capture display 0: could not create image from display$/);
      });

      // The check costs a helper start, so only a failed capture asks
      it('should not ask when the capture succeeds', async () => {
        mockHelper('denied\n');

        await capture.capture();

        expect(mockQuery).not.toHaveBeenCalledWith(['screen-access']);
      });
    });

    it('should list the displays with their bounds in points, indexed as screen expects', async () => {
      await expect(capture.listDisplays()).resolves.toEqual([
        { id: 0, name: 'Built-in Retina Display', x: 0, y: 0, width: 1800, height: 1169 },
        { id: 1, name: 'DELL U2720Q', x: 1800, y: 0, width: 1920, height: 1080 },
      ]);
      expect(mockQuery).toHaveBeenCalledWith(['displays']);
    });
  });
});
