// save-as.js — T23 "Save as": a small options box (Pages, Keep view rotation, Keep bookmarks), then the Windows save dialog.
// V edits no file: the copy is written by merge.js from the open document, and the tab stays on the original.
import { isTiff } from './ai-file.js';
import { mergePdfs, parsePageRange } from './merge.js';
import { saveFilters } from './merge-ui.js';

/** A tab with an open PDF or .ai document (not a .tif, a failed file or the Merge tab). */
export const canSaveAs = (tab) => Boolean(tab?.doc) && !isTiff(tab.name);

export const defaultName = (name) => `${name.replace(/\.(pdf|ai)$/i, '')} copy.pdf`;

/** The 0-based pages to write. `pages` is 'all', 'current' or 'range'; throws the inline message for a bad or empty range. */
export function pickPages({ pages, range }, current, count) {
  if (pages === 'current') return [current];
  if (pages !== 'range') return Array.from({ length: count }, (_, i) => i);
  const picked = parsePageRange(range, count);
  if (!picked.length) throw new Error(`Use page numbers from 1 to ${count}, e.g. 1, 3-5.`);
  return picked;
}

/** The copy's bytes. `file` is { name, pdf (pdf.js document) or bytes }; `rot` is the view's turn, `current` the page on screen. */
export async function saveBytes(file, choice, { current, count, rot }) {
  // T23b: nothing to change, so the original file (forms, layers, title stay).
  if (choice.pages === 'all' && !choice.rotation && choice.bookmarks) return file.bytes ?? file.pdf.getData();
  const rotate = choice.rotation ? rot : 0;
  const pages = pickPages(choice, current, count).map((pageIndex) => ({ file, pageIndex, rotate }));
  return mergePdfs(pages, { bookmarkPerFile: false, keepBookmarks: choice.bookmarks, keepTitle: true });
}

const KEY = 'v.saveAs';
function lastChoice() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY)) ?? {}; }
  catch (error) { console.warn('Read Save as choices', error); }
  return {
    pages: ['current', 'range'].includes(saved.pages) ? saved.pages : 'all',
    range: typeof saved.range === 'string' ? saved.range : '',
    rotation: saved.rotation === true,
    bookmarks: saved.bookmarks !== false,
  };
}

/** The options box. ask(current, count) resolves { pages, range, rotation, bookmarks }, or null (Cancel, Esc, backdrop). */
export function createSaveAsOptions() {
  const el = (tag, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' });
  const input = (type) => Object.assign(el('input'), { type });
  const row = (...parts) => { const label = el('label'); label.append(...parts); return label; };
  const dialog = el('dialog'), box = el('div'), title = el('h2', 'Save as'), buttons = el('div');
  const all = input('radio'), now = input('radio'), some = input('radio'), range = input('text'), message = el('p');
  const rotation = input('checkbox'), bookmarks = input('checkbox'), ok = el('button', 'Save'), cancel = el('button', 'Cancel');
  const nowText = el('span');
  dialog.id = 'save-as-ask';
  title.id = 'save-as-title';
  dialog.setAttribute('aria-labelledby', title.id);
  for (const radio of [all, now, some]) radio.name = 'save-as-pages';
  range.placeholder = '1-3, 7';
  range.setAttribute('aria-label', 'Page range');
  message.setAttribute('role', 'alert');
  ok.className = 'acc';
  const pages = el('fieldset');
  pages.append(el('legend', 'Pages'), row(all, ' All'), row(now, nowText), row(some, ' Range ', range), message);
  buttons.append(ok, cancel);
  box.append(title, pages, row(rotation, ' Keep view rotation'), row(bookmarks, ' Keep bookmarks'), buttons);
  dialog.append(box);
  document.body.append(dialog);

  let done = null, current = 0, count = 0;
  const choice = () => ({ pages: some.checked ? 'range' : now.checked ? 'current' : 'all', range: range.value, rotation: rotation.checked, bookmarks: bookmarks.checked });
  const check = () => {
    let bad = '';
    try { pickPages(choice(), current, count); }
    catch (error) { bad = error.message; }
    message.textContent = bad;
    ok.disabled = Boolean(bad);
  };
  const answer = (value) => {
    dialog.close();
    done?.(value);
    done = null;
  };
  for (const radio of [all, now, some]) radio.onchange = check;
  range.onfocus = range.oninput = () => { some.checked = true; check(); };
  ok.onclick = () => {
    const value = choice();
    try { localStorage.setItem(KEY, JSON.stringify(value)); }
    catch (error) { console.warn('Save Save as choices', error); }
    answer(value);
  };
  cancel.onclick = () => answer(null);
  dialog.oncancel = (event) => { event.preventDefault(); answer(null); }; // Esc
  dialog.onclick = (event) => { if (event.target === dialog) answer(null); };
  dialog.onkeydown = (event) => {
    event.stopPropagation(); // no Ctrl+W / Ctrl+Tab under the box
    if (event.ctrlKey && !event.altKey && ['p', 's'].includes(event.key.toLowerCase())) event.preventDefault(); // else WebView2 prints / saves the app UI
    if (event.key === 'Enter' && event.target.tagName === 'INPUT') { event.preventDefault(); ok.click(); } // a disabled button ignores it
  };

  const ask = (page, total) => {
    if (dialog.open) return Promise.resolve(null);
    current = page;
    count = total;
    const last = lastChoice();
    ({ all, current: now, range: some })[last.pages].checked = true;
    range.value = last.range;
    rotation.checked = last.rotation;
    bookmarks.checked = last.bookmarks;
    nowText.textContent = ` Current page (${page + 1})`;
    check();
    dialog.showModal();
    (ok.disabled ? range : ok).focus();
    return new Promise((resolve) => { done = resolve; });
  };
  ask.open = () => dialog.open;
  return ask;
}

/** Options, bytes, Windows dialog, write. Resolves the saved path, or null when cancelled; throws with the text to show. */
export async function saveAs(tauri, tab, ask) {
  const t = tab.doc, current = Math.max(0, t.sel), count = t.doc.pages.length;
  const choice = await ask(current, count);
  if (!choice) return null;
  const bytes = await saveBytes({ name: tab.name, pdf: t.pdf }, choice, { current, count, rot: t.rot });
  let target = await tauri.core.invoke('test_save_target');
  if (target === null) {
    const name = defaultName(tab.name);
    const defaultPath = tab.path ? await tauri.path.join(await tauri.path.dirname(tab.path), name) : name;
    target = await tauri.dialog.save({ defaultPath, filters: saveFilters });
  }
  if (!target) return null;
  // shortcut: compare known paths, use filesystem identity if alias detection is needed.
  const pathKey = async (path) => (await tauri.path.normalize(path)).replaceAll('/', '\\').toLowerCase();
  if (tab.path && await pathKey(tab.path) === await pathKey(target)) {
    throw new Error(`Choose a different save location. ${tab.name} is the open file.`);
  }
  await tauri.fs.writeFile(target, bytes);
  return target;
}
