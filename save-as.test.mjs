import assert from 'node:assert/strict';
import { test } from 'node:test';
import { degrees, PDFDocument, PDFHexString, PDFName } from './web/vendor/pdf-lib/pdf-lib.esm.min.mjs';
import { loadMergePdf, parsePageRange } from './web/merge.js';
import { canSaveAs, defaultName, pickPages, saveBytes } from './web/save-as.js';

const choice = (patch) => ({ pages: 'all', range: '', rotation: false, bookmarks: true, ...patch });

/** Three pages 100 / 200 / 300 wide, page 2 already turned 90, one bookmark per page ("P1".."P3"). */
async function file() {
  const doc = await PDFDocument.create();
  const pages = [100, 200, 300].map((width) => doc.addPage([width, 400]));
  pages[1].setRotation(degrees(90));
  const { context } = doc;
  const root = context.register(context.obj({ Type: 'Outlines' }));
  const refs = pages.map(() => context.nextRef());
  pages.forEach((page, i) => context.assign(refs[i], context.obj({
    Title: PDFHexString.fromText(`P${i + 1}`), Parent: root, Dest: [page.ref, 'Fit'],
    ...(i ? { Prev: refs[i - 1] } : {}), ...(i < 2 ? { Next: refs[i + 1] } : {}),
  })));
  context.lookup(root).set(PDFName.of('First'), refs[0]);
  context.lookup(root).set(PDFName.of('Last'), refs[2]);
  doc.catalog.set(PDFName.of('Outlines'), root);
  return { name: 'three.pdf', bytes: await doc.save() };
}

const shape = async (bytes) => (await PDFDocument.load(bytes)).getPages().map((p) => [p.getWidth(), p.getRotation().angle]);

async function titles(bytes) {
  const task = await loadMergePdf(bytes.slice());
  try { return (await (await task.promise).getOutline() ?? []).map((item) => item.title); }
  finally { await task.destroy(); }
}

test('save as: the page range parser takes good text and refuses bad or out of bounds text', () => {
  assert.deepEqual(parsePageRange('1-3, 7', 7), [0, 1, 2, 6]);
  assert.deepEqual(parsePageRange(' 5 , 2 - 3 ', 5), [4, 1, 2], 'the order typed');
  assert.deepEqual(parsePageRange('', 5), []);
  for (const bad of ['x', '1-', '-2', '1,,2', '1,', '3-1', '1.5', '0', '6', '4-6']) {
    assert.throws(() => parsePageRange(bad, 5), /Use page numbers from 1 to 5/, bad);
  }
  assert.throws(() => parsePageRange('1-2, 2', 5), /Enter each page only once/);
  assert.throws(() => pickPages(choice({ pages: 'range', range: '  ' }), 0, 5), /Use page numbers from 1 to 5/, 'an empty range saves nothing');
});

test('save as: All, Current page and Range write that many pages', async () => {
  const source = await file(), view = { current: 1, count: 3, rot: 0 };
  assert.deepEqual(await shape(await saveBytes(source, choice(), view)), [[100, 0], [200, 90], [300, 0]]);
  assert.deepEqual(await shape(await saveBytes(source, choice({ pages: 'current' }), view)), [[200, 90]]);
  assert.deepEqual(await shape(await saveBytes(source, choice({ pages: 'range', range: '3, 1' }), view)), [[300, 0], [100, 0]]);
});

test('save as: Keep view rotation adds the turn to each page, off leaves the pages as they were', async () => {
  const source = await file(), view = { current: 0, count: 3, rot: 270 };
  assert.deepEqual(await shape(await saveBytes(source, choice({ rotation: true }), view)), [[100, 270], [200, 0], [300, 270]]);
  assert.deepEqual(await shape(await saveBytes(source, choice({ rotation: false }), view)), [[100, 0], [200, 90], [300, 0]]);
});

test('save as: a bookmark to a left-out page is dropped; Keep bookmarks off drops all', async () => {
  const source = await file(), view = { current: 0, count: 3, rot: 0 };
  assert.deepEqual(await titles(await saveBytes(source, choice(), view)), ['P1', 'P2', 'P3'], 'no extra bookmark for the file');
  assert.deepEqual(await titles(await saveBytes(source, choice({ pages: 'range', range: '1, 3' }), view)), ['P1', 'P3']);
  assert.deepEqual(await titles(await saveBytes(source, choice({ bookmarks: false }), view)), []);
});

test('save as: which tabs can be saved, and the default name', () => {
  const doc = {};
  assert.equal(canSaveAs({ name: 'a.pdf', doc }), true);
  assert.equal(canSaveAs({ name: 'a.AI', doc }), true);
  assert.equal(canSaveAs({ name: 'a.tif', doc }), false);
  assert.equal(canSaveAs({ name: 'a.TIFF', doc }), false);
  assert.equal(canSaveAs({ name: 'broken.pdf', doc: null }), false);
  assert.equal(canSaveAs({ kind: 'merge', name: 'Merge', doc: null }), false);
  assert.equal(canSaveAs(undefined), false);
  assert.equal(defaultName('Plan A.PDF'), 'Plan A copy.pdf');
  assert.equal(defaultName('logo.ai'), 'logo copy.pdf');
});
