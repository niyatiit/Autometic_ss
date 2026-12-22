// Automatic full-page screenshots of the Apple TV desktop app.
// For each sidebar page: all showcase slides first, then their detail pages.
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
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
  slideThreshold: 3,
  settleMs: 700,
  maxSteps: 80,
  pageLoadMs: 1500,
  popupMs: 1500,
  popupThreshold: 4,
  warmWaitMs: 1500,
  maxSlides: 30,
  sameThreshold: 8,
  pageThreshold: 6,
  matchThreshold: 15,
  slideMs: 900,
  heroFrac: 0.45,
  jpgQuality: 95,
  maxJpgHeight: 65000,
};

// trialFirst: detail 1 = click Free Trial button, screenshot pop-up, Cancel
// allPopup:   every detail = click banner, screenshot pop-up, Cancel
const PAGES = [
  { key: 'home', slug: 'watch_now', label: 'Home', folder: 'Home', skipFirst: true },
  { key: 'appletv', slug: 'appletvplus', label: 'Apple TV', folder: 'AppleTV', trialFirst: true },
  { key: 'mls', slug: 'mlsseasonpass', label: 'MLS', folder: 'MLS', trialFirst: true },
  { key: 'store', slug: 'store', label: 'Store', folder: 'Store', allPopup: true,
    settleMs: 1200, warmWaitMs: 5000, maxSteps: 150 },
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

let scrolled = 0;
function toTop() {
  ps('scrollup', { Amount: Math.max(80, scrolled + 40) });
  scrolled = 0;
}

// ---------- screenshot and image helpers ----------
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
  const rows = Math.min(Math.floor(g.h * CFG.heroFrac), Math.floor(g.w * 0.45));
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

// share of the screen height covered by the longest plain-colour block (image not loaded yet)
function blankShare(g) {
  let run = 0, best = 0;
  for (let y = 0; y < g.h; y += 2) {
    let min = 255, max = 0;
    for (let x = 0; x < g.w; x += 8) {
      const v = g.data[y * g.w + x];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (max - min < 6) { run += 2; if (run > best) best = run; } else run = 0;
  }
  return best / g.h;
}

// screenshot that waits until images are loaded and the screen has stopped changing
async function shotLoaded(file) {
  let g;
  for (let t = 1; t <= 10; t++) {
    await shot(file);
    g = await grey(file);
    if (blankShare(g) >= 0.2) {
      console.log(`    images still loading (${t})`);
      await sleep(900);
      continue;
    }
    await sleep(300);
    const f2 = file + '.b.png';
    await shot(f2);
    const g2 = await grey(f2);
    if (meanDiff(g, g2) < 1) { fs.unlinkSync(f2); return g2; }
    fs.renameSync(f2, file);
    g = g2;
  }
  return g;
}

// scroll through the whole page once so every lazy image starts loading
async function warmUp(page) {
  toTop();
  await sleep(600);
  let last = await peek('warm0');
  let same = 0;
  for (let i = 1; i <= (page.maxSteps || CFG.maxSteps) && same < 2; i++) {
    ps('scrolldown', { Amount: 10 });
    scrolled += 10;
    await sleep(450);
    const g = await peek('warm');
    same = meanDiff(last, g) < 1.5 ? same + 1 : 0;
    last = g;
  }
  await sleep(page.warmWaitMs || CFG.warmWaitMs);
  toTop();
}

// ---------- full-page capture ----------
async function capturePage(name, outFile, page, warm = true) {
  const settleMs = page.settleMs || CFG.settleMs;
  if (warm) await warmUp(page);
  else toTop();
  await sleep(settleMs);

  let prev = path.join(TMP, `${name}_0.png`);
  await shotLoaded(prev);
  const frames = [{ file: prev, shift: 0 }];
  let clicks = 1, calibrated = false;

  for (let i = 1; i <= (page.maxSteps || CFG.maxSteps); i++) {
    ps('scrolldown', { Amount: clicks });
    scrolled += clicks;
    await sleep(settleMs);
    const cur = path.join(TMP, `${name}_${i}.png`);
    const P = await grey(prev);
    let C = await shotLoaded(cur);

    if (meanDiff(P, C) < 1.5) {
      await sleep(1500);
      C = await shotLoaded(cur);
      if (meanDiff(P, C) < 1.5) { fs.unlinkSync(cur); break; }
    }
    const { shift } = findShift(P, C);
    if (calibrated && shift < 12) { fs.existsSync(cur) && fs.unlinkSync(cur); break; }
    if (!calibrated) {
      calibrated = true;
      if (shift >= 5) clicks = Math.max(1, Math.floor((0.6 * P.h) / (shift / clicks)));
      else clicks = CFG.scrollClicks;
    }
    frames.push({ file: cur, shift });
    prev = cur;
    console.log(`    step ${i} ok (shift ${shift}px)`);
  }

  // stitch: first frame whole, then only the new part of each next frame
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

// ---------- navigation helpers ----------
async function peek(tag) {
  const f = path.join(TMP, `top_${tag}.png`);
  await shot(f);
  const g = await grey(f);
  fs.unlinkSync(f);
  return g;
}

async function grabScreen(tag) {
  toTop();
  await sleep(CFG.settleMs);
  return peek(tag);
}

async function grabTop(tag) {
  return heroRegion(await grabScreen(tag));
}

function belowBanner(g) {
  const start = Math.round(g.w * 0.57);
  if (g.h - start < 40) return null;
  return { data: g.data.subarray(start * g.w), w: g.w, h: g.h - start };
}

function samePage(ref, now) {
  const A = belowBanner(ref), B = belowBanner(now);
  if (!A || !B) {
    const d = meanDiff(ref, now);
    console.log(`    page check (whole screen): ${d.toFixed(2)}`);
    return d < CFG.sameThreshold;
  }
  const d = meanDiff(A, B);
  console.log(`    page check: ${d.toFixed(2)} (limit ${CFG.pageThreshold})`);
  return d < CFG.pageThreshold;
}

function isBlank(g) {
  const count = new Array(256).fill(0);
  let n = 0;
  for (let i = 0; i < g.data.length; i += 7) { count[g.data[i]]++; n++; }
  return Math.max(...count) / n > 0.97;
}

async function waitForContent() {
  const f = path.join(TMP, 'wait.png');
  for (let t = 1; t <= 20; t++) {
    await shot(f);
    const blank = isBlank(await grey(f));
    fs.unlinkSync(f);
    if (!blank) { await sleep(400); return true; }
    console.log(`    waiting for the page to load (${t})`);
    await sleep(700);
  }
  return false;
}

function clickAt(pos, method = 'click') {
  const r = getRect();
  ps(method, { X: r.L + pos.x, Y: r.T + pos.y });
}

async function openPage(cfgPage) {
  clickAt(cfgPage.sidebar);
  await sleep(CFG.pageLoadMs);
}

function pressBack() {
  if (IS_MAC) spawnSync('osascript', ['-e', 'tell application "System Events" to keystroke "[" using command down']);
}

function hasDialog() {
  try { return ps('hasdialog') === 'yes'; } catch { return false; }
}

// close an unexpected pop-up with Cancel (never Confirm)
async function closeDialog() {
  if (!hasDialog()) return false;
  ps('dismiss');
  await sleep(800);
  if (hasDialog()) { ps('dismiss'); await sleep(800); }
  return true;
}

// open a pop-up, save its screenshot, then press Cancel
async function capturePopup(c, pos, outFile) {
  const before = await grabScreen('popup_before');
  clickAt(pos, 'hoverclick');
  await sleep(CFG.popupMs);

  const file = path.join(TMP, 'popup.png');
  await shot(file);
  let g = await grey(file);
  for (let t = 0; t < 5; t++) {
    await sleep(500);
    await shot(file);
    const g2 = await grey(file);
    const still = meanDiff(g, g2) < 1;
    g = g2;
    if (still) break;
  }

  const opened = meanDiff(before, g) >= CFG.popupThreshold;
  if (opened) {
    await sharp(file).jpeg({ quality: CFG.jpgQuality, chromaSubsampling: '4:4:4' }).toFile(outFile);
    console.log(`    SAVED: ${path.relative(__dirname, outFile)}`);
  }
  clickAt(c.cancel);
  await sleep(1000);
  if (opened && meanDiff(g, await peek('popup_after')) < CFG.popupThreshold) {
    throw new Error('Pop-up did not close. Press Cancel by hand, then run setup again.');
  }
  fs.unlinkSync(file);
  return opened;
}

async function backToPage(c, ref) {
  await closeDialog();
  for (let t = 0; t < 3; t++) {
    await openPage(c);
    if (samePage(ref, await grabScreen('back'))) return true;
    pressBack();
    await sleep(CFG.pageLoadMs);
  }
  return false;
}

async function nextSlide(c, ref, before, tag) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    toTop();
    await sleep(250);
    clickAt(c.next, 'hoverclick');
    await sleep(CFG.slideMs);
    const screen = await peek(`${tag}_${attempt}`);
    if (!samePage(ref, screen)) {
      await shot(path.join(TMP, 'other_page.png'));
      console.log('    The screen changed below the banner. See tmp/other_page.png');
      if (!(await backToPage(c, ref))) return null;
      continue;
    }
    const t = heroRegion(screen);
    const d = meanDiff(before, t);
    console.log(`    Next click ${attempt}: change = ${d.toFixed(2)}`);
    if (d >= CFG.slideThreshold) return t;
  }
  return null;
}

async function goToSlide(c, ref, target, tag, total) {
  let current = await grabTop(tag);
  for (let j = 0; j <= total && current; j++) {
    if (meanDiff(target, current) < CFG.matchThreshold) return current;
    if (!c.next) break;
    current = await nextSlide(c, ref, current, `${tag}_${j}`);
  }
  return null;
}

// go back to the sidebar page and show slide number k
async function showSlide(c, ref, tops, k, total) {
  if (!(await backToPage(c, ref))) { console.log('    Could not return to the main page.'); return null; }
  if (k !== 1) return goToSlide(c, ref, tops[k - 1], `db${k}`, total);
  const before = await grabTop(`db${k}`);
  if (total > 1 && meanDiff(tops[0], before) >= CFG.matchThreshold) {
    const last = await goToSlide(c, ref, tops[total - 1], `db${k}`, total);
    return last && nextSlide(c, ref, last, `db${k}_first`);
  }
  return before;
}

// ---------- setup: record all mouse positions once ----------
async function setup() {
  ps('refresh');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const cfg = {};
  const ask = async (msg) => (await rl.question(msg)).trim().toLowerCase();
  const record = () => {
    const [cx, cy] = ps('cursor').split(',').map(Number);
    const r = getRect();
    return { x: cx - r.L, y: cy - r.T };
  };

  const switchKeys = IS_MAC ? 'Cmd+Tab' : 'Alt+Tab';
  console.log(`For each position: move the mouse there (do NOT click unless told), press ${switchKeys} to Terminal, press Enter.\n`);
  for (const p of PAGES) {
    console.log(`\n===== ${p.label} =====`);
    const c = {};
    await ask(`1) Put the mouse on "${p.label}" in the SIDEBAR, then Enter: `);
    c.sidebar = record();
    console.log('   saved', c.sidebar);

    ps('refresh');
    clickAt(c.sidebar);
    await sleep(CFG.pageLoadMs + 1000);
    toTop();
    await sleep(1000);

    let a = await ask('2) Put the mouse on the RIGHT arrow of the top banner, then Enter (type n if none): ');
    if (a !== 'n') { c.next = record(); console.log('   saved', c.next); }

    a = await ask('3) Put the mouse in the MIDDLE of the banner artwork (far from the Free Trial button), then Enter (type n if none): ');
    if (a !== 'n') { c.hero = record(); console.log('   saved', c.hero); }

    if (p.trialFirst) {
      a = await ask('4) Show the FIRST slide. Put the mouse on the Free Trial button, then Enter (type n if none): ');
      if (a !== 'n') { c.trial = record(); console.log('   saved', c.trial); }
    }
    if (p.trialFirst || p.allPopup) {
      const how = p.allPopup ? 'the middle of the banner' : 'the Free Trial button';
      a = await ask(`5) Click ${how} yourself to open the pop-up. Put the mouse on CANCEL (do NOT click Confirm), then Enter (type n if none): `);
      if (a !== 'n') { c.cancel = record(); console.log('   saved', c.cancel); clickAt(c.cancel); }
    }

    cfg[p.key] = c;
  }
  rl.close();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  console.log('\nSaved config.json. Now run: node index.js auto es');
}

// ---------- one sidebar page: showcase + detail pages ----------
async function doPage(region, date, page, c, detailOnly) {
  const nameOf = (n, d, slug = page.slug) => `${region}_appletvapp_desktop_${slug}_${date}_${n}${d ? '_d' : ''}.jpg`;
  const sDir = path.join(ROOT, region, page.folder, 'Showcase');
  const dDir = path.join(ROOT, region, page.folder, 'Detail Pages');
  fs.mkdirSync(sDir, { recursive: true });
  fs.mkdirSync(dDir, { recursive: true });
  console.log(`\n########## ${page.label} (${page.slug}) ##########`);

  await closeDialog();
  await openPage(c);
  const tops = [];
  const ref = await grabScreen('start');
  let top = heroRegion(ref);
  let total = 0;

  // Phase A: showcase slides (the page is pre-loaded only once, before slide 1)
  for (let n = 1; n <= CFG.maxSlides; n++) {
    tops.push(top);
    total = n;
    console.log(`\n  Showcase ${n}`);
    if (!detailOnly) await capturePage(`${page.key}${n}`, path.join(sDir, nameOf(n, false)), page, n === 1);

    if (!c.next) { console.log('  No right arrow saved in config.json.'); break; }

    const t = await nextSlide(c, ref, top, `n${n}`);
    if (!t) { console.log('  No new slide. Showcase done.'); break; }
    top = t;

    const idx = tops.findIndex(old => meanDiff(old, top) < CFG.matchThreshold);
    if (idx !== -1) {
      if (idx === 1 && n > 2) {
        total = n - 1;
        tops.pop();
        if (!detailOnly) fs.rmSync(path.join(sDir, nameOf(n, false)), { force: true });
      }
      console.log(`  Carousel looped back to slide #${idx + 1}. Showcase done.`);
      break;
    }
  }
  console.log(`  ${total} showcase slide(s) found for ${page.label}.`);

  // Phase B: detail pages
  for (let k = 1; k <= total; k++) {
    console.log(`\n  Detail ${k}`);
    if (page.skipFirst && k === 1) {
      console.log('    Skipped here. It is copied from Apple TV detail 1.');
      continue;
    }
    const outFile = path.join(dDir, nameOf(k, true));
    const trial = page.trialFirst && k === 1;

    // pop-up details (Store: all, Apple TV and MLS: first one)
    if (page.allPopup || trial) {
      const pos = trial ? c.trial : c.hero;
      if (!pos || !c.cancel) { console.log('    Pop-up positions missing. Run setup again.'); continue; }
      if (!(await showSlide(c, ref, tops, k, total))) { console.log(`    Could not find slide ${k}.`); continue; }
      if (!(await capturePopup(c, pos, outFile))) { console.log('    Pop-up did not open.'); continue; }
      if (page.key === 'appletv') {
        const home = PAGES[0];
        const homeDir = path.join(ROOT, region, home.folder, 'Detail Pages');
        fs.mkdirSync(homeDir, { recursive: true });
        fs.copyFileSync(outFile, path.join(homeDir, nameOf(1, true, home.slug)));
        console.log('    Also saved as Home detail 1.');
      }
      continue;
    }

    // normal detail pages
    if (!c.hero) { console.log('    No banner spot recorded.'); continue; }
    let loaded = false, promo = false;
    for (let attempt = 1; attempt <= 2 && !loaded; attempt++) {
      if (!(await showSlide(c, ref, tops, k, total))) { console.log(`    Could not find slide ${k}.`); break; }

      clickAt(c.hero, 'hoverclick');
      await sleep(CFG.pageLoadMs);

      if (await closeDialog()) {
        console.log('    Unexpected pop-up (Cancel pressed). Slide skipped.');
        promo = true;
        break;
      }
      if (!(await waitForContent())) {
        await shot(path.join(TMP, 'detail_failed.png'));
        console.log(`    Page did not load (try ${attempt}). See tmp/detail_failed.png`);
        continue;
      }
      if (samePage(ref, await grabScreen(`da${k}`))) {
        console.log('    Detail page did not open.');
        continue;
      }
      loaded = true;
    }
    if (promo) continue;
    if (!loaded) { console.log(`    Skipping detail ${k}.`); continue; }
    await capturePage(`${page.key}d${k}`, outFile, page);
  }
}

// ---------- commands ----------
async function auto() {
  const region = (process.argv[3] || '').toLowerCase();
  const only = (process.argv[4] || '').toLowerCase();
  if (!region) { console.log('Usage: node index.js auto <region> [home|appletv|mls|store]\nExample: node index.js auto es'); return; }
  if (!fs.existsSync(CONFIG_FILE)) { console.log('config.json not found. First run: node index.js setup'); return; }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const date = today();
  const detailOnly = (process.argv[5] || '').toLowerCase() === 'detail';

  ps('refresh');
  for (const p of PAGES) {
    if (only && p.key !== only) continue;
    if (!cfg[p.key]) { console.log(`No config for ${p.key}, skipping.`); continue; }
    await doPage(region, date, p, cfg[p.key], detailOnly);
  }
  console.log('\nAll done.');
}

async function calib() {
  ps('refresh');
  await shot(path.join(TMP, 'calib_raw.png'), false);
  await shot(path.join(TMP, 'calib_crop.png'), true);
  console.log('Check tmp/calib_raw.png and tmp/calib_crop.png');
}

async function maximize() {
  const r = ps('maximize');
  console.log('Window is now (x,y,width,height):', r);
  console.log('Now run: node index.js calib, then node index.js setup');
}

const cmd = process.argv[2];
try {
  if (cmd === 'calib') await calib();
  else if (cmd === 'setup') await setup();
  else if (cmd === 'auto') await auto();
  else if (cmd === 'maximize') await maximize();
  else console.log('Use: node index.js maximize | calib | setup | auto <region> [home|appletv|mls|store]');
} catch (e) {
  console.error('FAILED:', e.message);
}