// verify.cjs — opt-in, per-click action-text verification ("failproof").
//
// Only clicks the user marks (F8 during recording) carry an `expect` snapshot of
// the RuneLite action-text region ("Use Bank chest"). At replay those clicks are
// checked: capture the live region, colour-compare; on mismatch nudge the cursor
// a few px and re-check; click once it matches, or safe-stop. Unmarked clicks are
// never touched, so normal replay keeps full speed.
//
// Capture uses Electron desktopCapturer (no native deps). The action box is a
// window-relative rect, anchored top-left; calibrate via the auto-dumped PNGs
// (userData/_verify_debug) and setActionBox() if the crop is off.

const { desktopCapturer, app } = require('electron');
const fs = require('fs');
const path = require('path');

// Window-relative rectangle of the action-text strip (verb + cyan target).
let ACTION_BOX = { x: 8, y: 30, w: 230, h: 18 };

const DEFAULT_THRESHOLD = 0.9;  // fraction of pixels that must match
const COLOR_TOL = 60;           // per-pixel |dR|+|dG|+|dB| tolerance (particles/AA)
const CAP_W = 2560, CAP_H = 1440;

const SETTLE_FIRST_MS = 60;   // let the game render after the cursor arrives
const RETRY_MS = 120;         // wait between in-place re-checks (covers lag)
const VERIFY_ATTEMPTS = 8;    // ~1s total before safe-stop

let WINDOW_NAME_RE = /runelite/i;
let dumpedOnce = false;
let logFn = (..._a) => {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function captureWindow() {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: CAP_W, height: CAP_H },
    });
    const src = sources.find((s) => WINDOW_NAME_RE.test(s.name || ''));
    if (!src) return null;
    const img = src.thumbnail;
    if (!img || img.isEmpty()) return null;
    return img;
  } catch (err) {
    logFn('VERIFY', 'capture failed:', err.message);
    return null;
  }
}

function cropBoxRel(img, rel) {
  if (!img) return null;
  const size = img.getSize();
  if (rel.x < 0 || rel.y < 0) return null;
  if (rel.x + rel.w > size.width || rel.y + rel.h > size.height) return null;
  if (rel.w <= 0 || rel.h <= 0) return null;
  const box = img.crop({ x: rel.x, y: rel.y, width: rel.w, height: rel.h });
  if (!box || box.isEmpty()) return null;
  return box;
}

function compareBuffers(a, b, tol) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  const n = a.length / 4;
  let same = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    if (d <= tol) same++;
  }
  return n ? same / n : 0;
}

// One-shot: snapshot the current action box as a serialisable "expect" payload.
// Returns null if the RuneLite window/crop isn't available (caller leaves the
// click unmarked, so it replays normally).
async function captureExpect() {
  try {
    const img = await captureWindow();
    if (!img) return null;
    if (!dumpedOnce) { dumpedOnce = true; writeDebugImages(img); }
    const box = cropBoxRel(img, ACTION_BOX);
    if (!box) return null;
    return { rel: { ...ACTION_BOX }, thr: DEFAULT_THRESHOLD, b64: box.toBitmap().toString('base64') };
  } catch (err) {
    logFn('VERIFY', 'captureExpect error:', err.message);
    return null;
  }
}

// While the user holds Ctrl (about to mark a click), keep a fresh snapshot of the
// action box so the click can grab the pre-click frame instantly.
let markTimer = null;
let cachedExpect = null;
let markGen = 0; // generation token: in-flight captures can't repopulate a stopped cache
function startMarkCache() {
  stopMarkCache();
  cachedExpect = null;
  const gen = ++markGen;
  let busy = false;
  const grab = async () => {
    if (busy || gen !== markGen) return;
    busy = true;
    try {
      const e = await captureExpect();
      if (e && gen === markGen) cachedExpect = e;
    } catch (err) {
      logFn('VERIFY', 'mark cache error:', err.message);
    } finally {
      busy = false;
    }
  };
  grab(); // prime immediately so the cache is ready ASAP after Ctrl goes down
  markTimer = setInterval(grab, 120);
}
function stopMarkCache() { markGen++; if (markTimer) { clearInterval(markTimer); markTimer = null; } cachedExpect = null; }
function grabCachedExpect() { return cachedExpect; }

async function verifyExpect(expect) {
  try {
    const img = await captureWindow();
    if (!img) return 0;
    const live = cropBoxRel(img, expect.rel);
    if (!live) return 0;
    const liveBuf = live.toBitmap();
    const expBuf = Buffer.from(expect.b64, 'base64');
    if (liveBuf.length !== expBuf.length) return 0;
    return compareBuffers(liveBuf, expBuf, COLOR_TOL);
  } catch (err) {
    logFn('VERIFY', 'verifyExpect error:', err.message);
    return 0; // a transient hiccup costs a nudge retry, not a halt
  }
}

// Move the OS cursor to the EXACTLY recorded spot (no wandering — that looks
// bot-like) and check the action text. On a transient mismatch (lag) wait in
// place and re-check a few times; never move off the recorded point. Returns
// { x, y } when it matches, or null (caller safe-stops).
async function findClickPosition(expect, baseX, baseY, moveMouse, isAborted) {
  const thr = expect.thr ?? DEFAULT_THRESHOLD;
  moveMouse(baseX, baseY); // the recorded click position, nothing else
  for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
    if (isAborted && isAborted()) return null;
    await sleep(attempt === 0 ? SETTLE_FIRST_MS : RETRY_MS);
    if (isAborted && isAborted()) return null;
    const frac = await verifyExpect(expect);
    if (frac >= thr) {
      if (attempt > 0) logFn('VERIFY', `matched after ${attempt} in-place retry(s) at`, baseX, baseY);
      return { x: baseX, y: baseY };
    }
  }
  logFn('VERIFY', 'action text never matched at', baseX, baseY, '- safe stop');
  return null;
}

function writeDebugImages(img) {
  try {
    const dir = path.join(app.getPath('userData'), '_verify_debug');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'window.png'), img.toPNG());
    const box = cropBoxRel(img, ACTION_BOX);
    if (box) fs.writeFileSync(path.join(dir, 'action-box.png'), box.toPNG());
    const size = img.getSize();
    logFn('VERIFY', 'debug images written to', dir, '| window', `${size.width}x${size.height}`, '| boxOk', !!box);
  } catch (err) {
    logFn('VERIFY', 'debug write failed:', err.message);
  }
}

async function dumpDebug() {
  const img = await captureWindow();
  if (!img) return { ok: false, reason: 'RuneLite window not found' };
  writeDebugImages(img);
  return { ok: true, box: { ...ACTION_BOX } };
}

function setLogger(fn) { if (typeof fn === 'function') logFn = fn; }
function setActionBox(box) {
  if (box && Number.isFinite(box.x) && Number.isFinite(box.y) && Number.isFinite(box.w) && Number.isFinite(box.h)) {
    ACTION_BOX = { x: box.x | 0, y: box.y | 0, w: box.w | 0, h: box.h | 0 };
  }
}
function getActionBox() { return { ...ACTION_BOX }; }
function setWindowMatch(re) { if (re instanceof RegExp) WINDOW_NAME_RE = re; }

module.exports = {
  captureExpect,
  startMarkCache,
  stopMarkCache,
  grabCachedExpect,
  verifyExpect,
  findClickPosition,
  setLogger,
  setActionBox,
  getActionBox,
  setWindowMatch,
  dumpDebug,
};
