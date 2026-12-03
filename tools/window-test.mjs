import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { chromium } from 'playwright';
import { makeTiff } from './tiff-fixture.mjs';

const port = 9243;
const endpoint = `http://127.0.0.1:${port}`;
const appUrl = 'http://tauri.localhost/';
const longFrameMs = 50;
// A cold hosted runner creates the WebView2 profile on first start: allow longer there.
const timeout = process.env.GITHUB_ACTIONS === 'true' ? 60_000 : 15_000;
const children = new Map();
const logs = new Map();
let root, browser;

async function step(name, run) {
  try {
    const result = await run();
    console.log(`PASS ${name}`);
    return result;
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

// UI state follows a click / key press after an async re-render: retry the check ~5 s instead of reading it once (T9).
async function until(what, check, ms = 5000) {
  const deadline = performance.now() + ms;
  let last;
  do {
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`timed out after ${ms} ms waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

function checkPort() {
  return new Promise((done, fail) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      fail(new Error(`port ${port} busy`));
    });
    socket.once('error', (error) => error.code === 'ECONNREFUSED' ? done() : fail(error));
    socket.setTimeout(1000, () => socket.destroy(new Error(`could not check port ${port}`)));
  });
}

// `landscape`: the page numbers (1-based) that are drawn 360 x 288 pt instead of 288 x 360.
async function fixture(path, pages, landscape = []) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= pages; n++) {
    const wide = landscape.includes(n), page = pdf.addPage(wide ? [360, 288] : [288, 360]);
    page.drawText(`lorem page ${n}`, { x: 30, y: wide ? 238 : 310, size: 20, font });
  }
  await writeFile(path, await pdf.save());
  return path;
}

// The exe's stdout / stderr go to a file per launch (no pipe to drain, none held open by WebView2 children).
async function launch(exe, pdf) {
  const log = join(root, `exe-${logs.size + 1}.log`);
  const fd = openSync(log, 'a');
  let child;
  try {
    child = spawn(exe, [pdf], {
      stdio: ['ignore', fd, fd],
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
        WEBVIEW2_USER_DATA_FOLDER: root,
        PROJECTV_TEST_DIR: root,
      },
    });
  } finally {
    closeSync(fd);
  }
  logs.set(child, log);
  children.set(child, new Promise((done) => child.once('close', done)));
  await once(child, 'spawn');
  return child;
}

// WebView2 runtime version (documented EdgeUpdate "pv" value), or null when no runtime is installed.
function webview2Version() {
  const guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  for (const key of [`HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${guid}`,
    `HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${guid}`, `HKCU\\Software\\Microsoft\\EdgeUpdate\\Clients\\${guid}`]) {
    const out = spawnSync('reg.exe', ['query', key, '/v', 'pv'], { encoding: 'utf8', windowsHide: true });
    const version = out.status === 0 && /pv\s+REG_SZ\s+(\S+)/.exec(out.stdout)?.[1];
    if (version && version !== '0.0.0.0') return version;
  }
  return null;
}

// Why the window never came up, so the next red says it: exit code, exe output, runtime, port, WebView2 processes.
async function attachError(child, message) {
  const version = webview2Version();
  const listening = await checkPort().then(() => 'closed', (e) => /busy/.test(e.message) ? 'listening' : e.message);
  const tasks = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq msedgewebview2.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  const webviews = (tasks.stdout ?? '').split(/\r?\n/).filter((line) => /^"msedgewebview2\.exe"/i.test(line)).length;
  const output = (await readFile(logs.get(child), 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).slice(-20);
  const error = new Error([
    message,
    `ProjectV.exe exit code: ${child.exitCode}, signal: ${child.signalCode}`,
    `WebView2 runtime: ${version ?? 'NOT INSTALLED'}; msedgewebview2.exe processes: ${webviews}; port ${port}: ${listening}`,
    `ProjectV.exe output (last 20 lines):${output.length ? `\n${output.join('\n')}` : ' (none)'}`,
  ].join('\n'));
  error.webview2Missing = version === null;
  return error;
}

async function attach(child) {
  const deadline = performance.now() + timeout;
  let lastError;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw await attachError(child, 'ProjectV.exe exited before CDP attached');
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: 1000 });
    } catch (error) {
      lastError = error;
      await delay(100);
    }
  }
  throw await attachError(child, `CDP did not attach within ${timeout / 1000} s: ${lastError.message}`);
}

async function rendered(page, number) {
  await page.waitForFunction((number) => {
    const canvas = document.querySelector(`#pages .pg[data-i="${number - 1}"] canvas`);
    if (!canvas?.width || !canvas.height) return false;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] && (pixels[i] < 200 || pixels[i + 1] < 200 || pixels[i + 2] < 200)) return true;
    }
    return false;
  }, number);
}

// Only the screen's scale, never with a new size: at once, a CI runner told the page the size before the scale.
// Emulation announces a scale-only change at the next media change only, so make one.
async function rescale(page, cdp, width, height, deviceScaleFactor) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  for (const colorScheme of ['dark', null]) {
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.emulateMedia({ colorScheme });
  }
}

async function viewerTimings(page) {
  const { samples, pinchFrames, beforePinch, afterPinch, duringBurst } = await page.locator('#view').evaluate(async (view) => {
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    const settle = () => new Promise((done) => setTimeout(done, 650));
    const zoom = (deltaY) => {
      const { left, top } = view.getBoundingClientRect();
      view.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, ctrlKey: true, deltaY, clientX: left + 500, clientY: top + 280,
      }));
    };
    const measure = async (count, action, after) => {
      const times = [];
      await frame();
      for (let i = 0; i < count; i++) {
        const start = performance.now();
        action(i);
        await frame();
        await frame();
        times.push(performance.now() - start);
        if (after) { await after(); await frame(); }
      }
      return times.sort((a, b) => a - b);
    };
    const pan = (dx, dy) => { view.scrollLeft += dx; view.scrollTop += dy; };
    await settle();
    const steps = await measure(12, (i) => zoom(i % 2 ? 100 : -100), settle);
    const mixed = await measure(36, (i) => {
      if (i % 6 === 0) zoom(i % 12 ? 100 : -100);
      pan(i % 2 ? -80 : 80, i % 2 ? -80 : 80);
    });
    await settle();
    const scale = () => parseFloat(view.querySelector('#pages').style.getPropertyValue('--scale-factor'));
    const beforePinch = scale(), pinchFrames = [];
    let last = await frame(), duringBurst;
    for (let i = 0; i < 40; i += 4) {
      for (let j = 0; j < 4; j++) zoom(-2);
      if (i === 0) duringBurst = scale();
      const now = await frame();
      pinchFrames.push(now - last);
      last = now;
    }
    pinchFrames.push(await frame() - last);
    const afterPinch = scale();
    for (let i = 0; i < 12; i++) zoom(-100);
    await settle();
    const scroll = await measure(36, (i) => pan(i % 18 < 9 ? 420 : -420, i % 18 < 9 ? 240 : -240));
    return {
      samples: [['Zoom step', steps], ['Pan between zoom steps', mixed], ['Pan at settled zoom', scroll]],
      pinchFrames, beforePinch, afterPinch, duringBurst,
    };
  });
  for (const [label, times] of samples) {
    console.log(`${label} (two frames, median/p95): ${times[Math.floor(times.length / 2)].toFixed(1)}/${times[Math.ceil(times.length * 0.95) - 1].toFixed(1)} ms`);
  }
  const longest = Math.max(...pinchFrames), factor = afterPinch / beforePinch;
  console.log(`Pinch zoom (40 events, factor/longest frame): ${factor.toFixed(3)}x/${longest.toFixed(1)} ms`);
  assert.equal(duringBurst, beforePinch, 'pinch zoom waits for the frame');
  assert(Math.abs(factor - 1.1 ** (80 / 50)) < 1e-10, `unexpected pinch zoom factor: ${factor}`);
  assert(longest <= longFrameMs, `pinch frame ${longest.toFixed(1)} ms exceeds ${longFrameMs} ms`);
}

async function checkMerged(path, pages) {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    const where = spawnSync('where.exe', ['qpdf.exe'], { encoding: 'utf8', windowsHide: true });
    const candidates = [
      'E:/Softwares/qpdf/bin/qpdf.exe',
      'E:/Softwares/qpdf/qpdf-12.4.2-msvc64/bin/qpdf.exe',
      ...(where.status === 0 ? where.stdout.trim().split(/\r?\n/) : []),
    ];
    for (const qpdf of candidates) {
      if (!await access(qpdf).then(() => true, () => false)) continue;
      execFileSync(qpdf, ['--check', path], { stdio: 'inherit', windowsHide: true });
      return;
    }
  }
  const merged = await PDFDocument.load(await readFile(path));
  assert.equal(merged.getPageCount(), pages);
}

const timing = (name, start) => console.log(`${name}: ${Math.round(performance.now() - start)} ms`);

try {
  const { exe, timingPdf } = await step('preflight', async () => {
    const flags = process.argv.slice(3);
    assert(process.argv[2] && (!flags.length || (flags.length === 2 && flags[0] === '--pdf' && flags[1])),
      'usage: node tools/window-test.mjs <exe> [--pdf <path>]');
    const path = resolve(process.argv[2]);
    const timingPdf = flags.length ? resolve(flags[1]) : null;
    await access(path);
    if (timingPdf) {
      assert(process.env.GITHUB_ACTIONS !== 'true', '--pdf is for local timing runs');
      await access(timingPdf);
    }
    const running = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq ProjectV.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert(!/^"ProjectV\.exe",/im.test(running), 'close ProjectV.exe first');
    await checkPort();
    return { exe: path, timingPdf };
  });

  const [first, second, large, mixed] = await step('generate PDF fixtures', async () => {
    root = await mkdtemp(join(tmpdir(), 'project-v-window-'));
    const input = join(root, 'in');
    await mkdir(input);
    await writeFile(join(input, 'ignore.txt'), 'not a PDF');
    return [
      await fixture(join(input, 'first.pdf'), 1),
      await fixture(join(input, 'second.PDF'), 2),
      await fixture(join(root, '1000-pages.pdf'), 1000),
      await fixture(join(root, 'mixed.pdf'), 3, [2]),
    ];
  });

  const page = await step('launch from argv and render first page', async () => {
    const start = performance.now();
    browser = await attach(await launch(exe, first));
    const version = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(timeout) });
    assert(version.ok, `/json/version returned ${version.status}`);
    assert.match((await version.json()).Browser ?? '', /Edg/);
    const context = browser.contexts()[0];
    const pages = context.pages();
    const page = pages.find((page) => page.url() === appUrl) ?? pages[0]
      ?? await context.waitForEvent('page', { timeout });
    page.setDefaultTimeout(timeout);
    await page.waitForURL(appUrl, { timeout });
    assert.equal(await page.title(), 'Project V');
    await page.getByRole('tab').getByText(basename(first), { exact: true }).waitFor();
    await rendered(page, 1);
    timing('Cold start to first page', start);
    return page;
  });

  await step('Ctrl+F finds lorem', async () => {
    await page.keyboard.press('Control+f');
    const query = page.locator('#find-query');
    await query.waitFor();
    await until('#find-query focused', () => query.evaluate((input) => input === document.activeElement));
    await query.fill('lorem');
    await page.locator('#find-status').filter({ hasText: /^[1-9]\d* of [1-9]\d*$/ }).waitFor();
    await query.press('Escape');
  });

  await step('second launch opens a tab and both files are recent', async () => {
    await launch(exe, second);
    const tabs = page.getByRole('tab');
    await tabs.getByText(basename(second), { exact: true }).waitFor();
    assert.equal(await tabs.count(), 2);
    await page.locator('#file-menu summary').click();
    for (const pdf of [first, second]) {
      await page.locator('#menu-recent').getByRole('button', { name: basename(pdf), exact: true }).waitFor();
    }
    await page.locator('#file-menu summary').click();
  });

  await step('tab close x is 24x24 at 16px with a round hover (T18)', async () => {
    const tabs = page.locator('#tabs .tab'), closes = page.locator('#tabs .tx');
    assert.equal(await tabs.count(), 2);
    const tabHeight = () => tabs.first().evaluate((el) => el.getBoundingClientRect().height);
    console.log(`T18 tab height: ${await tabHeight()}px`);
    for (const [n, x] of (await closes.all()).entries()) {
      const box = await x.boundingBox(), size = await x.evaluate((el) => getComputedStyle(el).fontSize);
      assert(Math.abs(box.width - 24) < 0.01 && Math.abs(box.height - 24) < 0.01, `tab ${n + 1} close is ${box.width}x${box.height}, not 24x24`);
      assert.equal(size, '16px', `tab ${n + 1} close font-size`);
    }
    await mkdir('shots', { recursive: true });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await closes.last().hover();
      assert.equal(await closes.last().evaluate((el) => getComputedStyle(el).borderRadius), '50%');
      await page.locator('#tabs').screenshot({ path: `shots/T18-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
    await page.mouse.move(0, 300);
  });

  await step('toolbar is 40px with 32x32 icon buttons, a centred island, and wraps without losing a button (T19)', async () => {
    const cdp = await page.context().newCDPSession(page);
    const width = (w) => cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: false });
    const bar = page.locator('.bar');
    try {
      await width(1400);
      const wide = await page.evaluate(() => {
        const rect = (el) => el.getBoundingClientRect(), b = rect(document.querySelector('.bar')), isl = rect(document.querySelector('.isl'));
        const icons = [...document.querySelectorAll('.bar .ib:not(.acc)')].map((el) => {
          const r = rect(el);
          return { id: el.id || el.parentElement.id, w: r.width, h: r.height, svg: !!el.querySelector('svg') || el.parentElement.id === 'settings-menu', title: el.title };
        });
        return { barH: b.height, centre: Math.abs(isl.x + isl.width / 2 - (b.x + b.width / 2)), icons };
      });
      assert.equal(wide.barH, 40, `bar is ${wide.barH}px tall, not 40`);
      assert(wide.centre <= 40, `island centre is ${wide.centre}px off the bar centre`);
      assert(wide.icons.length === 14, `only ${wide.icons.length} icon buttons`);
      for (const i of wide.icons) {
        assert(i.w === 32 && i.h === 32, `${i.id} is ${i.w}x${i.h}, not 32x32`);
        assert(i.svg && i.title.trim(), `${i.id}: svg ${i.svg}, title '${i.title}'`);
      }
      await mkdir('shots', { recursive: true });
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await bar.screenshot({ path: `shots/T19-${scheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });
      await width(700);
      const outside = await page.evaluate(() => [...document.querySelectorAll('.bar button, .bar summary, .bar input, .bar #zoom')]
        .filter((el) => !el.closest('.recent, .pop')).filter((el) => { const r = el.getBoundingClientRect(); return r.width === 0 || r.left < 0 || r.right > innerWidth; }).map((el) => el.id || el.textContent));
      assert.deepEqual(outside, [], 'toolbar buttons outside the 700px window');
      await bar.screenshot({ path: 'shots/T19-narrow.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await page.emulateMedia({ colorScheme: null });
    }
  });

  await step('viewer: a screen-scale change redraws pages and thumbnails sharp (lowV4)', async () => {
    const tab = (path) => page.getByRole('tab').getByText(basename(path), { exact: true });
    const cdp = await page.context().newCDPSession(page);
    const all = '#pages .pg canvas, #thumbs canvas'; // second.PDF: two pages, two thumbnails
    const canvases = () => page.evaluate((all) => ({ dpr: devicePixelRatio, list: [...document.querySelectorAll(all)]
      .map((c) => ({ pixels: c.width, width: c.getBoundingClientRect().width, mark: c.dataset.mark })) }), all);
    const sharp = (what, scale) => until(what, async () => {
      const m = await canvases();
      assert(m.list.length === 4 && m.list.every((c) => Math.abs(c.pixels - c.width * scale) < 2), JSON.stringify(m));
      return true;
    });
    try {
      await rescale(page, cdp, 1100, 750, 1);
      await tab(second).click();
      await sharp('scale 1: sharp', 1);
      await rescale(page, cdp, 1100, 750, 2);
      await sharp('another screen scale: pages and thumbnails sharp', 2);

      // above the 2x cap nothing is drawn again: the same canvases stay
      await page.evaluate((all) => document.querySelectorAll(all).forEach((c) => { c.dataset.mark = 'old'; }), all);
      await rescale(page, cdp, 1100, 750, 3);
      await delay(500); // longer than a repaint's 200 ms zoom delay plus the render
      const above = await canvases();
      assert(Math.round(above.dpr) === 3 && above.list.length === 4 && above.list.every((c) => c.mark === 'old'), `above the cap: ${JSON.stringify(above)}`);

      // a tab kept drawn in the background redraws when it is shown again
      await tab(first).click();
      await rescale(page, cdp, 1100, 750, 1);
      await tab(second).click();
      await sharp('kept tab shown at another screen scale: sharp', 1);

      // shots last: a screenshot here puts the real screen's scale back
      await mkdir('shots', { recursive: true });
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: `shots/lowV4-${scheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 0, mobile: false });
      await rendered(page, 1);
      await page.screenshot({ path: 'shots/lowV4-1024.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
  });

  await step('viewer: a failed redraw is tried once per screen scale, not on every scroll (lowV5)', async () => {
    const cdp = await page.context().newCDPSession(page);
    const sharp = (what, scale) => until(what, async () => {
      const list = await page.evaluate(() => [...document.querySelectorAll('#pages .pg canvas, #thumbs canvas')]
        .map((c) => ({ pixels: c.width, width: c.getBoundingClientRect().width })));
      assert(list.length === 4 && list.every((c) => Math.abs(c.pixels - c.width * scale) < 2), JSON.stringify(list));
      return true;
    });
    const restore = () => page.evaluate(() => { if (window.realGetContext) HTMLCanvasElement.prototype.getContext = window.realGetContext; });
    // every update() runs on a scroll event
    const scrolls = () => page.evaluate(async () => {
      for (let i = 0; i < 5; i++) {
        document.getElementById('view').dispatchEvent(new Event('scroll'));
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      }
    });
    // second.PDF: two pages + two thumbnails, so 4 tries per change
    const tried = async (what, n) => {
      await until(`${what}: tried`, async () => await page.evaluate(() => window.paintTries) >= n);
      await scrolls();
      await delay(300);
      await scrolls();
      assert.equal(await page.evaluate(() => window.paintTries), n, `${what}: paints tried`);
    };
    try {
      await rescale(page, cdp, 1100, 750, 1);
      await page.getByRole('tab').getByText(basename(second), { exact: true }).click();
      await sharp('scale 1: sharp', 1);
      await page.evaluate(() => {
        window.realGetContext = HTMLCanvasElement.prototype.getContext;
        window.paintTries = 0;
        HTMLCanvasElement.prototype.getContext = () => { window.paintTries++; throw new Error('test: paint fails'); };
      });
      await rescale(page, cdp, 1100, 750, 2);
      await tried('redraw at scale 2 fails', 4);
      await rescale(page, cdp, 1100, 750, 1); // the old drawings are at scale 1: nothing to do
      await tried('back at the drawn scale', 4);
      await rescale(page, cdp, 1100, 750, 2);
      await tried('scale 2 again', 8);
      // the screen's scale changes and comes back while the tab is in the background
      await page.getByRole('tab').getByText(basename(first), { exact: true }).click();
      await rescale(page, cdp, 1100, 750, 1);
      await rescale(page, cdp, 1100, 750, 2);
      await scrolls();
      await delay(300);
      await page.evaluate(() => { window.paintTries = 0; });
      await page.getByRole('tab').getByText(basename(second), { exact: true }).click();
      await tried('kept tab shown after the scale changed and came back', 4);
      await page.evaluate(() => { window.paintTries = 8; });
      await page.keyboard.press('Control+]'); // turned: the pages have no old drawing
      await tried('first draw of a turned page fails', 12);
      await restore();
      await rescale(page, cdp, 1100, 750, 1);
      await page.keyboard.press('Control+[');
      await sharp('paints work again: sharp', 1);
      await rescale(page, cdp, 1100, 750, 2);
      await sharp('and at the scale that had failed', 2);
    } finally {
      await restore();
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
  });

  // The Merge tab (vmerge-a): its page, its tab in the strip, and the yes / Cancel box.
  const mergeView = () => page.getByRole('region', { name: 'Merge PDFs' });
  const mergeTabs = () => page.locator('#tabs .tl').getByText('Merge', { exact: true });
  const box = (name) => page.getByRole('dialog', { name });
  const names = () => mergeView().locator('ol li strong').allTextContents();
  const order = (what, ...files) => until(what, async () => {
    assert.deepEqual(await names(), files.map((file) => basename(file)));
    return true;
  });
  const saved = () => page.getByRole('tab', { selected: true }).getByText('merged.pdf', { exact: true }).waitFor();
  const pickPage = (file, n) => mergeView().getByRole('button', { name: `Pick ${basename(file)} p${n}`, exact: true });

  await step('merge cards: a screen-scale change redraws the thumbnails sharp (lowV5)', async () => {
    const merge = mergeView();
    const cdp = await page.context().newCDPSession(page);
    // tall: every thumbnail of the page mode is in view, else it is not drawn
    const rescaleTall = (scale) => rescale(page, cdp, 1100, 1200, scale);
    const sharp = (what, count, scale) => until(what, async () => {
      const list = await merge.locator('.merge-thumb canvas').evaluateAll((all) =>
        all.map((c) => ({ pixels: c.width, width: c.getBoundingClientRect().width })));
      assert(list.length === count && list.every((c) => Math.abs(c.pixels - c.width * scale) < 2), JSON.stringify(list));
      return true;
    });
    try {
      await rescaleTall(1);
      await page.locator('#merge').click();
      await merge.getByRole('button', { name: 'Add files' }).click();
      await sharp('cards at scale 1: sharp', 2, 1);
      await rescaleTall(2);
      await sharp('cards at another screen scale: sharp', 2, 2);
      await rescaleTall(3);
      await sharp('above the cap: 2x', 2, 2);
      await merge.getByRole('switch', { name: 'Page mode' }).check();
      await pickPage(second, 1).click();
      await sharp('cards, page tiles and order strip: 2x', 6, 2);
      await rescaleTall(1);
      await sharp('cards, page tiles and order strip back at scale 1', 6, 1);

      // shots last: a screenshot here puts the real screen's scale back
      await mkdir('shots', { recursive: true });
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: `shots/lowV5-${scheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 0, mobile: false });
      await page.screenshot({ path: 'shots/lowV5-1024.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
    await merge.getByRole('button', { name: 'Restart', exact: true }).click();
    await box('Remove all files?').getByRole('button', { name: 'Remove all' }).click();
    await page.keyboard.press('Control+w'); // empty: no question
    await until('Merge tab closed', async () => await mergeTabs().count() === 0);
  });

  await step('merge Add files and validate the saved PDF', async () => {
    await page.locator('#merge').click();
    const merge = mergeView();
    await merge.waitFor();
    assert.equal(await mergeTabs().count(), 1);
    assert.equal(await merge.locator('ol li').count(), 0, 'the Merge tab starts empty (the open PDF is not added)');
    for (const name of ['Bookmark per file', "Keep files' bookmarks"]) {
      assert.equal(await merge.getByRole('checkbox', { name }).isChecked(), false, `${name} is off`);
    }
    await merge.getByRole('button', { name: 'Add files' }).click();
    await order('merge list is first, second', first, second);
    await merge.getByRole('button', { name: 'Merge', exact: true }).click();
    await saved(); // the result opens in its own tab and V switches to it
    await merge.waitFor({ state: 'hidden' });
    await checkMerged(join(root, 'out', 'merged.pdf'), 1 + 2);
    await page.keyboard.press('Control+Shift+M');
    await merge.waitFor();
    assert.equal(await mergeTabs().count(), 1, 'one Merge tab at most');
    await order('the Merge tab keeps its files after the save', first, second);
  });

  await step('merge pages', async () => {
    const merge = mergeView();
    await merge.getByRole('button', { name: 'Restart', exact: true }).click();
    await box('Remove all files?').getByRole('button', { name: 'Remove all' }).click();
    await until('Restart removed the files', async () => await merge.locator('ol li').count() === 0);
    await merge.getByRole('button', { name: 'Add files' }).click();
    await merge.getByRole('checkbox', { name: 'Bookmark per file' }).check();
    await merge.getByRole('switch', { name: 'Page mode' }).check();
    // one row per file, nothing picked
    await pickPage(second, 2).waitFor();
    await pickPage(first, 1).waitFor();
    assert.equal(await merge.locator('.merge-rows [aria-pressed="true"]').count(), 0);
    assert(await merge.getByRole('button', { name: 'Choose pages' }).isDisabled());
    // picked: second p2, then first p1 (not the file order); second p1 picked and un-picked
    await pickPage(second, 2).click();
    await pickPage(first, 1).click();
    await pickPage(second, 1).click();
    await pickPage(second, 1).click();
    await merge.getByRole('button', { name: `Rotate 90° ${basename(second)} p2` }).click();
    await merge.getByRole('button', { name: 'Merge PDF 2 pages', exact: true }).click();
    await saved();
    const target = join(root, 'out', 'merged.pdf');
    const pdf = await PDFDocument.load(await readFile(target));
    assert.deepEqual(pdf.getPages().map((page) => page.getRotation().angle), [90, 0], 'pick order, rotation kept');
    assert(pdf.catalog.has(PDFName.of('Outlines')));
    await checkMerged(target, 2);
  });

  await step('merge page mode: select tools, count button, ranges hide, picks kept until Reset / Restart', async () => {
    await page.keyboard.press('Control+Shift+M');
    const merge = mergeView();
    const row = (file) => merge.getByRole('group', { name: `Pages of ${basename(file)}` });
    const tool = (file, name) => row(file).getByRole('button', { name, exact: true }).click();
    const picked = () => merge.locator('.merge-rows .merge-pick').evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute('aria-pressed') === 'true' ? 1 : 0).join(''));
    const counted = (name, pages) => until(`${name}, pages ${pages}`, async () => {
      assert.equal(await merge.locator('footer button').textContent(), name);
      assert.equal(await picked(), pages);
      return true;
    });
    const ranges = merge.getByRole('textbox', { name: /^Page range for / });
    const mode = merge.getByRole('switch', { name: 'Page mode' });

    // pages in row order: first p1, second p1, second p2
    await counted('Merge PDF 2 pages', '101');
    assert.equal(await ranges.count(), 0, 'no range box in page mode');
    assert.equal(await merge.locator('.merge-files li').count(), 2, 'the cards stay');
    await tool(second, 'None');
    await counted('Merge PDF 1 page', '100');
    await tool(second, 'All');
    await counted('Merge PDF 3 pages', '111');
    await tool(second, 'Invert');
    await counted('Merge PDF 1 page', '100');
    await tool(second, 'Odd');
    await counted('Merge PDF 2 pages', '110');
    await tool(second, 'Even');
    await counted('Merge PDF 2 pages', '101');
    await tool(first, 'None');
    await tool(second, 'None');
    await counted('Choose pages', '000');
    assert(await merge.locator('footer button').isDisabled(), '0 pages: disabled');

    const thumb = row(second).locator('.merge-thumb').first();
    // drawn at the screen's scale (lowV5): back to CSS px
    const painted = () => thumb.locator('canvas').evaluate((canvas) => Math.round(canvas.height / Math.min(devicePixelRatio, 2)));
    await until('thumbnail drawn at 112', async () => await painted() === 112);
    await row(second).getByRole('slider', { name: `Thumbnail zoom for ${basename(second)}` }).fill('240');
    await until('zoom: bigger, drawn again', async () => Math.round((await thumb.boundingBox()).width) === 240 && await painted() === 240);

    // off: range boxes back, whole files merge; on again: the same picks
    await pickPage(second, 2).click();
    await mode.uncheck();
    assert.equal(await ranges.count(), 2);
    await merge.getByRole('button', { name: 'Merge', exact: true }).click();
    await saved();
    await checkMerged(join(root, 'out', 'merged.pdf'), 3);
    await page.keyboard.press('Control+Shift+M');
    await mode.check();
    await counted('Merge PDF 1 page', '001');
    await pickPage(first, 1).click();
    await counted('Merge PDF 2 pages', '101');

    await mkdir('shots', { recursive: true });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `shots/vmerge-b1-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
    try {
      await page.screenshot({ path: 'shots/vmerge-b1-1024.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }

    await merge.getByRole('button', { name: 'Reset', exact: true }).click();
    await counted('Choose pages', '000');
    await pickPage(first, 1).click();
    await merge.getByRole('button', { name: 'Restart', exact: true }).click();
    await box('Remove all files?').getByRole('button', { name: 'Remove all' }).click();
    await until('Restart removed files and rows', async () => await merge.locator('ol li').count() === 0);
    assert.equal(await mode.isChecked(), false);
    await merge.getByRole('button', { name: 'Add files' }).click();
    await mode.check();
    await counted('Choose pages', '000');
    // leave it as the next step expects it: page mode off, bookmark per file on
    await mode.uncheck();
    await merge.getByRole('checkbox', { name: 'Bookmark per file' }).check();
  });

  await step('merge page mode with one file: a picked page merges, file mode still needs two (vmerge-b3)', async () => {
    const merge = mergeView();
    const mode = merge.getByRole('switch', { name: 'Page mode' });
    const go = merge.locator('footer button');
    // the removed file has a pick: it goes with the file, the other file's pick stays (lowV1)
    const strip = merge.getByRole('list', { name: 'Picked pages in merge order' });
    const picks = (what, ...labels) => until(what, async () => {
      assert.deepEqual(await strip.locator('li').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label'))), labels);
      assert.equal(await go.textContent(), `Merge PDF ${labels.length} ${labels.length === 1 ? 'page' : 'pages'}`);
      return true;
    });
    await mode.check();
    await pickPage(first, 1).click();
    await pickPage(second, 2).click();
    await picks('a pick in each file', `${basename(first)} p1`, `${basename(second)} p2`);
    await merge.getByRole('button', { name: `Remove ${basename(first)}`, exact: true }).click();
    await order('one file left, 2 pages', second);
    await picks('its picks went with it', `${basename(second)} p2`);
    await pickPage(second, 2).click(); // no picks, as the checks below expect
    const onePicked = () => until('one file, one pick: enabled', async () => {
      assert.equal(await go.textContent(), 'Merge PDF 1 page');
      assert(await go.isEnabled());
      return true;
    });
    const disabled = (what) => until(what, async () => {
      assert(await go.isDisabled());
      return true;
    });
    // enabled first: the one check here that fails without the change
    await pickPage(second, 2).click();
    await onePicked();
    await pickPage(second, 2).click();
    await disabled('one file, no picks: disabled');
    await pickPage(second, 2).click();
    await onePicked();
    await go.click();
    await saved();
    const target = join(root, 'out', 'merged.pdf');
    // counted here too: locally checkMerged runs qpdf --check only
    assert.equal((await PDFDocument.load(await readFile(target))).getPageCount(), 1);
    await checkMerged(target, 1);

    await page.keyboard.press('Control+Shift+M');
    await mode.uncheck();
    await disabled('file mode, one file: disabled');
    // leave it as the next step expects it: both files, bookmark per file on
    await merge.getByRole('button', { name: 'Restart', exact: true }).click();
    await box('Remove all files?').getByRole('button', { name: 'Remove all' }).click();
    await merge.getByRole('button', { name: 'Add files' }).click();
    await order('both files again', first, second);
    await merge.getByRole('checkbox', { name: 'Bookmark per file' }).check();
  });

  await step('merge order strip: pick order, live drag, Ctrl+arrows, x un-picks, the saved PDF follows it', async () => {
    await page.keyboard.press('Control+Shift+M');
    const merge = mergeView();
    const mode = merge.getByRole('switch', { name: 'Page mode' });
    const strip = merge.getByRole('list', { name: 'Picked pages in merge order' });
    const label = (file, n) => `${basename(file)} p${n}`;
    const tile = (file, n) => strip.getByRole('listitem', { name: label(file, n), exact: true });
    const inStrip = (what, ...labels) => until(what, async () => {
      assert.deepEqual(await strip.locator('li').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label'))), labels);
      return true;
    });
    const turn = (file, n) => merge.getByRole('button', { name: `Rotate 90° ${label(file, n)}` }).click();
    const [a, b, c] = [label(second, 2), label(first, 1), label(second, 1)];

    await mode.check();
    await until('no picks: no strip', async () => !await strip.isVisible());
    await pickPage(second, 2).click();
    await inStrip('first pick', a);
    await pickPage(first, 1).click(); // its card is first, picked later: goes to the end
    await inStrip('later pick at the end', a, b);
    await pickPage(second, 1).click();
    await inStrip('three picks', a, b, c);
    // the rotation tells the saved pages apart: second p2 = 180, first p1 = 0, second p1 = 90
    await turn(second, 2);
    await turn(second, 2);
    await turn(second, 1);
    for (const [file, n] of [[second, 2], [first, 1], [second, 1]]) await tile(file, n).locator('canvas').waitFor();

    // live drag: third tile onto the first, the others shift while the button is still down
    await strip.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const from = await tile(second, 1).locator('.merge-thumb').boundingBox();
    const to = await tile(second, 2).locator('.merge-thumb').boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await page.mouse.move(to.x + to.width / 2 + 2, to.y + to.height / 2);
    await inStrip('shifted before the drop', c, a, b);
    await page.mouse.up();
    await inStrip('kept after the drop', c, a, b);

    await tile(second, 1).focus();
    await page.keyboard.press('Control+ArrowRight');
    await inStrip('Ctrl+Right', a, c, b);
    await page.keyboard.press('Control+ArrowRight');
    await inStrip('Ctrl+Right again: the focus stayed on the tile', a, b, c);
    await page.keyboard.press('Control+ArrowLeft');
    await inStrip('Ctrl+Left', a, c, b);

    await mode.uncheck();
    await until('page mode off: no strip', async () => !await strip.isVisible());
    await mode.check();
    await inStrip('page mode on again: same picks, same order', a, c, b);

    await mkdir('shots', { recursive: true });
    await strip.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `shots/vmerge-b2-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
    try {
      await strip.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: 'shots/vmerge-b2-1024.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }

    await strip.getByRole('button', { name: `Un-pick ${c}`, exact: true }).click();
    await inStrip('x un-picks', a, b);
    await until('its row page is off', async () => await pickPage(second, 1).getAttribute('aria-pressed') === 'false');
    await merge.getByRole('button', { name: 'Merge PDF 2 pages', exact: true }).click();
    await saved();
    const target = join(root, 'out', 'merged.pdf');
    const pdf = await PDFDocument.load(await readFile(target));
    assert.deepEqual(pdf.getPages().map((page) => page.getRotation().angle), [180, 0], 'saved in strip order');
    await checkMerged(target, 2);

    // Reset clears the strip; leave page mode off and the pages unrotated for the next step
    await page.keyboard.press('Control+Shift+M');
    await merge.getByRole('button', { name: 'Reset', exact: true }).click();
    await inStrip('Reset empties the strip');
    await mode.uncheck();
  });

  await step('merge magnifier: zoom, rotate left, close keeps place and picks, the saved PDF has the rotation', async () => {
    const merge = mergeView();
    const mode = merge.getByRole('switch', { name: 'Page mode' });
    const strip = merge.getByRole('list', { name: 'Picked pages in merge order' });
    const label = `${basename(second)} p2`;
    const row = merge.getByRole('group', { name: `Pages of ${basename(second)}` });
    const rowThumb = row.locator('.merge-thumb').nth(1);
    const tile = strip.getByRole('listitem', { name: label, exact: true });
    const magnify = row.getByRole('button', { name: `Magnify ${label}`, exact: true });
    const big = box(`Magnified ${label}`);
    const zoomTo = (name) => big.getByRole('button', { name, exact: true }).click();
    const size = () => big.locator('canvas').evaluate((canvas) => ({
      w: canvas.width, h: canvas.height, sharp: Math.abs(canvas.width - canvas.getBoundingClientRect().width * devicePixelRatio) < 2,
    }));
    // the fixture pages are portrait: turned left, a thumbnail is landscape
    const wide = (thumb) => thumb.locator('canvas').evaluate((canvas) => canvas.width > canvas.height);
    const state = async () => ({
      scroll: await merge.evaluate((el) => el.scrollTop),
      picked: await merge.locator('.merge-rows .merge-pick').evaluateAll((all) => all.map((one) => one.getAttribute('aria-pressed'))),
      order: await strip.locator('li').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label'))),
    });

    await mode.check();
    await pickPage(second, 2).click();
    await pickPage(first, 1).click();
    await until('two picks', async () => await strip.locator('li').count() === 2);
    await until('row thumbnail drawn, portrait', async () => !await wide(rowThumb));
    await magnify.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const before = await state();
    assert(before.scroll > 0, 'the tab is scrolled');

    await magnify.click();
    await big.waitFor();
    let fitted;
    await until('page drawn to fit, sharp', async () => { fitted = await size(); return fitted.sharp && fitted.h > 300; });
    const grown = (what, height) => until(what, async () => {
      const now = await size();
      assert(Math.abs(now.h - height) <= 3 && now.sharp, `${JSON.stringify(now)}, wanted height ${height}`);
      return true;
    });
    await zoomTo('Zoom in');
    await grown('Zoom in: drawn again, bigger', fitted.h * 1.25);
    await big.locator('.merge-preview-page').hover();
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await grown('Ctrl+wheel zooms in', fitted.h * 1.25 * 1.1);
    await zoomTo('Zoom out');
    await grown('Zoom out', fitted.h * 1.1);
    await zoomTo('Rotate left');
    await until('magnifier turned', async () => { const now = await size(); return now.w > now.h; });

    await mkdir('shots', { recursive: true });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `shots/vmerge-c-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
    await zoomTo('Close');
    await big.waitFor({ state: 'hidden' });
    await until('row and strip thumbnails show the rotation', async () => await wide(rowThumb) && await wide(tile.locator('.merge-thumb')));
    assert.deepEqual(await state(), before, 'same scroll place, picks and order');

    // from the strip tile, at 1024 px; Rotate right and left cancel out; Esc closes
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
    try {
      await tile.getByRole('button', { name: `Magnify ${label}`, exact: true }).click();
      await big.waitFor();
      await until('opens with the rotation', async () => { const now = await size(); return now.w > now.h; });
      await zoomTo('Rotate right');
      await until('Rotate right: portrait again', async () => { const now = await size(); return now.h > now.w; });
      await zoomTo('Rotate left');
      await until('Rotate left again', async () => { const now = await size(); return now.w > now.h; });
      await page.screenshot({ path: 'shots/vmerge-c-1024.png' });
      await page.keyboard.press('Escape');
      await big.waitFor({ state: 'hidden' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
    await page.screenshot({ path: 'shots/vmerge-c-tiles.png' });

    await merge.getByRole('button', { name: 'Merge PDF 2 pages', exact: true }).click();
    await saved();
    const target = join(root, 'out', 'merged.pdf');
    const pdf = await PDFDocument.load(await readFile(target));
    assert.deepEqual(pdf.getPages().map((page) => page.getRotation().angle), [270, 0], 'second p2 turned left, first p1 not');
    await checkMerged(target, 2);

    // leave page mode off and the pages unrotated for the next step
    await page.keyboard.press('Control+Shift+M');
    await merge.getByRole('button', { name: 'Reset', exact: true }).click();
    await mode.uncheck();
  });

  await step('merge magnifier: a resized window re-fits the page, zoomed or not (lowV1)', async () => {
    const merge = mergeView();
    const mode = merge.getByRole('switch', { name: 'Page mode' });
    const label = `${basename(second)} p1`;
    const big = box(`Magnified ${label}`);
    const press = async (name, times) => {
      for (let i = 0; i < times; i++) await big.getByRole('button', { name, exact: true }).click();
    };
    // offset sizes: the room the dialog gives the page, scrollbars or not; 8 is the app's margin
    const measure = () => big.locator('.merge-preview-page').evaluate((el) => {
      const { width, height } = el.querySelector('canvas').getBoundingClientRect();
      return {
        width, height, maxWidth: el.offsetWidth - 8, maxHeight: el.offsetHeight - 8,
        bars: el.offsetWidth > el.clientWidth && el.offsetHeight > el.clientHeight,
      };
    });
    // fits: neither side is over its room and one side fills it
    const fits = (what) => until(what, async () => {
      const m = await measure();
      assert(Math.abs(Math.max(m.width - m.maxWidth, m.height - m.maxHeight)) < 3, JSON.stringify(m));
      return true;
    });
    const cdp = await page.context().newCDPSession(page);
    // deviceScaleFactor 0: keep the screen's own, only the window size changes
    const resize = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });

    await mode.check();
    try {
      await resize(1100, 750);
      await merge.getByRole('button', { name: `Magnify ${label}`, exact: true }).click();
      await fits('opened: fits');
      await resize(900, 560);
      await fits('smaller window: fits');
      await resize(1024, 700);
      await fits('bigger window: fits');
      await mkdir('shots', { recursive: true });
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: `shots/lowV1-${scheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });

      await press('Zoom in', 4);
      await until('zoomed: both scrollbars', async () => (await measure()).bars);
      await press('Zoom out', 4);
      await fits('zoomed in and back: still fits');
      // resized while the zoomed page has scrollbars: they must not shrink the fit
      await press('Zoom in', 4);
      await until('zoomed again: both scrollbars', async () => (await measure()).bars);
      await resize(900, 560);
      await press('Zoom out', 4);
      await fits('resized while zoomed: still fits');
      await page.screenshot({ path: 'shots/lowV1-resized.png' });
      await press('Close', 1);
      await big.waitFor({ state: 'hidden' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
    await mode.uncheck();
  });

  await step('merge Preview: a resized window re-fits the page, sharp at the new screen scale (lowV3)', async () => {
    const merge = mergeView();
    const mode = merge.getByRole('switch', { name: 'Page mode' });
    const name = basename(first), label = `${name} p1`;
    const cdp = await page.context().newCDPSession(page);
    const resize = (width, height, deviceScaleFactor) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    // fits: neither side is over its room and one side fills it; sharp: one canvas pixel per screen pixel
    const fits = (what, dialog, room) => until(what, async () => {
      const m = await dialog.locator('.merge-preview-page').evaluate((el, magnifier) => {
        const canvas = el.querySelector('canvas'), { width, height } = canvas.getBoundingClientRect();
        const [maxWidth, maxHeight] = magnifier ? [el.offsetWidth - 8, el.offsetHeight - 8] : [innerWidth - 96, innerHeight - 130];
        return { width, height, maxWidth, maxHeight, pixels: canvas.width, dpr: devicePixelRatio };
      }, room === 'magnifier');
      assert(Math.abs(Math.max(m.width - m.maxWidth, m.height - m.maxHeight)) < 3 && Math.abs(m.pixels - m.width * m.dpr) < 2, JSON.stringify(m));
      return true;
    });
    try {
      await resize(1100, 750, 1);
      const card = merge.getByRole('listitem', { name, exact: true });
      await card.getByRole('button', { name: `Preview ${name}` }).click();
      const preview = box(`Preview ${name}`);
      await fits('Preview opened: fits', preview);
      await resize(900, 480, 1);
      await fits('Preview, smaller window: fits', preview);
      await mkdir('shots', { recursive: true });
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: `shots/lowV3-${scheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });
      await rescale(page, cdp, 900, 480, 2);
      await fits('Preview, another screen scale: fits and sharp', preview);
      await resize(1024, 700, 2);
      await fits('Preview, bigger window at that scale: fits and sharp', preview);
      await page.screenshot({ path: 'shots/lowV3-1024.png' });
      await page.keyboard.press('Escape');
      await preview.waitFor({ state: 'hidden' });

      await resize(1100, 750, 1);
      await mode.check();
      await merge.getByRole('button', { name: `Magnify ${label}`, exact: true }).click();
      const big = box(`Magnified ${label}`);
      await fits('magnifier opened: fits', big, 'magnifier');
      await rescale(page, cdp, 1100, 750, 2);
      await fits('magnifier, another screen scale: fits and sharp', big, 'magnifier');
      await resize(900, 560, 2);
      await fits('magnifier, smaller window at that scale: fits and sharp', big, 'magnifier');
      await big.getByRole('button', { name: 'Close', exact: true }).click();
      await big.waitFor({ state: 'hidden' });
      await mode.uncheck();
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
  });

  await step('merge card: thumbnail and Preview show page 1 rotation, Reset puts it back', async () => {
    const merge = mergeView();
    const mode = merge.getByRole('switch', { name: 'Page mode' });
    const card = (file) => merge.getByRole('listitem', { name: basename(file), exact: true });
    const label = `${basename(second)} p1`;
    const big = box(`Magnified ${label}`);
    // the fixture pages are portrait: turned, a picture is landscape. The card is in view, else it is not drawn.
    const drawn = (what, canvas, wide) => until(what, async () => {
      assert.equal(await canvas.evaluate((el) => el.width > el.height, null, { timeout: 500 }), wide);
      return true;
    });
    const cardDrawn = async (what, file, wide) => {
      await card(file).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await drawn(what, card(file).locator('.merge-thumb canvas'), wide);
    };
    const preview = async (what, file, wide) => {
      await card(file).getByRole('button', { name: `Preview ${basename(file)}` }).click();
      const dialog = box(`Preview ${basename(file)}`);
      await drawn(what, dialog.locator('canvas'), wide);
      if (what === 'Preview turned') {
        for (const scheme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: scheme });
          await page.screenshot({ path: `shots/vmerge-c2-preview-${scheme}.png` });
        }
        await page.emulateMedia({ colorScheme: null });
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
    };

    await cardDrawn('card portrait at first', second, false);
    await mode.check();
    // turned while the card is still portrait, so a card that follows page 2 shows (lowV1)
    await merge.getByRole('button', { name: `Rotate 90° ${basename(second)} p2` }).click();
    await cardDrawn('page 2 does not decide the card', second, false);
    await merge.getByRole('button', { name: `Magnify ${label}`, exact: true }).click();
    await big.getByRole('button', { name: 'Rotate left', exact: true }).click();
    await drawn('magnifier turned', big.locator('canvas'), true);
    await big.getByRole('button', { name: 'Close', exact: true }).click();
    await big.waitFor({ state: 'hidden' });
    await cardDrawn('magnifier Rotate left turns the card', second, true);
    await preview('Preview turned', second, true);

    await merge.getByRole('button', { name: `Rotate 90° ${basename(first)} p1` }).click();
    await cardDrawn('row tile rotate turns the card', first, true);

    await mkdir('shots', { recursive: true });
    await card(first).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `shots/vmerge-c2-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
    try {
      await card(first).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: 'shots/vmerge-c2-1024.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }

    await merge.getByRole('button', { name: 'Reset', exact: true }).click();
    await cardDrawn('Reset: first card back', first, false);
    await cardDrawn('Reset: second card back', second, false);
    await preview('Preview back after Reset', second, false);
    await mode.uncheck();
  });

  await step('merge tab: file cards, live drag, preview, Reset / Restart, ask on close', async () => {
    await page.keyboard.press('Control+Shift+M');
    const merge = mergeView();
    const card = (file) => merge.getByRole('listitem', { name: basename(file), exact: true });
    const range = merge.getByRole('textbox', { name: `Page range for ${basename(second)}` });
    await order('files as added', first, second);

    // side by side, thumbnail drawn, name below it, preview + trash above, no up / down arrows
    await card(second).locator('canvas').waitFor();
    await card(first).locator('canvas').waitFor();
    const [a, b] = [await card(first).boundingBox(), await card(second).boundingBox()];
    assert(Math.abs(a.y - b.y) < 1 && b.x >= a.x + a.width, `cards are not side by side: ${JSON.stringify([a, b])}`);
    const y = async (selector) => (await card(first).locator(selector).first().boundingBox()).y;
    assert(await y('.merge-actions') < await y('.merge-thumb') && await y('.merge-thumb') < await y('strong'), 'icons, thumbnail, name');
    assert.equal(await merge.getByRole('button', { name: /^Move / }).count(), 0);

    // keyboard reorder, sort, then Reset: added order, every page, the box unchanged, no question
    await card(second).focus();
    await page.keyboard.press('Control+ArrowLeft');
    await order('Ctrl+Left moves the card', second, first);
    await merge.getByRole('button', { name: 'Reset', exact: true }).click();
    await order('Reset: added order', first, second);
    await until('Reset: all pages again', async () => await range.inputValue() === '1-2');
    assert.equal(await merge.getByRole('checkbox', { name: 'Bookmark per file' }).isChecked(), true);
    await merge.getByRole('button', { name: 'Sort Z–A' }).click();
    await order('Z-A', second, first);
    await merge.getByRole('button', { name: 'Sort A–Z' }).click();
    await order('A-Z', first, second);

    // live drag: the other card shifts while the button is still down
    const from = await card(first).locator('.merge-thumb').boundingBox();
    const to = await card(second).locator('.merge-thumb').boundingBox();
    // Esc mid-drag cancels the drag: the old order comes back (lowV1)
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await page.mouse.move(to.x + to.width / 2 + 2, to.y + to.height / 2);
    await order('shifted before Esc', second, first);
    await page.keyboard.press('Escape');
    await order('Esc mid-drag: the old order is back', first, second);
    await page.mouse.up();
    await order('still the old order after the button is up', first, second);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await page.mouse.move(to.x + to.width / 2 + 2, to.y + to.height / 2);
    await order('shifted before the drop', second, first);
    await page.mouse.up();
    await order('kept after the drop', second, first);

    await card(first).getByRole('button', { name: `Preview ${basename(first)}` }).click();
    await box(`Preview ${basename(first)}`).locator('canvas').waitFor();
    await page.keyboard.press('Escape');
    await box(`Preview ${basename(first)}`).waitFor({ state: 'hidden' });

    assert(await merge.evaluate((el) => {
      const event = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    }), 'Ctrl+P on the Merge tab must be prevented');
    await page.keyboard.press('Escape');
    await merge.waitFor(); // Esc does nothing

    // shots: light, dark, and a 1024 px window
    await mkdir('shots', { recursive: true });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `shots/vmerge-a-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
    try {
      await page.screenshot({ path: 'shots/vmerge-a-1024.png' });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    }

    // Closing V (WM_CLOSE) with files in the Merge tab asks "Discard merge?" after the tabs box; Cancel keeps the window.
    const [primary] = children.keys();
    execFileSync('taskkill.exe', ['/PID', String(primary.pid)], { windowsHide: true });
    await box(/^Close all \d+ tabs\?$/).getByRole('button', { name: 'Close all' }).click();
    await box('Discard merge?').getByRole('button', { name: 'Cancel' }).click();
    await order('window and merge still there', second, first);

    // trash, then closing the tab: Cancel keeps it, Discard closes it, a new one starts empty
    await card(second).getByRole('button', { name: `Remove ${basename(second)}` }).click();
    await order('trash removes the card', first);
    await page.keyboard.press('Control+w');
    await box('Discard merge?').getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await mergeTabs().count(), 1);
    await merge.getByRole('button', { name: 'Restart', exact: true }).click();
    await box('Remove all files?').getByRole('button', { name: 'Cancel' }).click();
    await order('Restart cancelled', first);
    await page.keyboard.press('Control+w');
    await box('Discard merge?').getByRole('button', { name: 'Discard' }).click();
    await until('Merge tab closed', async () => await mergeTabs().count() === 0);
    await page.locator('#merge').click();
    assert.equal(await merge.locator('ol li').count(), 0);
    assert.equal(await merge.getByRole('checkbox', { name: 'Bookmark per file' }).isChecked(), false);
    await page.keyboard.press('Control+w'); // empty: no question
    await until('empty Merge tab closed', async () => await mergeTabs().count() === 0);
  });

  await step('Ctrl+Shift+D requests a ProjectD.exe pick', async () => {
    assert.equal(await page.locator('body').getAttribute('data-v-pick'), null);
    await page.keyboard.press('Control+Shift+D');
    await page.locator('body[data-v-pick="1"]').waitFor();
  });

  await step('Ctrl+P prints one img per page, 1:1, portrait and landscape; afterprint frees them', async () => {
    await launch(exe, mixed);
    await page.getByRole('tab', { selected: true }).getByText(basename(mixed), { exact: true }).waitFor();
    await rendered(page, 1);
    await page.evaluate(() => { window.printCalls = 0; window.print = () => { window.printCalls++; }; });
    const imgCount = () => page.locator('#print-root img').count();

    // nothing to print on the Merge tab
    await page.locator('#merge').click();
    await mergeView().waitFor();
    await page.keyboard.press('Control+p');
    // a print job shows this line at once; its pages and its window.print() come later
    assert.equal(await page.locator('#msgs').getByText(/^Preparing print/).count(), 0, 'the Merge tab started a print');
    assert.equal(await imgCount(), 0);
    assert.equal(await page.evaluate(() => window.printCalls), 0);
    await page.keyboard.press('Control+w');
    await mergeView().waitFor({ state: 'hidden' });
    // a Ctrl+P that does print: one call in all means the Merge tab's press gave none (lowV1)
    await page.keyboard.press('Control+p');
    await until("printCalls 1: the viewer's press only", () => page.evaluate(() => window.printCalls === 1));
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));

    for (const press of [() => page.keyboard.press('Control+p'), () => page.locator('#print').click()]) {
      const before = await page.evaluate(() => window.printCalls);
      await press();
      await until('window.print called', () => page.evaluate((n) => window.printCalls === n + 1, before));
      const sheets = await page.locator('#print-root img').evaluateAll((imgs) => imgs.map((img) => {
        const style = getComputedStyle(img);
        return { w: Math.round(parseFloat(style.width) * 0.75), h: Math.round(parseFloat(style.height) * 0.75), px: [img.naturalWidth, img.naturalHeight], src: img.src };
      }));
      assert.deepEqual(sheets.map(({ w, h }) => [w, h]), [[288, 360], [360, 288], [288, 360]]);
      assert.deepEqual(sheets.map(({ px }) => px), [[1200, 1500], [1500, 1200], [1200, 1500]]); // 300 dpi
      const css = await page.evaluate(() => [...document.head.querySelectorAll('style')].map((s) => s.textContent).join('\n'));
      assert.match(css, /@page p0\{size:288pt 360pt;margin:0\}/);
      assert.match(css, /@page p1\{size:360pt 288pt;margin:0\}/);
      await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
      assert.equal(await imgCount(), 0);
      // the CSP allows img-src blob: but not fetch(blob:), so a revoked URL is told by an <img> that no longer loads
      assert.equal(await page.evaluate((src) => new Promise((done) => {
        const img = new Image();
        img.onload = () => done('open');
        img.onerror = () => done('revoked');
        img.src = src;
      }), sheets[0].src), 'revoked');
    }
  });

  await step('open a 1000-page PDF', async () => {
    const start = performance.now();
    await launch(exe, large);
    await page.getByRole('tab', { selected: true }).getByText(basename(large), { exact: true }).waitFor();
    await until("#count is '1000'", async () => await page.locator('#count').textContent() === '1000');
    await rendered(page, 1);
    timing('1000-page open', start);

    await page.locator('#merge').click();
    const merge = mergeView();
    // the tab starts empty: add the 1000 pages by a drop
    const data = await page.evaluateHandle((bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], '1000-pages.pdf', { type: 'application/pdf' }));
      return transfer;
    }, (await readFile(large)).toString('base64'));
    await merge.dispatchEvent('drop', { dataTransfer: data });
    await merge.locator('.merge-info').filter({ hasText: '1000 pages' }).waitFor();
    const pagesStart = performance.now();
    await merge.getByRole('switch', { name: 'Page mode' }).check();
    const grid = merge.getByRole('group', { name: 'Pages of 1000-pages.pdf' });
    await grid.locator('canvas').first().waitFor();
    timing('1000-page page mode to first thumbnail', pagesStart);
    await until('1000 page items', async () => await grid.getByRole('listitem').count() === 1000);
    assert(await grid.locator('canvas').count() < 1000);
    await page.keyboard.press('Control+w');
    await box('Discard merge?').getByRole('button', { name: 'Discard' }).click();
    await merge.waitFor({ state: 'hidden' });
  });

  await step('scroll to page 1000', async () => {
    const start = performance.now();
    const pageNumber = page.locator('#page');
    await pageNumber.fill('1000');
    await pageNumber.press('Enter');
    await rendered(page, 1000);
    await until("#page value '1000'", async () => await pageNumber.inputValue() === '1000');
    timing('Scroll to page 1000', start);
  });

  await step('horizontal wheel', async () => {
    const view = page.locator('#view');
    const max = await view.evaluate((el) => {
      for (let i = 0; i < 8; i++) document.querySelector('#zin').click();
      el.scrollLeft = 0;
      return el.scrollWidth - el.clientWidth;
    });
    assert(max >= 128, 'zoomed page must overflow horizontally');
    await view.dispatchEvent('wheel', { deltaX: 80, cancelable: true, bubbles: true });
    await page.waitForFunction(() => document.querySelector('#view').scrollLeft === 80);
    await view.dispatchEvent('wheel', { deltaY: 3, deltaMode: 1, shiftKey: true, cancelable: true, bubbles: true });
    await page.waitForFunction(() => document.querySelector('#view').scrollLeft === 128);
  });

  await step('print over 100 pages is 150 dpi; Esc and a tab switch cancel preparing', async () => {
    const msgs = page.locator('#msgs'), calls = () => page.evaluate(() => window.printCalls);
    const printsBefore = await calls();
    for (const cancel of [() => page.keyboard.press('Escape'), () => page.locator('#tabs .tab:not(.on) .tl').first().click()]) {
      await page.keyboard.press('Control+p');
      await msgs.getByText(/^Preparing print \d+ \/ 1000, 150 dpi \(over 100 pages\)$/).waitFor();
      await cancel();
      await msgs.getByText('Print cancelled').waitFor();
      assert.equal(await page.locator('#print-root img').count(), 0);
      assert.equal(await msgs.getByText(/^Preparing print/).count(), 0);
      await msgs.getByRole('button', { name: 'Dismiss' }).click();
      await page.getByRole('tab').getByText(basename(large), { exact: true }).click(); // back to the 1000 pages
    }
    assert.equal(await calls(), printsBefore);
  });

  await step('instant tab switching: last 5 tabs stay drawn; the ⚙ toggle frees them', async () => {
    const names = [1, 2, 3, 4, 5, 6].map((n) => `kept${n}.pdf`);
    const open = async (name) => {
      await launch(exe, await fixture(join(root, name), 2));
      await page.getByRole('tab', { selected: true }).getByText(name, { exact: true }).waitFor();
      await rendered(page, 1);
    };
    // The switch and the count happen in one task: nothing has had time to paint.
    const canvasesAfterSwitch = (name) => page.evaluate((name) => {
      [...document.querySelectorAll('#tabs .tl')].find((b) => b.textContent === name).click();
      return document.querySelectorAll('#pages .pg canvas').length;
    }, name);
    const closeTabByName = (name) => page.evaluate((name) => {
      [...document.querySelectorAll('#tabs .tab')].find((t) => t.querySelector('.tl').textContent === name).querySelector('.tx').click();
    }, name);
    const setting = async (on) => {
      const menu = page.locator('#settings-menu');
      await menu.locator('summary').click();
      await page.locator('#instant-tabs').setChecked(on);
      await page.keyboard.press('Escape');
      assert.equal(await menu.evaluate((el) => el.open), false, 'Esc closes the ⚙ menu');
    };

    await open(names[0]);
    await open(names[1]);
    assert.equal(await canvasesAfterSwitch(names[0]), 2, 'A -> B -> A: A is drawn the moment it is shown');
    await rendered(page, 1);
    for (const name of names.slice(2)) await open(name); // kept: 6, 5, 4, 3, 1 (the 1st is the 5th); the 2nd is the oldest, freed by the 6th
    assert.equal(await canvasesAfterSwitch(names[0]), 2, 'the 5th most recent tab is kept');
    await rendered(page, 1);
    assert.equal(await canvasesAfterSwitch(names[1]), 0, 'the oldest tab was freed when the 6th came');
    await rendered(page, 1);

    // kept now: 2, 1, 6, 5, 4. Closing 1 takes it off the list, so showing 3 frees nothing.
    await closeTabByName(names[0]);
    await canvasesAfterSwitch(names[2]);
    await rendered(page, 1);
    assert.equal(await canvasesAfterSwitch(names[3]), 2, 'a closed tab leaves the list: nobody was freed for the 3rd');
    await rendered(page, 1);

    // toggle off: the kept background tabs are freed at once; leaving a tab frees it like before
    await setting(false);
    assert.equal(await page.evaluate(() => localStorage.getItem('v.instantTabs')), '0');
    assert.equal(await canvasesAfterSwitch(names[5]), 0, 'background tab freed by the toggle');
    await rendered(page, 1);
    assert.equal(await canvasesAfterSwitch(names[3]), 0, 'toggle off: the tab left was freed');
    await rendered(page, 1);
    await setting(true);
    assert.equal(await page.evaluate(() => localStorage.getItem('v.instantTabs')), '1');
    await page.locator('#settings-menu summary').click();
    await page.locator('#view').click(); // click outside closes it too
    assert.equal(await page.locator('#settings-menu').evaluate((el) => el.open), false);
    await canvasesAfterSwitch(names[5]);
    await rendered(page, 1);
    assert.equal(await canvasesAfterSwitch(names[3]), 2, 'toggle on again: the tab left stays drawn');
  });

  await step('launch with a 2-page TIFF: both pages drawn, Open in D off, Ctrl+P prints 2 pages', async () => {
    const tiff = join(root, 'scan.tif');
    await writeFile(tiff, makeTiff([{ w: 300, h: 400, rgb: [20, 60, 160] }, { w: 400, h: 300, gray: 50, packBits: true }]));
    await launch(exe, tiff);
    await page.getByRole('tab', { selected: true }).getByText('scan.tif', { exact: true }).waitFor();
    await until("#count is '2'", async () => await page.locator('#count').textContent() === '2');
    await rendered(page, 1);
    await rendered(page, 2);
    assert.equal(await page.locator('#open-in-d').isDisabled(), true);
    const before = await page.evaluate(() => window.printCalls);
    await page.keyboard.press('Control+p');
    // the failure says how far the print got
    await until('window.print called', async () => {
      const got = await page.evaluate(() => ({ printCalls: window.printCalls, imgs: document.querySelectorAll('#print-root img').length,
        msgs: document.querySelector('#msgs').textContent, visibility: document.visibilityState, focused: document.hasFocus() }));
      assert(got.printCalls === before + 1, `got ${JSON.stringify({ before, ...got })}`);
      return true;
    });
    assert.equal(await page.locator('#print-root img').count(), 2);
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  });

  await step('Save as: Current page writes a 1-page PDF with the view turn; bad range, own path, .tif and Merge tabs refused (T23)', async () => {
    const button = page.locator('#save-as'), box = page.locator('#save-as-ask'), save = box.getByRole('button', { name: 'Save', exact: true });
    const selected = (name) => page.getByRole('tab', { selected: true }).getByText(name, { exact: true }).waitFor();
    const target = join(root, 'out', 'saved.pdf');
    const shape = async () => (await PDFDocument.load(await readFile(target))).getPages().map((p) => [p.getWidth(), p.getRotation().angle]);
    const off = async (what) => {
      assert.equal(await button.isDisabled(), true, `${what}: the icon is enabled`);
      for (const key of ['Control+s', 'Control+Shift+S']) {
        await page.keyboard.press(key);
        assert.equal(await box.isVisible(), false, `${what}: ${key} opened the box`);
      }
    };

    await selected('scan.tif'); // left by the step before
    await off('a .tif tab');
    assert.equal(await button.getAttribute('title'), 'Save as works for PDF and .ai files');
    await page.locator('#merge').click();
    await mergeView().waitFor();
    await off('the Merge tab');
    await page.keyboard.press('Control+w');
    await mergeView().waitFor({ state: 'hidden' });

    await launch(exe, await fixture(join(root, 'save-source.pdf'), 3, [2]));
    await selected('save-source.pdf');
    await rendered(page, 1);
    assert.equal(await button.isDisabled(), false);
    await page.keyboard.press('Control+]'); // view turn 90
    await page.locator('#page').fill('2');
    await page.locator('#page').press('Enter');
    await until("page box is '2'", async () => await page.locator('#page').inputValue() === '2');

    await button.click();
    await box.waitFor();
    assert.equal(await button.isDisabled(), true, 'enabled while a Save as runs');
    await box.getByRole('textbox', { name: 'Page range' }).fill('9');
    assert.equal(await box.getByRole('alert').textContent(), 'Use page numbers from 1 to 3, e.g. 1, 3-5.');
    assert.equal(await save.isDisabled(), true, 'Save is enabled with a bad range');
    await page.keyboard.press('Enter');
    assert.equal(await box.isVisible(), true, 'Enter saved a bad range');
    const cdp = await page.context().newCDPSession(page);
    try {
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: `shots/T23-${scheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
      await page.screenshot({ path: 'shots/T23-1024.png' });
      assert.equal(await page.locator('.bar').evaluate((el) => el.getBoundingClientRect().height), 40, 'the toolbar wraps at 1024px');
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await page.emulateMedia({ colorScheme: null });
    }
    await box.getByRole('radio', { name: 'Current page (2)' }).check();
    assert.equal(await box.getByRole('alert').textContent(), '');
    await box.getByRole('checkbox', { name: 'Keep view rotation' }).check();
    await save.click();
    await page.locator('#msgs').getByText('Saved saved.pdf', { exact: true }).waitFor();
    assert.deepEqual(await shape(), [[360, 90]], 'page 2 alone, turned like the view');
    await checkMerged(target, 1);
    await selected('save-source.pdf'); // the tab stays on the original
    assert.equal(await button.isDisabled(), false);

    // the last choices come back; saving the copy over itself is refused
    await launch(exe, target);
    await selected('saved.pdf');
    await rendered(page, 1);
    const before = await readFile(target);
    await page.keyboard.press('Control+s');
    await box.waitFor();
    assert.equal(await box.getByRole('radio', { name: 'Current page (1)' }).isChecked(), true);
    assert.equal(await box.getByRole('checkbox', { name: 'Keep view rotation' }).isChecked(), true);
    assert.equal(await box.getByRole('checkbox', { name: 'Keep bookmarks' }).isChecked(), true);
    await page.keyboard.press('Enter');
    await page.locator('#msgs').getByText('Choose a different save location. saved.pdf is the open file.').waitFor();
    assert((await readFile(target)).equals(before), 'the open file was written');
    await page.keyboard.press('Control+s');
    await box.waitFor();
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'hidden' });
    assert.equal(await button.isDisabled(), false);
  });

  if (timingPdf) await step('time viewer with --pdf', async () => {
    await launch(exe, timingPdf);
    await page.getByRole('tab', { selected: true }).getByText(basename(timingPdf), { exact: true }).waitFor();
    await page.locator('.pg canvas').first().waitFor();
    await viewerTimings(page);
  });
} catch (error) {
  console.error(error.message);
  // The only skip: a CI runner with no WebView2 runtime at all (registry says so); every other failure stays red.
  if (error.webview2Missing && process.env.GITHUB_ACTIONS === 'true') console.log('SKIP real window: WebView2 runtime is not installed on this runner');
  else process.exitCode = 1;
} finally {
  if (root) {
    try {
      await step('cleanup', async () => {
        try {
          for (const [child, closed] of children) {
            if (child.pid && child.exitCode === null && child.signalCode === null) {
              const killed = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
              if (killed.status !== 0) child.kill();
            }
            await closed;
          }
          await browser?.close();
        } finally {
          await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
        }
      });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
