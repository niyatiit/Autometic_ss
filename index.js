import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import readline from 'readline/promises';
import { fileURLToPath } from 'url';
import { ps } from './platform.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(__dirname, 'tmp');
const ROOT = path.join(__dirname, 'AppleTvApp');
const CONFIG_FILE = path.join(__dirname, 'config.json');
for (const d of [TMP, ROOT]) fs.mkdirSync(d, { recursive: true });

// ===================== CONFIG =====================
const IS_MAC = process.platform === 'darwin';
const CFG = {
  crop: IS_MAC
    ? { left: 280, top: 36, right: 18, bottom: 30 }
    : { left: 280, top: 34, right: 12, bottom: 30 },
  scrollClicks: 3,
  settleMs: 2000,
  maxSteps: 60,
  pageLoadMs: 3500,
  maxSlides: 30,
  sameThreshold: 8,
  heroFrac: 0.45,
  jpgQuality: 95,
  maxJpgHeight: 65000,
};
const PAGES = [
  { key: 'home',    slug: 'watch_now',     label: 'Home',     folder: 'Home' },
  { key: 'appletv', slug: 'appletvplus',   label: 'Apple TV', folder: 'AppleTV' },
  { key: 'mls',     slug: 'mlsseasonpass', label: 'MLS',      folder: 'MLS' },
  { key: 'store',   slug: 'store',         label: 'Store',    folder: 'Store' },
];
// ==================================================

const sleep = ms => new Promise(r => setTimeout(r, ms));

function today() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function getRect() {
  const [L, T, W, H] = ps('rect').split(',').map(Number);
  return { L, T, W, H };
}

async function shot(file, cropIt = true) {
  const raw = file + '.raw.png';
  const size = ps('capture', { Out: raw });
  if (!fs.existsSync(raw)) throw new Error('Capture file was not created. Check permissions or the Apple TV window.');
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
  const { data, info } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

function heroRegion(g) {
  const rows = Math.floor(g.h * CFG.heroFrac);
  return { data: g.data.subarray(0, rows * g.w), w: g.w, h: rows };
}

function meanDiff(A, B) {
  if (A.w !== B.w || A.h !== B.h) return 999;
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 7) { sum += Math.abs(A.data[i] - B.data[i]); n++; }
  return sum / n;
}

function findShift(P, C) {
  const { w, h } = P;
  let best = -1, bestScore = Infinity;
  for (let s = 4; s <= h - 80; s++) {
    let sum = 0, n = 0;
    for (let y = 0; y < h - s; y += 3) {
      const pr = (y + s) * w, cr = y * w;
      for (let x = 0; x < w; x += 6) { sum += Math.abs(P.data[pr + x] - C.data[cr + x]); n++; }
    }
    const score = sum / n;
    if (score < bestScore) { bestScore = score; best = s; }
  }
  return { shift: best, score: bestScore };
}

// Full-length capture of the current page, saved as JPG to outFile
async function capturePage(name, outFile) {
  ps('scrollup', { Amount: 80 });
  await sleep(CFG.settleMs + 700);

  let prev = path.join(TMP, `${name}_0.png`);
  await shot(prev);
  const frames = [{ file: prev, shift: 0 }];
  let clicks = 1, calibrated = false;

  for (let i = 1; i <= CFG.maxSteps; i++) {
    ps('scrolldown', { Amount: clicks });
    await sleep(CFG.settleMs);
    const cur = path.join(TMP, `${name}_${i}.png`);
    await shot(cur);
    const P = await grey(prev), C = await grey(cur);

    if (meanDiff(P, C) < 1.5) {
      fs.existsSync(cur) && fs.unlinkSync(cur);
      break;
    }
    const { shift } = findShift(P, C);
    if (calibrated && shift < 20) {
      fs.existsSync(cur) && fs.unlinkSync(cur);
      break;
    }
    if (!calibrated) {
      calibrated = true;
      if (shift >= 5) {
        clicks = Math.max(1, Math.floor((0.6 * P.h) / (shift / clicks)));
      } else {
        clicks = CFG.scrollClicks;
      }
    }
    frames.push({ file: cur, shift });
    prev = cur;
    console.log(`    step ${i} ok (shift ${shift}px)`);
  }

  // Stitch
  const meta = await sharp(frames[0].file).metadata();
  const w = meta.width, h = meta.height, TRIM = 6;
  const comps = [];
  let y = 0;
  const firstH = frames.length > 1 ? h - TRIM : h;
  comps.push({ input: await sharp(frames[0].file).extract({ left: 0, top: 0, width: w, height: firstH }).toBuffer(), left: 0, top: 0 });
  y += firstH;
  for (let k = 1; k < frames.length; k++) {
    const f = frames[k];
    const isLast = k === frames.length - 1;
    const top = Math.max(0, h - f.shift - TRIM);
    const hh = isLast ? h - top : f.shift;
    comps.push({ input: await sharp(f.file).extract({ left: 0, top, width: w, height: hh }).toBuffer(), left: 0, top: y });
    y += hh;
  }

  const pngBuf = await sharp({ create: { width: w, height: y, channels: 3, background: '#000' } })
    .composite(comps).png().toBuffer();
  let img = sharp(pngBuf);
  if (y > CFG.maxJpgHeight) {
    console.log(`    (page is ${y}px tall, scaling down to ${CFG.maxJpgHeight}px for JPG)`);
    img = sharp(await img.resize({ height: CFG.maxJpgHeight }).png().toBuffer());
  }
  await img.jpeg({ quality: CFG.jpgQuality, chromaSubsampling: '4:4:4' }).toFile(outFile);

  for (const f of frames) fs.existsSync(f.file) && fs.unlinkSync(f.file);
  console.log(`    SAVED: ${path.relative(__dirname, outFile)} (${w} x ${y})`);
}

// ---------- helpers for navigation ----------
async function grabTop(tag) {
  ps('scrollup', { Amount: 80 });
  await sleep(CFG.settleMs + 700);
  const f = path.join(TMP, `top_${tag}.png`);
  await shot(f);
  const g = await grey(f);
  fs.unlinkSync(f);
  return heroRegion(g);
}

function clickAt(pos, method = 'click') {
  const r = getRect();
  ps(method, { X: r.L + pos.x, Y: r.T + pos.y });
}

async function openPage(cfgPage) {
  clickAt(cfgPage.sidebar);
  await sleep(CFG.pageLoadMs);
}

// ---------- setup: record all positions once ----------
async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const cfg = {};
  const ask = async (msg) => {
    const a = await rl.question(msg);
    return a.trim().toLowerCase();
  };
  const record = () => {
    const [cx, cy] = ps('cursor').split(',').map(Number);
    const r = getRect();
    return { x: cx - r.L, y: cy - r.T };
  };

  console.log('For each position: move the mouse there (do NOT click), press Cmd+Tab to Terminal, press Enter.\n');
  for (const p of PAGES) {
    console.log(`\n===== ${p.label} =====`);
    const c = {};
    await ask(`1) Put the mouse on "${p.label}" in the SIDEBAR, then Enter: `);
    c.sidebar = record();
    console.log('   saved', c.sidebar);

    clickAt(c.sidebar);
    await sleep(CFG.pageLoadMs);
    ps('scrollup', { Amount: 80 });
    await sleep(1500);

    let a = await ask('2) Put the mouse on the RIGHT arrow of the top banner, then Enter (type n if this page has no banner arrows): ');
    if (a !== 'n') { c.next = record(); console.log('   saved', c.next); }

    a = await ask('3) Put the mouse on the banner spot that opens the DETAIL page (not a button), then Enter (type n if none): ');
    if (a !== 'n') { c.hero = record(); console.log('   saved', c.hero); }

    cfg[p.key] = c;
  }
  rl.close();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  console.log('\nSaved config.json. Now run: node index.js auto es home');
}

// ---------- one sidebar page: showcase + detail pages ----------
async function doPage(region, date, page, c) {
  const nameOf = (n, d) => `${region}_appletvapp_desktop_${page.slug}_${date}_${n}${d ? '_d' : ''}.jpg`;
  const sDir = path.join(ROOT, page.folder, 'Showcase');
  const dDir = path.join(ROOT, page.folder, 'Detail Pages');
  fs.mkdirSync(sDir, { recursive: true });
  fs.mkdirSync(dDir, { recursive: true });
  console.log(`\n########## ${page.label} (${page.slug}) ##########`);

  await openPage(c);
  const tops = [];
  let top = await grabTop('start');
  let total = 0;

  // Phase A: showcase slides
  for (let n = 1; n <= CFG.maxSlides; n++) {
    tops.push(top);
    total = n;
    console.log(`\n  Showcase ${n}`);
    await capturePage(`${page.key}${n}`, path.join(sDir, nameOf(n, false)));

    if (!c.next) break;   // no carousel: one screenshot only

    let moved = false;
    for (const method of ['hoverclick', 'hoverclick']) {
      ps('scrollup', { Amount: 80 });
      await sleep(1200);
      clickAt(c.next, method);
      await sleep(CFG.pageLoadMs);
      const t = await grabTop(`n${n}`);
      const d = meanDiff(tops[tops.length - 1], t);
      console.log(`    Next click: change = ${d.toFixed(2)}`);
      if (d >= CFG.sameThreshold) { top = t; moved = true; break; }
    }
    if (!moved) { console.log('  Banner does not change. Last slide.'); break; }

    let idx = -1, best = Infinity;
    tops.forEach((t, i) => { const d = meanDiff(t, top); if (d < best) { best = d; idx = i; } });
    if (best < CFG.sameThreshold) {
      console.log(`  Carousel looped back to slide #${idx + 1}. Showcase done.`);
      break;
    }
  }
  console.log(`  ${total} showcase slide(s) captured for ${page.label}.`);

  // Phase B: detail pages
  if (!c.hero) { console.log('  No banner spot recorded, skipping detail pages.'); return; }

  for (let k = 1; k <= total; k++) {
    console.log(`\n  Detail ${k}`);
    await openPage(c);                       // resets the banner to slide 1
    for (let j = 1; j < k; j++) {            // move to slide k
      ps('scrollup', { Amount: 80 });
      await sleep(800);
      clickAt(c.next, 'hoverclick');
      await sleep(2000);
    }
    const before = await grabTop(`db${k}`);
    clickAt(c.hero);
    await sleep(CFG.pageLoadMs + 1500);
    const after = await grabTop(`da${k}`);
    const d = meanDiff(before, after);
    if (d < CFG.sameThreshold) {
      console.log(`    Detail page did not open (change ${d.toFixed(2)}). Skipping #${k}.`);
      continue;
    }
    await capturePage(`${page.key}d${k}`, path.join(dDir, nameOf(k, true)));
  }
}

async function auto() {
  const region = (process.argv[3] || '').toLowerCase();
  const only = (process.argv[4] || '').toLowerCase();
  if (!region) { console.log('Usage: node index.js auto <region> [home|appletv|mls|store]\nExample: node index.js auto es'); return; }
  if (!fs.existsSync(CONFIG_FILE)) { console.log('config.json not found. First run: node index.js setup'); return; }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const date = today();

  for (const p of PAGES) {
    if (only && p.key !== only) continue;
    if (!cfg[p.key]) { console.log(`No config for ${p.key}, skipping.`); continue; }
    await doPage(region, date, p, cfg[p.key]);
  }
  console.log('\nAll done.');
}

async function calib() {
  await shot(path.join(TMP, 'calib_raw.png'), false);
  await shot(path.join(TMP, 'calib_crop.png'), true);
  console.log('Check tmp/calib_raw.png and tmp/calib_crop.png');
}

const cmd = process.argv[2];
try {
  if (cmd === 'calib') await calib();
  else if (cmd === 'setup') await setup();
  else if (cmd === 'auto') await auto();
  else console.log('Use: node index.js calib | setup | auto <region> [home|appletv|mls|store]');
} catch (e) {
  console.error('FAILED:', e.message);
}