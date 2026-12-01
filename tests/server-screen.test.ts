import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// Display 2 sits left of the primary monitor at (-3840, -97), 3840x2160
vi.mock('../src/modules/screen-capture.js', () => ({
  screenCapture: {
    capture: vi.fn(),
    toDesktopCoordinate: vi.fn(async (screen: number, [x, y]: [number, number]) => {
      if (screen !== 2) throw new Error(`Display ${screen} not found.`);
      if (x >= 3840 || y >= 2160) throw new Error(`Coordinate (${x}, ${y}) is outside display 2 (3840x2160).`);
      return [-3840 + x, -97 + y];
    }),
  },
}));

vi.mock('../src/modules/input-controller.js', () => ({
  inputController: { click: vi.fn(), scroll: vi.fn(), drag: vi.fn() },
}));

// The input tools look up the active window afterwards; keep that off the host's desktop
vi.mock('../src/modules/window-manager.js', () => ({
  windowManager: { getActiveWindow: vi.fn(async () => null) },
}));

vi.mock('../src/modules/accessibility.js', () => ({
  accessibilityReader: {
    getElementCenter: vi.fn(() => [500, 600]),
    getElementByRef: vi.fn(() => ({ role: 'button', name: 'OK' })),
  },
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { inputController } from '../src/modules/input-controller.js';
import { screenCapture } from '../src/modules/screen-capture.js';

const client = new Client({ name: 'test', version: '1.0.0' });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await createServer().connect(serverTransport);
await client.connect(clientTransport);

afterAll(async () => {
  await client.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  return { text, isError: result.isError === true };
}

describe('desktop_screenshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** The text that accompanies the image */
  async function screenshotText(args: Record<string, unknown>) {
    const result = await client.callTool({ name: 'desktop_screenshot', arguments: args });
    const content = result.content as Array<{ type: string; text?: string }>;
    expect(content[0]!.type).toBe('image');
    return content[1]!.text!;
  }

  it('should name the window and convert image pixels into click coordinates', async () => {
    vi.mocked(screenCapture.capture).mockResolvedValue({
      data: 'AAAA', mimeType: 'image/png', width: 1172, height: 976,
      window: { title: 'Tab M. A. - 2.rtf', processName: 'TextEdit' },
      area: [195, 92, 586, 488],
    });

    const text = await screenshotText({ windowTitle: 'Tab M. A.' });

    expect(text).toContain('Screenshot: 1172x976px of window "Tab M. A. - 2.rtf" (TextEdit)');
    expect(text).toContain('desktop area at (195, 92), 586x488');
    expect(text).toContain('image pixel (px, py) is at (195 + px * 0.5, 92 + py * 0.5)');
  });

  it('should leave out the factor where one pixel is one point', async () => {
    vi.mocked(screenCapture.capture).mockResolvedValue({
      data: 'AAAA', mimeType: 'image/png', width: 321, height: 556,
      window: { title: 'Labelwin', processName: 'labelwin' },
      area: [3840, 731, 321, 556],
    });

    const text = await screenshotText({ windowTitle: 'Labelwin' });

    expect(text).toContain('image pixel (px, py) is at (3840 + px, 731 + py)');
  });

  it('should keep the conversion right after scale shrank the image', async () => {
    // A Retina window at scale 0.25: 586 points wide, 293 pixels in the image
    vi.mocked(screenCapture.capture).mockResolvedValue({
      data: 'AAAA', mimeType: 'image/png', width: 293, height: 244,
      window: { title: 'Notizen', processName: 'TextEdit' },
      area: [195, 92, 586, 488],
    });

    const text = await screenshotText({ windowTitle: 'Notizen', scale: 0.25 });

    expect(text).toContain('image pixel (px, py) is at (195 + px * 2, 92 + py * 2)');
  });

  it('should pass on a note about the window choice', async () => {
    vi.mocked(screenCapture.capture).mockResolvedValue({
      data: 'AAAA', mimeType: 'image/png', width: 1172, height: 976,
      window: { title: 'Unbenannt', processName: 'TextEdit' },
      area: [195, 92, 586, 488],
      note: '2 windows are titled exactly "Unbenannt".',
    });

    const text = await screenshotText({ windowTitle: 'Unbenannt' });

    expect(text.split('\n').at(-1)).toBe('2 windows are titled exactly "Unbenannt".');
  });

  it('should leave the scale to the capture when none is given, so a window can be fitted', async () => {
    vi.mocked(screenCapture.capture).mockResolvedValue({ data: 'AAAA', mimeType: 'image/png', width: 10, height: 10 });

    await screenshotText({ windowTitle: 'Notizen' });

    expect(vi.mocked(screenCapture.capture).mock.calls[0]![0]!.scale).toBeUndefined();
  });

  it('should keep the plain size line where the place is not known (the display list failed)', async () => {
    vi.mocked(screenCapture.capture).mockResolvedValue({ data: 'AAAA', mimeType: 'image/png', width: 1920, height: 1080 });

    expect(await screenshotText({})).toBe('Screenshot: 1920x1080px');
  });
});

describe('screen-relative coordinates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('desktop_click', () => {
    it('should convert x/y relative to the display', async () => {
      const { text, isError } = await call('desktop_click', { x: 840, y: 1097, screen: 2 });

      expect(isError).toBe(false);
      expect(inputController.click).toHaveBeenCalledWith(
        expect.objectContaining({ coordinate: [-3000, 1000] })
      );
      expect(text).toContain('on screen 2 = desktop (-3000, 1000)');
    });

    it('should keep desktop coordinates without screen', async () => {
      await call('desktop_click', { x: 840, y: 1097 });

      expect(inputController.click).toHaveBeenCalledWith(
        expect.objectContaining({ coordinate: [840, 1097] })
      );
    });

    it('should not click outside the display', async () => {
      const { text, isError } = await call('desktop_click', { x: 3840, y: 10, screen: 2 });

      expect(isError).toBe(true);
      expect(text).toContain('outside display 2');
      expect(inputController.click).not.toHaveBeenCalled();
    });

    it('should reject screen together with ref', async () => {
      const { isError } = await call('desktop_click', { ref: 'ref_1', screen: 2 });

      expect(isError).toBe(true);
      expect(inputController.click).not.toHaveBeenCalled();
    });
  });

  describe('desktop_scroll', () => {
    it('should convert x/y relative to the display', async () => {
      const { text } = await call('desktop_scroll', { x: 840, y: 1097, direction: 'down', screen: 2 });

      expect(inputController.scroll).toHaveBeenCalledWith(
        expect.objectContaining({ coordinate: [-3000, 1000], direction: 'down' })
      );
      expect(text).toContain('on screen 2 = desktop (-3000, 1000)');
    });

    it('should not scroll on an unknown display', async () => {
      const { isError } = await call('desktop_scroll', { x: 10, y: 10, direction: 'up', screen: 5 });

      expect(isError).toBe(true);
      expect(inputController.scroll).not.toHaveBeenCalled();
    });
  });

  describe('desktop_drag', () => {
    it('should convert both endpoints relative to the display', async () => {
      await call('desktop_drag', { startX: 840, startY: 1097, endX: 940, endY: 1197, screen: 2 });

      expect(inputController.drag).toHaveBeenCalledWith({
        startCoordinate: [-3000, 1000],
        endCoordinate: [-2900, 1100],
      });
    });

    it('should keep ref endpoints in desktop coordinates', async () => {
      await call('desktop_drag', { startRef: 'ref_1', endX: 840, endY: 1097, screen: 2 });

      expect(inputController.drag).toHaveBeenCalledWith({
        startCoordinate: [500, 600],
        endCoordinate: [-3000, 1000],
      });
    });

    it('should not drag when an endpoint is outside the display', async () => {
      const { isError } = await call('desktop_drag', { startX: 10, startY: 10, endX: 4000, endY: 10, screen: 2 });

      expect(isError).toBe(true);
      expect(inputController.drag).not.toHaveBeenCalled();
    });

    it('should reject screen when both endpoints are refs', async () => {
      const { isError } = await call('desktop_drag', { startRef: 'ref_1', endRef: 'ref_2', screen: 2 });

      expect(isError).toBe(true);
      expect(inputController.drag).not.toHaveBeenCalled();
    });
  });
});

describe('clicking by image pixels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Take a screenshot as the capture reports it and return the image ID its text names */
  async function shoot(result: Partial<import('../src/types/index.js').ScreenshotResult>): Promise<string | undefined> {
    vi.mocked(screenCapture.capture).mockResolvedValue({ data: 'AAAA', mimeType: 'image/png', width: 10, height: 10, ...result });
    const answer = await client.callTool({ name: 'desktop_screenshot', arguments: {} });
    const text = (answer.content as Array<{ text?: string }>)[1]!.text!;
    return /image: "(shot_\d+)"/.exec(text)?.[1];
  }

  // The System Settings window of the click test on macOS 27.2: 845x625 points, one pixel per point
  const settings = { width: 845, height: 625, area: [773, 435, 845, 625] as [number, number, number, number] };

  it('should name an image ID for a screenshot whose place is known', async () => {
    expect(await shoot(settings)).toMatch(/^shot_\d+$/);
  });

  it('should name none where the place is not known', async () => {
    expect(await shoot({ width: 1920, height: 1080 })).toBeUndefined();
  });

  it('should click the desktop point an image pixel shows', async () => {
    const image = await shoot(settings);

    const { text, isError } = await call('desktop_click', { image, x: 130, y: 75 });

    expect(isError).toBe(false);
    expect(inputController.click).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [903, 510] }));
    expect(text).toContain(`(130, 75) in image ${image} = desktop (903, 510)`);
  });

  it('should convert by the image\'s own scale, e.g. two Retina pixels per point', async () => {
    const image = await shoot({ width: 1172, height: 976, area: [195, 92, 586, 488] });

    await call('desktop_click', { image, x: 100, y: 50 });

    expect(inputController.click).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [245, 117] }));
  });

  it('should take image pixels for scrolling and both ends of a drag', async () => {
    const image = await shoot(settings);

    await call('desktop_scroll', { image, x: 130, y: 75, direction: 'down' });
    await call('desktop_drag', { image, startX: 130, startY: 75, endX: 230, endY: 175 });

    expect(inputController.scroll).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [903, 510] }));
    expect(inputController.drag).toHaveBeenCalledWith({ startCoordinate: [903, 510], endCoordinate: [1003, 610] });
  });

  it('should refuse a pixel outside the image', async () => {
    const image = await shoot(settings);

    const { text, isError } = await call('desktop_click', { image, x: 845, y: 10 });

    expect(isError).toBe(true);
    expect(text).toContain(`outside image ${image} (845x625)`);
    expect(inputController.click).not.toHaveBeenCalled();
  });

  it('should refuse an image it does not know, and forget all but the last 20', async () => {
    const first = await shoot(settings);
    const second = await shoot(settings);
    for (let i = 0; i < 19; i++) await shoot(settings);

    // 21 screenshots: the first is gone, the second is one of the last 20
    const { text, isError } = await call('desktop_click', { image: first, x: 1, y: 1 });
    expect(isError).toBe(true);
    expect(text).toContain(`Image "${first}" is not known`);
    expect(inputController.click).not.toHaveBeenCalled();

    expect((await call('desktop_click', { image: second, x: 1, y: 1 })).isError).toBe(false);
  });

  it('should map the last pixel of an image with more pixels than desktop units inside its area', async () => {
    // A Retina display at scale 1: 3600x2338 pixels over 1800x1169 points
    const image = await shoot({ width: 3600, height: 2338, area: [0, 0, 1800, 1169] });

    await call('desktop_click', { image, x: 3599, y: 2337 });

    expect(inputController.click).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [1799, 1168] }));
  });

  it('should keep both edges of a shrunk image left of the primary monitor inside it', async () => {
    // A 4K monitor at (-3840, -97), fitted to 1568x882
    const image = await shoot({ width: 1568, height: 882, area: [-3840, -97, 3840, 2160] });

    await call('desktop_click', { image, x: 0, y: 0 });
    await call('desktop_click', { image, x: 1567, y: 881 });
    // A fraction stays in its pixel; taken as it is, 1567.9 would reach x = 0 on the primary monitor
    await call('desktop_click', { image, x: 1567.9, y: 881.9 });

    expect(inputController.click).toHaveBeenNthCalledWith(1, expect.objectContaining({ coordinate: [-3839, -96] }));
    expect(inputController.click).toHaveBeenNthCalledWith(2, expect.objectContaining({ coordinate: [-2, 2061] }));
    expect(inputController.click).toHaveBeenNthCalledWith(3, expect.objectContaining({ coordinate: [-2, 2061] }));
  });

  it('should refuse image together with screen or a ref', async () => {
    const image = await shoot(settings);

    expect((await call('desktop_click', { image, screen: 2, x: 1, y: 1 })).isError).toBe(true);
    expect((await call('desktop_click', { image, ref: 'ref_1' })).isError).toBe(true);
    expect(inputController.click).not.toHaveBeenCalled();
  });

  it('should refuse image together with screen when scrolling or dragging, and with two refs', async () => {
    const image = await shoot(settings);

    expect((await call('desktop_scroll', { image, screen: 2, x: 1, y: 1, direction: 'down' })).isError).toBe(true);
    expect((await call('desktop_drag', { image, screen: 2, startX: 1, startY: 1, endX: 2, endY: 2 })).isError).toBe(true);
    expect((await call('desktop_drag', { image, startRef: 'ref_1', endRef: 'ref_2' })).isError).toBe(true);
    expect(inputController.scroll).not.toHaveBeenCalled();
    expect(inputController.drag).not.toHaveBeenCalled();
  });
});
