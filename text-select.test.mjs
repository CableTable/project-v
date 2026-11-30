import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { chromium } from 'playwright';
import { pressAction, selectedText } from './web/text-select.js';

// two spans on one line (x 10-50 and 70-120, y 0-10), one on the next line
const rects = [{ left: 10, right: 50, top: 0, bottom: 10 }, { left: 70, right: 120, top: 0, bottom: 10 }, { left: 10, right: 40, top: 20, bottom: 30 }];

test('press on a span selects', () => {
  assert.equal(pressAction(30, 5, rects), 'select');
  assert.equal(pressAction(20, 25, rects), 'select');
});

test('press in a word gap (<= the line height) selects', () => {
  const words = [{ left: 10, right: 50, top: 0, bottom: 10 }, { left: 58, right: 100, top: 0, bottom: 10 }];
  assert.equal(pressAction(54, 5, words), 'select');
  assert.equal(pressAction(54, 5, [...words, { left: 200, right: 250, top: 0, bottom: 10 }]), 'select'); // nearest spans decide
});

test('word gap: exactly the line height selects, far spans listed first do not decide, a short left span uses the taller right one', () => {
  const span = (left, right, top = 0, bottom = 10) => ({ left, right, top, bottom });
  assert.equal(pressAction(55, 5, [span(10, 50), span(60, 100)]), 'select'); // gap 10 == height 10
  assert.equal(pressAction(55, 5, [span(10, 50), span(61, 100)]), 'pan'); // gap 11
  assert.equal(pressAction(55, 5, [span(0, 5), span(10, 50), span(200, 250), span(58, 100)]), 'select'); // far left and far right listed before the near ones
  assert.equal(pressAction(55, 2, [span(10, 50, 0, 4), span(58, 100)]), 'select'); // superscript left (4 high), gap 8 <= 10
});

test('press in a column gap (wider than the line height) pans', () => {
  assert.equal(pressAction(60, 5, rects), 'pan'); // 20 wide, line 10 high
});

test('press on empty page, past a line end or with no text pans', () => {
  assert.equal(pressAction(130, 5, rects), 'pan'); // right of the last span
  assert.equal(pressAction(5, 5, rects), 'pan'); // left of the first span
  assert.equal(pressAction(60, 15, rects), 'pan'); // between lines
  assert.equal(pressAction(60, 25, rects), 'pan'); // right of a one-span line
  assert.equal(pressAction(30, 5, []), 'pan'); // scanned page / grey area
});

const line = (str, hasEOL, sel) => ({ str, hasEOL, sel });

test('copy: hasEOL is a line break, page end is a line break', () => {
  const page1 = [line('Hello', false, [0, 5]), line(' world', true, [0, 6]), line('next', false, [0, 4]), line('', true, null)];
  const page2 = [line('Page two', true, [0, 4])];
  assert.equal(selectedText([page1, page2]), 'Hello world\nnext\nPage');
});

test('copy: an empty EOL item counts only inside the selection', () => {
  const items = [line('ab', false, [1, 2]), line('', true, null), line('cd', false, [0, 1]), line('', true, null), line('ef', false, null), line('', true, null)];
  assert.equal(selectedText([items]), 'b\nc');
});

test('copy: a selection ending at a line end has no trailing break; no text = nothing', () => {
  assert.equal(selectedText([[line('one', true, [0, 3]), line('two', false, null)]]), 'one');
  assert.equal(selectedText([[], [line('x', true, null)]]), '');
});

test('copy: a page with no selected text adds no blank line', () => {
  assert.equal(selectedText([[line('a', true, [0, 1])], [], [line('b', false, [0, 1])]]), 'a\nb');
});

// T21: the real app in Edge (installed on Windows; CI downloads no Playwright browser). W has almost no side bearings: its ink is the run's edge.
const TEXT = 'W Part Number: S-444-08050 W', LEFT = 20, SIZE = 14, TYPES = { html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript' };

/** The web app in Edge; `open` gives a new tab with the PDF (base64) dropped on it. */
async function startApp(t) {
  const server = createServer(async (req, res) => {
    try {
      const body = await readFile(new URL('./web' + new URL(req.url, 'http://x').pathname, import.meta.url));
      res.writeHead(200, { 'content-type': TYPES[req.url.split('.').pop()] ?? 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const browser = await chromium.launch({ channel: 'msedge' });
  t.after(() => browser.close());
  const open = async (data) => {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await tab.goto(`http://127.0.0.1:${server.address().port}/index.html`);
    await tab.evaluate((b64) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 't21.pdf'));
      document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, data);
    return tab;
  };
  return { browser, open };
}

// most real PDFs embed their fonts: pdf.js then sends no bold / black flag, only the font's name
test('T21b: an embedded bold font gets a bold span, a regular one does not', { timeout: 60_000 }, async (t) => {
  const { browser, open } = await startApp(t);
  const printer = await browser.newPage();
  await printer.setContent('<p style="font:bold 20px Arial">Heading</p><p style="font:20px Arial">Plain</p>');
  const tab = await open((await printer.pdf()).toString('base64'));
  await tab.waitForSelector('.find-text-layer span');
  const spans = await tab.locator('.find-text-layer span').evaluateAll((els) => els.map((s) => [s.textContent, s.style.fontWeight]));
  assert.deepEqual(spans, [['Heading', 'bold'], ['Plain', '']]);
});

test('T21: text layer boxes match the drawn glyphs, a selection paints no text of its own, copy = the dragged text', { timeout: 60_000 }, async (t) => {
  const pdf = await PDFDocument.create(), page = pdf.addPage([300, 100]);
  const fonts = [await pdf.embedFont(StandardFonts.HelveticaBold), await pdf.embedFont(StandardFonts.TimesRoman), await pdf.embedFont(StandardFonts.TimesRomanBold)];
  fonts.forEach((font, k) => page.drawText(TEXT, { x: LEFT, y: [70, 30, 50][k], size: SIZE, font }));
  const advance = (font, chars) => [...TEXT.slice(0, chars)].reduce((w, ch) => w + font.widthOfTextAtSize(ch, SIZE), 0); // per glyph: drawText kerns nothing
  const data = Buffer.from(await pdf.save()).toString('base64');

  const tab = await (await startApp(t)).open(data);

  const spans = tab.locator('.find-text-layer span');
  for (const zoom of [1, 2.8125, 2]) { // 2.8125 = 281% (3.75 canvas px per point); 200% last for the Find check below
    await tab.evaluate((width) => { // Fit width of a view this wide is exactly the zoom
      const view = document.getElementById('view');
      Object.assign(view.style, { flex: 'none', width: width + view.offsetWidth - view.clientWidth + 'px' });
      document.getElementById('fitw').click();
    }, 400 * zoom + 24);
    await tab.waitForFunction((width) => Math.abs(document.querySelector('.pg canvas')?.width - width) <= 1 && document.querySelector('.find-text-layer span'), 400 * zoom);
    assert.equal(await tab.locator('#zoom').textContent(), Math.round(zoom * 100) + '%');
    assert.equal(await spans.count(), 3);

    const runs = await spans.evaluateAll((els) => els.map((span) => {
      const canvas = span.closest('.pg').querySelector('canvas'), c = canvas.getBoundingClientRect(), box = span.getBoundingClientRect();
      const k = canvas.width / c.width, top = Math.floor((box.top - c.top) * k), height = Math.ceil(box.height * k);
      const px = canvas.getContext('2d').getImageData(0, top, canvas.width, height).data;
      let left = Infinity, right = -1;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] > 160) continue; // not at least a third ink
        const x = (i / 4) % canvas.width;
        left = Math.min(left, x);
        right = Math.max(right, x + 1);
      }
      return { box: { left: box.left - c.left, width: box.width }, ink: { left: left / k, width: (right - left) / k }, color: getComputedStyle(span).color };
    }));
    for (const [k, { box, ink, color }] of runs.entries()) {
      // at 281% the drawn ink is over 1 px off the box even without T21b: compare with the PDF's run width there, within 2 px
      // (pdf.js's own Times spans, regular too, come out 1.9 px narrow)
      const big = zoom === 2.8125, want = big ? { left: LEFT * 3.75, width: advance(fonts[k], TEXT.length) * 3.75 } : ink;
      assert.ok(Math.abs(box.left - want.left) <= 1 && Math.abs(box.width - want.width) <= (big ? 2 : 1), `zoom ${zoom}, font ${k}: span ${JSON.stringify(box)} vs glyphs ${JSON.stringify(want)}`);
      assert.equal(color, 'rgba(0, 0, 0, 0)');
    }

    // T21b: every inner glyph edge of the bold runs sits where the canvas draws that glyph
    for (const k of [0, 2]) {
      const off = (await spans.nth(k).evaluate((span) => {
        const left = span.closest('.pg').querySelector('canvas').getBoundingClientRect().left, range = document.createRange();
        return Array.from({ length: span.textContent.length - 1 }, (_, i) => {
          range.setStart(span.firstChild, i + 1);
          range.collapse(true);
          return range.getBoundingClientRect().left - left;
        });
      })).map((x, i) => x - (LEFT + advance(fonts[k], i + 1)) * 400 * zoom / 300);
      const worst = off.reduce((w, d, i) => (Math.abs(d) > Math.abs(off[w]) ? i : w), 0);
      assert.ok(Math.abs(off[worst]) <= 2, `zoom ${zoom}, font ${k}: worst inner glyph edge ${off[worst].toFixed(2)} px at char ${worst + 1}`);
    }

    for (const [k, font] of fonts.entries()) {
      // drag across "Number", at where the PDF puts those glyphs on the canvas
      const c = await tab.locator('.pg canvas').boundingBox(), span = await spans.nth(k).boundingBox();
      const x = (chars) => c.x + (LEFT + advance(font, chars)) * c.width / 300, y = span.y + span.height / 2;
      const from = TEXT.indexOf('Number');
      await tab.mouse.move(x(from) + 1, y);
      await tab.mouse.down();
      await tab.mouse.move(x(from + 6) - 1, y, { steps: 5 });
      await tab.mouse.up();
      const copied = await tab.evaluate(() => {
        const clipboardData = new DataTransfer();
        document.dispatchEvent(new ClipboardEvent('copy', { clipboardData, cancelable: true }));
        return clipboardData.getData('text/plain');
      });
      assert.equal(copied, 'Number', `zoom ${zoom}, font ${k}`);

      // with the canvas hidden only the highlight is left: one flat colour, no glyphs in a browser font
      const picked = await tab.evaluate(() => { const r = getSelection().getRangeAt(0).getBoundingClientRect(); return { x: r.x + 1, y: r.y + 1, width: r.width - 2, height: r.height - 2 }; });
      await tab.locator('.pg canvas').evaluate((el) => { el.style.visibility = 'hidden'; });
      const shot = (await tab.screenshot({ clip: picked })).toString('base64');
      await tab.locator('.pg canvas').evaluate((el) => { el.style.visibility = ''; });
      const [spread, red] = await tab.evaluate(async (b64) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + b64;
        await img.decode();
        const canvas = new OffscreenCanvas(img.width, img.height), ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const px = ctx.getImageData(0, 0, img.width, img.height).data;
        const channels = [0, 1, 2].map((ch) => Array.from({ length: px.length / 4 }, (_, i) => px[i * 4 + ch]));
        return [Math.max(...channels.map((v) => Math.max(...v) - Math.min(...v))), px[0]];
      }, shot);
      assert.ok(spread <= 8, `zoom ${zoom}, font ${k}: the selection paints text of its own (colour spread ${spread})`); // 2: blend dithering
      assert.ok(red < 230, 'the highlight shows');
    }
  }

  // T21b: Find draws on the rescaled bold span (the first hit is the bold Helvetica run, still at 200%)
  await tab.click('#find');
  await tab.fill('#find-query', 'Number');
  const hit = await (await tab.waitForFunction(() => {
    if (!CSS.highlights.get('pdf-find-current')?.size) return null;
    const r = [...CSS.highlights.get('pdf-find-current')][0].getBoundingClientRect(), c = document.querySelector('.pg canvas').getBoundingClientRect();
    return [r.left - c.left, r.right - c.left];
  })).jsonValue();
  const word = [0, 6].map((n) => (LEFT + advance(fonts[0], TEXT.indexOf('Number') + n)) * 8 / 3); // canvas px per point at 200%
  assert.ok(hit.every((x, i) => Math.abs(x - word[i]) <= 2), `find hit ${hit} vs the drawn word ${word}`);
});

// T22: rotate view. Every page is 300 x 100 pt with a black square in its top-left corner; the last one is 300 x 200.
test('T22: Ctrl+] / Ctrl+[ and the two buttons turn every page and thumbnail, the page stays on top, a fit re-fits', { timeout: 120_000 }, async (t) => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 120; i++) pdf.addPage([300, i === 119 ? 200 : 100]).drawRectangle({ x: 0, y: i === 119 ? 170 : 70, width: 30, height: 30 });
  const data = Buffer.from(await pdf.save()).toString('base64');
  const { open } = await startApp(t);
  const tab = await open(data);

  const size = () => tab.locator('.pg').first().evaluate((el) => [el.offsetWidth, el.offsetHeight]);
  const corner = () => tab.locator('.pg canvas').first().evaluate((c) => { // which corner of the first page is black
    const at = (x, y) => c.getContext('2d').getImageData(x ? c.width - 6 : 5, y ? c.height - 6 : 5, 1, 1).data[0] < 128;
    return [['top-left', at(0, 0)], ['top-right', at(1, 0)], ['bottom-right', at(1, 1)], ['bottom-left', at(0, 1)]].filter(([, black]) => black).map(([name]) => name).join();
  });
  const is = async (w, h, black, what) => {
    let got;
    for (let n = 0; n < 50; n++) { // the turned canvas is painted a moment later
      got = [await size(), await tab.locator('.pg canvas').count() ? await corner() : ''];
      if (String(got) === String([[w, h], black])) return;
      await tab.waitForTimeout(100);
    }
    assert.deepEqual(got, [[w, h], black], what);
  };

  await tab.waitForSelector('.pg canvas');
  await is(400, 133, 'top-left', 'as opened');
  await tab.keyboard.press('Control+BracketRight');
  await is(133, 400, 'top-right', 'Ctrl+] turns clockwise');
  assert.deepEqual(await tab.locator('.tp').first().evaluate((el) => [el.offsetWidth, el.offsetHeight]), [96, 288], 'thumbnail box');
  await tab.waitForFunction(() => { const c = document.querySelector('.tp canvas'); return c && c.height > c.width; }, null, { timeout: 5000 });
  await tab.waitForFunction(() => [...document.querySelectorAll('.tp')].at(-1).offsetHeight === 144, null, { timeout: 5000 }); // the 300 x 200 page, its size read after open, is turned too
  await tab.keyboard.press('Control+BracketLeft');
  await is(400, 133, 'top-left', 'Ctrl+[ turns back');
  await tab.keyboard.press('Control+BracketLeft');
  await is(133, 400, 'bottom-left', 'Ctrl+[ turns counter-clockwise');
  await tab.click('#rotr');
  await is(400, 133, 'top-left', 'the right button');
  await tab.click('#rotl');
  await is(133, 400, 'bottom-left', 'the left button');
  await tab.click('#rotr');
  for (let i = 0; i < 2; i++) await tab.keyboard.press('Control+BracketRight');
  await is(400, 133, 'bottom-right', '180');
  for (let i = 0; i < 2; i++) await tab.keyboard.press('Control+BracketRight');
  await is(400, 133, 'top-left', '4 presses = 0');

  // a German "+" key is BracketRight: it stays zoom in
  await tab.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: '+', code: 'BracketRight', ctrlKey: true, cancelable: true })));
  assert.deepEqual([await tab.textContent('#zoom'), (await size())[0] > (await size())[1]], ['125%', true]);
  await tab.keyboard.press('Control+-');

  // the current page stays at the top, a fixed zoom stays
  await tab.fill('#page', '3');
  await tab.press('#page', 'Enter');
  const onTop = (i = 2) => tab.evaluate((i) => Math.round(document.querySelector(`.pg[data-i="${i}"]`).getBoundingClientRect().top - document.getElementById('view').getBoundingClientRect().top), i);
  // page 3 is wider than tall as opened: wait until a key press has turned it (or turned it back)
  const turnedIs = (down) => tab.waitForFunction((down) => {
    const p = document.querySelector('.pg[data-i="2"]');
    return p && (p.offsetHeight > p.offsetWidth) === down;
  }, down, { timeout: 5000 });
  for (const turn of ['Control+BracketRight', 'Control+BracketLeft']) {
    await tab.keyboard.press(turn);
    await turnedIs(turn === 'Control+BracketRight');
    assert.deepEqual([await onTop(), await tab.inputValue('#page'), await tab.textContent('#zoom')], [12, '3', '100%'], turn);
  }
  await tab.setViewportSize({ width: 700, height: 720 }); // narrow: a fit of the turned (100 pt wide) page stays under the 500% cap
  for (const [button, side] of [['#fitw', 'Width'], ['#fitp', 'Height']]) {
    await tab.click(button);
    await tab.fill('#page', '3'); // the fit itself zooms about the view centre
    await tab.press('#page', 'Enter');
    const before = await tab.textContent('#zoom'), page = await tab.inputValue('#page'); // the page box: with several pages in view it need not be the one typed
    await tab.keyboard.press('Control+BracketRight');
    await turnedIs(true);
    const gap = await tab.evaluate((side) => document.getElementById('view')['client' + side] - document.querySelector('.pg[data-i="2"]')['offset' + side], side);
    const after = await tab.textContent('#zoom');
    assert.ok(Math.abs(gap - 24) <= 1 && after !== before, `${button} after a turn: ${gap} px left over, zoom ${before} -> ${after}`);
    assert.deepEqual([await tab.inputValue('#page'), await onTop(page - 1)], [page, 12], `${button}: page`);    await tab.keyboard.press('Control+BracketLeft');
    await turnedIs(false);
  }

  // not kept on reopen; no document, no turning
  await tab.keyboard.press('Control+BracketRight');
  await turnedIs(true);
  await tab.keyboard.press('Control+w');
  await tab.waitForFunction(() => document.getElementById('rotl').disabled && document.getElementById('rotr').disabled, null, { timeout: 5000 });
  assert.deepEqual([await tab.isDisabled('#rotl'), await tab.isDisabled('#rotr')], [true, true]);
  const again = await open(data);
  await again.waitForSelector('.pg canvas');
  assert.deepEqual(await again.locator('.pg').first().evaluate((el) => [el.offsetWidth, el.offsetHeight]), [400, 133]);
});

test('T22: on a page turned 90 degrees the text layer sits on the glyphs; select, copy, Find and pan work', { timeout: 60_000 }, async (t) => {
  const pdf = await PDFDocument.create(), page = pdf.addPage([300, 100]);
  const fonts = [await pdf.embedFont(StandardFonts.HelveticaBold), await pdf.embedFont(StandardFonts.Helvetica)];
  const BASE = [70, 30]; // baselines; turned clockwise a baseline y is the distance from the left edge and the text runs down
  fonts.forEach((font, k) => page.drawText(TEXT, { x: LEFT, y: BASE[k], size: SIZE, font }));
  const along = (font, chars) => (LEFT + [...TEXT.slice(0, chars)].reduce((w, ch) => w + font.widthOfTextAtSize(ch, SIZE), 0)) * 4 / 3; // css px at 100%
  const tab = await (await startApp(t)).open(Buffer.from(await pdf.save()).toString('base64'));
  await tab.waitForSelector('.find-text-layer span');
  await tab.keyboard.press('Control+BracketRight');
  await tab.waitForFunction(() => { const c = document.querySelector('.pg canvas'); return c && c.height > c.width && document.querySelectorAll('.find-text-layer span').length === 2; }, null, { timeout: 5000 });

  const spans = tab.locator('.find-text-layer span');
  const runs = await spans.evaluateAll((els) => els.map((span) => {
    const canvas = span.closest('.pg').querySelector('canvas'), c = canvas.getBoundingClientRect(), box = span.getBoundingClientRect();
    const k = canvas.width / c.width, x = Math.floor((box.left - c.left) * k), w = Math.ceil(box.width * k);
    const px = canvas.getContext('2d').getImageData(x, 0, w, canvas.height).data;
    let top = Infinity, bottom = -1;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i] > 160) continue;
      const y = Math.floor(i / 4 / w);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
    const ky = canvas.height / c.height; // not k: the canvas size is rounded up per side
    return { box: [box.top - c.top, box.height], ink: [top / ky, (bottom - top) / ky] };
  }));
  for (const [k, { box, ink }] of runs.entries()) assert.ok(box.every((v, i) => Math.abs(v - ink[i]) <= 1), `font ${k}: span ${box} vs glyphs ${ink}`);

  const from = TEXT.indexOf('Number');
  for (const [k, font] of fonts.entries()) {
    const c = await tab.locator('.pg canvas').boundingBox(), span = await spans.nth(k).boundingBox(), x = span.x + span.width / 2;
    await tab.mouse.move(x, c.y + along(font, from) + 1);
    await tab.mouse.down();
    await tab.mouse.move(x, c.y + along(font, from + 6) - 1, { steps: 5 });
    await tab.mouse.up();
    const copied = await tab.evaluate(() => {
      const clipboardData = new DataTransfer();
      document.dispatchEvent(new ClipboardEvent('copy', { clipboardData, cancelable: true }));
      return clipboardData.getData('text/plain');
    });
    assert.equal(copied, 'Number', `font ${k}`);
  }

  // between the two (now vertical) lines is a column gap: the press pans
  const c = await tab.locator('.pg canvas').boundingBox();
  await tab.mouse.move(c.x + 55 * 4 / 3, c.y + along(fonts[0], from));
  await tab.mouse.down();
  const panning = await tab.locator('#view').evaluate((el) => el.classList.contains('panning'));
  await tab.mouse.up();
  assert.equal(panning, true, 'a press between two turned lines pans');

  await tab.click('#find');
  await tab.fill('#find-query', 'Number');
  const hit = await (await tab.waitForFunction(() => {
    if (!CSS.highlights.get('pdf-find-current')?.size) return null;
    const r = [...CSS.highlights.get('pdf-find-current')][0].getBoundingClientRect(), c = document.querySelector('.pg canvas').getBoundingClientRect();
    return [r.top - c.top, r.bottom - c.top];
  })).jsonValue();
  const word = [from, from + 6].map((n) => along(fonts[0], n));
  assert.ok(hit.every((y, i) => Math.abs(y - word[i]) <= 2), `find hit ${hit} vs the drawn word ${word}`);
});

test('T22b: a page with its own /Rotate 90: select-or-pan follows the page turn plus the view turn', { timeout: 60_000 }, async (t) => {
  const pdf = await PDFDocument.create(), page = pdf.addPage([300, 100]);
  page.setRotation(degrees(90));
  const sans = await pdf.embedFont(StandardFonts.Helvetica), serif = await pdf.embedFont(StandardFonts.TimesRoman);
  // two runs on one line with a word gap (two fonts: two spans), a second line closer than a line height below
  page.drawText('Hello', { x: LEFT, y: 60, size: SIZE, font: sans });
  page.drawText('World', { x: LEFT + sans.widthOfTextAtSize('Hello', SIZE) + 8, y: 60, size: SIZE, font: serif });
  page.drawText('Second line', { x: LEFT, y: 40, size: SIZE, font: sans });
  const tab = await (await startApp(t)).open(Buffer.from(await pdf.save()).toString('base64'));
  const box = (text) => tab.locator('.find-text-layer span', { hasText: text }).boundingBox();
  const laidOut = (down) => tab.waitForFunction((down) => {
    const c = document.querySelector('.pg canvas'), s = document.querySelector('.find-text-layer span')?.getBoundingClientRect();
    return c && s && (c.height > c.width) === down && (s.height > s.width) === down;
  }, down, { timeout: 5000 });
  const press = async (x, y, to) => {
    await tab.mouse.move(x, y);
    await tab.mouse.down();
    const panning = await tab.locator('#view').evaluate((el) => el.classList.contains('panning'));
    if (to) await tab.mouse.move(...to, { steps: 5 });
    await tab.mouse.up();
    return panning;
  };

  await laidOut(true); // view turn 0: the lines run down the screen
  await tab.keyboard.press('Control+BracketRight');
  await laidOut(false); // 180 in all: level lines
  const [upper, lower] = [await box('Hello'), await box('Second')].sort((a, b) => a.y - b.y);
  assert.ok(lower.y - upper.y - upper.height > 1, `no room between the lines: ${JSON.stringify([upper, lower])}`);
  assert.equal(await press((await box('Hello')).x + 5, (upper.y + upper.height + lower.y) / 2), true, 'a press between two lines pans');

  await tab.keyboard.press('Control+BracketLeft');
  await laidOut(true);
  const hello = await box('Hello'), world = await box('World'), x = hello.x + hello.width / 2;
  // just before "World": past pdf.js's own space span, so only the word-gap rule can choose select (Chromium itself highlights nothing from bare gap)
  assert.equal(await press(x, world.y - 2), false, 'a press in a word gap selects');
  assert.equal(await press(x, hello.y + 2, [x, world.y + world.height - 1]), false);
  assert.match(await tab.evaluate(() => String(getSelection())), /Wor/, 'a drag along the line selects text');
});

test('T22c: a drag from a bare word gap selects from the nearest character, at every view turn, with and without /Rotate', { timeout: 120_000 }, async (t) => {
  const { open } = await startApp(t);
  const got = [], want = [];
  for (const own of [0, 90]) {
    const pdf = await PDFDocument.create(), page = pdf.addPage([300, 100]);
    page.setRotation(degrees(own));
    const sans = await pdf.embedFont(StandardFonts.Helvetica), serif = await pdf.embedFont(StandardFonts.TimesRoman);
    page.drawText('Hello', { x: LEFT, y: 60, size: SIZE, font: sans });
    page.drawText('World', { x: LEFT + sans.widthOfTextAtSize('Hello', SIZE) + 8, y: 60, size: SIZE, font: serif });
    page.drawText('Second line', { x: LEFT, y: 40, size: SIZE, font: sans });
    const tab = await open(Buffer.from(await pdf.save()).toString('base64'));
    for (const view of [0, 90, 180, 270]) {
      if (view) await tab.keyboard.press('Control+BracketRight');
      const total = (own + view) % 360, down = total % 180 === 90, back = total >= 180;
      await tab.waitForFunction((down) => {
        const c = document.querySelector('.pg canvas'), s = document.querySelector('.find-text-layer span')?.getBoundingClientRect();
        return c && s && (c.height > c.width) === down && (s.height > s.width) === down && document.querySelector('.find-text-layer').textContent.includes('Second');
      }, down, { timeout: 5000 });
      const box = await tab.locator('.find-text-layer span', { hasText: 'World' }).boundingBox();
      const [from, size] = down ? [box.y, box.height] : [box.x, box.width];
      const at = (d) => { const a = back ? from + size - d : from + d; return down ? [box.x + box.width / 2, a] : [a, box.y + box.height / 2]; }; // d px along the line from the start of "World"
      const hit = (point) => tab.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return el.matches('span') ? el.textContent : null; }, point);
      assert.equal(await hit(at(-2)), null, 'the press is in bare gap');
      const drag = async (to, press = at(-2)) => {
        await tab.mouse.move(...press);
        await tab.mouse.down();
        await tab.mouse.move(...to, { steps: 5 });
        await tab.mouse.up();
        return tab.evaluate(() => String(getSelection()));
      };
      const forth = await drag(at(size - 1));
      const hello = await tab.locator('.find-text-layer span', { hasText: 'Hello' }).boundingBox();
      const start = down ? [box.x + box.width / 2, back ? hello.y + hello.height - 1 : hello.y + 1] : [back ? hello.x + hello.width - 1 : hello.x + 1, box.y + box.height / 2];
      const back2 = (await drag(start)).trim();
      const gap = await tab.locator('.find-text-layer span').nth(1).boundingBox(), onSpace = [gap.x + gap.width / 2, gap.y + gap.height / 2];
      assert.equal(await hit(onSpace), ' ', 'the press is on pdf.js\'s space span');
      got.push([own, view, forth, back2, (await drag(at(size - 1), onSpace)).trim()]);
      want.push([own, view, 'World', 'Hello', 'World']);
    }
    await tab.close();
  }
  assert.deepEqual(got, want);
});

test('lowV2: a drag from a page-1 line onto a page-2 line with another /Rotate ends on that line', { timeout: 60_000 }, async (t) => {
  const pdf = await PDFDocument.create(), first = pdf.addPage([300, 100]), second = pdf.addPage([300, 100]);
  second.setRotation(degrees(90)); // its lines run down the screen
  const sans = await pdf.embedFont(StandardFonts.Helvetica), serif = await pdf.embedFont(StandardFonts.TimesRoman);
  first.drawText('Hello', { x: LEFT, y: 60, size: SIZE, font: sans });
  first.drawText('World', { x: LEFT + sans.widthOfTextAtSize('Hello', SIZE) + 8, y: 60, size: SIZE, font: serif });
  second.drawText('Short', { x: LEFT, y: 60, size: SIZE, font: sans });
  second.drawText('A much longer line beside the first one', { x: LEFT, y: 30, size: SIZE, font: sans });
  const tab = await (await startApp(t)).open(Buffer.from(await pdf.save()).toString('base64'));
  await tab.waitForFunction(() => {
    const layers = [...document.querySelectorAll('.find-text-layer')];
    return layers.length === 2 && layers[0].textContent.includes('World') && layers[1].textContent.includes('longer');
  }, null, { timeout: 5000 });
  const box = (text) => tab.locator('.find-text-layer span', { hasText: text }).boundingBox();
  const world = await box('World'), short = await box('Short'), long = await box('longer');
  // just past the end of "Short", beside the long line: only page 2's own turn makes "Short" the nearest line
  const to = [short.x + short.width / 2, short.y + short.height + 30];
  assert.ok(to[1] < long.y + long.height && to[0] > long.x + long.width, `the end point is beside the long line: ${JSON.stringify([short, long])}`);
  await tab.mouse.move(world.x - 2, world.y + world.height / 2); // bare word gap: the drag extends by hand
  await tab.mouse.down();
  await tab.mouse.move(...to, { steps: 5 });
  await tab.mouse.up();
  const end = await tab.evaluate(() => { const el = getSelection().focusNode.parentElement; return [el.closest('.pg').dataset.i, el.textContent]; });
  assert.deepEqual(end, ['1', 'Short']);
});
