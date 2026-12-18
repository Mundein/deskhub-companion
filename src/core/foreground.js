'use strict';
// ---------------------------------------------------------------------------
// Foreground application name, per OS, using what each OS actually offers
// without a native (compiled) Node module — so the Windows build can be
// produced from Linux with no C++ cross-compiling.
//
//   Windows: one long-lived, hidden PowerShell process calls the Win32 APIs
//            GetForegroundWindow + GetWindowThreadProcessId via Add-Type,
//            then prints the owning process's friendly name (its file
//            description, e.g. "Google Chrome", falling back to the process
//            name, e.g. "chrome") once every 2 s. Starting PowerShell per
//            poll would cost ~0.5 s of CPU each time; one process doesn't.
//   macOS:   `lsappinfo front` + `lsappinfo info -only name` (ships with
//            macOS, needs no Accessibility/Automation permission). If that
//            fails, falls back to AppleScript via System Events, which may
//            trigger a one-time Automation permission prompt.
//   other:   not supported; reports null with a reason. The feed then uses
//            an empty detail line rather than inventing one.
//
// The current reading is in .app (string or null) and .reason (why null).
// ---------------------------------------------------------------------------

const { spawn, execFile } = require('child_process');

const POLL_MS = 2000;

// PowerShell script for Windows. Each line on stdout is one reading
// (empty line = no foreground window, e.g. the desktop/lock screen).
const WIN_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DeskHubFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
while ($true) {
  $name = ''
  $h = [DeskHubFg]::GetForegroundWindow()
  if ($h -ne [IntPtr]::Zero) {
    $procId = [uint32]0
    [void][DeskHubFg]::GetWindowThreadProcessId($h, [ref]$procId)
    if ($procId -ne 0) {
      $p = Get-Process -Id $procId
      if ($p) {
        # Elevated processes can refuse MainModule; fall back to the name.
        $desc = $null
        try { $desc = $p.MainModule.FileVersionInfo.FileDescription } catch {}
        if ($desc) { $name = $desc } else { $name = $p.ProcessName }
      }
    }
  }
  [Console]::Out.WriteLine(($name -replace '[\\r\\n]', ' '))
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds ${POLL_MS}
}
`;

class ForegroundWatcher {
  constructor(onChange) {
    this.onChange = onChange || (() => {});
    this.app = null;
    this.reason = 'starting';
    this.child = null;
    this.timer = null;
    this.stopped = false;
    this.restarts = 0;
  }

  start() {
    this.stopped = false;
    if (process.platform === 'win32') this._startWindows();
    else if (process.platform === 'darwin') this._startMac();
    else this._set(null, `foreground app is not read on ${process.platform}`);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.child) {
      try { this.child.kill(); } catch { /* already gone */ }
      this.child = null;
    }
  }

  _set(app, reason = null) {
    const changed = app !== this.app || reason !== this.reason;
    this.app = app;
    this.reason = reason;
    if (changed) this.onChange(this.app, this.reason);
  }

  // --- Windows -----------------------------------------------------------
  _startWindows() {
    // -EncodedCommand takes base64 UTF-16LE, which sidesteps every quoting
    // problem with passing a multi-line script on the command line.
    const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
    let child;
    try {
      child = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', encoded],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
      this._set(null, `PowerShell unavailable: ${err.message}`);
      return;
    }
    this.child = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '').trim();
        buf = buf.slice(i + 1);
        this.restarts = 0; // it's working
        this._set(line || null, line ? null : 'no foreground window');
      }
    });
    child.on('error', (err) => this._set(null, `PowerShell failed: ${err.message}`));
    child.on('exit', () => {
      this.child = null;
      if (this.stopped) return;
      // Restart with a growing delay so a broken PowerShell can't spin.
      this.restarts++;
      if (this.restarts > 5) {
        this._set(null, 'foreground watcher stopped after repeated failures');
        return;
      }
      this._set(null, 'foreground watcher restarting');
      this.timer = setTimeout(() => this._startWindows(), 2000 * this.restarts);
    });
  }

  // --- macOS -------------------------------------------------------------
  _startMac() {
    const tick = () => {
      if (this.stopped) return;
      readMacForeground((app, reason) => {
        if (this.stopped) return;
        this._set(app, reason);
        this.timer = setTimeout(tick, POLL_MS);
      });
    };
    tick();
  }
}

function readMacForeground(cb) {
  // lsappinfo prints e.g.  "LSDisplayName"="Safari"
  execFile('/bin/sh', ['-c', 'lsappinfo info -only name "$(lsappinfo front)"'],
    { timeout: 1500 }, (err, stdout) => {
      const m = !err && /"(?:LSDisplayName|name)"\s*=\s*"([^"]*)"/.exec(stdout || '');
      if (m && m[1]) return cb(m[1], null);
      // Fallback: AppleScript (may prompt once for Automation permission).
      execFile('osascript',
        ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'],
        { timeout: 1500 }, (err2, out2) => {
          const name = (out2 || '').trim();
          if (!err2 && name) return cb(name, null);
          cb(null, 'macOS did not report a foreground app');
        });
    });
}

module.exports = { ForegroundWatcher, WIN_SCRIPT };
