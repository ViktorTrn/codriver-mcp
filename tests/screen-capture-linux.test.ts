import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// On Linux screenshot-desktop captures via ImageMagick and lists the outputs via xrandr
vi.mock('screenshot-desktop', () => {
  const screenshot = Object.assign(vi.fn(), { listDisplays: vi.fn() });
  return { default: screenshot };
});

vi.mock('../src/modules/window-manager.js', () => ({
  windowManager: { listWindows: vi.fn() },
}));

const mockSharpInstance = {
  metadata: vi.fn(async () => ({ width: 1920, height: 1080 })),
  extract: vi.fn().mockReturnThis(),
  resize: vi.fn().mockReturnThis(),
  png: vi.fn().mockReturnThis(),
  jpeg: vi.fn().mockReturnThis(),
  toBuffer: vi.fn(async () => Buffer.from('out')),
};

vi.mock('sharp', () => ({
  default: vi.fn(() => mockSharpInstance),
}));

import screenshot from 'screenshot-desktop';
import { windowManager } from '../src/modules/window-manager.js';
import { ScreenCapture } from '../src/modules/screen-capture.js';
import { exitError, stubLinux } from './helpers/linux.js';

const mockScreenshot = vi.mocked(screenshot);
const mockListDisplays = vi.mocked(screenshot.listDisplays);
const mockListWindows = vi.mocked(windowManager.listWindows);

// What screenshot-desktop parses from xrandr: a laptop panel and a monitor to its right
const DISPLAYS = [
  { id: 'eDP-1', name: 'eDP-1', width: 1920, height: 1080, offsetX: 0, offsetY: 0, primary: true },
  { id: 'HDMI-1', name: 'HDMI-1', width: 2560, height: 1440, offsetX: 1920, offsetY: 0, primary: false },
];

function win(title: string, x: number, y: number, width: number, height: number, isVisible = true) {
  return { id: 1, title, processName: 'xed', x, y, width, height, isFocused: false, isVisible };
}

describe('ScreenCapture on Linux', () => {
  let capture: ScreenCapture;

  beforeEach(() => {
    vi.clearAllMocks();
    stubLinux();
    mockSharpInstance.extract.mockReturnThis();
    mockSharpInstance.resize.mockReturnThis();
    mockSharpInstance.png.mockReturnThis();
    mockSharpInstance.jpeg.mockReturnThis();
    mockScreenshot.mockResolvedValue(Buffer.from('png'));
    mockListDisplays.mockResolvedValue(DISPLAYS);
    capture = new ScreenCapture();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('listDisplays', () => {
    it('should number the xrandr outputs and report their bounds', async () => {
      const displays = await capture.listDisplays();

      expect(displays).toEqual([
        { id: 0, name: 'eDP-1', x: 0, y: 0, width: 1920, height: 1080 },
        { id: 1, name: 'HDMI-1', x: 1920, y: 0, width: 2560, height: 1440 },
      ]);
    });

    it('should say how to install a missing xrandr', async () => {
      // screenshot-desktop runs xrandr through a shell
      mockListDisplays.mockRejectedValue(exitError(127));

      await expect(capture.listDisplays()).rejects.toThrow('sudo apt install x11-xserver-utils');
    });
  });

  describe('capture', () => {
    it('should capture the primary output by default, fitted to 1568 pixels like a window', async () => {
      // The primary output listed second, so taking the first one would fail
      mockListDisplays.mockResolvedValue([
        { id: 'HDMI-1', name: 'HDMI-1', width: 2560, height: 1440, offsetX: 0, offsetY: 0, primary: false },
        { id: 'eDP-1', name: 'eDP-1', width: 1920, height: 1080, offsetX: 2560, offsetY: 0, primary: true },
      ]);

      const result = await capture.capture();

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png' });
      expect(result.area).toEqual([2560, 0, 1920, 1080]);
      expect(mockSharpInstance.resize).toHaveBeenCalledWith(1568, 882);
      expect([result.width, result.height]).toEqual([1568, 882]);
      expect(result.mimeType).toBe('image/png');
    });

    it('should take the first output by default where none is primary, as screenshot-desktop does', async () => {
      mockListDisplays.mockResolvedValue(DISPLAYS.map((d) => ({ ...d, primary: false })));

      const result = await capture.capture();

      expect(result.area).toEqual([0, 0, 1920, 1080]);
    });

    it('should say where an output chosen by index lies', async () => {
      mockSharpInstance.metadata.mockResolvedValueOnce({ width: 2560, height: 1440 });

      const result = await capture.capture({ screen: 1 });

      expect(result.area).toEqual([1920, 0, 2560, 1440]);
    });

    it('should still capture the primary output when xrandr fails, only without the conversion', async () => {
      mockListDisplays.mockRejectedValue(exitError(127));

      const result = await capture.capture();

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png' });
      expect(result.area).toBeUndefined();
    });

    it('should pass the output name for a display index', async () => {
      await capture.capture({ screen: 1 });

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png', screen: 'HDMI-1' });
    });

    it('should throw for an unknown display index', async () => {
      await expect(capture.capture({ screen: 5 })).rejects.toThrow('Display 5 not found');
      expect(mockScreenshot).not.toHaveBeenCalled();
    });

    it('should crop to a region and scale', async () => {
      await capture.capture({ region: [100, 200, 400, 300], scale: 0.5 });

      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 100, top: 200, width: 400, height: 300 });
      expect(mockSharpInstance.resize).toHaveBeenCalledWith(200, 150);
    });

    it('should say how to install a missing ImageMagick', async () => {
      mockScreenshot.mockRejectedValue(Object.assign(exitError('ENOENT'), { path: 'import' }));

      await expect(capture.capture()).rejects.toThrow('sudo apt install imagemagick');
    });

    it('should report other capture failures', async () => {
      mockScreenshot.mockRejectedValue(new Error('import: unable to open X server'));

      await expect(capture.capture()).rejects.toThrow('Failed to capture screen: import: unable to open X server');
    });
  });

  describe('capture with windowTitle', () => {
    it('should capture the output holding the window and crop to it', async () => {
      mockListWindows.mockResolvedValue([win('notes.txt (~/Dokumente) - xed', 2020, 100, 800, 600)]);

      const result = await capture.capture({ windowTitle: 'NOTES.TXT' });

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png', screen: 'HDMI-1' });
      // Relative to the HDMI output starting at x=1920
      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 100, top: 100, width: 800, height: 600 });
      expect(result.width).toBe(800);
      expect(result.height).toBe(600);
      expect(result.window).toEqual({ title: 'notes.txt (~/Dokumente) - xed', processName: 'xed' });
      expect(result.area).toEqual([2020, 100, 800, 600]);
    });

    it('should refuse a title that matches several visible windows', async () => {
      mockListWindows.mockResolvedValue([win('Editor - a.txt', 100, 50, 800, 600), win('Editor - b.txt', 200, 150, 640, 480)]);

      await expect(capture.capture({ windowTitle: 'Editor' })).rejects.toThrow('matches 2 windows');
      expect(mockScreenshot).not.toHaveBeenCalled();
    });

    it('should prefer the window whose whole title matches, even if a longer title is also visible', async () => {
      mockListWindows.mockResolvedValue([win('Editor - a.txt', 100, 50, 800, 600), win('editor', 2000, 10, 300, 200)]);

      await capture.capture({ windowTitle: 'Editor' });

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png', screen: 'HDMI-1' });
    });

    it('should take the focused one of two identically titled terminals', async () => {
      mockListWindows.mockResolvedValue([
        win('user@host: ~', 100, 50, 800, 600),
        { ...win('user@host: ~', 2000, 10, 640, 480), isFocused: true },
      ]);

      const result = await capture.capture({ windowTitle: 'user@host: ~' });

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png', screen: 'HDMI-1' });
      expect(result.note).toBeUndefined();
    });

    it('should not swap a minimized exact match for a visible partial one', async () => {
      mockListWindows.mockResolvedValue([win('Editor', 100, 50, 800, 600, false), win('Editor - b.txt', 200, 150, 640, 480)]);

      await expect(capture.capture({ windowTitle: 'Editor' })).rejects.toThrow('"Editor" is not visible');
      expect(mockScreenshot).not.toHaveBeenCalled();
    });

    it('should pick the output showing most of a window that spans two', async () => {
      mockListWindows.mockResolvedValue([win('Spanning', 1820, 0, 500, 400)]);

      await capture.capture({ windowTitle: 'Spanning' });

      expect(mockScreenshot).toHaveBeenCalledWith({ format: 'png', screen: 'HDMI-1' });
      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 0, top: 0, width: 400, height: 400 });
    });

    it('should apply a region relative to the window', async () => {
      mockListWindows.mockResolvedValue([win('Editor', 100, 50, 800, 600)]);

      const result = await capture.capture({ windowTitle: 'Editor', region: [10, 20, 30, 40] });

      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 110, top: 70, width: 30, height: 40 });
      expect(result.area).toEqual([110, 70, 30, 40]);
    });

    it('should throw instead of falling back when the window is not found', async () => {
      mockListWindows.mockResolvedValue([win('Other', 0, 0, 100, 100)]);

      await expect(capture.capture({ windowTitle: 'Editor' })).rejects.toThrow('not found');
      expect(mockScreenshot).not.toHaveBeenCalled();
    });

    it('should throw for a minimized window, whose geometry X11 keeps', async () => {
      mockListWindows.mockResolvedValue([win('Editor', 100, 50, 800, 600, false)]);

      await expect(capture.capture({ windowTitle: 'Editor' })).rejects.toThrow('not visible on any display');
      expect(mockScreenshot).not.toHaveBeenCalled();
    });

    it('should skip a minimized match in favour of a visible one', async () => {
      mockListWindows.mockResolvedValue([
        win('Editor - a.txt', 100, 50, 800, 600, false),
        win('Editor - b.txt', 200, 150, 640, 480),
      ]);

      await capture.capture({ windowTitle: 'Editor' });

      expect(mockSharpInstance.extract).toHaveBeenCalledWith({ left: 200, top: 150, width: 640, height: 480 });
    });
  });

  describe('toDesktopCoordinate', () => {
    it('should add the output origin to screen-relative coordinates', async () => {
      await expect(capture.toDesktopCoordinate(1, [100, 200])).resolves.toEqual([2020, 200]);
      await expect(capture.toDesktopCoordinate(0, [100, 200])).resolves.toEqual([100, 200]);
    });

    it('should reject coordinates outside the output', async () => {
      await expect(capture.toDesktopCoordinate(0, [1920, 10])).rejects.toThrow('outside display 0');
    });

    it('should throw for an unknown display index', async () => {
      await expect(capture.toDesktopCoordinate(3, [0, 0])).rejects.toThrow('Display 3 not found');
    });
  });

  describe('Wayland', () => {
    beforeEach(() => {
      stubLinux('wayland');
    });

    it('should reject screenshots, which would come out black', async () => {
      await expect(capture.capture()).rejects.toThrow('does not support Wayland');
      await expect(capture.capture({ screen: 0 })).rejects.toThrow('does not support Wayland');
      await expect(capture.capture({ windowTitle: 'Editor' })).rejects.toThrow('does not support Wayland');
      expect(mockScreenshot).not.toHaveBeenCalled();
    });

    it('should reject listing displays', async () => {
      await expect(capture.listDisplays()).rejects.toThrow('does not support Wayland');
      expect(mockListDisplays).not.toHaveBeenCalled();
    });
  });
});
