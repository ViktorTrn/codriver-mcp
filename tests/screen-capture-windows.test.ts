import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Nothing may run per call: the capture goes to the long-running Windows helper
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock('../src/modules/win-helper.js', () => ({
  winHelper: { request: vi.fn() },
}));

// Pretend the capture file is readable
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => Buffer.from('png')),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
  };
});

vi.mock('screenshot-desktop', () => ({ default: vi.fn() }));

vi.mock('../src/modules/window-manager.js', () => ({
  windowManager: { listWindows: vi.fn() },
}));

const mockSharpInstance = {
  metadata: vi.fn(async () => ({ width: 1920, height: 1200 })),
  extract: vi.fn().mockReturnThis(),
  resize: vi.fn().mockReturnThis(),
  png: vi.fn().mockReturnThis(),
  jpeg: vi.fn().mockReturnThis(),
  toBuffer: vi.fn(async () => Buffer.from('out')),
};

vi.mock('sharp', () => ({
  default: vi.fn(() => mockSharpInstance),
}));

import { execFile, execFileSync } from 'node:child_process';
import { unlinkSync, writeFileSync } from 'node:fs';
import { windowManager } from '../src/modules/window-manager.js';
import { winHelper } from '../src/modules/win-helper.js';
import { ScreenCapture } from '../src/modules/screen-capture.js';

const mockExecFile = vi.mocked(execFile);
const mockRequest = vi.mocked(winHelper.request);
const mockListWindows = vi.mocked(windowManager.listWindows);

// Layout of IBT01: secondary monitor right, primary 4K, 4K monitor left with negative coordinates
const MONITORS = JSON.stringify([
  { name: '\\\\.\\DISPLAY2', x: 3840, y: 731, width: 1920, height: 1200 },
  { name: '\\\\.\\DISPLAY3', x: 0, y: 0, width: 3840, height: 2160 },
  { name: '\\\\.\\DISPLAY4', x: -3840, y: -97, width: 3840, height: 2160 },
]);

/** Answer the monitor list with MONITORS and a capture with captureAnswer */
function mockHelper(captureAnswer = 'captured') {
  mockRequest.mockImplementation(async (command: string) => (command === 'monitors' ? MONITORS : captureAnswer));
}

/** The capture command's arguments: path of the PNG file and device name */
function captureCall(): { path: string; device: string } {
  const call = mockRequest.mock.calls.find(([command]) => command === 'capture');
  const [path, device] = call![1]!;
  return { path: path!, device: device! };
}

function win(title: string, x: number, y: number, width: number, height: number) {
  return { id: 1, title, processName: 'labelwin', x, y, width, height, isFocused: false };
}

describe('ScreenCapture on Windows', () => {
  let capture: ScreenCapture;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    mockSharpInstance.extract.mockReturnThis();
    mockSharpInstance.resize.mockReturnThis();
    mockSharpInstance.png.mockReturnThis();
    mockSharpInstance.jpeg.mockReturnThis();
    capture = new ScreenCapture();
  });

  afterEach(() => {
    // Also when a test fails before it switches them back itself
    vi.useRealTimers();
    vi.mocked(unlinkSync).mockReset();
    vi.unstubAllGlobals();
  });

  describe('listDisplays', () => {
    it('should take the monitors from the helper, including negative coordinates', async () => {
      mockHelper();

      const displays = await capture.listDisplays();

      expect(displays).toEqual([
        { id: 0, name: '\\\\.\\DISPLAY2', x: 3840, y: 731, width: 1920, height: 1200 },
        { id: 1, name: '\\\\.\\DISPLAY3', x: 0, y: 0, width: 3840, height: 2160 },
        { id: 2, name: '\\\\.\\DISPLAY4', x: -3840, y: -97, width: 3840, height: 2160 },
      ]);
    });
  });

  // ThreatDown quarantines screenshot-desktop's screenCapture bat as RiskWare.ScreenCapture
  describe('antivirus-safe capture', () => {
    it('should capture through the Windows helper instead of a helper exe', async () => {
      mockHelper();

      await capture.capture();

      expect(mockRequest).toHaveBeenCalledWith(
        'capture', [expect.stringMatching(/codriver_screenshot_\d+\.png$/), ''], expect.any(Number));
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should neither write nor compile helper files', async () => {
      mockHelper();

      await capture.capture({ screen: 1 });
      await capture.listDisplays();

      expect(writeFileSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
    });

    it('should pass the capture path on as it is', async () => {
      vi.stubEnv('TEMP', "C:\\Users\\O'Brien\\Temp");
      vi.stubEnv('TMP', "C:\\Users\\O'Brien\\Temp");
      vi.stubEnv('TMPDIR', "/tmp/O'Brien"); // CI also runs this file on macOS
      mockHelper();

      await capture.capture();

      expect(captureCall().path).toContain("O'Brien");
      expect(captureCall().path).not.toContain("O''Brien");
      vi.unstubAllEnvs();
    });
  });

  describe('capture with windowTitle', () => {
    it('should capture the monitor holding the window and crop to it', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Labelwin (IBT Ingenierbüro Trncik)', 3840, 731, 321, 556)]);

      const result = await capture.capture({ windowTitle: 'labelwin (ibt' });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY2');
      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 0, top: 0, width: 321, height: 556 });
      expect(result.width).toBe(321);
      expect(result.height).toBe(556);
      expect(result.window).toEqual({ title: 'Labelwin (IBT Ingenierbüro Trncik)', processName: 'labelwin' });
      // Desktop coordinates, as desktop_click expects
      expect(result.area).toEqual([3840, 731, 321, 556]);
    });

    it('should report the desktop area of a region inside the window', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Fällige Tätigkeiten', -3840, 959, 1920, 1056)]);

      const result = await capture.capture({ windowTitle: 'Fällige', region: [10, 20, 300, 200] });

      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 10, top: 1076, width: 300, height: 200 });
      expect(result.area).toEqual([-3830, 979, 300, 200]);
    });

    it('should refuse a title that matches several visible windows', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Mappe1 - Excel', 0, 0, 800, 600), win('Mappe2 - Excel', 100, 100, 800, 600)]);

      await expect(capture.capture({ windowTitle: 'Excel' })).rejects.toThrow('matches 2 windows');
      expect(mockRequest.mock.calls.every(([command]) => command === 'monitors')).toBe(true);
    });

    it('should prefer the window whose whole title matches', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Rechner - Verlauf', 0, 0, 800, 600), win('Rechner', 3840, 731, 320, 500)]);

      await capture.capture({ windowTitle: 'rechner' });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY2');
    });

    it('should skip a minimized match in favour of a visible one', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([
        win('Firefox - Start', -32000, -32000, 160, 28),
        win('Firefox - Docs', 3840, 731, 321, 556),
      ]);

      await capture.capture({ windowTitle: 'Firefox' });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY2');
    });

    it('should keep a maximized 4K window within 1568 pixels and leave smaller ones as they are', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Maximized', 0, 0, 3840, 2160)]);
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3840, height: 2160 });

      const result = await capture.capture({ windowTitle: 'Maximized' });

      expect(mockSharpInstance.resize).toHaveBeenCalledWith(1568, 882);
      expect(result.area).toEqual([0, 0, 3840, 2160]);

      mockSharpInstance.resize.mockClear();
      mockListWindows.mockResolvedValue([win('Labelwin', 3840, 731, 321, 556)]);
      await capture.capture({ windowTitle: 'Labelwin' });
      expect(mockSharpInstance.resize).not.toHaveBeenCalled();
    });

    it('should take the first of two identically titled windows and say so', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Downloads', 3840, 731, 321, 556), win('Downloads', 0, 0, 800, 600)]);

      const result = await capture.capture({ windowTitle: 'Downloads' });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY2');
      expect(result.note).toContain('2 windows are titled exactly "Downloads"');
      expect(result.note).toContain('(0, 0), 800x600');
    });

    it('should handle monitors with negative coordinates', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Fällige Tätigkeiten', -3840, 959, 1920, 1056)]);

      await capture.capture({ windowTitle: 'Fällige' });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY4');
      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 0, top: 1056, width: 1920, height: 1056 });
    });

    it('should clip a window that extends beyond its monitor', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Maximized', -8, -8, 3856, 2176)]);

      await capture.capture({ windowTitle: 'Maximized' });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY3');
      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 0, top: 0, width: 3840, height: 2160 });
    });

    it('should throw instead of falling back when the window is not found', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Other', 0, 0, 100, 100)]);

      await expect(capture.capture({ windowTitle: 'Labelwin' })).rejects.toThrow('not found');
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('should throw for a minimized window', async () => {
      mockHelper();
      mockListWindows.mockResolvedValue([win('Firefox', -32000, -32000, 160, 28)]);

      await expect(capture.capture({ windowTitle: 'Firefox' })).rejects.toThrow('not visible');
    });
  });

  describe('capture with screen', () => {
    it('should capture the display with the given index', async () => {
      mockHelper();

      await capture.capture({ screen: 2 });

      expect(captureCall().device).toBe('\\\\.\\DISPLAY4');
    });

    it('should throw for an unknown display index', async () => {
      mockHelper();

      await expect(capture.capture({ screen: 7 })).rejects.toThrow('Display 7 not found');
    });

    it('should throw when the display cannot be captured', async () => {
      mockHelper('not found');

      await expect(capture.capture({ screen: 0 })).rejects.toThrow('Failed to capture display');
    });

    it('should remove the capture file also when the capture fails, it may hold screen content', async () => {
      mockRequest.mockImplementation(async (command: string) => {
        if (command === 'monitors') return MONITORS;
        throw new Error('CoDriver: the Windows helper did not answer "capture".');
      });

      await expect(capture.capture({ screen: 0 })).rejects.toThrow('did not answer');

      expect(unlinkSync).toHaveBeenCalledWith(captureCall().path);
    });

    it('should remove the capture file a little later while the ended helper still holds it', async () => {
      vi.useFakeTimers();
      mockRequest.mockImplementation(async (command: string) => {
        if (command === 'monitors') return MONITORS;
        throw new Error('CoDriver: the Windows helper did not answer "capture".');
      });
      vi.mocked(unlinkSync).mockImplementationOnce(() => {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      });

      await expect(capture.capture({ screen: 0 })).rejects.toThrow('did not answer');
      expect(unlinkSync).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();

      expect(unlinkSync).toHaveBeenCalledTimes(2);
      expect(vi.mocked(unlinkSync).mock.calls[1]![0]).toBe(captureCall().path);
    });

    it('should look again after a failed capture, which an ended helper may still write', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mockHelper('not found');
      const missing = () => {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      };
      vi.mocked(unlinkSync).mockImplementation(missing);

      await expect(capture.capture({ screen: 0 })).rejects.toThrow('Failed to capture display');
      await vi.advanceTimersByTimeAsync(5000);

      expect(unlinkSync).toHaveBeenCalledTimes(2);
      // Nothing there either time: no message
      expect(console.error).not.toHaveBeenCalled();
    });

    it('should not look again after a capture that worked', async () => {
      vi.useFakeTimers();
      mockHelper();

      await capture.capture({ screen: 0 });
      await vi.advanceTimersByTimeAsync(5000);

      expect(unlinkSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('toDesktopCoordinate', () => {
    it('should add the monitor origin to screen-relative coordinates', async () => {
      mockHelper();

      await expect(capture.toDesktopCoordinate(0, [100, 50])).resolves.toEqual([3940, 781]);
    });

    it('should handle monitors with negative coordinates', async () => {
      mockHelper();

      await expect(capture.toDesktopCoordinate(2, [840, 1097])).resolves.toEqual([-3000, 1000]);
    });

    it('should reject coordinates outside the monitor', async () => {
      mockHelper();

      await expect(capture.toDesktopCoordinate(0, [1920, 10])).rejects.toThrow('outside display 0');
      await expect(capture.toDesktopCoordinate(0, [-1, 10])).rejects.toThrow('outside display 0');
    });

    it('should throw for an unknown display index', async () => {
      mockHelper();

      await expect(capture.toDesktopCoordinate(7, [0, 0])).rejects.toThrow('Display 7 not found');
    });
  });

  it('should capture the primary display by default', async () => {
    mockHelper();

    await capture.capture();

    expect(captureCall().device).toBe('');
  });

  describe('whole screen like a window', () => {
    it('should say where the primary display lies, the one at (0, 0), and fit a 4K one to 1568 pixels', async () => {
      mockHelper();
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3840, height: 2160 });

      const result = await capture.capture();

      expect(result.area).toEqual([0, 0, 3840, 2160]);
      expect(mockSharpInstance.resize).toHaveBeenCalledWith(1568, 882);
    });

    it('should say where a display chosen by index lies, also left of the primary one', async () => {
      mockHelper();
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3840, height: 2160 });

      const result = await capture.capture({ screen: 2 });

      expect(result.area).toEqual([-3840, -97, 3840, 2160]);
    });

    it('should keep every pixel with scale 1', async () => {
      mockHelper();
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 3840, height: 2160 });

      await capture.capture({ scale: 1 });

      expect(mockSharpInstance.resize).not.toHaveBeenCalled();
    });

    it('should still capture the primary display when the monitor list fails, only without the conversion', async () => {
      mockRequest.mockImplementation(async (command: string) => {
        if (command === 'monitors') throw new Error('helper busy');
        return 'captured';
      });

      const result = await capture.capture();

      expect(captureCall().device).toBe('');
      expect(result.area).toBeUndefined();
    });
  });
});
