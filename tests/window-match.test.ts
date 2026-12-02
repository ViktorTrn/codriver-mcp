import { describe, it, expect } from 'vitest';
import { coverNote, pickWindow, windowsTitled } from '../src/modules/window-match.js';
import type { WindowInfo } from '../src/types/index.js';

let nextId = 1;
function win(title: string, x = 0, y = 0, width = 800, height = 600, extra: Partial<WindowInfo> = {}): WindowInfo {
  return { id: nextId++, title, processName: 'App', x, y, width, height, isFocused: false, ...extra };
}

describe('windowsTitled', () => {
  it('should find titles containing the text, ignoring case', () => {
    const notes = win('Notizen - Editor');
    expect(windowsTitled([win('Rechner'), notes], 'notizen')).toEqual([notes]);
  });

  it('should say when nothing matches, and hint at the permission when no window is listed at all', () => {
    expect(() => windowsTitled([win('Rechner')], 'Notizen')).toThrow(/^Window with title containing "Notizen" not found$/);
    expect(() => windowsTitled([], 'Notizen')).toThrow('Screen Recording permission is missing');
  });
});

describe('pickWindow', () => {
  it('should prefer the whole title over titles that merely contain it', () => {
    const exact = win('Rechner');
    const { window, note } = pickWindow([win('Rechner - Verlauf'), exact], 'rechner');

    expect(window).toBe(exact);
    expect(note).toBeUndefined();
  });

  it('should let windows that cannot be captured drop out', () => {
    const shown = win('Notizen 2');
    const hidden = win('Notizen 1');

    expect(pickWindow([hidden, shown], 'Notizen', (w) => w !== hidden).window).toBe(shown);
  });

  it('should say so when no match can be captured', () => {
    expect(() => pickWindow([win('Notizen')], 'Notizen', () => false))
      .toThrow('Window "Notizen" is not visible on any display (minimized or on another workspace?)');
  });

  // Capturing any one of them could show the caller a window it did not mean
  it('should refuse several windows with different titles, naming at most ten', () => {
    const many = Array.from({ length: 12 }, (_, i) => win(`Dokument ${i + 1}`));

    expect(() => pickWindow(many.slice(0, 2), 'Dokument'))
      .toThrow('Window title "Dokument" matches 2 windows: "Dokument 1" (App), "Dokument 2" (App). Pass the whole title');
    expect(() => pickWindow(many, 'Dokument')).toThrow('"Dokument 10" (App) and 2 more.');
  });

  it('should take the focused one of identically titled windows', () => {
    const focused = win('Unbenannt', 100, 0, 800, 600, { isFocused: true });

    const { window, note } = pickWindow([win('Unbenannt'), focused], 'Unbenannt');

    expect(window).toBe(focused);
    expect(note).toBeUndefined();
  });

  it('should take the first of identically titled windows otherwise, and name where the others are', () => {
    const first = win('Unbenannt', 10, 20, 300, 200);
    const second = win('unbenannt', 400, 20, 500, 300);

    const { window, note } = pickWindow([first, second], 'Unbenannt');

    expect(window).toBe(first);
    expect(note).toBe(
      '2 windows are titled exactly "Unbenannt"; this is the first in the window list (the frontmost on macOS and ' +
      'Windows) at (10, 20), 300x200. The others: (400, 20), 500x300. To capture another one, bring it to the ' +
      'front first, e.g. by clicking it.',
    );
  });

  // Without the Accessibility permission macOS marks every window of the frontmost app as focused
  it('should not single out a window where several are marked as focused', () => {
    const first = win('Unbenannt', 0, 0, 800, 600, { isFocused: true });
    const second = win('Unbenannt', 0, 0, 800, 600, { isFocused: true });

    const { window, note } = pickWindow([first, second], 'Unbenannt');

    expect(window).toBe(first);
    expect(note).toContain('2 windows are titled exactly "Unbenannt"');
  });
});

describe('coverNote', () => {
  const target = win('Systemeinstellungen', 100, 100, 400, 300);

  it('should name the windows in front that overlap the window', () => {
    const finder = win('Downloads', 450, 350, 300, 200, { processName: 'Finder' });

    expect(coverNote([finder, target], target)).toBe(
      'In front of this window, and overlapping it: "Downloads" (Finder). The image shows the window whole, ' +
      'but a click where they overlap reaches them. Bring it to the front first, e.g. with desktop_windows focus.',
    );
  });

  it('should leave out windows behind it and windows in front that only touch its edge', () => {
    const touching = win('Daneben', 500, 100, 200, 300);
    const behind = win('Dahinter', 150, 150, 100, 100);

    expect(coverNote([touching, target, behind], target)).toBeUndefined();
  });

  it('should name three and count the rest', () => {
    const front = [1, 2, 3, 4, 5].map((n) => win(`Fenster ${n}`, 200, 200, 50, 50));

    expect(coverNote([...front, target], target)).toContain('"Fenster 3" (App) and 2 more.');
  });

  it('should take the caller\'s words for what was seen', () => {
    const front = win('Davor', 120, 120, 50, 50);

    expect(coverNote([front, target], target, 'The refs belong to the window')).toContain(
      'The refs belong to the window, but a click',
    );
  });
});
