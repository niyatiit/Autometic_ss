import { spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_MAC = process.platform === 'darwin';

const WIN_PROC = 'AppleTV';
const MAC_APP = 'TV';

const LOCAL_CLICLICK = path.join(__dirname, 'cliclick');
const CLICLICK = fs.existsSync(LOCAL_CLICLICK) ? LOCAL_CLICLICK : 'cliclick';

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} fail: ${(r.stderr || r.stdout || '').trim()}`);
  return (r.stdout || '').trim();
}

function macRect() {
  let lastErr;
  for (let t = 0; t < 6; t++) {
    try {
      run('osascript', ['-e', `tell application "${MAC_APP}" to activate`]);
      spawnSync('sleep', ['0.1']);
      const out = run('osascript', ['-e', `
        tell application "System Events"
          tell process "${MAC_APP}"
            set p to position of window 1
            set s to size of window 1
            return (item 1 of p as text) & "," & (item 2 of p as text) & "," & (item 1 of s as text) & "," & (item 2 of s as text)
          end tell
        end tell`]);
      const [x, y, w, h] = out.split(',').map(n => parseInt(n, 10));
      return { x, y, w, h };
    } catch (e) {
      lastErr = e;
      spawnSync('sleep', ['1']);
    }
  }
  throw lastErr;
}

function macMaximize() {
  run('osascript', ['-e', `
    tell application "Finder" to set b to bounds of window of desktop
    tell application "${MAC_APP}" to activate
    tell application "System Events"
      tell process "${MAC_APP}"
        set position of window 1 to {0, 25}
        set size of window 1 to {item 3 of b, (item 4 of b) - 25}
      end tell
    end tell`]);
  const r = macRect();
  return `${r.x},${r.y},${r.w},${r.h}`;
}

function keyScroll(r, clicks, dir) {
  run(CLICLICK, [`m:${r.x + Math.round(r.w / 2)},${r.y + Math.round(r.h / 2)}`]);
  const code = dir < 0 ? 125 : 126;
  run('osascript', ['-e', `
    tell application "System Events"
      repeat ${clicks} times
        key code ${code}
        delay 0.01
      end repeat
    end tell`]);
}

function macPs(action, o) {
  if (action === 'refresh') return '';
  if (action === 'maximize') return macMaximize();
  if (action === 'cursor') {
    const out = run(CLICLICK, ['p']);
    const m = out.match(/(-?\d+)\s*,\s*(-?\d+)/);
    if (!m) throw new Error('Could not read cursor position: ' + out);
    return `${m[1]},${m[2]}`;
  }
  const r = macRect();
  switch (action) {
    case 'rect':
      return `${r.x},${r.y},${r.w},${r.h}`;
    case 'capture':
      run('screencapture', ['-x', '-R', `${r.x},${r.y},${r.w},${r.h}`, o.Out]);
      return `${r.w},${r.h}`;
    case 'scrolldown':
      keyScroll(r, Number(o.Amount), -1); return '';
    case 'scrollup':
      keyScroll(r, Number(o.Amount), 1); return '';
    case 'click':
      run(CLICLICK, [`c:${o.X},${o.Y}`]); return '';
    case 'hoverclick': {
      const x = Number(o.X), y = Number(o.Y);
      // move over the banner first so ">" appears, then move onto it and click
      run(CLICLICK, [`m:${x - 80},${y}`, 'w:400', `m:${x - 5},${y}`, 'w:100',
        `m:${x},${y}`, 'w:400', `c:${x},${y}`]);
      return '';
    }
    case 'key':
      run(CLICLICK, ['kp:arrow-right']); return '';
  }
  throw new Error('Unknown action: ' + action);
}

function winPs(action, o) {
  if (action === 'hoverclick') action = 'click';
  if (action === 'key') return '';
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'win.ps1'),
    '-Action', action, '-Proc', WIN_PROC];
  for (const [k, v] of Object.entries(o)) args.push('-' + k, String(v));
  return run('powershell', args);
}

export function ps(action, extra = {}) {
  return IS_MAC ? macPs(action, extra) : winPs(action, extra);
}