import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts } from 'pdf-lib';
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
  await tab.waitForFunction(() => CSS.highlights.get('pdf-find-current')?.size);
  const hit = await tab.evaluate(() => {
    const r = [...CSS.highlights.get('pdf-find-current')][0].getBoundingClientRect(), c = document.querySelector('.pg canvas').getBoundingClientRect();
    return [r.left - c.left, r.right - c.left];
  });
  const word = [0, 6].map((n) => (LEFT + advance(fonts[0], TEXT.indexOf('Number') + n)) * 8 / 3); // canvas px per point at 200%
  assert.ok(hit.every((x, i) => Math.abs(x - word[i]) <= 2), `find hit ${hit} vs the drawn word ${word}`);
});
