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

let cachedRect = null;
let cursorCentered = false;

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} fail: ${(r.stderr || r.stdout || '').trim()}`);
  return (r.stdout || '').trim();
}

function macRect(activate = false) {
  let lastErr;
  for (let t = 0; t < 6; t++) {
    try {
      const actLine = activate ? `tell application "${MAC_APP}" to activate\ndelay 0.1` : '';
      const out = run('osascript', ['-e', `
        ${actLine}
        tell application "System Events"
          tell process "${MAC_APP}"
            set p to position of window 1
            set s to size of window 1
            return (item 1 of p as text) & "," & (item 2 of p as text) & "," & (item 1 of s as text) & "," & (item 2 of s as text)
          end tell
        end tell`]);
      const [x, y, w, h] = out.split(',').map(n => parseInt(n, 10));
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
        throw new Error(`Invalid window bounds: ${out}`);
      }
      cachedRect = { x, y, w, h };
      return cachedRect;
    } catch (e) {
      lastErr = e;
      spawnSync('sleep', ['0.5']);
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
  cursorCentered = false;
  const r = macRect(false);
  return `${r.x},${r.y},${r.w},${r.h}`;
}

function getMacRect(forceRefresh = false) {
  if (forceRefresh || !cachedRect) return macRect(true);
  return cachedRect;
}

function ensureCenterCursor(r) {
  if (cursorCentered) return;
  const cx = r.x + Math.round(r.w * 0.52);
  const cy = r.y + Math.round(r.h * 0.55);
  run(CLICLICK, [`m:${cx},${cy}`]);
  cursorCentered = true;
}

function ensureMacFront() {
  run('osascript', ['-e', `
    tell application "System Events" to set isFront to (frontmost of process "${MAC_APP}")
    if not isFront then
      tell application "${MAC_APP}" to activate
      delay 0.15
    end if`]);
}

function keyScroll(r, clicks, dir) {
  const n = Math.max(1, Math.round(Number(clicks) || 0));
  if (n <= 0) return;
  ensureCenterCursor(r);
  // 125 = Down arrow, 126 = Up arrow
  const code = dir < 0 ? 125 : 126;
  // Give TV.app enough time between presses on normal scrolls so events are not dropped;
  // keep huge toTop jumps reasonably fast since toTopVerified follows up with checks.
  const delaySec = n > 30 ? '0.008' : '0.022';
  // Ensure Apple TV is frontmost before sending arrow keys so they never leak into Terminal (^[[B)
  const out = run('osascript', ['-e', `
    tell application "System Events" to set isFront to (frontmost of process "${MAC_APP}")
    if not isFront then
      tell application "${MAC_APP}" to activate
      delay 0.15
      tell application "System Events" to set isFront to (frontmost of process "${MAC_APP}")
    end if
    if isFront then
      tell application "System Events"
        repeat ${n} times
          key code ${code}
          delay ${delaySec}
        end repeat
      end tell
      return "ok"
    end if
    return "unfocused"`]);
  if (out !== 'ok') {
    throw new Error(`Could not focus "${MAC_APP}" before scrolling; stopped so arrow keys do not go to Terminal.`);
  }
}

function centerCursorAlways(r) {
  const cx = r.x + Math.round(r.w * 0.52);
  const cy = r.y + Math.round(r.h * 0.55);
  run(CLICLICK, [`m:${cx},${cy}`]);
  cursorCentered = true;
}

function macWheelScroll(r, amount, dir) {
  const n = Math.max(1, Math.round(Number(amount) || 0));
  if (n <= 0) return 'none';
  ensureMacFront();
  centerCursorAlways(r);
  const reps = Math.max(2, Math.min(8, Math.round(n / 2)));
  const lines = dir < 0 ? -4 : 4;
  try {
    run('osascript', ['-l', 'JavaScript', '-e', `
      ObjC.import('CoreGraphics');
      ObjC.import('Foundation');
      for (var i = 0; i < ${reps}; i++) {
        var ev = $.CGEventCreateScrollWheelEvent2(null, 1, 1, ${lines}, 0, 0);
        if (!ev) throw new Error('null scroll event');
        $.CGEventPost($.kCGHIDEventTap, ev);
        $.NSThread.sleepForTimeInterval(0.06);
      }
      'wheel';`]);
    return 'wheel';
  } catch {
    return macPageScroll(r, 1, dir);
  }
}

function macPageScroll(r, pages, dir) {
  const n = Math.max(1, Math.round(Number(pages) || 1));
  ensureMacFront();
  centerCursorAlways(r);
  // 121 = Page Down, 116 = Page Up
  const code = dir < 0 ? 121 : 116;
  const out = run('osascript', ['-e', `
    tell application "System Events" to set isFront to (frontmost of process "${MAC_APP}")
    if not isFront then
      tell application "${MAC_APP}" to activate
      delay 0.15
      tell application "System Events" to set isFront to (frontmost of process "${MAC_APP}")
    end if
    if isFront then
      tell application "System Events"
        repeat ${n} times
          key code ${code}
          delay 0.08
        end repeat
      end tell
      return "ok"
    end if
    return "unfocused"`]);
  if (out !== 'ok') {
    throw new Error(`Could not focus "${MAC_APP}" before scrolling; stopped so keys do not go to Terminal.`);
  }
  return 'pagedown';
}

function macHasDialog() {
  try {
    const out = run('osascript', ['-e', `
      tell application "System Events"
        tell process "${MAC_APP}"
          if (count of windows) > 1 then return "yes"
          try
            if (count of sheets of window 1) > 0 then return "yes"
          end try
          return "no"
        end tell
      end tell`]);
    return out === 'yes' ? 'yes' : 'no';
  } catch {
    return 'no';
  }
}

function macDismissDialog() {
  cursorCentered = false;
  try {
    // Only click a safe Cancel button (never Confirm / Buy / Subscribe), otherwise press Escape.
    const out = run('osascript', ['-e', `
      tell application "System Events"
        tell process "${MAC_APP}"
          try
            if (count of sheets of window 1) > 0 then
              if exists button "Cancel" of sheet 1 of window 1 then
                click button "Cancel" of sheet 1 of window 1
                return "cancel"
              end if
            end if
          end try
          try
            if (count of windows) > 1 then
              if exists button "Cancel" of window 1 then
                click button "Cancel" of window 1
                return "cancel"
              end if
            end if
          end try
          key code 53
          return "esc"
        end tell
      end tell`]);
    return out;
  } catch {
    return 'none';
  }
}

function macDismissStorePopup(deepWindow = false) {
  cursorCentered = false;
  try {
    ensureMacFront();
    // Dynamically find and click a safe Cancel/Close button at ANY coordinate (never Buy/Rent/Subscribe/Confirm),
    // skipping the main window traffic-light close button (AXCloseButton). Falls back to Escape when not deep-scanning.
    const out = run('osascript', ['-e', `
      set safeNames to {"Cancel", "Not Now", "Dismiss", "Cancelar", "Ahora no", "Cerrar", "Close"}
      tell application "System Events"
        tell process "${MAC_APP}"
          -- 1. Native sheet on window 1 (direct + nested safe button)
          try
            if (count of sheets of window 1) > 0 then
              set s to sheet 1 of window 1
              repeat with nm in safeNames
                if exists button (nm as text) of s then
                  click button (nm as text) of s
                  return "sheet:" & (nm as text)
                end if
              end repeat
              repeat with el in (entire contents of s)
                try
                  if class of el is button then
                    set sr to ""
                    try
                      set sr to (value of attribute "AXSubrole" of el as text)
                    end try
                    if sr is not "AXCloseButton" then
                      set bn to (name of el as text)
                      if safeNames contains bn then
                        click el
                        return "sheet-nested:" & bn
                      end if
                    end if
                  end if
                end try
              end repeat
            end if
          end try
          -- 2. Separate pop-up window (count > 1)
          try
            if (count of windows) > 1 then
              set w to window 1
              repeat with nm in safeNames
                if exists button (nm as text) of w then
                  set sr to ""
                  try
                    set sr to (value of attribute "AXSubrole" of button (nm as text) of w as text)
                  end try
                  if sr is not "AXCloseButton" then
                    click button (nm as text) of w
                    return "win:" & (nm as text)
                  end if
                end if
              end repeat
              repeat with el in (entire contents of w)
                try
                  if class of el is button then
                    set sr to ""
                    try
                      set sr to (value of attribute "AXSubrole" of el as text)
                    end try
                    if sr is not "AXCloseButton" then
                      set bn to (name of el as text)
                      if safeNames contains bn then
                        click el
                        return "win-nested:" & bn
                      end if
                    end if
                  end if
                end try
              end repeat
            end if
          end try
          -- 3. Deep scan inside window 1 for in-window pop-up/modal button at any coordinate
          if ${deepWindow ? 'true' : 'false'} then
            repeat with el in (entire contents of window 1)
              try
                if class of el is button then
                  set sr to ""
                  try
                    set sr to (value of attribute "AXSubrole" of el as text)
                  end try
                  if sr is not "AXCloseButton" then
                    set bn to (name of el as text)
                    if safeNames contains bn then
                      click el
                      return "modal:" & bn
                    end if
                  end if
                end if
              end try
            end repeat
            return "none"
          end if
          -- 4. Safe fallback: Escape key
          key code 53
          return "esc"
        end tell
      end tell`]);
    return out;
  } catch {
    return 'none';
  }
}

function macPs(action, o) {
  if (action === 'refresh') {
    cursorCentered = false;
    const r = macRect(true);
    return `${r.x},${r.y},${r.w},${r.h}`;
  }
  if (action === 'maximize') return macMaximize();
  if (action === 'cursor') {
    cursorCentered = false;
    const out = run(CLICLICK, ['p']);
    const m = out.match(/(-?\d+)\s*,\s*(-?\d+)/);
    if (!m) throw new Error('Could not read cursor position: ' + out);
    return `${m[1]},${m[2]}`;
  }
  if (action === 'hasdialog') return macHasDialog();
  if (action === 'dismiss') return macDismissDialog();
  if (action === 'dismiss_any') return macDismissStorePopup(false);
  if (action === 'dismiss_modal') return macDismissStorePopup(true);
  if (action === 'back') {
    cursorCentered = false;
    run('osascript', ['-e', `
      tell application "${MAC_APP}" to activate
      tell application "System Events" to keystroke "[" using command down`]);
    return '';
  }

  const r = getMacRect(action === 'rect');
  switch (action) {
    case 'rect':
      return `${r.x},${r.y},${r.w},${r.h}`;
    case 'capture':
      try {
        run('screencapture', ['-x', '-R', `${r.x},${r.y},${r.w},${r.h}`, o.Out]);
      } catch (e) {
        // Retry once after re-activating window and refreshing bounds
        const r2 = getMacRect(true);
        run('screencapture', ['-x', '-R', `${r2.x},${r2.y},${r2.w},${r2.h}`, o.Out]);
        return `${r2.w},${r2.h}`;
      }
      return `${r.w},${r.h}`;
    case 'scrolldown':
      keyScroll(r, Number(o.Amount), -1);
      return '';
    case 'scrollup':
      keyScroll(r, Number(o.Amount), 1);
      return '';
    case 'wheeldown':
      return macWheelScroll(r, Number(o.Amount), -1);
    case 'pagedown':
      return macPageScroll(r, Number(o.Amount), -1);
    case 'click': {
      ensureMacFront();
      cursorCentered = false;
      const x = Math.round(Number(o.X)), y = Math.round(Number(o.Y));
      run(CLICLICK, [`m:${x},${y}`, 'w:120', `c:${x},${y}`]);
      return '';
    }
    case 'doubleclick': {
      ensureMacFront();
      cursorCentered = false;
      const x = Math.round(Number(o.X)), y = Math.round(Number(o.Y));
      run(CLICLICK, [`m:${x},${y}`, 'w:120', `dc:${x},${y}`]);
      return '';
    }
    case 'hoverclick': {
      ensureMacFront();
      cursorCentered = false;
      const x = Math.round(Number(o.X)), y = Math.round(Number(o.Y));
      // Move near the target first so hover arrows/buttons appear, then click
      run(CLICLICK, [`m:${x - 80},${y}`, 'w:220', `m:${x - 5},${y}`, 'w:60',
        `m:${x},${y}`, 'w:220', `c:${x},${y}`]);
      return '';
    }
    case 'key':
      ensureMacFront();
      run(CLICLICK, ['kp:arrow-right']);
      return '';
  }
  throw new Error('Unknown action: ' + action);
}

function winPs(action, o) {
  if (action === 'hasdialog') return 'no';
  if (action === 'dismiss' || action === 'dismiss_any' || action === 'dismiss_modal' || action === 'back' || action === 'key') return '';
  if (action === 'wheeldown') action = 'scrolldown';
  if (action === 'pagedown') {
    action = 'scrolldown';
    o = { ...o, Amount: Math.max(1, Number(o.Amount) || 1) * 8 };
  }
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'win.ps1'),
    '-Action', action, '-Proc', WIN_PROC];
  for (const [k, v] of Object.entries(o)) args.push('-' + k, String(v));
  return run('powershell', args);
}

export function ps(action, extra = {}) {
  return IS_MAC ? macPs(action, extra) : winPs(action, extra);
}
