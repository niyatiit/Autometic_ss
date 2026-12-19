import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'shots');
fs.mkdirSync(outDir, { recursive: true });

// Apple TV window no ID shodho
function getWindowId(appName) {
  const script = `
    tell application "System Events"
      tell process "${appName}"
        return id of window 1
      end tell
    end tell`;
  // "id of window" AppleScript ma kyarek chale nai, etle neeche no rasto vapariye
  throw new Error('not used');
}

// Sauthi reliable rasto: window ni position + size lai ne region capture
function getBounds(appName) {
  const script = `
    tell application "System Events"
      tell process "${appName}"
        set p to position of window 1
        set s to size of window 1
        return (item 1 of p) & "," & (item 2 of p) & "," & (item 1 of s) & "," & (item 2 of s)
      end tell
    end tell`;
  return execFileSync('osascript', ['-e', script]).toString().trim();
}

const APP = 'TV'; // Mac par Apple TV app nu process naam "TV" hoy che

try {
  execFileSync('osascript', ['-e', `tell application "${APP}" to activate`]);
  await new Promise(r => setTimeout(r, 1500));

  const bounds = getBounds(APP);
  console.log('Window bounds:', bounds);

  const file = path.join(outDir, `appletv_${Date.now()}.png`);
  execFileSync('screencapture', ['-x', '-R', bounds, file]);
  console.log('Saved:', file);
} catch (err) {
  console.error('FAILED:', err.message);
}