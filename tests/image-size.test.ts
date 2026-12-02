import { describe, it, expect } from 'vitest';
import { fitSize, seenUnresized, visualTokens, MAX_IMAGE_EDGE, MAX_VISUAL_TOKENS } from '../src/modules/image-size.js';

describe('image size', () => {
  it('should count visual tokens as 28x28-pixel patches, a partial patch as a whole one', () => {
    expect(visualTokens(28, 28)).toBe(1);
    expect(visualTokens(29, 28)).toBe(2);
    expect(visualTokens(1456, 819)).toBe(52 * 30);
  });

  describe('seenUnresized', () => {
    it('should accept what the documentation names as not resized', () => {
      expect(seenUnresized(1092, 1092)).toBe(true);
      expect(seenUnresized(1456, 819)).toBe(true);
    });

    // 1568x882 keeps the edge limit but has 56 x 32 = 1792 visual tokens: the API resizes it
    it('should refuse an image within the edge limit but above the token budget', () => {
      expect(seenUnresized(1568, 882)).toBe(false);
    });

    it('should refuse an edge above the limit, however thin the image', () => {
      expect(seenUnresized(MAX_IMAGE_EDGE + 1, 10)).toBe(false);
      expect(seenUnresized(10, MAX_IMAGE_EDGE + 1)).toBe(false);
    });
  });

  describe('fitSize', () => {
    // The documentation's own example: "a 1920×1080 screenshot resizes to 1456×819, not 1568×882"
    it('should fit 16:9 to the size the API itself would resize it to', () => {
      expect(fitSize(1920, 1080)).toEqual([1456, 819]);
      expect(fitSize(3840, 2160)).toEqual([1456, 819]);
    });

    it('should leave an image alone that models see as it is', () => {
      expect(fitSize(1172, 976)).toEqual([1172, 976]);
      expect(fitSize(321, 556)).toEqual([321, 556]);
    });

    it('should apply the scale first, then fit', () => {
      // A Retina window, 586x488 points as 1172x976 pixels: one pixel per point
      expect(fitSize(1172, 976, 0.5)).toEqual([586, 488]);
      // A Retina display, 1800x1169 points as 3600x2338 pixels: at one pixel per point too large
      const [w, h] = fitSize(3600, 2338, 0.5);
      expect(seenUnresized(w, h)).toBe(true);
      expect(w / h).toBeCloseTo(3600 / 2338, 2);
    });

    it('should take the largest size that fits, one pixel wider is resized', () => {
      for (const [width, height] of [[3840, 2160], [2560, 1440], [3600, 2338], [1920, 1200], [5120, 1440], [1080, 1920]]) {
        const [w, h] = fitSize(width!, height!);
        expect(seenUnresized(w, h)).toBe(true);
        const long = Math.max(w, h);
        const wider = w >= h ? [long + 1, Math.round(((long + 1) * height!) / width!)] : [Math.round(((long + 1) * width!) / height!), long + 1];
        expect(seenUnresized(wider[0]!, wider[1]!)).toBe(false);
      }
    });

    it('should keep the edge limit for a long, thin image', () => {
      expect(fitSize(5000, 40)).toEqual([MAX_IMAGE_EDGE, 13]);
    });

    // A window 3 pixels high at scale 0.1 would round to 0 pixels, which sharp refuses
    it('should keep at least one pixel per side', () => {
      expect(fitSize(1000, 3, 0.1)).toEqual([100, 1]);
      expect(fitSize(4, 4, 0.1)).toEqual([1, 1]);
    });

    it('should stay within the budget for any aspect ratio', () => {
      for (let width = 100; width <= 8000; width += 373) {
        for (let height = 100; height <= 8000; height += 419) {
          const [w, h] = fitSize(width, height);
          expect(visualTokens(w, h)).toBeLessThanOrEqual(MAX_VISUAL_TOKENS);
          expect(Math.max(w, h)).toBeLessThanOrEqual(MAX_IMAGE_EDGE);
        }
      }
    });
  });
});
