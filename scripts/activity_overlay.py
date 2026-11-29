#!/usr/bin/env python3
"""Linux: draws a bluish glow along the edges of every monitor while CoDriver is working.

Controlled by the MCP server over stdin, one command per line: "show" or "hide".
Exits when stdin is closed, so the border can never outlive the server.

The border consists of four strips per monitor. They are override-redirect windows:
the window manager does not manage them, so they never take the focus, do not show up in
window lists and cannot be moved. An empty input shape lets every click pass through.
"""

import sys

import cairo
import gi

gi.require_version("Gdk", "3.0")
gi.require_version("Gtk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

COLOR = (0.16, 0.47, 1.0)  # bluish, where Claude's computer use is reddish
GLOW_WIDTH = 14  # with a compositor: fades from the screen edge inwards
GLOW_ALPHA = 0.8
SOLID_WIDTH = 4  # without a compositor nothing can be transparent, so stay thin
RAISE_INTERVAL_MS = 1000

# Edge name -> direction in which the glow fades, as (dx, dy)
EDGES = {"top": (0, 1), "bottom": (0, -1), "left": (1, 0), "right": (-1, 0)}


def outermost(areas):
    """Drop monitor areas (x, y, width, height) that lie inside another one.

    A mirrored output with a lower resolution shows a part of the same desktop; its own
    border would run through the middle of the larger screen.
    """

    def contains(outer, inner):
        return (
            outer[0] <= inner[0]
            and outer[1] <= inner[1]
            and outer[0] + outer[2] >= inner[0] + inner[2]
            and outer[1] + outer[3] >= inner[1] + inner[3]
        )

    kept = []
    for index, area in enumerate(areas):
        covered = any(
            contains(other, area) and (other != area or other_index < index)
            for other_index, other in enumerate(areas)
            if other_index != index
        )
        if not covered:
            kept.append(area)
    return kept


class Overlay:
    def __init__(self):
        self.windows = []
        self.raise_timer = None

    def show(self):
        if self.windows:
            return
        screen = Gdk.Screen.get_default()
        display = Gdk.Display.get_default()
        visual = screen.get_rgba_visual() if screen.is_composited() else None
        width = GLOW_WIDTH if visual else SOLID_WIDTH
        # Built on every show, so monitors plugged in or rearranged meanwhile are picked up
        monitors = [display.get_monitor(i).get_geometry() for i in range(display.get_n_monitors())]
        for area in outermost([(m.x, m.y, m.width, m.height) for m in monitors]):
            for edge in EDGES:
                self.windows.append(self._strip(edge, area, width, visual))
        self.raise_timer = GLib.timeout_add(RAISE_INTERVAL_MS, self._raise)

    def hide(self):
        if self.raise_timer is not None:
            GLib.source_remove(self.raise_timer)
            self.raise_timer = None
        for window in self.windows:
            window.destroy()
        self.windows = []

    def _strip(self, edge, area, width, visual):
        window = Gtk.Window(type=Gtk.WindowType.POPUP)
        window.set_app_paintable(True)
        window.set_accept_focus(False)
        if visual:
            window.set_visual(visual)
        left, top, area_width, area_height = area
        if edge in ("top", "bottom"):
            y = top if edge == "top" else top + area_height - width
            x, w, h = left, area_width, width
        else:
            x = left if edge == "left" else left + area_width - width
            y, w, h = top, width, area_height
        window.move(x, y)
        window.set_default_size(w, h)
        window.resize(w, h)
        window.connect("draw", self._draw, edge, visual is not None)
        window.realize()
        # No input region at all: pointer events fall through to whatever is underneath
        window.get_window().input_shape_combine_region(cairo.Region(), 0, 0)
        window.show()
        return window

    @staticmethod
    def _draw(window, context, edge, translucent):
        w, h = window.get_allocated_width(), window.get_allocated_height()
        context.set_operator(cairo.OPERATOR_SOURCE)
        if translucent:
            dx, dy = EDGES[edge]
            # Start at the screen edge, end at the inner side of the strip
            x0, y0 = (w if dx < 0 else 0), (h if dy < 0 else 0)
            gradient = cairo.LinearGradient(x0, y0, x0 + dx * w, y0 + dy * h)
            gradient.add_color_stop_rgba(0, *COLOR, GLOW_ALPHA)
            gradient.add_color_stop_rgba(1, *COLOR, 0)
            context.set_source(gradient)
        else:
            context.set_source_rgb(*COLOR)
        context.paint()
        return True

    def _raise(self):
        # Windows raised by the window manager end up above unmanaged ones
        for window in self.windows:
            gdk_window = window.get_window()
            if gdk_window:
                gdk_window.raise_()
        return True


def main():
    overlay = Overlay()

    def on_stdin(channel, condition):
        if condition & GLib.IO_IN:
            line = channel.readline()
            if line:
                command = line.strip()
                if command == "show":
                    overlay.show()
                elif command == "hide":
                    overlay.hide()
                return True
        # End of file or hang-up: the server is gone
        overlay.hide()
        Gtk.main_quit()
        return False

    channel = GLib.IOChannel.unix_new(sys.stdin.fileno())
    GLib.io_add_watch(channel, GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)
    Gtk.main()


if __name__ == "__main__":
    main()
