import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import readline from 'readline/promises';
import { fileURLToPath } from 'url';
import { ps } from './platform.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(__dirname, 'tmp');
const OUT = path.join(__dirname, 'shots');
const POINTS_FILE = path.join(__dirname, 'points.json');
const NEXT_FILE = path.join(__dirname, 'next.json');
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

// ===================== CONFIG =====================
const IS_MAC = process.platform === 'darwin';

const CFG = {
  crop: IS_MAC
    ? { left: 280, top: 36, right: 18, bottom: 18 }
    : { left: 280, top: 34, right: 12, bottom: 12 },
  scrollClicks: 3,
  settleMs: 1300,
  maxSteps: 60,
  pageLoadMs: 3500,
  backRel: { x: 32, y: 22 },
  maxPages: 100,
};
// ==================================================

const sleep = ms => new Promise(r => setTimeout(r, ms));

function getRect() {
  const [L, T, W, H] = ps('rect').split(',').map(Number);
  return { L, T, W, H };
}

async function shot(file, cropIt = true) {
  const raw = file + '.raw.png';
  const size = ps('capture', { Out: raw });
  if (!fs.existsSync(raw)) {
    throw new Error('Capture file was not created. Check permissions or the Apple TV window.');
  }

  // Retina fix: resize image to the window size in points
  const pw = parseInt(size.split(',')[0], 10);
  const norm = file + '.norm.png';
  await sharp(raw).resize({ width: pw }).toFile(norm);
  fs.unlinkSync(raw);

  if (!cropIt) { fs.renameSync(norm, file); return; }

  const meta = await sharp(norm).metadata();
  const c = CFG.crop;
  await sharp(norm).extract({
    left: c.left, top: c.top,
    width: meta.width - c.left - c.right,
    height: meta.height - c.top - c.bottom,
  }).toFile(file);
  fs.unlinkSync(norm);
}

async function grey(file) {
  const { data, info } = await sharp(file).greyscale().raw()
    .toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

function meanDiff(A, B) {
  if (A.w !== B.w || A.h !== B.h) return 999;
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 7) {
    sum += Math.abs(A.data[i] - B.data[i]); n++;
  }
  return sum / n;
}

function findShift(P, C) {
  const { w, h } = P;
  let best = -1, bestScore = Infinity;
  for (let s = 4; s <= h - 80; s++) {
    let sum = 0, n = 0;
    for (let y = 0; y < h - s; y += 3) {
      const pr = (y + s) * w, cr = y * w;
      for (let x = 0; x < w; x += 6) {
        sum += Math.abs(P.data[pr + x] - C.data[cr + x]); n++;
      }
    }
    const score = sum / n;
    if (score < bestScore) { bestScore = score; best = s; }
  }
  return { shift: best, score: bestScore };
}

async function capturePage(name) {
  ps('scrollup', { Amount: 80 });
  await sleep(CFG.settleMs + 700);

  let prev = path.join(TMP, `${name}_0.png`);
  await shot(prev);
  const frames = [{ file: prev, shift: 0 }];

  let clicks = 1;
  let calibrated = false;

  for (let i = 1; i <= CFG.maxSteps; i++) {
    ps('scrolldown', { Amount: clicks });
    await sleep(CFG.settleMs);

    const cur = path.join(TMP, `${name}_${i}.png`);
    await shot(cur);

    const P = await grey(prev);
    const C = await grey(cur);

    if (meanDiff(P, C) < 1.5) {
      console.log(`  Page end reached (step ${i})`);
      fs.existsSync(cur) && fs.unlinkSync(cur);
      break;
    }

    const { shift } = findShift(P, C);

    if (calibrated && shift < 20) {
      console.log(`  Page end reached (step ${i})`);
      fs.existsSync(cur) && fs.unlinkSync(cur);
      break;
    }

    if (!calibrated) {
      calibrated = true;
      if (shift >= 5) {
        const perClick = shift / clicks;
        clicks = Math.max(1, Math.floor((0.6 * P.h) / perClick));
      } else {
        clicks = CFG.scrollClicks;
      }
      console.log(`  Auto calibrate: ${clicks} click per step`);
    }

    frames.push({ file: cur, shift });
    prev = cur;
    console.log(`  step ${i} ok (shift ${shift}px)`);
  }

  const meta = await sharp(frames[0].file).metadata();
  const w = meta.width, h = meta.height;
  const comps = [{ input: frames[0].file, left: 0, top: 0 }];
  let y = h;
  for (const f of frames.slice(1)) {
    const buf = await sharp(f.file)
      .extract({ left: 0, top: h - f.shift, width: w, height: f.shift })
      .toBuffer();
    comps.push({ input: buf, left: 0, top: y });
    y += f.shift;
  }
  const out = path.join(OUT, `${name}_${Date.now()}.png`);
  await sharp({ create: { width: w, height: y, channels: 3, background: '#000' } })
    .composite(comps).png().toFile(out);

  for (const f of frames) fs.existsSync(f.file) && fs.unlinkSync(f.file);
  console.log(`  FULL PAGE saved: ${out} (${w} x ${y})`);
}

// ---------- Commands ----------

async function calib() {
  await shot(path.join(OUT, 'calib_raw.png'), false);
  await shot(path.join(OUT, 'calib_crop.png'), true);
  console.log('Check shots/calib_raw.png and shots/calib_crop.png');
  console.log('calib_crop.png should show only the page content.');
}

async function record() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const points = [];
  console.log('Open the Apple TV Home page. For each poster:');
  console.log(' 1) Enter how many scroll clicks down it needs (0 = visible at the top)');
  console.log(' 2) Put the mouse on the poster, then press Enter in the terminal\n');
  let n = 1;
  while (true) {
    const a = await rl.question(`Poster ${n}: scroll clicks down? (empty Enter = finish): `);
    if (a.trim() === '') break;
    const clicks = parseInt(a, 10) || 0;
    ps('scrollup', { Amount: 80 });
    await sleep(1500);
    if (clicks > 0) { ps('scrolldown', { Amount: clicks }); await sleep(1500); }
    await rl.question('  Now put the mouse on the poster and press Enter: ');
    const [cx, cy] = ps('cursor').split(',').map(Number);
    const r = getRect();
    points.push({ name: `item${n}`, scroll: clicks, x: cx - r.L, y: cy - r.T });
    console.log(`  Saved: x=${cx - r.L}, y=${cy - r.T}, scroll=${clicks}`);
    n++;
  }
  rl.close();
  fs.writeFileSync(POINTS_FILE, JSON.stringify(points, null, 2));
  console.log(`\n${points.length} points saved to points.json.`);
}

async function run() {
  if (!fs.existsSync(POINTS_FILE)) {
    console.log('points.json not found. First run: node index.js record');
    return;
  }
  const points = JSON.parse(fs.readFileSync(POINTS_FILE, 'utf8'));
  console.log('Capturing the Home page...');
  await capturePage('home');

  for (const p of points) {
    console.log(`\n${p.name} ...`);
    ps('scrollup', { Amount: 80 });
    await sleep(1500);
    if (p.scroll > 0) { ps('scrolldown', { Amount: p.scroll }); await sleep(1500); }

    const r = getRect();
    ps('click', { X: r.L + p.x, Y: r.T + p.y });
    await sleep(CFG.pageLoadMs);

    await capturePage(p.name);

    const r2 = getRect();
    ps('click', { X: r2.L + CFG.backRel.x, Y: r2.T + CFG.backRel.y });
    await sleep(2500);
  }
  console.log('\nAll done.');
}

// Save the position of the NEXT button (once)
async function recordNext() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  ps('scrollup', { Amount: 80 });
  await sleep(1500);
  console.log('Put the mouse on the NEXT button (do not click).');
  await rl.question('Then press Cmd+Tab to Terminal and press Enter: ');
  const [cx, cy] = ps('cursor').split(',').map(Number);
  const r = getRect();
  fs.writeFileSync(NEXT_FILE, JSON.stringify({ x: cx - r.L, y: cy - r.T }, null, 2));
  console.log(`Saved next button: x=${cx - r.L}, y=${cy - r.T}`);
  rl.close();
}

// Full page screenshot -> click Next -> repeat until the last page
async function auto() {
  if (!fs.existsSync(NEXT_FILE)) {
    console.log('next.json not found. First run: node index.js recordnext');
    return;
  }
  const nx = JSON.parse(fs.readFileSync(NEXT_FILE, 'utf8'));
  let prevTop = null;

  for (let n = 1; n <= CFG.maxPages; n++) {
    ps('scrollup', { Amount: 80 });
    await sleep(CFG.settleMs + 700);

    const topFile = path.join(TMP, `top_${n}.png`);
    await shot(topFile);
    const T = await grey(topFile);
    fs.unlinkSync(topFile);

    if (prevTop && meanDiff(prevTop, T) < 3) {
      console.log('Last page reached. Stopping.');
      break;
    }
    prevTop = T;

    console.log(`\nPage ${n}`);
    await capturePage(`slide${n}`);

    ps('scrollup', { Amount: 80 });
    await sleep(1000);
    const r = getRect();
    ps('click', { X: r.L + nx.x, Y: r.T + nx.y });
    await sleep(CFG.pageLoadMs);
  }
  console.log('\nAll done.');
}

const cmd = process.argv[2];
try {
  if (cmd === 'calib') await calib();
  else if (cmd === 'page') await capturePage('page');
  else if (cmd === 'record') await record();
  else if (cmd === 'run') await run();
  else if (cmd === 'recordnext') await recordNext();
  else if (cmd === 'auto') await auto();
  else console.log('Use: node index.js calib | page | record | run | recordnext | auto');
} catch (e) {
  console.error('FAILED:', e.message);
}