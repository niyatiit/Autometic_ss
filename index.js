// Automatic full-page screenshots of the Apple TV desktop app.
// For each sidebar page: all showcase slides first (warm-loaded once), then detail pages.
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

// ===================== CONFIG =====================
const IS_MAC = process.platform === 'darwin';
const CFG = {
  crop: IS_MAC
    ? { left: 280, top: 36, right: 18, bottom: 0 }
    : { left: 280, top: 34, right: 12, bottom: 30 },
  scrollStepFrac: 0.50,      // keep ~50% overlap between stitched frames
  warmScrollAmount: 18,      // faster big jumps during single warm-up pass
  warmStepMs: 450,           // wait after each warm-up jump
  warmWaitMs: 3000,          // wait 3s at bottom after warm-up pass (slow network)
  warmMaxSteps: 300,         // safety limit for warm-up scroll
  settleMs: 750,             // wait after each capture scroll step
  loadRetryMs: 1000,         // wait between retries when images are still loading
  maxLoadRetries: 10,        // max retries per frame when blank/placeholder detected
  blankRunLimit: 0.35,       // flat vertical run share treated as unloaded
  placeholderLimit: 0.25,    // flat mid-tone cell share treated as unloaded cards
  bottomWaitMs: 3000,        // wait 3s when scroll hits possible bottom (slow network)
  bottomRetries: 3,          // extra lazy-load checks before declaring true bottom
  maxSteps: 240,             // safety limit for capture scroll steps
  slideThreshold: 3,         // min hero diff to confirm slide changed
  sidebarClickGapMs: 450,    // pause between initial select click and double-click reset
  pageLoadMs: 2000,          // wait after clicking sidebar / opening detail page
  popupMs: 1200,             // wait after clicking popup trigger
  popupThreshold: 4,         // min diff to confirm popup opened / closed
  maxSlides: 30,             // safety cap on carousel slides
  sameThreshold: 8,          // fallback whole-screen same-page threshold
  pageThreshold: 7,          // below-banner same-page threshold
  matchThreshold: 15,        // hero match threshold for identifying a slide
  slideMs: 850,              // wait after clicking carousel right arrow
  heroFrac: 0.45,            // top fraction of viewport used for hero matching
  trimPx: 6,                 // trim pixels at bottom edge between stitched frames
  jpgQuality: 95,
  maxJpgHeight: 65000,       // JPEG format max dimension is 65500px
  framePngLevel: 1,          // fast lossless temp PNG compression (0-9)
};

// copyFromAppleTvShowcase1: Home detail 1 is a copy of Apple TV Showcase 1
// firstPopup: detail 1 = click middle of banner (c.hero), screenshot pop-up, Cancel; details 2..N = normal full-page scroll
// trialFirst: detail 1 = click Free Trial button (c.trial), screenshot pop-up, Cancel; details 2..N = normal full-page scroll
// allPopup:   every detail = click middle of banner, screenshot pop-up, Cancel
export const PAGES = [
  {
    key: 'home', slug: 'watch_now', label: 'Home', folder: 'Home',
    skipFirst: true, warmWaitMs: 3000, bottomWaitMs: 3000, bottomRetries: 3,
    maxSteps: 260, warmMaxSteps: 320,
  },
  {
    key: 'appletv', slug: 'appletvplus', label: 'Apple TV', folder: 'AppleTV',
    trialFirst: true, copyShowcase1ToHome: true,
    warmWaitMs: 3000, bottomWaitMs: 3000, bottomRetries: 3,
  },
  {
    key: 'mls', slug: 'mlsseasonpass', label: 'MLS', folder: 'MLS',
    trialFirst: true,
    settleMs: 850,
    warmScrollAmount: 22,
    warmStepMs: 500,
    warmWaitMs: 3500,
    warmMaxSteps: 500,
    maxSteps: 500,
    bottomWaitMs: 3000,        // pause 3s when MLS seems to reach the end, then scroll again
    bottomRetries: 6,          // keep pausing 3s + scrolling up to 6 times until true bottom
    bottomPokeFactor: 0.75,    // slightly firmer scroll poke to trigger next lazy-loaded section
    maxInPlaceResets: 4,       // reset stall counter when lazy rows load in place
    topMaxTries: 15,           // extra scroll-up checks for very long MLS pages
  },
  {
    key: 'store', slug: 'store', label: 'Store', folder: 'Store',
    firstPopup: true,
    settleMs: 900,
    warmScrollAmount: 22,
    warmStepMs: 500,
    warmWaitMs: 3500,
    warmMaxSteps: 500,
    maxSteps: 500,
    bottomWaitMs: 3000,        // pause 3s when Store seems to reach the end, then scroll again
    bottomRetries: 6,          // keep pausing 3s + scrolling up to 6 times until true bottom
    bottomPokeFactor: 0.75,    // slightly firmer scroll poke to trigger next lazy-loaded section
    maxInPlaceResets: 4,       // reset stall counter when lazy rows load in place
    topMaxTries: 15,           // extra scroll-up checks for very long Store pages
  },
];
// ==================================================

const sleep = ms => new Promise(r => setTimeout(r, ms));
let tmpSeq = 0;
function tmpFile(tag, ext = 'png') {
  return path.join(TMP, `${tag}_${++tmpSeq}.${ext}`);
}
function safeUnlink(f) {
  try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
}

function today() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function getRect() {
  const [L, T, W, H] = ps('rect').split(',').map(Number);
  return { L, T, W, H };
}

// ---------- scroll state ----------
let scrolled = 0;
let knownTop = false;
let cachedPxPerClick = 0;
let cachedViewportH = 0;

function scrollDown(amount) {
  const n = Math.max(1, Math.round(amount));
  ps('scrolldown', { Amount: n });
  scrolled += n;
  knownTop = false;
}

function scrollUpRaw(amount) {
  const n = Math.max(1, Math.round(amount));
  ps('scrollup', { Amount: n });
  scrolled = Math.max(0, scrolled - n);
}

function toTop(force = false) {
  if (knownTop && !force) return;
  const amount = scrolled > 0
    ? Math.max(40, Math.ceil(scrolled * 1.35) + 30)
    : 80;
  ps('scrollup', { Amount: amount });
  scrolled = 0;
  knownTop = true;
}

// Scrolls back to top and verifies visually that scrolling stopped (handles very long / expanded pages)
async function toTopVerified(force = false, maxTries = 8) {
  if (knownTop && !force) return;
  toTop(true);
  await sleep(300);
  let prev = await peek('vtop0');
  for (let t = 1; t <= maxTries; t++) {
    scrollUpRaw(40);
    await sleep(220);
    const cur = await peek(`vtop${t}`);
    if (meanDiff(prev, cur) < 1.2) {
      scrolled = 0;
      knownTop = true;
      return;
    }
    prev = cur;
  }
  scrolled = 0;
  knownTop = true;
}

// ---------- fast in-memory image helpers ----------
async function toGrey(bufOrSharp) {
  const inst = Buffer.isBuffer(bufOrSharp) ? sharp(bufOrSharp) : bufOrSharp.clone();
  const { data, info } = await inst.greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

async function cropAndNormalize(rawBuf, pw, cropIt = true) {
  const rawMeta = await sharp(rawBuf).metadata();
  const scale = rawMeta.width / pw;
  let pipeline = sharp(rawBuf);
  let w, h;
  if (cropIt) {
    const c = CFG.crop;
    const sx = Math.max(0, Math.round(c.left * scale));
    const sy = Math.max(0, Math.round(c.top * scale));
    const sw = Math.min(rawMeta.width - sx, Math.round((pw - c.left - c.right) * scale));
    const sh = Math.min(rawMeta.height - sy, Math.round(rawMeta.height - sy - Math.round(c.bottom * scale)));
    w = pw - c.left - c.right;
    h = Math.round(sh / scale);
    if (w <= 0 || h <= 0 || sw <= 0 || sh <= 0) {
      throw new Error(`Invalid crop dimensions (${w}x${h}) for window ${pw}x${Math.round(rawMeta.height / scale)}. Run calib.`);
    }
    pipeline = pipeline.extract({ left: sx, top: sy, width: sw, height: sh });
  } else {
    w = pw;
    h = Math.round(rawMeta.height / scale);
  }
  if (rawMeta.width !== pw) {
    pipeline = pipeline.resize({ width: w, height: h, fit: 'fill' });
  }
  return { pipeline, w, h };
}

// Captures the Apple TV window once, normalizes to logical width, crops in RAM,
// optionally saves a fast lossless PNG to `outFile`, and returns { g, w, h }.
async function captureFrame(outFile = null, cropIt = true) {
  const rawPath = tmpFile('raw');
  try {
    const size = ps('capture', { Out: rawPath });
    if (!fs.existsSync(rawPath)) {
      throw new Error('Capture file was not created. Check Screen Recording permissions or the Apple TV window.');
    }
    const pw = parseInt(size.split(',')[0], 10);
    if (!Number.isFinite(pw) || pw <= 0) {
      throw new Error(`Invalid captured window width: ${size}`);
    }

    const rawBuf = fs.readFileSync(rawPath);
    const { pipeline, w, h } = await cropAndNormalize(rawBuf, pw, cropIt);
    const workBuf = await pipeline
      .png({ compressionLevel: CFG.framePngLevel })
      .toBuffer();

    if (outFile) fs.writeFileSync(outFile, workBuf);
    const g = await toGrey(workBuf);
    return { g, w, h };
  } finally {
    safeUnlink(rawPath);
  }
}

// Fast greyscale-only capture (never writes cropped PNG to disk)
async function peek(_tag) {
  const rawPath = tmpFile('peek');
  try {
    const size = ps('capture', { Out: rawPath });
    if (!fs.existsSync(rawPath)) {
      throw new Error('Capture file was not created. Check Screen Recording permissions or the Apple TV window.');
    }
    const pw = parseInt(size.split(',')[0], 10);
    if (!Number.isFinite(pw) || pw <= 0) {
      throw new Error(`Invalid captured window width: ${size}`);
    }
    const rawBuf = fs.readFileSync(rawPath);
    const { pipeline } = await cropAndNormalize(rawBuf, pw, true);
    const { data, info } = await pipeline
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data, w: info.width, h: info.height };
  } finally {
    safeUnlink(rawPath);
  }
}

// Compatibility helper for calib / debug dumps
async function shot(file, cropIt = true) {
  return captureFrame(file, cropIt);
}

export function heroRegion(g) {
  const rows = Math.min(Math.floor(g.h * CFG.heroFrac), Math.floor(g.w * 0.45));
  return { data: g.data.subarray(0, rows * g.w), w: g.w, h: rows };
}

export function meanDiff(A, B) {
  if (!A || !B || A.w !== B.w || A.h !== B.h) return 999;
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 7) {
    sum += Math.abs(A.data[i] - B.data[i]);
    n++;
  }
  return n ? sum / n : 999;
}

// Coarse-to-fine vertical shift detection:
// returns shift `s` where P[y + s, x] ~= C[y, x] (page scrolled DOWN by `s` px).
// If multiple shifts have almost identical flat score (e.g. pure white/black gap),
// prefers the shift closest to `expectedShift` so plain bands never cause false stops.
export function findShift(P, C, expectedShift = 0) {
  const { w, h } = P;
  if (!C || C.w !== w || C.h !== h) return { shift: -1, score: Infinity };

  const minS = 4;
  const maxS = Math.max(minS, h - 80);
  const yStart = 12; // skip slight top-edge chrome artifacts
  const xStart = Math.floor(w * 0.05);
  const xEnd = Math.floor(w * 0.95);

  const scoreAt = (s, yStep, xStep) => {
    let sum = 0, n = 0;
    const yEnd = h - s - 12;
    if (yEnd <= yStart) return Infinity;
    for (let y = yStart; y < yEnd; y += yStep) {
      const pr = (y + s) * w;
      const cr = y * w;
      for (let x = xStart; x < xEnd; x += xStep) {
        sum += Math.abs(P.data[pr + x] - C.data[cr + x]);
        n++;
      }
    }
    return n > 0 ? sum / n : Infinity;
  };

  // Pass 1: exact 1px check for small shifts (4..32px) so final footer nudges aren't missed,
  // then coarse 4px search for normal scroll distances.
  const candidates = [];
  let coarseBest = Infinity;
  for (let s = minS; s <= maxS; s += (s < 32 ? 1 : 4)) {
    const score = scoreAt(s, 8, 12);
    candidates.push({ s, score });
    if (score < coarseBest) coarseBest = score;
  }

  // Keep shifts near coarseBest so flat ties are evaluated against expectedShift
  const nearBest = candidates.filter(c => c.score <= coarseBest + 0.6);
  let pick = nearBest[0] || { s: minS, score: coarseBest };
  if (nearBest.length > 1 && expectedShift > 0) {
    let bestDist = Infinity;
    for (const c of nearBest) {
      const dist = Math.abs(c.s - expectedShift);
      if (dist < bestDist) { bestDist = dist; pick = c; }
    }
  }

  // Pass 2: fine 1px refinement around the chosen coarse shift
  const lo = Math.max(minS, pick.s - 6);
  const hi = Math.min(maxS, pick.s + 6);
  let bestS = pick.s;
  let bestScore = Infinity;
  const fine = [];
  for (let s = lo; s <= hi; s++) {
    const score = scoreAt(s, 2, 4);
    fine.push({ s, score });
    if (score < bestScore) { bestScore = score; bestS = s; }
  }

  if (expectedShift > 0) {
    const fineNear = fine.filter(f => f.score <= bestScore + 0.2);
    if (fineNear.length > 1) {
      let bestDist = Infinity;
      for (const f of fineNear) {
        const dist = Math.abs(f.s - expectedShift);
        if (dist < bestDist) { bestDist = dist; bestS = f.s; bestScore = f.score; }
      }
    }
  }

  return { shift: bestS, score: bestScore };
}

// Longest vertical run of horizontally-uniform rows (empty/blank area not loaded yet)
export function blankRunShare(g) {
  const xStart = Math.floor(g.w * 0.1);
  const xEnd = Math.floor(g.w * 0.9);
  let run = 0, best = 0;
  for (let y = 0; y < g.h; y += 2) {
    let min = 255, max = 0;
    const row = y * g.w;
    for (let x = xStart; x < xEnd; x += 8) {
      const v = g.data[row + x];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (max - min < 5) {
      run += 2;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best / g.h;
}

// Share of grid cells that are flat mid-tone rectangles (unloaded Apple TV skeleton cards)
export function placeholderCellShare(g) {
  const cols = 12, rows = 8;
  const cw = Math.max(1, Math.floor(g.w / cols));
  const ch = Math.max(1, Math.floor(g.h / rows));
  let flatMid = 0, total = 0;

  for (let r = 0; r < rows; r++) {
    const y0 = r * ch + Math.floor(ch * 0.15);
    const y1 = r * ch + Math.floor(ch * 0.85);
    for (let c = 0; c < cols; c++) {
      const x0 = c * cw + Math.floor(cw * 0.15);
      const x1 = c * cw + Math.floor(cw * 0.85);
      let min = 255, max = 0, sum = 0, n = 0;
      for (let y = y0; y < y1; y += 4) {
        const row = y * g.w;
        for (let x = x0; x < x1; x += 6) {
          const v = g.data[row + x];
          if (v < min) min = v;
          if (v > max) max = v;
          sum += v;
          n++;
        }
      }
      if (n === 0) continue;
      const mean = sum / n;
      total++;
      // Flat mid-grey / dark-grey card placeholder (excludes pure white/black page background)
      if ((max - min) < 4 && mean >= 14 && mean <= 245) flatMid++;
    }
  }
  return total ? flatMid / total : 0;
}

// Fast single-shot capture when already loaded; waits and retries only if
// blank areas or unloaded placeholder cards are detected.
async function shotLoaded(file, strict = false) {
  let { g } = await captureFrame(file, true);
  let blank = blankRunShare(g);
  let placeholders = placeholderCellShare(g);
  let needsWait = strict || blank >= CFG.blankRunLimit || placeholders >= CFG.placeholderLimit;

  if (!needsWait) return g;

  let stableCount = 0;
  for (let t = 1; t <= CFG.maxLoadRetries; t++) {
    const reason = blank >= CFG.blankRunLimit ? 'blank area' : (placeholders >= CFG.placeholderLimit ? 'loading cards' : 'settling');
    if (t === 1 || t % 2 === 0) console.log(`    waiting for page (${reason}, ${t})`);
    await sleep(CFG.loadRetryMs);

    const nextFile = file + '.next.png';
    const { g: g2 } = await captureFrame(nextFile, true);
    const diff = meanDiff(g, g2);
    const blank2 = blankRunShare(g2);
    const ph2 = placeholderCellShare(g2);

    safeUnlink(file);
    fs.renameSync(nextFile, file);
    g = g2;
    blank = blank2;
    placeholders = ph2;

    const clean = blank < CFG.blankRunLimit && placeholders < CFG.placeholderLimit;
    if (clean && diff < 1.0) return g;
    if (diff < 0.8) {
      stableCount++;
      // If screen hasn't changed for 3 retries (~3s), stop waiting (e.g. valid solid dark banner/footer)
      if (stableCount >= 3 && blank < 0.85) return g;
    } else {
      stableCount = 0;
    }
  }
  return g;
}

// Safe stitch geometry calculator: guarantees every extract stays within image bounds
export function computeStitchPlan(frames, frameHeight, trimPx = CFG.trimPx) {
  const plan = [];
  let y = 0;
  for (let k = 0; k < frames.length; k++) {
    const isFirst = k === 0;
    const isLast = k === frames.length - 1;
    if (isFirst) {
      const hh = isLast ? frameHeight : Math.max(1, frameHeight - trimPx);
      plan.push({ file: frames[k].file, top: 0, height: hh, destY: y });
      y += hh;
      continue;
    }
    const shift = Math.max(1, Math.round(frames[k].shift));
    const top = Math.max(0, frameHeight - shift - trimPx);
    const maxAllowed = isLast ? (frameHeight - top) : Math.max(0, frameHeight - top - trimPx);
    const hh = isLast ? (frameHeight - top) : Math.min(shift, maxAllowed);
    if (hh <= 0) continue;
    plan.push({ file: frames[k].file, top, height: hh, destY: y });
    y += hh;
  }
  return { plan, totalHeight: y };
}

// ---------- warm-up (runs ONCE per area before Showcase 1) ----------
async function warmUp(page) {
  const topMaxTries = page.topMaxTries || 8;
  await toTopVerified(true, topMaxTries);
  await sleep(400);

  let last = await peek('warm0');
  const maxWarm = page.warmMaxSteps || CFG.warmMaxSteps;
  const warmAmount = page.warmScrollAmount || CFG.warmScrollAmount;
  const warmStepMs = page.warmStepMs || CFG.warmStepMs;
  const bottomRetries = page.bottomRetries || CFG.bottomRetries;
  const bottomWaitMs = page.bottomWaitMs || CFG.bottomWaitMs;

  for (let i = 1; i <= maxWarm; i++) {
    scrollDown(warmAmount);
    await sleep(warmStepMs);
    const g = await peek('warm');
    if (meanDiff(last, g) < 1.2) {
      // Compare retries against stallBase so slow/gradual loads across multiple retries are detected
      const stallBase = last;
      let resumed = false;
      for (let r = 1; r <= bottomRetries; r++) {
        console.log(`    warm-up stalled, waiting ${bottomWaitMs}ms then scrolling again (${r}/${bottomRetries})...`);
        await sleep(bottomWaitMs);
        scrollDown(warmAmount);
        await sleep(warmStepMs + 300);
        const g2 = await peek('warm_retry');
        if (meanDiff(stallBase, g2) >= 1.2) {
          console.log('    warm-up resumed after pause.');
          last = g2;
          resumed = true;
          break;
        }
      }
      if (!resumed) break;
      continue;
    }
    last = g;
  }

  const finalWait = page.warmWaitMs || CFG.warmWaitMs;
  console.log(`    warm-up reached bottom, waiting ${finalWait}ms...`);
  await sleep(finalWait);
  await toTopVerified(true, topMaxTries);
}

// ---------- full-page capture ----------
async function capturePage(name, outFile, page, warm = true) {
  const settleMs = page.settleMs || CFG.settleMs;
  const maxSteps = page.maxSteps || CFG.maxSteps;
  const bottomRetries = page.bottomRetries || CFG.bottomRetries;
  const bottomWaitMs = page.bottomWaitMs || CFG.bottomWaitMs;
  const bottomPokeFactor = page.bottomPokeFactor || 0.6;
  const maxInPlaceResets = page.maxInPlaceResets || 2;

  if (warm) {
    console.log('    pre-loading full page once...');
    await warmUp(page);
  } else {
    toTop();
  }
  await sleep(settleMs);

  const frames = [];
  let firstFrame = null;

  try {
    const prevFile = tmpFile(`${name}_0`);
    let P = await shotLoaded(prevFile, true);
    firstFrame = P;
    frames.push({ file: prevFile, shift: 0 });

    const targetShift = Math.round(P.h * CFG.scrollStepFrac);
    const maxSafeShift = Math.round(P.h * 0.85);
    let clicks = 2;
    let calibrated = false;
    let lastShift = 0;

    // Reuse calibrated scroll rate across pages of the same window height
    if (cachedPxPerClick > 0 && cachedViewportH === P.h) {
      clicks = Math.max(1, Math.floor(targetShift / cachedPxPerClick));
      calibrated = true;
      lastShift = Math.round(clicks * cachedPxPerClick);
    }

    let step = 0;
    let stopReason = 'maxSteps';

    for (let i = 1; i <= maxSteps; i++) {
      scrollDown(clicks);
      await sleep(settleMs);

      const curFile = tmpFile(`${name}_${i}`);
      let C = await shotLoaded(curFile, false);
      let diff = meanDiff(P, C);
      const expected = calibrated ? (lastShift || targetShift) : 0;
      let { shift, score } = findShift(P, C, expected);
      let resumedFromWait = false;

      const isRealShift = (d, s, sc) => {
        if (d < 1.0) return false;
        // Reject bogus non-overlapping matches (e.g. err 80.7 when screen changed without scrolling)
        if (s >= 12) return sc < 25 && sc < d * 0.85;
        return s >= 4 && sc < d * 0.6 && sc < 8;
      };

      // Patience checks when hitting possible bottom or slow network / long lazy-load page
      if (!isRealShift(diff, shift, score)) {
        let resumed = false;
        let inPlaceResets = 0;
        for (let r = 1; r <= bottomRetries; r++) {
          console.log(`    possible bottom / slow load, pausing ${bottomWaitMs}ms then scrolling (${r}/${bottomRetries})...`);
          await sleep(bottomWaitMs);
          // Scroll gently so newly lazy-loaded shelves below the fold are revealed with good overlap
          const poke = Math.max(2, Math.round(clicks * bottomPokeFactor));
          scrollDown(poke);
          await sleep(Math.max(settleMs, 700));
          safeUnlink(curFile);
          C = await shotLoaded(curFile, false);
          diff = meanDiff(P, C);
          ({ shift, score } = findShift(P, C, expected));
          if (isRealShift(diff, shift, score)) {
            console.log(`    step ${i} resumed after pause (shift ${shift}px, err ${score.toFixed(1)})`);
            resumed = true;
            resumedFromWait = true;
            break;
          }
          if (diff >= 1.2 && shift < 4) {
            console.log(`    content loaded in place (diff ${diff.toFixed(1)}, shift ${shift}px); continuing check`);
            P = C;
            if (inPlaceResets < maxInPlaceResets) {
              inPlaceResets++;
              r = 0; // reset retry count so lazy-load expansion gets full patience
            }
          }
        }
        if (!resumed) {
          console.log(`    confirmed bottom after ${bottomRetries} waits (${(bottomRetries * bottomWaitMs / 1000).toFixed(1)}s).`);
          safeUnlink(curFile);
          stopReason = 'bottom';
          break;
        }
      }

      // First-time calibration (shared across remaining pages of same height)
      if (!calibrated) {
        if (shift >= 8) {
          cachedPxPerClick = shift / clicks;
          cachedViewportH = P.h;
          clicks = Math.max(1, Math.floor(targetShift / cachedPxPerClick));
          calibrated = true;
        } else {
          clicks = 3;
          calibrated = true;
        }
      } else if (!resumedFromWait && shift > maxSafeShift && clicks > 1) {
        // Keep overlap healthy if scroll accelerated on a section
        const pxPer = shift / clicks;
        cachedPxPerClick = pxPer;
        clicks = Math.max(1, Math.floor(targetShift / pxPer));
      }

      frames.push({ file: curFile, shift });
      P = C;
      lastShift = shift;
      step = i;
      if (!resumedFromWait) {
        console.log(`    step ${i} ok (shift ${shift}px, err ${score.toFixed(1)})`);
      }
    }

    if (stopReason === 'maxSteps') {
      console.log(`    WARNING: reached maxSteps (${maxSteps}) before detecting bottom.`);
    }

    // Stitch directly to JPEG (no intermediate full-page PNG buffer)
    const meta = await sharp(frames[0].file).metadata();
    const w = meta.width;
    const h = meta.height;
    const { plan, totalHeight } = computeStitchPlan(frames, h, CFG.trimPx);

    const comps = [];
    for (const seg of plan) {
      const buf = await sharp(seg.file)
        .extract({ left: 0, top: seg.top, width: w, height: seg.height })
        .png({ compressionLevel: 0 })
        .toBuffer();
      comps.push({ input: buf, left: 0, top: seg.destY });
      safeUnlink(seg.file);
    }

    let pipeline = sharp({
      create: { width: w, height: totalHeight, channels: 3, background: '#000' },
      limitInputPixels: false,
    }).composite(comps);

    if (totalHeight > CFG.maxJpgHeight) {
      console.log(`    (page is ${totalHeight}px tall, scaling down to ${CFG.maxJpgHeight}px for JPG)`);
      const scaledBuf = await pipeline.png({ compressionLevel: 1 }).toBuffer();
      pipeline = sharp(scaledBuf, { limitInputPixels: false }).resize({ height: CFG.maxJpgHeight });
    }

    await pipeline
      .jpeg({ quality: CFG.jpgQuality, chromaSubsampling: '4:4:4' })
      .toFile(outFile);

    console.log(`    SAVED: ${path.relative(__dirname, outFile)} (${w} x ${totalHeight}, ${step + 1} frames)`);
    return firstFrame;
  } finally {
    for (const f of frames) safeUnlink(f.file);
  }
}

// ---------- navigation helpers ----------
async function grabScreen(tag, verify = false) {
  if (verify) await toTopVerified(false);
  else toTop();
  await sleep(CFG.settleMs);
  return peek(tag);
}

async function grabTop(tag) {
  return heroRegion(await grabScreen(tag, false));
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
  for (let t = 1; t <= 20; t++) {
    const g = await peek('wait');
    if (!isBlank(g)) {
      await sleep(900);
      return true;
    }
    console.log(`    waiting for the page to load (${t})`);
    await sleep(1000);
  }
  return false;
}

function clickAt(pos, method = 'click') {
  const r = getRect();
  ps(method, { X: r.L + pos.x, Y: r.T + pos.y });
}

// Select and DOUBLE-CLICK the sidebar item ("starting point") so every area resets to the start
// for both Showcase and Detail Pages (handles tab switching and native double-click resets).
async function openPage(cfgPage, label = '') {
  const tag = label ? `"${label}" ` : '';
  if (!cfgPage?.sidebar) {
    throw new Error(`Sidebar position missing for ${tag || 'page'}. Run: node index.js setup`);
  }
  // Focus the TV window first so neither click is wasted on window activation
  ps('refresh');
  console.log(`    selecting ${tag}sidebar point...`);
  clickAt(cfgPage.sidebar, 'click');
  await sleep(CFG.sidebarClickGapMs);
  console.log(`    double-clicking ${tag}sidebar point to reset to start...`);
  clickAt(cfgPage.sidebar, 'doubleclick');
  knownTop = false;
  scrolled = 0;
  await sleep(CFG.pageLoadMs);
}

function pressBack() {
  ps('back');
  knownTop = false;
  scrolled = 0;
}

function hasDialog() {
  try { return ps('hasdialog') === 'yes'; } catch { return false; }
}

// close an unexpected native pop-up with Cancel or Escape (never Confirm)
async function closeDialog() {
  if (!hasDialog()) return false;
  ps('dismiss');
  await sleep(700);
  if (hasDialog()) {
    ps('dismiss');
    await sleep(700);
  }
  return true;
}

// open a pop-up, save its screenshot, then press Cancel
async function capturePopup(c, pos, outFile) {
  const before = await grabScreen('popup_before', false);
  clickAt(pos, 'hoverclick');
  await sleep(CFG.popupMs);

  const file = tmpFile('popup');
  try {
    let { g } = await captureFrame(file, true);
    for (let t = 0; t < 5; t++) {
      await sleep(400);
      const nextFile = tmpFile('popup_next');
      const { g: g2 } = await captureFrame(nextFile, true);
      const still = meanDiff(g, g2) < 1;
      safeUnlink(file);
      fs.renameSync(nextFile, file);
      g = g2;
      if (still) break;
    }

    const opened = meanDiff(before, g) >= CFG.popupThreshold;
    if (opened) {
      await sharp(file).jpeg({ quality: CFG.jpgQuality, chromaSubsampling: '4:4:4' }).toFile(outFile);
      console.log(`    SAVED: ${path.relative(__dirname, outFile)}`);
    }
    clickAt(c.cancel);
    await sleep(900);
    if (opened && meanDiff(g, await peek('popup_after')) < CFG.popupThreshold) {
      throw new Error('Pop-up did not close. Press Cancel by hand, then run setup again.');
    }
    return opened;
  } finally {
    safeUnlink(file);
  }
}

async function backToPage(c, ref, label = '') {
  await closeDialog();
  for (let t = 0; t < 3; t++) {
    await openPage(c, label);
    if (samePage(ref, await grabScreen('back', false))) return true;
    pressBack();
    await sleep(CFG.pageLoadMs);
  }
  return false;
}

async function nextSlide(c, ref, before, tag, label = '') {
  for (let attempt = 1; attempt <= 3; attempt++) {
    toTop();
    await sleep(200);
    clickAt(c.next, 'hoverclick');
    await sleep(CFG.slideMs);
    const screen = await peek(`${tag}_${attempt}`);
    if (!samePage(ref, screen)) {
      await shot(path.join(TMP, 'other_page.png'));
      console.log('    The screen changed below the banner. See tmp/other_page.png');
      if (!(await backToPage(c, ref, label))) return null;
      continue;
    }
    const t = heroRegion(screen);
    const d = meanDiff(before, t);
    console.log(`    Next click ${attempt}: change = ${d.toFixed(2)}`);
    if (d >= CFG.slideThreshold) return t;
  }
  return null;
}

export function bestSlideMatch(tops, current) {
  if (!tops || !tops.length || !current) return { idx: -1, diff: Infinity, runnerUpDiff: Infinity };
  let bestIdx = -1;
  let bestDiff = Infinity;
  let runnerUpDiff = Infinity;
  for (let i = 0; i < tops.length; i++) {
    const d = meanDiff(tops[i], current);
    if (d < bestDiff) {
      runnerUpDiff = bestDiff;
      bestDiff = d;
      bestIdx = i;
    } else if (d < runnerUpDiff) {
      runnerUpDiff = d;
    }
  }
  return { idx: bestIdx, diff: bestDiff, runnerUpDiff };
}

async function goToSlide(c, ref, tops, targetIdx, tag, total, label = '') {
  let current = await grabTop(tag);
  for (let j = 0; j <= total && current; j++) {
    const m = bestSlideMatch(tops, current);
    const targetDiff = meanDiff(tops[targetIdx], current);
    if (m.idx === targetIdx && m.diff < CFG.matchThreshold) {
      const nextBest = m.runnerUpDiff === Infinity ? '-' : m.runnerUpDiff.toFixed(1);
      console.log(`    matched slide ${targetIdx + 1}/${total} (diff ${m.diff.toFixed(1)}, next-best ${nextBest})`);
      return current;
    }
    if (targetDiff < CFG.matchThreshold && m.idx !== targetIdx) {
      console.log(`    close to slide ${targetIdx + 1} (${targetDiff.toFixed(1)}) but closer to slide ${m.idx + 1} (${m.diff.toFixed(1)}), stepping...`);
    } else if (j === 0 && m.idx !== -1 && m.diff < CFG.matchThreshold) {
      console.log(`    starting on slide ${m.idx + 1}/${total}, stepping to slide ${targetIdx + 1}/${total}...`);
    }
    if (!c.next) break;
    current = await nextSlide(c, ref, current, `${tag}_${j}`, label);
  }
  return null;
}

// go back to the sidebar page (double-click resets to start) and show slide number k in showcase order
async function showSlide(c, ref, tops, k, total, label = '') {
  if (!(await backToPage(c, ref, label))) {
    console.log('    Could not return to the main page.');
    return null;
  }
  return goToSlide(c, ref, tops, k - 1, `db${k}`, total, label);
}

function fileNameFor(region, slug, date, n, isDetail) {
  return `${region}_appletvapp_desktop_${slug}_${date}_${n}${isDetail ? '_d' : ''}.jpg`;
}

function copyAppleTvShowcase1ToHome(region, date) {
  const appleTv = PAGES.find(p => p.key === 'appletv');
  const home = PAGES.find(p => p.key === 'home');
  const src = path.join(ROOT, region, appleTv.folder, 'Showcase', fileNameFor(region, appleTv.slug, date, 1, false));
  if (!fs.existsSync(src)) return false;
  const homeDetailDir = path.join(ROOT, region, home.folder, 'Detail Pages');
  fs.mkdirSync(homeDetailDir, { recursive: true });
  const dst = path.join(homeDetailDir, fileNameFor(region, home.slug, date, 1, true));
  fs.copyFileSync(src, dst);
  console.log(`    COPIED Apple TV Showcase 1 -> ${path.relative(__dirname, dst)}`);
  return true;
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

    await openPage(c, p.label);
    await sleep(1000);
    await toTopVerified(true, p.topMaxTries || 8);
    await sleep(500);

    let a = await ask('2) Put the mouse on the RIGHT arrow of the top banner, then Enter (type n if none): ');
    if (a !== 'n') { c.next = record(); console.log('   saved', c.next); }

    a = await ask('3) Put the mouse in the MIDDLE of the banner artwork (far from the Free Trial button), then Enter (type n if none): ');
    if (a !== 'n') { c.hero = record(); console.log('   saved', c.hero); }

    if (p.trialFirst) {
      a = await ask('4) Show the FIRST slide. Put the mouse on the Free Trial button, then Enter (type n if none): ');
      if (a !== 'n') { c.trial = record(); console.log('   saved', c.trial); }
    }
    if (p.trialFirst || p.firstPopup || p.allPopup) {
      const how = (p.firstPopup || p.allPopup) ? 'the middle of the banner' : 'the Free Trial button';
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
  const nameOf = (n, d, slug = page.slug) => fileNameFor(region, slug, date, n, d);
  const sDir = path.join(ROOT, region, page.folder, 'Showcase');
  const dDir = path.join(ROOT, region, page.folder, 'Detail Pages');
  fs.mkdirSync(sDir, { recursive: true });
  fs.mkdirSync(dDir, { recursive: true });
  console.log(`\n########## ${page.label} (${page.slug}) ##########`);

  await closeDialog();
  await openPage(c, page.label);
  await waitForContent();
  const tops = [];
  let ref = await grabScreen('start', true);
  let top = heroRegion(ref);
  let total = 0;

  // Phase A: showcase slides (warm-load ONCE before slide 1)
  for (let n = 1; n <= CFG.maxSlides; n++) {
    console.log(`\n  Showcase ${n}`);
    if (!detailOnly) {
      const outFile = path.join(sDir, nameOf(n, false));
      const capturedTopScreen = await capturePage(`${page.key}${n}`, outFile, page, n === 1);
      // Sync ref & hero after warm-up so lazy-loaded shelves / auto-rotated slide 1 match what was saved
      if (n === 1 && capturedTopScreen) {
        ref = capturedTopScreen;
        top = heroRegion(capturedTopScreen);
      }
      // Home Detail 1 is a copy of Apple TV Showcase 1
      if (page.copyShowcase1ToHome && n === 1) {
        copyAppleTvShowcase1ToHome(region, date);
      }
    }

    tops.push(top);
    total = n;

    if (!c.next) {
      console.log('  No right arrow saved in config.json.');
      break;
    }

    const t = await nextSlide(c, ref, top, `n${n}`, page.label);
    if (!t) {
      console.log('  No new slide. Showcase done.');
      break;
    }
    top = t;

    const match = bestSlideMatch(tops, top);
    if (match.idx !== -1 && match.diff < CFG.matchThreshold) {
      if (match.idx === 1 && n > 2) {
        total = n - 1;
        tops.pop();
        if (!detailOnly) safeUnlink(path.join(sDir, nameOf(n, false)));
      }
      console.log(`  Carousel looped back to slide #${match.idx + 1} (diff ${match.diff.toFixed(1)}). Showcase done.`);
      break;
    }
  }
  console.log(`  ${total} showcase slide(s) found for ${page.label}.`);

  // Phase B: detail pages
  for (let k = 1; k <= total; k++) {
    console.log(`\n  Detail ${k}`);
    if (page.skipFirst && k === 1) {
      if (!copyAppleTvShowcase1ToHome(region, date)) {
        console.log('    Will be copied automatically from Apple TV Showcase 1.');
      }
      continue;
    }
    const outFile = path.join(dDir, nameOf(k, true));
    const trial = page.trialFirst && k === 1;
    const firstHeroPopup = page.firstPopup && k === 1;

    // pop-up details (Store: slide 1 banner spot; Apple TV and MLS: slide 1 Free Trial button)
    if (page.allPopup || firstHeroPopup || trial) {
      const pos = trial ? c.trial : c.hero;
      if (!pos || !c.cancel) {
        console.log('    Pop-up positions missing. Run setup again.');
        continue;
      }
      if (!(await showSlide(c, ref, tops, k, total, page.label))) {
        console.log(`    Could not find slide ${k}.`);
        continue;
      }
      if (!(await capturePopup(c, pos, outFile))) {
        console.log('    Pop-up did not open.');
      }
      continue;
    }

    // normal full-page detail pages (single pass with smart image-load checking — no slow double scroll)
    if (!c.hero) {
      console.log('    No banner spot recorded.');
      continue;
    }
    let loaded = false, promo = false;
    for (let attempt = 1; attempt <= 2 && !loaded; attempt++) {
      if (!(await showSlide(c, ref, tops, k, total, page.label))) {
        console.log(`    Could not find slide ${k}.`);
        break;
      }

      clickAt(c.hero, 'hoverclick');
      knownTop = false;
      scrolled = 0;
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
      if (samePage(ref, await grabScreen(`da${k}`, false))) {
        console.log('    Detail page did not open.');
        continue;
      }
      loaded = true;
    }
    if (promo) continue;
    if (!loaded) {
      console.log(`    Skipping detail ${k}.`);
      continue;
    }
    await capturePage(`${page.key}d${k}`, outFile, page, false);
  }
}

// ---------- commands ----------
async function auto() {
  const region = (process.argv[3] || '').toLowerCase();
  const only = (process.argv[4] || '').toLowerCase();
  if (!region) {
    console.log('Usage: node index.js auto <region> [home|appletv|mls|store] [detail]\nExample: node index.js auto es');
    return;
  }
  if (!fs.existsSync(CONFIG_FILE)) {
    console.log('config.json not found. First run: node index.js setup');
    return;
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const date = today();
  const detailOnly = (process.argv[5] || '').toLowerCase() === 'detail';

  ps('refresh');
  for (const p of PAGES) {
    if (only && p.key !== only) continue;
    if (!cfg[p.key]) {
      console.log(`No config for ${p.key}, skipping.`);
      continue;
    }
    await doPage(region, date, p, cfg[p.key], detailOnly);
  }

  // Final safeguard: ensure Home Detail 1 exists (copy of Apple TV Showcase 1)
  if (!only || only === 'home' || only === 'appletv') {
    const home = PAGES.find(p => p.key === 'home');
    const appleTv = PAGES.find(p => p.key === 'appletv');
    const homeDetail1 = path.join(ROOT, region, home.folder, 'Detail Pages', fileNameFor(region, home.slug, date, 1, true));
    if (!fs.existsSync(homeDetail1)) {
      if (!copyAppleTvShowcase1ToHome(region, date) && only === 'home' && !detailOnly && cfg[appleTv.key]) {
        console.log(`\n########## ${appleTv.label} Showcase 1 (for Home Detail 1) ##########`);
        const sDir = path.join(ROOT, region, appleTv.folder, 'Showcase');
        fs.mkdirSync(sDir, { recursive: true });
        await closeDialog();
        await openPage(cfg[appleTv.key], appleTv.label);
        await waitForContent();
        const outFile = path.join(sDir, fileNameFor(region, appleTv.slug, date, 1, false));
        await capturePage(`${appleTv.key}1`, outFile, appleTv, true);
        copyAppleTvShowcase1ToHome(region, date);
      }
    }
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  for (const d of [TMP, ROOT]) fs.mkdirSync(d, { recursive: true });
  const cmd = process.argv[2];
  try {
    if (cmd === 'calib') await calib();
    else if (cmd === 'setup') await setup();
    else if (cmd === 'auto') await auto();
    else if (cmd === 'maximize') await maximize();
    else console.log('Use: node index.js maximize | calib | setup | auto <region> [home|appletv|mls|store] [detail]');
  } catch (e) {
    console.error('FAILED:', e.message);
  }
}
