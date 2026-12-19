import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import robot from 'robotjs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(__dirname, 'tmp');
const outDir = path.join(__dirname, 'shots');
fs.mkdirSync(tmpDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

const PROC = 'AppleTV';
const MAX_STEPS = 30;       // safety limit
const SCROLL_CLICKS = 5;    // ek vaar ma ketlu scroll (test karine badlo)

const sleep = ms => new Promise(r => setTimeout(r, ms));

function capture(file) {
  execFileSync('powershell', [
    '-ExecutionPolicy', 'Bypass', '-File', 'capture-window.ps1',
    '-ProcName', PROC, '-Out', file,
  ], { cwd: __dirname });
}

async function raw(file) {
  const { data, info } = await sharp(file)
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

// Be image same che ke nai
async function same(a, b) {
  const A = await raw(a), B = await raw(b);
  if (A.w !== B.w || A.h !== B.h) return false;
  let diff = 0;
  for (let i = 0; i < A.data.length; i += 40) {
    if (Math.abs(A.data[i] - B.data[i]) > 8) diff++;
  }
  return diff / (A.data.length / 40) < 0.002;
}

// New image ni kya row thi navu content sharu thay che (overlap shodho)
async function findOverlap(prev, curr) {
  const P = await raw(prev), C = await raw(curr);
  const w = P.w, h = P.h, rowBytes = w * 4;
  const rowDiff = (pr, cr) => {
    let d = 0;
    for (let x = 0; x < w; x += 4) {
      const pi = pr * rowBytes + x * 4, ci = cr * rowBytes + x * 4;
      d += Math.abs(P.data[pi] - C.data[ci]);
    }
    return d / (w / 4);
  };
  // Prev ni neeche ni row, curr ma kya male che
  const probe = h - 60;
  let best = 0, bestScore = Infinity;
  for (let cr = 0; cr < h - 60; cr++) {
    const s = rowDiff(probe, cr) + rowDiff(probe - 10, cr - 10 >= 0 ? cr - 10 : 0);
    if (s < bestScore) { bestScore = s; best = cr; }
  }
  return best; // curr ma aa row = prev ni probe row
}

async function main() {
  // Window front + top par
  const first = path.join(tmpDir, 'p0.png');
  capture(first);
  await sleep(500);
  robot.scrollMouse(0, -200); // upar jaa
  await sleep(500);

  const parts = [];
  let prev = path.join(tmpDir, 'p1.png');
  capture(prev);
  parts.push({ file: prev, cropTop: 0 });

  for (let i = 2; i <= MAX_STEPS; i++) {
    robot.scrollMouse(0, SCROLL_CLICKS * 120 * -1 * -1); // neeche
    await sleep(1200); // lazy-load mate wait
    const curr = path.join(tmpDir, `p${i}.png`);
    capture(curr);

    if (await same(prev, curr)) {
      console.log('Page nu end aavyu, step:', i);
      break;
    }
    const probe = (await raw(prev)).h - 60;
    const matchRow = await findOverlap(prev, curr);
    // curr ma matchRow pachhi nu navu content
    parts.push({ file: curr, cropTop: matchRow + (60) });
    prev = curr;
    console.log('Step', i, 'saved');
  }

  // Badha tukda jodo
  const pieces = [];
  let totalH = 0, width = 0;
  for (let i = 0; i < parts.length; i++) {
    const meta = await sharp(parts[i].file).metadata();
    width = meta.width;
    const top = parts[i].cropTop;
    const h = meta.height - top;
    const buf = await sharp(parts[i].file)
      .extract({ left: 0, top, width: meta.width, height: h })
      .toBuffer();
    pieces.push({ buf, h });
    totalH += h;
  }

  let y = 0;
  const composites = pieces.map(p => {
    const c = { input: p.buf, left: 0, top: y };
    y += p.h;
    return c;
  });

  const out = path.join(outDir, `appletv_full_${Date.now()}.png`);
  await sharp({
    create: { width, height: totalH, channels: 4, background: '#000' },
  }).composite(composites).png().toFile(out);

  console.log('FULL PAGE saved:', out, `(${width} x ${totalH})`);
}

main().catch(e => console.error('FAILED:', e.message));