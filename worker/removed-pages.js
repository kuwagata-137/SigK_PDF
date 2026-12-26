'use strict';

// モザイクのある保存で、削除したページの中身を消す（docs/07 決定113 ⑫）。save-apply.js が applyPlan のあとに呼ぶ。
//
// モザイクのある保存は、根から辿れない中身を消す（orphan-objects.js。spec-4b-6b 確定事項22）。しかし、削除したページも、リンクや
// /OpenAction の行き先・構造ツリー・入力欄などから辿れることがあり、そのときは文字が残っていた。辿る元は種類が多く、1 つずつ外すと
// 漏れるので、ページの辞書を空にする。ページの外から辿れる 2 つ（構造ツリーの要素と、入力欄）は別に外す。
// pdf-lib は require しない（tools で受け取る）。

const { dropPageFromStructTree } = require('./struct-tree-page.js');

const MAX_DEPTH = 64;

function createCleaner(doc, { PDFName, PDFDict, PDFArray, PDFRef, PDFNumber }) {
  const ctx = doc.context;
  const key = (text) => PDFName.of(text);
  const resolve = (value) => (value instanceof PDFRef ? ctx.lookup(value) : value);

  function annotsOf(page) {
    const annots = resolve(page.node.get(key('Annots')));
    return annots instanceof PDFArray ? annots.asArray().filter((ref) => ref instanceof PDFRef).map(String) : [];
  }

  // fields から gone の欄を外した並び。子が残らない親も外す。
  function prune(fields, gone, depth = 0) {
    return fields.filter((ref) => {
      if (gone.has(String(ref)))
        return false;
      const field = resolve(ref);
      const kids = field instanceof PDFDict ? resolve(field.get(key('Kids'))) : undefined;
      if (!(kids instanceof PDFArray) || kids.size() === 0 || depth >= MAX_DEPTH)
        return true;
      const kept = prune(kids.asArray(), gone, depth + 1);
      if (kept.length !== kids.size())
        field.set(key('Kids'), ctx.obj(kept));
      return kept.length > 0;
    });
  }

  function dropFields(gone) {
    const form = resolve(doc.catalog.get(key('AcroForm')));
    if (!(form instanceof PDFDict) || gone.size === 0)
      return;
    // /CO は計算の順。外した欄を指したままだと、そこから辿れて残る。
    for (const name of ['Fields', 'CO']) {
      const list = resolve(form.get(key(name)));
      if (list instanceof PDFArray)
        form.set(key(name), ctx.obj(prune(list.asArray(), gone)));
    }
  }

  function structParentsOf(page) {
    const value = resolve(page.node.get(key('StructParents')));
    return value instanceof PDFNumber ? value.asNumber() : undefined;
  }

  function blank(page) {
    for (const [name] of page.node.entries()) {
      if (name !== key('Type'))
        page.node.delete(name);
    }
  }

  return { annotsOf, dropFields, structParentsOf, blank };
}

// removed は削除したページ（PDFPage）、kept は残したページ。
function eraseRemovedPages(doc, removed, kept, tools) {
  if (removed.length === 0)
    return;
  const cleaner = createCleaner(doc, tools);
  const alive = new Set(kept.flatMap((page) => cleaner.annotsOf(page)));
  cleaner.dropFields(new Set(removed.flatMap((page) => cleaner.annotsOf(page)).filter((ref) => !alive.has(ref))));
  for (const page of removed) {
    dropPageFromStructTree(doc, page.ref, cleaner.structParentsOf(page), tools);
    cleaner.blank(page);
  }
}

module.exports = { eraseRemovedPages };
