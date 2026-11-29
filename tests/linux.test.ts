import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'node:child_process';
import {
  assertX11,
  detectSessionType,
  listX11Windows,
  parseWmctrlList,
  runTool,
  windowIdArg,
} from '../src/modules/linux.js';
import { exitError, mockCommands } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);

describe('Linux helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('detectSessionType', () => {
    it('should recognise an X11 session', () => {
      expect(detectSessionType({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' })).toBe('x11');
    });

    it('should recognise a Wayland session even though XWayland sets DISPLAY', () => {
      expect(
        detectSessionType({ XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' })
      ).toBe('wayland');
    });

    it('should recognise Wayland by WAYLAND_DISPLAY when the session type is missing', () => {
      expect(detectSessionType({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' })).toBe('wayland');
      expect(detectSessionType({ XDG_SESSION_TYPE: 'tty', WAYLAND_DISPLAY: 'wayland-0' })).toBe('wayland');
    });

    it('should trust an explicit x11 session type over a stray WAYLAND_DISPLAY', () => {
      expect(
        detectSessionType({ XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0' })
      ).toBe('x11');
    });

    it('should treat DISPLAY alone as X11 (e.g. started over SSH)', () => {
      expect(detectSessionType({ XDG_SESSION_TYPE: 'tty', DISPLAY: ':0' })).toBe('x11');
      expect(detectSessionType({ DISPLAY: ':1' })).toBe('x11');
    });

    it('should report no session without any display', () => {
      expect(detectSessionType({})).toBe('none');
      expect(detectSessionType({ XDG_SESSION_TYPE: 'x11' })).toBe('none');
    });

    it('should ignore the case of the session type', () => {
      expect(detectSessionType({ XDG_SESSION_TYPE: 'Wayland', DISPLAY: ':0' })).toBe('wayland');
    });
  });

  describe('assertX11', () => {
    it('should pass in an X11 session', () => {
      expect(() => assertX11({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' })).not.toThrow();
    });

    it('should reject Wayland and say what to do instead', () => {
      const env = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };

      expect(() => assertX11(env)).toThrow('does not support Wayland');
      expect(() => assertX11(env)).toThrow('X11 session');
    });

    it('should reject a session without a display', () => {
      expect(() => assertX11({})).toThrow('DISPLAY is not set');
    });
  });

  describe('parseWmctrlList', () => {
    it('should parse id, desktop, pid, WM_CLASS and title', () => {
      const windows = parseWmctrlList(
        '0x04a00003  0 13822  xfce4-terminal.Xfce4-terminal  mint Terminal - vtl@mint: ~\n'
      );

      expect(windows).toEqual([
        {
          id: 0x04a00003,
          desktop: 0,
          pid: 13822,
          wmClass: 'xfce4-terminal.Xfce4-terminal',
          title: 'Terminal - vtl@mint: ~',
        },
      ]);
    });

    it('should handle sticky windows on desktop -1', () => {
      const [panel] = parseWmctrlList('0x00e00003 -1 11072  xfce4-panel.Xfce4-panel  mint xfce4-panel');

      expect(panel!.desktop).toBe(-1);
      expect(panel!.title).toBe('xfce4-panel');
    });

    it('should handle a WM_CLASS longer than its column and one containing spaces', () => {
      const windows = parseWmctrlList([
        '0x01000003  0 11408  com.anthropic.claude.com.anthropic.Claude  mint Claude',
        '0x05000007  0 2201   VirtualBox Manager.VirtualBox Manager  mint Oracle VM VirtualBox Manager',
      ].join('\n'));

      expect(windows[0]!.wmClass).toBe('com.anthropic.claude.com.anthropic.Claude');
      expect(windows[0]!.title).toBe('Claude');
      expect(windows[1]!.wmClass).toBe('VirtualBox Manager.VirtualBox Manager');
      expect(windows[1]!.title).toBe('Oracle VM VirtualBox Manager');
    });

    it('should keep non-ASCII titles and a missing PID', () => {
      const [win] = parseWmctrlList('0x04400003  0 0      Navigator.firefox     N/A Übersicht — Mozilla Firefox');

      expect(win!.pid).toBe(0);
      expect(win!.title).toBe('Übersicht — Mozilla Firefox');
    });

    it('should skip lines that are not window entries', () => {
      expect(parseWmctrlList('\nCannot open display.\n')).toEqual([]);
    });
  });

  describe('runTool', () => {
    it('should return the output of the command', async () => {
      mockCommands(mockExecFile, { wmctrl: 'out\n' });

      await expect(runTool('wmctrl', ['-l'])).resolves.toEqual({ stdout: 'out\n', stderr: '' });
      expect(mockExecFile).toHaveBeenCalledWith(
        'wmctrl',
        ['-l'],
        expect.objectContaining({ timeout: 10000 }),
        expect.any(Function)
      );
    });

    it('should name the package to install when the tool is missing', async () => {
      mockCommands(mockExecFile, {});

      await expect(runTool('wmctrl', ['-l'])).rejects.toThrow(
        'wmctrl is not installed. Install it with: sudo apt install wmctrl'
      );
      await expect(runTool('xprop', [])).rejects.toThrow('sudo apt install x11-utils');
    });

    it('should pass other failures through with their exit code', async () => {
      mockCommands(mockExecFile, { pgrep: exitError(1) });

      await expect(runTool('pgrep', ['-x', 'nope'])).rejects.toMatchObject({ code: 1 });
    });
  });

  describe('listX11Windows', () => {
    it('should list windows without asking wmctrl for its unreliable geometry', async () => {
      mockCommands(mockExecFile, { wmctrl: '0x00e00003 -1 11072  xfce4-panel.Xfce4-panel  mint xfce4-panel\n' });

      const windows = await listX11Windows();

      expect(windows).toHaveLength(1);
      expect(mockExecFile.mock.calls[0]![1]).toEqual(['-l', '-p', '-x']);
    });
  });

  describe('windowIdArg', () => {
    it('should format a window ID as hex', () => {
      expect(windowIdArg(0x04a00003)).toBe('0x4a00003');
    });
  });
});
