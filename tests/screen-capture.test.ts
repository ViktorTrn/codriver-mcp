import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock screenshot-desktop
vi.mock('screenshot-desktop', () => {
  // Create a minimal 1x1 PNG buffer
  const pngBuffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  return { default: vi.fn(async () => pngBuffer) };
});

// Mock sharp
const mockSharpInstance = {
  metadata: vi.fn(async () => ({ width: 1920, height: 1080 })),
  extract: vi.fn().mockReturnThis(),
  resize: vi.fn().mockReturnThis(),
  png: vi.fn().mockReturnThis(),
  jpeg: vi.fn().mockReturnThis(),
  toBuffer: vi.fn(async () =>
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
  ),
};

vi.mock('sharp', () => ({
  default: vi.fn(() => mockSharpInstance),
}));

// On macOS the screen is captured with screencapture -D; screen-capture-macos.test.ts covers that
// path. Here the display list fails, so the image keeps its size and the pipeline below is tested.
vi.mock('node:child_process', () => ({
  execFile: vi.fn((...call: unknown[]) => (call.at(-1) as Function)(null, '', '')),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(() => Buffer.from('png')), unlinkSync: vi.fn() };
});

vi.mock('../src/modules/mac-helper.js', () => ({
  macHelper: { query: vi.fn(async () => { throw new Error('no displays in this test'); }) },
}));

import { ScreenCapture } from '../src/modules/screen-capture.js';

describe('ScreenCapture', () => {
  let capture: ScreenCapture;

  beforeEach(() => {
    vi.clearAllMocks();
    // Use the mocked screenshot-desktop path; on Windows hosts the capture would otherwise be real
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    // Reset chainable methods
    mockSharpInstance.extract.mockReturnThis();
    mockSharpInstance.resize.mockReturnThis();
    mockSharpInstance.png.mockReturnThis();
    mockSharpInstance.jpeg.mockReturnThis();
    capture = new ScreenCapture();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should capture a full desktop screenshot', async () => {
    const result = await capture.capture();

    expect(result.mimeType).toBe('image/png');
    expect(result.width).toBe(1920);
    expect(result.height).toBe(1080);
    expect(typeof result.data).toBe('string');
    expect(result.data.length).toBeGreaterThan(0);
  });

  it('should scale down screenshot', async () => {
    await capture.capture({ scale: 0.5 });

    expect(mockSharpInstance.resize).toHaveBeenCalledWith(960, 540);
  });

  it('should crop to region', async () => {
    await capture.capture({ region: [100, 200, 400, 300] });

    expect(mockSharpInstance.extract).toHaveBeenCalledWith({
      left: 100,
      top: 200,
      width: 400,
      height: 300,
    });
  });

  it('should return base64 encoded data', async () => {
    const result = await capture.capture();

    // Verify it's valid base64
    expect(() => Buffer.from(result.data, 'base64')).not.toThrow();
  });

  it('should not scale when scale is 1.0', async () => {
    await capture.capture({ scale: 1.0 });

    expect(mockSharpInstance.resize).not.toHaveBeenCalled();
  });

  it('should output JPEG when format is jpeg', async () => {
    const result = await capture.capture({ format: 'jpeg', quality: 60 });

    expect(mockSharpInstance.jpeg).toHaveBeenCalledWith({ quality: 60 });
    expect(mockSharpInstance.png).not.toHaveBeenCalled();
    expect(result.mimeType).toBe('image/jpeg');
  });

  it('should reject screen-relative coordinates where display bounds are unknown', async () => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    try {
      await expect(capture.toDesktopCoordinate(0, [10, 10])).rejects.toThrow('only supported on Windows');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('should default to PNG format', async () => {
    const result = await capture.capture();

    expect(mockSharpInstance.png).toHaveBeenCalled();
    expect(mockSharpInstance.jpeg).not.toHaveBeenCalled();
    expect(result.mimeType).toBe('image/png');
  });
});
