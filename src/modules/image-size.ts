/**
 * Image sizes a model sees as they are delivered.
 *
 * The API scales an image down before the model sees it if an edge exceeds the model's edge limit
 * or the image exceeds its visual token budget, a visual token being a 28x28-pixel patch: 1568
 * pixels and 1568 tokens for models before Claude Opus 4.7, 2576 pixels and 4784 tokens from it
 * (platform.claude.com/docs/en/build-with-claude/vision and vision-coordinates, read 2026-12-02).
 * Pixels read off a resized image do not match the delivered one, so CoDriver fits screenshots to
 * the smaller limits, which every model sees unresized. For screenshots the token budget is what
 * counts: a 1920x1080 or 4K screen comes as 1456x819, not 1568x882.
 */

/** Longest edge, in pixels, that models before Claude Opus 4.7 see unresized */
export const MAX_IMAGE_EDGE = 1568;

/** Visual tokens that models before Claude Opus 4.7 see unresized */
export const MAX_VISUAL_TOKENS = 1568;

/** Edge of the square patch that makes one visual token */
const PATCH = 28;

/** Visual tokens of an image: its 28x28-pixel patches, a partial one at an edge counting whole */
export function visualTokens(width: number, height: number): number {
  return Math.ceil(width / PATCH) * Math.ceil(height / PATCH);
}

/** Whether every model sees an image of this size as it is */
export function seenUnresized(width: number, height: number): boolean {
  return Math.max(width, height) <= MAX_IMAGE_EDGE && visualTokens(width, height) <= MAX_VISUAL_TOKENS;
}

/**
 * The largest size of at most scale times width x height, in the same aspect ratio, that every
 * model sees unresized; at least one pixel per side. width and height must be positive.
 */
export function fitSize(width: number, height: number, scale = 1): [number, number] {
  const landscape = width >= height;
  const long = landscape ? width : height;
  const short = landscape ? height : width;
  const size = (edge: number): [number, number] => {
    const other = Math.max(1, Math.round((edge * short) / long));
    return landscape ? [edge, other] : [other, edge];
  };

  // The patches cover at least the pixels, so no long edge above this fits the budget
  const byTokens = Math.floor(Math.sqrt((MAX_VISUAL_TOKENS * PATCH * PATCH * long) / short));
  let edge = Math.max(1, Math.min(Math.round(long * scale), MAX_IMAGE_EDGE, byTokens));
  // Partial patches at the edges: step down to the first size that fits (22 steps for 4K)
  while (edge > 1 && visualTokens(...size(edge)) > MAX_VISUAL_TOKENS) edge--;
  return size(edge);
}
