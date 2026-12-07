"""
Place a newly-opened window on a chosen monitor.

The problem this solves: browsers reuse one process, so after asking Windows to
open a URL there is no PID to follow and no handle to the window that appeared.
The answer is to identify it by difference -- snapshot the set of top-level
windows BEFORE the URL is opened, then watch for one that was not there before.

Which makes the ORDER load-bearing, and is why this is a sidecar rather than a
function. The snapshot has to happen before Node calls shell.openExternal, so
the script emits `armed` once it holds the baseline and Node waits for that line
before opening anything. Snapshotting after the fact would race the browser and
silently place whatever window happened to appear.

Protocol -- JSON Lines on stdout:
    {"event": "armed",  "baseline": 12}
    {"event": "placed", "hwnd": 123456, "exe": "chrome.exe", "monitor": 2,
     "bounds": [x, y, w, h], "waitedMs": 840}
    {"event": "timeout", "waitedMs": 15000}
    {"event": "error",  "error": "..."}

Nothing here opens a URL, launches a process, or types into a window. It moves
a window that something else created -- so the worst it can do on a bad match is
move a window the user did not mean.
"""

import argparse
import ctypes
import json
import os
import sys
import time
from ctypes import wintypes

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
GW_OWNER = 4
GWL_EXSTYLE = -20
WS_EX_TOOLWINDOW = 0x00000080
SW_RESTORE = 9
SW_SHOWMAXIMIZED = 3
HWND_TOP = 0
SWP_SHOWWINDOW = 0x0040
SWP_FRAMECHANGED = 0x0020
SWP_NOZORDER = 0x0004
KEYEVENTF_KEYUP = 0x0002
VK_F11 = 0x7A

# Browsers, because that is what "open X on my second monitor" means in
# practice. Anything not on this list is ignored unless --any-window is given.
DEFAULT_EXES = ("chrome.exe", "msedge.exe", "firefox.exe", "brave.exe",
                "opera.exe", "vivaldi.exe")
MIN_SIZE = 200          # px; excludes tooltips, IME popups and drag ghosts


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


class RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


def monitor_rects():
    """Every monitor as (left, top, right, bottom), sorted left-to-right.

    Sorted so that "monitor 2" means the same thing twice in a row. Windows'
    own enumeration order follows adapter order, which is not the order the
    displays sit on the desk.
    """
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMONITOR, wintypes.HDC,
                        ctypes.POINTER(RECT), wintypes.LPARAM)
    def _cb(_hm, _hdc, lprc, _lp):
        r = lprc.contents
        found.append((int(r.left), int(r.top), int(r.right), int(r.bottom)))
        return True

    user32.EnumDisplayMonitors(None, None, _cb, 0)
    found.sort(key=lambda t: (t[0], t[1]))
    return found


def monitor_bounds(one_based):
    rects = monitor_rects()
    if not rects:
        return (0, 0, 1920, 1080), 1
    idx = max(0, one_based - 1)
    if idx >= len(rects):
        idx = len(rects) - 1
    return rects[idx], idx + 1


def exe_for_hwnd(hwnd):
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return None
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not h:
        return None
    try:
        buf = ctypes.create_unicode_buffer(4096)
        size = wintypes.DWORD(len(buf))
        if not kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return None
        return os.path.basename(buf.value).lower()
    finally:
        kernel32.CloseHandle(h)


def top_level_windows(exes, any_window=False):
    """Map of hwnd -> exe for real top-level windows, filtered to `exes`."""
    found = {}

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def _enum(hwnd, _lp):
        # Owned windows are dialogs and popups belonging to a real window;
        # tool windows are palettes. Neither is "the window that opened".
        if user32.GetWindow(hwnd, GW_OWNER):
            return True
        if user32.GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW:
            return True
        if not user32.IsWindowVisible(hwnd) and not user32.IsIconic(hwnd):
            return True
        r = RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(r)):
            return True
        if (r.right - r.left) < MIN_SIZE or (r.bottom - r.top) < MIN_SIZE:
            return True
        exe = exe_for_hwnd(hwnd)
        if not exe:
            return True
        if not any_window and exe not in exes:
            return True
        found[int(hwnd)] = exe
        return True

    user32.EnumWindows(_enum, 0)
    return found


def foreground(hwnd):
    """SetForegroundWindow alone fails silently from a background process.

    Windows only grants foreground rights to the thread that already owns it,
    so the caller has to attach its input queue to the current foreground
    thread for the duration of the call. Without this the window stays behind.
    """
    user32.ShowWindow(hwnd, SW_RESTORE)
    fg = user32.GetForegroundWindow()
    tid_target = user32.GetWindowThreadProcessId(hwnd, None)
    tid_fg = user32.GetWindowThreadProcessId(fg, None) if fg else 0
    attached = bool(tid_fg and tid_target and tid_fg != tid_target)
    if attached:
        user32.AttachThreadInput(tid_fg, tid_target, True)
    try:
        user32.SetForegroundWindow(hwnd)
    finally:
        if attached:
            user32.AttachThreadInput(tid_fg, tid_target, False)


def place(hwnd, one_based_monitor, fullscreen=False):
    (ml, mt, mr, mb), actual = monitor_bounds(one_based_monitor)
    w, h = mr - ml, mb - mt
    user32.ShowWindow(hwnd, SW_RESTORE)
    user32.SetWindowPos(hwnd, HWND_TOP, ml, mt, w, h,
                        SWP_SHOWWINDOW | SWP_FRAMECHANGED | SWP_NOZORDER)
    user32.ShowWindow(hwnd, SW_SHOWMAXIMIZED)
    if fullscreen:
        # F11 is a TOGGLE. Safe here only because the window was created
        # moments ago and therefore cannot already be fullscreen -- never
        # send this to a window that was already open.
        foreground(hwnd)
        time.sleep(0.15)
        user32.keybd_event(VK_F11, 0, 0, 0)
        user32.keybd_event(VK_F11, 0, KEYEVENTF_KEYUP, 0)
    return (ml, mt, w, h), actual


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--monitor", type=int, default=1)
    ap.add_argument("--timeout-ms", type=int, default=15000)
    ap.add_argument("--poll-ms", type=int, default=120)
    ap.add_argument("--fullscreen", action="store_true")
    ap.add_argument("--any-window", action="store_true",
                    help="match any new window, not only known browsers")
    ap.add_argument("--exe", action="append", default=[],
                    help="extra executable name to match (repeatable)")
    ap.add_argument("--list-monitors", action="store_true",
                    help="print the monitor table and exit")
    args = ap.parse_args()

    if sys.platform != "win32":
        emit({"event": "error", "error": "windows only"})
        return 1

    if args.list_monitors:
        rects = monitor_rects()
        emit({"event": "monitors", "count": len(rects),
              "rects": [list(r) for r in rects]})
        return 0

    exes = set(DEFAULT_EXES) | {e.strip().lower() for e in args.exe if e.strip()}

    try:
        before = top_level_windows(exes, args.any_window)
    except Exception as exc:
        emit({"event": "error", "error": str(exc)[:200]})
        return 1

    # Node opens the URL only after seeing this. The whole method depends on it.
    emit({"event": "armed", "baseline": len(before)})

    started = time.monotonic()
    deadline = started + max(0.5, args.timeout_ms / 1000.0)
    while time.monotonic() < deadline:
        time.sleep(max(0.02, args.poll_ms / 1000.0))
        try:
            now = top_level_windows(exes, args.any_window)
        except Exception:
            continue
        fresh = {h: e for h, e in now.items() if h not in before}
        if not fresh:
            continue
        # Largest by area: a browser can spill a small helper window into the
        # same moment, and the one the user asked for is the big one.
        best, best_area = None, -1
        for hwnd in fresh:
            r = RECT()
            if user32.GetWindowRect(hwnd, ctypes.byref(r)):
                area = max(0, r.right - r.left) * max(0, r.bottom - r.top)
                if area > best_area:
                    best_area, best = area, hwnd
        if best is None:
            continue
        try:
            bounds, actual = place(best, args.monitor, args.fullscreen)
        except Exception as exc:
            emit({"event": "error", "error": str(exc)[:200]})
            return 1
        emit({"event": "placed", "hwnd": best, "exe": fresh[best],
              "monitor": actual, "bounds": list(bounds),
              "waitedMs": int((time.monotonic() - started) * 1000)})
        return 0

    emit({"event": "timeout", "waitedMs": int((time.monotonic() - started) * 1000)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
