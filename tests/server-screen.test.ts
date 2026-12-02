import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

vi.mock('../src/modules/screen-capture.js', () => ({
  screenCapture: { capture: vi.fn() },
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
    locateRef: vi.fn(async () => ({ point: [500, 600], element: { role: 'button', name: 'OK' } })),
  },
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { inputController } from '../src/modules/input-controller.js';
import { screenCapture } from '../src/modules/screen-capture.js';
import { accessibilityReader } from '../src/modules/accessibility.js';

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

describe('desktop coordinates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should take x/y as desktop coordinates without image', async () => {
    const { text } = await call('desktop_click', { x: 840, y: 1097 });
    await call('desktop_scroll', { x: 840, y: 1097, direction: 'down' });
    await call('desktop_drag', { startX: 840, startY: 1097, endX: 940, endY: 1197 });

    expect(inputController.click).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [840, 1097] }));
    expect(text).toContain('(840, 1097)');
    expect(inputController.scroll).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [840, 1097] }));
    expect(inputController.drag).toHaveBeenCalledWith({ startCoordinate: [840, 1097], endCoordinate: [940, 1197] });
  });

  // screen made x/y relative to a display. Removed, it must not be dropped silently: the click
  // would land at the bare x/y, on another monitor than the caller meant.
  it('should refuse the removed screen parameter instead of acting at the bare x/y', async () => {
    const answers = [
      await call('desktop_click', { x: 840, y: 1097, screen: 2 }),
      await call('desktop_scroll', { x: 840, y: 1097, direction: 'down', screen: 2 }),
      await call('desktop_drag', { startX: 840, startY: 1097, endX: 940, endY: 1197, screen: 2 }),
    ];

    // The answer names the key and the way instead, or a caller would retry without screen and
    // click at the bare x/y after all
    for (const { text, isError } of answers) {
      expect(isError).toBe(true);
      expect(text).toContain('Unknown parameter(s): screen.');
      expect(text).toContain('pass its image ID as image');
    }
    expect(inputController.click).not.toHaveBeenCalled();
    expect(inputController.scroll).not.toHaveBeenCalled();
    expect(inputController.drag).not.toHaveBeenCalled();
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

  // A 4K screen at scale 1: models before Claude Opus 4.7 see it resized (to 1456x819), so pixels
  // read off it would land 2.6 times too close to the top left corner
  it('should name none for an image that models see resized, and say why', async () => {
    vi.mocked(screenCapture.capture).mockResolvedValue({
      data: 'AAAA', mimeType: 'image/png', width: 3840, height: 2160, area: [0, 0, 3840, 2160],
    });

    const answer = await client.callTool({ name: 'desktop_screenshot', arguments: { scale: 1 } });
    const text = (answer.content as Array<{ text?: string }>)[1]!.text!;

    expect(text).not.toMatch(/shot_\d+/);
    expect(text).toContain('No image ID: models before Claude Opus 4.7 see an image of 3840x2160 resized');
    expect(text).toContain('leave scale unset');
  });

  // 1568x882 keeps the edge limit, but its 1792 visual tokens are above the budget of 1568
  it('should name none for an image within 1568 pixels but above the visual token budget', async () => {
    expect(await shoot({ width: 1568, height: 882, area: [0, 0, 3840, 2160] })).toBeUndefined();
    expect(await shoot({ width: 1456, height: 819, area: [0, 0, 3840, 2160] })).toMatch(/^shot_\d+$/);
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
    // A Retina window at scale 1: 1200x800 pixels over 600x400 points
    const image = await shoot({ width: 1200, height: 800, area: [0, 0, 600, 400] });

    await call('desktop_click', { image, x: 1199, y: 799 });

    expect(inputController.click).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [599, 399] }));
  });

  it('should keep both edges of a shrunk image left of the primary monitor inside it', async () => {
    // A 4K monitor at (-3840, -97), fitted to 1456x819
    const image = await shoot({ width: 1456, height: 819, area: [-3840, -97, 3840, 2160] });

    await call('desktop_click', { image, x: 0, y: 0 });
    await call('desktop_click', { image, x: 1455, y: 818 });
    // A fraction stays in its pixel; taken as it is, 1455.9 would reach x = 0 on the primary monitor
    await call('desktop_click', { image, x: 1455.9, y: 818.9 });

    expect(inputController.click).toHaveBeenNthCalledWith(1, expect.objectContaining({ coordinate: [-3839, -96] }));
    expect(inputController.click).toHaveBeenNthCalledWith(2, expect.objectContaining({ coordinate: [-2, 2061] }));
    expect(inputController.click).toHaveBeenNthCalledWith(3, expect.objectContaining({ coordinate: [-2, 2061] }));
  });

  it('should refuse image where only refs are given', async () => {
    const image = await shoot(settings);

    expect((await call('desktop_click', { image, ref: 'ref_1' })).isError).toBe(true);
    expect((await call('desktop_drag', { image, startRef: 'ref_1', endRef: 'ref_2' })).isError).toBe(true);
    expect(inputController.click).not.toHaveBeenCalled();
    expect(inputController.drag).not.toHaveBeenCalled();
  });

  it('should keep a ref endpoint in desktop coordinates and take the other one as image pixels', async () => {
    const image = await shoot(settings);

    await call('desktop_drag', { image, startRef: 'ref_1', endX: 130, endY: 75 });

    expect(inputController.drag).toHaveBeenCalledWith({ startCoordinate: [500, 600], endCoordinate: [903, 510] });
  });
});

describe('refs whose window moved', () => {
  const button = { role: 'button', name: 'A1' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should click a ref where its window lies now, and pass the note on', async () => {
    vi.mocked(accessibilityReader.locateRef).mockResolvedValueOnce({
      point: [451, 581], element: button as never,
      note: 'The window moved by (-279, 133) since desktop_read_ui; its refs were taken at their new place.',
    });

    const { text, isError } = await call('desktop_click', { ref: 'ref_1' });

    expect(isError).toBe(false);
    expect(inputController.click).toHaveBeenCalledWith(expect.objectContaining({ coordinate: [451, 581] }));
    expect(text).toContain('Clicked left at ref_1 (button "A1") at (451, 581)');
    expect(text).toContain('moved by (-279, 133)');
  });

  it('should refuse a ref whose window it cannot reach, without clicking', async () => {
    vi.mocked(accessibilityReader.locateRef).mockRejectedValueOnce(
      new Error('The window of ref_1 is no longer on screen (closed, minimized or on another Space).'),
    );

    const { text, isError } = await call('desktop_click', { ref: 'ref_1' });

    expect(isError).toBe(true);
    expect(text).toContain('no longer on screen');
    expect(inputController.click).not.toHaveBeenCalled();
  });

  it('should drag between refs where their window lies now, and pass the note on', async () => {
    const note = 'The window moved by (10, 0) since desktop_read_ui; its refs were taken at their new place.';
    vi.mocked(accessibilityReader.locateRef)
      .mockResolvedValueOnce({ point: [510, 600], element: button as never, note })
      .mockResolvedValueOnce({ point: [710, 600], element: button as never, note });

    const { text } = await call('desktop_drag', { startRef: 'ref_1', endRef: 'ref_2' });

    expect(inputController.drag).toHaveBeenCalledWith({ startCoordinate: [510, 600], endCoordinate: [710, 600] });
    // Both refs lie in the same window: the note once
    expect(text.split('moved by').length).toBe(2);
  });

  it('should refuse a drag whose start ref cannot be reached, without dragging', async () => {
    vi.mocked(accessibilityReader.locateRef).mockRejectedValueOnce(
      new Error('The window of ref_1 is no longer on screen (closed, minimized or on another Space).'),
    );

    const { text, isError } = await call('desktop_drag', { startRef: 'ref_1', endX: 10, endY: 10 });

    expect(isError).toBe(true);
    expect(text).toContain('no longer on screen');
    expect(inputController.drag).not.toHaveBeenCalled();
  });

  it('should refuse a drag whose end ref cannot be reached, without dragging', async () => {
    vi.mocked(accessibilityReader.locateRef)
      .mockResolvedValueOnce({ point: [500, 600], element: button as never })
      .mockRejectedValueOnce(new Error('The window of ref_2 changed its size since desktop_read_ui.'));

    const { isError } = await call('desktop_drag', { startRef: 'ref_1', endRef: 'ref_2' });

    expect(isError).toBe(true);
    expect(inputController.drag).not.toHaveBeenCalled();
  });
});
