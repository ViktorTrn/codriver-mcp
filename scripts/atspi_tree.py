#!/usr/bin/env python3
"""Dump the accessibility tree of a window as JSON (CoDriver MCP, Linux/X11).

Reads the AT-SPI tree through pyatspi and prints a JSON array of windows on stdout.
Every element has the shape the Node side expects (RawUIElement):

    {"role": str, "title": str|null, "description": str|null, "value": str|null,
     "enabled": bool|null, "position": [x, y]|null, "size": [w, h]|null, "children": [...]}

Positions are desktop pixels, so the centre of an element can be clicked directly.
Only elements that are currently showing are included: hidden ones (closed menus,
inactive tabs, minimized windows) have no usable position.

Window selection:
    --title=TEXT  windows whose title contains TEXT, else windows of applications
                  whose name contains TEXT (case-insensitive)
    --pid=PID     windows of that process (the active one if it has several)
    neither       the window that reports itself as active

Exit codes: 0 success (an empty array if nothing matched), 3 pyatspi missing,
4 accessibility bus not reachable.
"""

import argparse
import json
import sys


def fail(code, message):
    print(message, file=sys.stderr)
    sys.exit(code)


try:
    import pyatspi
except Exception as exc:  # ImportError, or a missing Atspi typelib
    fail(3, "pyatspi is not available (%s). Install it with: sudo apt install python3-pyatspi" % exc)

# Elements whose on/off state is reported as the value
CHECKABLE_ROLES = {
    pyatspi.ROLE_CHECK_BOX,
    pyatspi.ROLE_CHECK_MENU_ITEM,
    pyatspi.ROLE_RADIO_BUTTON,
    pyatspi.ROLE_RADIO_MENU_ITEM,
    pyatspi.ROLE_TOGGLE_BUTTON,
}

# Top-level roles accepted when looking for the active window without a PID
WINDOW_ROLES = {
    pyatspi.ROLE_FRAME,
    pyatspi.ROLE_DIALOG,
    pyatspi.ROLE_ALERT,
    pyatspi.ROLE_FILE_CHOOSER,
}

MAX_TEXT = 2000       # characters of text content read per element
MAX_CHILDREN = 500    # children inspected per element (huge tables, long lists)


class Budget:
    """Upper bound on the elements read, so a huge tree cannot run into the timeout."""

    def __init__(self, nodes):
        self.left = nodes
        self.truncated = False


def has(states, state):
    return states.contains(state)


def role_name(acc, role, states):
    """AT-SPI role name; plain text roles are split into what they are used for."""
    editable = has(states, pyatspi.STATE_EDITABLE)
    if role in (pyatspi.ROLE_TEXT, pyatspi.ROLE_ENTRY) and editable:
        return "text area" if has(states, pyatspi.STATE_MULTI_LINE) else "entry"
    return acc.getRoleName()


def read_text(acc, role):
    try:
        text = acc.queryText()
        count = text.characterCount
        if count <= 0:
            return ""
        # A terminal's interesting text is at the end of its scrollback
        start = max(0, count - MAX_TEXT) if role == pyatspi.ROLE_TERMINAL else 0
        return text.getText(start, min(count, start + MAX_TEXT))
    except Exception:
        return None


def read_value(acc, role, states, name):
    """Text content, on/off state or numeric value of an element, as a string."""
    if role == pyatspi.ROLE_PASSWORD_TEXT:
        return None
    if role in CHECKABLE_ROLES:
        on = has(states, pyatspi.STATE_CHECKED) or has(states, pyatspi.STATE_PRESSED)
        return "checked" if on else "unchecked"
    # Editable fields and terminals always report their content, other elements only if they
    # have no name (paragraphs, static text)
    if has(states, pyatspi.STATE_EDITABLE) or role == pyatspi.ROLE_TERMINAL or not name:
        text = read_text(acc, role)
        if text:
            return text
    try:
        current = acc.queryValue().currentValue
        return str(int(current)) if float(current).is_integer() else str(current)
    except Exception:
        return None


def read_bounds(acc):
    try:
        ext = acc.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        # Toolkits report -1 for elements without a position of their own (GTK page tabs)
        if ext.width < 0 or ext.height < 0:
            return None, None
        return [ext.x, ext.y], [ext.width, ext.height]
    except Exception:
        return None, None


def serialize(acc, depth, max_depth, budget):
    """Convert an accessible and its showing descendants; None if it should be skipped."""
    if budget.left <= 0:
        budget.truncated = True
        return None
    try:
        states = acc.getState()
        if not has(states, pyatspi.STATE_SHOWING):
            return None
        role = acc.getRole()
        name = acc.name or None
        description = acc.description or None
        position, size = read_bounds(acc)
        element = {
            "role": role_name(acc, role, states),
            "title": name,
            "description": description,
            "value": read_value(acc, role, states, name),
            "enabled": has(states, pyatspi.STATE_ENABLED) or has(states, pyatspi.STATE_SENSITIVE),
            "position": position,
            "size": size,
            "children": [],
        }
        budget.left -= 1

        if depth < max_depth:
            count = acc.childCount
            if count > MAX_CHILDREN:
                budget.truncated = True
            for index in range(min(count, MAX_CHILDREN)):
                child = acc.getChildAtIndex(index)
                if child is None:
                    continue
                converted = serialize(child, depth + 1, max_depth, budget)
                if converted is not None:
                    element["children"].append(converted)
        return element
    except Exception:
        # Element vanished while reading, or its application does not answer
        return None


def top_level_windows(desktop):
    """Yield (application, window) for every window of every accessible application."""
    for app in desktop:
        if app is None:
            continue
        try:
            for window in app:
                if window is not None:
                    yield app, window
        except Exception:
            continue


def state_of(acc):
    try:
        return acc.getState()
    except Exception:
        return None


def is_active(window):
    states = state_of(window)
    return states is not None and has(states, pyatspi.STATE_ACTIVE)


def is_visible(window):
    """On screen: showing and not minimized. GTK keeps SHOWING set on a minimized window
    (and on everything inside it), so ICONIFIED has to be checked as well."""
    states = state_of(window)
    return (
        states is not None
        and has(states, pyatspi.STATE_SHOWING)
        and not has(states, pyatspi.STATE_ICONIFIED)
    )


def safe(getter, default=None):
    try:
        return getter()
    except Exception:
        return default


def select_windows(desktop, title, pid):
    """Windows to dump. Windows that are not on screen never qualify: their elements would
    come with positions where something else is shown."""
    windows = [(app, w) for app, w in top_level_windows(desktop) if is_visible(w)]

    if title:
        needle = title.lower()
        by_title = [w for _, w in windows if needle in (safe(lambda: w.name) or "").lower()]
        if by_title:
            return by_title
        return [w for app, w in windows if needle in (safe(lambda: app.name) or "").lower()]

    if pid is not None:
        own = [w for app, w in windows if safe(app.get_process_id) == pid]
        return [w for w in own if is_active(w)] or own

    return [
        w for _, w in windows
        if is_active(w) and safe(w.getRole) in WINDOW_ROLES
    ]


def main():
    parser = argparse.ArgumentParser(description="Dump an AT-SPI accessibility tree as JSON")
    parser.add_argument("--title", default="", help="window title or application name (substring)")
    parser.add_argument("--pid", type=int, default=None, help="process ID owning the window")
    parser.add_argument("--depth", type=int, default=10, help="maximum tree depth")
    parser.add_argument("--max-nodes", type=int, default=2000, help="maximum number of elements")
    args = parser.parse_args()

    try:
        desktop = pyatspi.Registry.getDesktop(0)
        desktop.childCount  # forces a round trip, fails if the bus is down
    except Exception as exc:
        fail(4, "Accessibility bus not reachable (%s). Is at-spi2-core installed and running?" % exc)

    budget = Budget(args.max_nodes)
    result = []
    for window in select_windows(desktop, args.title, args.pid):
        element = serialize(window, 0, args.depth, budget)
        if element is not None:
            result.append(element)

    if budget.truncated:
        print("atspi_tree: tree truncated, not all elements are included", file=sys.stderr)
    # ASCII-only output keeps the pipe independent of the locale
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
