// Automatic full-page screenshots of the Apple TV desktop app.
// For each sidebar page: all showcase slides first, then their detail pages.
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';  // used for the Back shortcut on Mac
import sharp from 'sharp';                      // image crop / resize / stitch
import readline from 'readline/promises';       // questions in the terminal (setup)
import { fileURLToPath } from 'url';
import { ps } from './platform.js';             // mouse, keyboard and capture for Mac / Windows

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(__dirname, 'tmp');                // temporary screenshots
const ROOT = path.join(__dirname, 'AppleTvApp');        // final JPG files
const CONFIG_FILE = path.join(__dirname, 'config.json'); // saved mouse positions
for (const d of [TMP, ROOT]) fs.mkdirSync(d, { recursive: true });

// ===================== CONFIG =====================
const IS_MAC = process.platform === 'darwin';
const CFG = {
  // pixels cut from each side of the window (sidebar, title bar, borders)
  crop: IS_MAC
    ? { left: 280, top: 36, right: 18, bottom: 30 }
    : { left: 280, top: 34, right: 12, bottom: 30 },
  scrollClicks: 3,     // fallback scroll amount
  slideThreshold: 3,   // banner change needed to count as a new slide
  settleMs: 2000,       // wait after scrolling
  maxSteps: 60,        // safety limit of scroll steps
  pageLoadMs: 2000,    // wait after a click for the new page to load
  maxSlides: 30,       // safety limit of banner slides per page
  sameThreshold: 8,    // change needed to say the detail page opened
  pageThreshold: 6,    // bigger change below the banner = we are on another page
  matchThreshold: 15,  // smaller change = this is the slide we want
  slideMs: 1200,       // wait for the banner to move after ">"
  heroFrac: 0.45,      // top part of the screen that holds the banner
  jpgQuality: 95,
  maxJpgHeight: 65000, // JPG cannot be taller than about 65535 px
};

// sidebar pages, captured in this order
const PAGES = [
  { key: 'home', slug: 'watch_now', label: 'Home', folder: 'Home' },
  { key: 'appletv', slug: 'appletvplus', label: 'Apple TV', folder: 'AppleTV' },
  { key: 'mls', slug: 'mlsseasonpass', label: 'MLS', folder: 'MLS' },
  { key: 'store', slug: 'store', label: 'Store', folder: 'Store' },
];
// ==================================================

// pause for the given milliseconds
const sleep = ms => new Promise(r => setTimeout(r, ms));

// today's date as yyyy-mm-dd, used in file names
function today() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// position and size of the Apple TV window
function getRect() {
  const [L, T, W, H] = ps('rect').split(',').map(Number);
  return { L, T, W, H };
}

// how many "down" presses the last capture used
let scrolled = 0;

// press "up" enough times to really reach the top of a long page
function toTop() {
  ps('scrollup', { Amount: Math.max(80, scrolled + 40) });
  scrolled = 0;
}

// ---------- screenshot and image helpers ----------

// capture the window, resize Retina images to normal size, crop, delete temp files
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

// load an image as greyscale numbers for fast comparison
async function grey(file) {
  const { data, info } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

// keep only the banner part of a screen
function heroRegion(g) {
  const rows = Math.floor(g.h * CFG.heroFrac);
  return { data: g.data.subarray(0, rows * g.w), w: g.w, h: rows };
}

// average pixel difference of two images (0 = same)
function meanDiff(A, B) {
  if (A.w !== B.w || A.h !== B.h) return 999;
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 7) { sum += Math.abs(A.data[i] - B.data[i]); n++; }
  return sum / n;
}

// find how many pixels the page scrolled between two frames (best overlap)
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

// ---------- full-page capture ----------

// scroll through the current page, stitch the frames, save as JPG
async function capturePage(name, outFile) {
  toTop();
  await sleep(CFG.settleMs);

  let prev = path.join(TMP, `${name}_0.png`);
  await shot(prev);
  const frames = [{ file: prev, shift: 0 }];
  let clicks = 1, calibrated = false;

  for (let i = 1; i <= CFG.maxSteps; i++) {
    ps('scrolldown', { Amount: clicks });
    scrolled += clicks;
    await sleep(CFG.settleMs);
    const cur = path.join(TMP, `${name}_${i}.png`);
    await shot(cur);
    const P = await grey(prev);
    let C = await grey(cur);

    // looks unchanged: wait and look again, the page may still be loading
    if (meanDiff(P, C) < 1.5) {
      await sleep(2000);
      await shot(cur);
      C = await grey(cur);
      if (meanDiff(P, C) < 1.5) {        // still the same: real bottom
        fs.unlinkSync(cur);
        break;
      }
    }
    const { shift } = findShift(P, C);
    if (calibrated && shift < 20) {
      fs.existsSync(cur) && fs.unlinkSync(cur);
      break;
    }
    // first step: choose a scroll amount of about 60% of the screen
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

  // stitch: take the first frame, then only the new part of each next frame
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

// screenshot of what is visible now (no scrolling)
async function peek(tag) {
  const f = path.join(TMP, `top_${tag}.png`);
  await shot(f);
  const g = await grey(f);
  fs.unlinkSync(f);
  return g;
}

// scroll to the top and return the whole first screen
async function grabScreen(tag) {
  toTop();
  await sleep(CFG.settleMs);
  return peek(tag);
}

// scroll to the top and return only the banner
async function grabTop(tag) {
  return heroRegion(await grabScreen(tag));
}

// the rows under the banner: they stay the same when only the slide changes
function belowBanner(g) {
  const start = Math.round(g.w * 0.57);
  if (g.h - start < 40) return null;   // window too short to check
  return { data: g.data.subarray(start * g.w), w: g.w, h: g.h - start };
}

// are both screens the same sidebar page?
function samePage(ref, now) {
  const A = belowBanner(ref), B = belowBanner(now);
  if (!A || !B) {
    console.log('    Warning: make the window taller, cannot check the page.');
    return true;
  }
  const d = meanDiff(A, B);
  console.log(`    page check: ${d.toFixed(2)} (limit ${CFG.pageThreshold})`);
  return d < CFG.pageThreshold;
}

// true when the screen is almost one plain colour (loading or "Content Unavailable")
function isBlank(g) {
  const count = new Array(256).fill(0);
  let n = 0;
  for (let i = 0; i < g.data.length; i += 7) { count[g.data[i]]++; n++; }
  return Math.max(...count) / n > 0.97;
}

// wait until the page shows content; false if it stays blank (about 10 s)
async function waitForContent() {
  const f = path.join(TMP, 'wait.png');
  for (let t = 1; t <= 20; t++) {
    await shot(f);
    const blank = isBlank(await grey(f));
    fs.unlinkSync(f);
    if (!blank) {
      await sleep(1000);               // let the images finish loading
      return true;
    }
    console.log(`    waiting for the page to load (${t})`);
    await sleep(1000);
  }
  return false;
}

// click a saved position (stored relative to the window)
function clickAt(pos, method = 'click') {
  const r = getRect();
  ps(method, { X: r.L + pos.x, Y: r.T + pos.y });
}

// open a page from the sidebar
async function openPage(cfgPage) {
  clickAt(cfgPage.sidebar);
  await sleep(CFG.pageLoadMs);
}

// Back in the TV app (Cmd+[), Mac only
function pressBack() {
  if (IS_MAC) spawnSync('osascript', ['-e', 'tell application "System Events" to keystroke "[" using command down']);
}

// return to the main sidebar page; false if it could not get there
async function backToPage(c, ref) {
  for (let t = 0; t < 3; t++) {
    await openPage(c);
    if (samePage(ref, await grabScreen('back'))) return true;
    pressBack();
    await sleep(CFG.pageLoadMs);
  }
  return false;
}

// click the arrow; return the new banner, or null if there is no new slide
async function nextSlide(c, ref, before, tag) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    toTop();
    await sleep(300);
    clickAt(c.next, 'hoverclick')   // your saved arrow position;
    await sleep(CFG.slideMs);
    const screen = await peek(`${tag}_${attempt}`);
    if (!samePage(ref, screen)) {
      await shot(path.join(TMP, 'other_page.png'));  // kept so you can look at it
      console.log('    The screen changed below the banner. See tmp/other_page.png');
      if (!(await backToPage(c, ref))) return null;
      continue;                        // try the arrow again
    }
    const t = heroRegion(screen);
    const d = meanDiff(before, t);
    console.log(`    Next click ${attempt}: change = ${d.toFixed(2)}`);
    if (d >= CFG.slideThreshold) return t;
  }
  return null;
}

// click ">" until the banner looks like the wanted slide (it may start anywhere)
async function goToSlide(c, ref, target, tag, total) {
  let current = await grabTop(tag);
  for (let j = 0; j <= total && current; j++) {
    if (meanDiff(target, current) < CFG.matchThreshold) return current;
    if (!c.next) break;
    current = await nextSlide(c, ref, current, `${tag}_${j}`);
  }
  return null;
}

// ---------- setup: record all mouse positions once ----------
async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const cfg = {};
  const ask = async (msg) => {
    const a = await rl.question(msg);
    return a.trim().toLowerCase();
  };
  // current mouse position, relative to the Apple TV window
  const record = () => {
    const [cx, cy] = ps('cursor').split(',').map(Number);
    const r = getRect();
    return { x: cx - r.L, y: cy - r.T };
  };

  const switchKeys = IS_MAC ? 'Cmd+Tab' : 'Alt+Tab';
  console.log(`For each position: move the mouse there (do NOT click), press ${switchKeys} to Terminal, press Enter.\n`);
  for (const p of PAGES) {
    console.log(`\n===== ${p.label} =====`);
    const c = {};
    await ask(`1) Put the mouse on "${p.label}" in the SIDEBAR, then Enter: `);
    c.sidebar = record();
    console.log('   saved', c.sidebar);

    clickAt(c.sidebar);
    await sleep(CFG.pageLoadMs);
    toTop();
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
async function doPage(region, date, page, c, detailOnly) {
  const nameOf = (n, d) => `${region}_appletvapp_desktop_${page.slug}_${date}_${n}${d ? '_d' : ''}.jpg`;
  const sDir = path.join(ROOT, page.folder, 'Showcase');
  const dDir = path.join(ROOT, page.folder, 'Detail Pages');
  fs.mkdirSync(sDir, { recursive: true });
  fs.mkdirSync(dDir, { recursive: true });
  console.log(`\n########## ${page.label} (${page.slug}) ##########`);

  await openPage(c);
  const tops = [];                       // banner of every captured slide
  const ref = await grabScreen('start');  // how the main page looks
  let top = heroRegion(ref);
  let total = 0;

  // Phase A: capture every showcase slide
  for (let n = 1; n <= CFG.maxSlides; n++) {
    tops.push(top);
    total = n;
    console.log(`\n  Showcase ${n}`);
    // detail-only mode still clicks through the slides to count them
    if (!detailOnly) await capturePage(`${page.key}${n}`, path.join(sDir, nameOf(n, false)));

    if (!c.next) { console.log('  No right arrow saved in config.json.'); break; }

    const t = await nextSlide(c, ref, top, `n${n}`);
    if (!t) { console.log('  No new slide. Showcase done.'); break; }
    top = t;

    // same banner as an earlier one: the carousel is back at the start
    const idx = tops.findIndex(old => meanDiff(old, top) < CFG.matchThreshold);
    if (idx !== -1) {
      // back at slide 2 means the last capture was slide 1 again (its artwork moved)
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

  // Phase B: capture the detail page of every slide
  if (!c.hero) { console.log('  No banner spot recorded, skipping detail pages.'); return; }

  for (let k = 1; k <= total; k++) {
    console.log(`\n  Detail ${k}`);
    let loaded = false;
    for (let attempt = 1; attempt <= 2 && !loaded; attempt++) {
      if (!(await backToPage(c, ref))) {
        console.log('    Could not return to the main page.');
        break;
      }

      // the showcase step ends on slide 1, so normally no click is needed for
      // slide 1, and only one ">" click for each next slide
      let before;
      if (k === 1) {
        before = await grabTop(`db${k}`);
        if (total > 1 && meanDiff(tops[0], before) >= CFG.matchThreshold) {
          const last = await goToSlide(c, ref, tops[total - 1], `db${k}`, total);
          before = last && await nextSlide(c, ref, last, `db${k}_first`);
        }
      } else {
        before = await goToSlide(c, ref, tops[k - 1], `db${k}`, total);
      }
      if (!before) { console.log(`    Could not find slide ${k}.`); break; }

      clickAt(c.hero, 'hoverclick');       // open the detail page
      await sleep(CFG.pageLoadMs);
      if (!(await waitForContent())) {
        await shot(path.join(TMP, 'detail_failed.png'));
        console.log(`    Page did not load (try ${attempt}). See tmp/detail_failed.png`);
        continue;
      }
      // opened only if the rows below the banner changed
      // (the banner alone can move to the next slide by itself)
      if (samePage(ref, await grabScreen(`da${k}`))) {
        console.log('    Detail page did not open.');
        continue;
      }
      loaded = true;
    }
    if (!loaded) { console.log(`    Skipping detail ${k}.`); continue; }
    await capturePage(`${page.key}d${k}`, path.join(dDir, nameOf(k, true)));
  }
}

// ---------- commands ----------

// node index.js auto <region> [page] [detail]
async function auto() {
  const region = (process.argv[3] || '').toLowerCase();
  const only = (process.argv[4] || '').toLowerCase();
  if (!region) { console.log('Usage: node index.js auto <region> [home|appletv|mls|store]\nExample: node index.js auto es'); return; }
  if (!fs.existsSync(CONFIG_FILE)) { console.log('config.json not found. First run: node index.js setup'); return; }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const date = today();
  const detailOnly = (process.argv[5] || '').toLowerCase() === 'detail';

  for (const p of PAGES) {
    if (only && p.key !== only) continue;
    if (!cfg[p.key]) { console.log(`No config for ${p.key}, skipping.`); continue; }
    await doPage(region, date, p, cfg[p.key], detailOnly);
  }
  console.log('\nAll done.');
}

// node index.js calib : test screenshots to check the crop values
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