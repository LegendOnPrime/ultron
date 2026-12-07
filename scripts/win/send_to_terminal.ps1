<#
.SYNOPSIS
  Type a line into a terminal window that is already running Claude Code.

.DESCRIPTION
  The SDK-driven session in lite/ deliberately lacks two things the INTERACTIVE
  Claude Code client has: the Artifact tool and the bundled `design` skill.
  Those ship with the interactive client and are not exposed to SDK sessions --
  verified, including against `managedSettings: { enableArtifact: true }`, which
  does not enable them.

  So instead of trying to reproduce those capabilities, hand the work to a
  session that already has them: focus a terminal running Claude Code and type
  the prompt in.

  This is a ONE-WAY pipe. It sends a prompt; it does not read the answer back.
  Reading output would mean scraping the console, which is exactly the kind of
  brittle pixel-work this avoids.

  For anything longer than a sentence, write the prompt to a file first and send
  a short pointer to it ("Read C:\path\prompt.txt and do what it says").
  SendKeys drops characters on long strings, and a short line cannot.

.PARAMETER Text
  The line to type. Enter is pressed afterwards unless -NoEnter is given.

.PARAMETER Exe
  Executable name of the window to target. Defaults to the usual terminals,
  tried in order.

.PARAMETER NoEnter
  Type the text but do not press Enter, so it can be reviewed first.

.EXAMPLE
  .\send_to_terminal.ps1 -Text "Read C:\path\to\prompt.txt and do what it says"

.OUTPUTS
  One JSON line: {"ok":true,"exe":"WindowsTerminal.exe","hwnd":123456,"chars":42}
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)][string]$Text,
  [string[]]$Exe = @('WindowsTerminal.exe', 'wt.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe'),
  [switch]$NoEnter,
  # Report the candidate windows and exit without focusing or typing anything.
  # Typing into a live terminal is not a safe thing to trial-and-error against.
  [switch]$ListOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class TermFinder {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr z);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int a, bool i, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  // CharSet.Unicode is load-bearing: the W function returns a wide string, and
  // a StringBuilder marshalled as ANSI stops at the first NUL byte -- every
  // path came back as the single character "C".
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr h, int f, StringBuilder b, ref int s);

  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int left, top, right, bottom; }

  public static string ExeFor(IntPtr hwnd) {
    uint pid; GetWindowThreadProcessId(hwnd, out pid);
    if (pid == 0) return null;
    IntPtr h = OpenProcess(0x1000, false, pid);          // QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return null;
    try {
      var sb = new StringBuilder(4096); int size = sb.Capacity;
      if (!QueryFullProcessImageNameW(h, 0, sb, ref size)) return null;
      return System.IO.Path.GetFileName(sb.ToString());
    } finally { CloseHandle(h); }
  }

  /** Real top-level windows of the given executables, largest first. */
  public static List<object[]> Find(string[] exes) {
    var hits = new List<object[]>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr p) {
      if (GetWindow(hwnd, 4) != IntPtr.Zero) return true;              // owned -> a dialog
      if ((GetWindowLongW(hwnd, -20) & 0x00000080) != 0) return true;  // WS_EX_TOOLWINDOW
      if (!IsWindowVisible(hwnd)) return true;
      RECT r; if (!GetWindowRect(hwnd, out r)) return true;
      int w = r.right - r.left, ht = r.bottom - r.top;
      if (w < 200 || ht < 120) return true;
      string exe = ExeFor(hwnd); if (exe == null) return true;
      foreach (string want in exes) {
        if (string.Equals(exe, want, StringComparison.OrdinalIgnoreCase)) {
          hits.Add(new object[] { hwnd, exe, (long)w * ht });
          break;
        }
      }
      return true;
    }, IntPtr.Zero);
    hits.Sort(delegate(object[] a, object[] b) { return ((long)b[2]).CompareTo((long)a[2]); });
    return hits;
  }

  /** SetForegroundWindow alone fails silently from a background process. */
  public static void Focus(IntPtr hwnd) {
    ShowWindow(hwnd, 9);                                   // SW_RESTORE
    IntPtr fg = GetForegroundWindow();
    uint tidTarget = GetWindowThreadProcessId(hwnd, IntPtr.Zero);
    uint tidFg = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, IntPtr.Zero);
    bool attached = tidFg != 0 && tidTarget != 0 && tidFg != tidTarget;
    if (attached) AttachThreadInput(tidFg, tidTarget, true);
    try { SetForegroundWindow(hwnd); }
    finally { if (attached) AttachThreadInput(tidFg, tidTarget, false); }
  }
}
"@

function Write-Result($obj) { $obj | ConvertTo-Json -Compress }

$hits = [TermFinder]::Find($Exe)

if ($ListOnly) {
  $rows = @()
  foreach ($h in $hits) { $rows += @{ exe = [string]$h[1]; hwnd = [int64]$h[0]; area = [int64]$h[2] } }
  Write-Result @{ ok = ($hits.Count -gt 0); count = $hits.Count; windows = $rows }
  exit 0
}

if (-not $Text) {
  Write-Result @{ ok = $false; error = '-Text is required unless -ListOnly is given' }
  exit 1
}

if ($hits.Count -eq 0) {
  Write-Result @{ ok = $false; error = 'no terminal window found'; tried = $Exe }
  exit 1
}

# NOT $exe: PowerShell variable names are case-insensitive, so $exe IS the $Exe
# parameter -- and because that parameter is typed [string[]], assigning a
# single string to it silently coerces back to an array. The result reported
# "exe":["Notepad.exe"] instead of a plain name.
$hwnd     = [IntPtr]$hits[0][0]
$targetEx = [string]$hits[0][1]

[TermFinder]::Focus($hwnd)
Start-Sleep -Milliseconds 250

# SendKeys treats + ^ % ~ ( ) { } [ ] as control characters; braces escape them.
$escaped = $Text -replace '([+^%~(){}\[\]])', '{$1}'
[System.Windows.Forms.SendKeys]::SendWait($escaped)

if (-not $NoEnter) {
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}

Write-Result @{ ok = $true; exe = $targetEx; hwnd = [int64]$hwnd; chars = $Text.Length; entered = (-not $NoEnter) }
