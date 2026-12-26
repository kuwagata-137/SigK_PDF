'use strict';

// 注釈を /Annots から外す層（spec-4-1 確定事項27）。op-annotate.js から切り出した
// （FreeText が加わって 200 行を超えたため。spec-4-2 確定事項28）。
//
// remove[] は pdf.js の id（"86R"。オブジェクト番号と世代）である。辞書の読みは
// pdf-tree-reader.js の pick に寄せる。

const { pick } = require('./pdf-tree-reader.js');

// pdf.js の id を { num, gen } に読む。"86R" は世代 0、"86R2" は世代 2。
function parseRef(id) {
  const match = /^(\d+)R(\d*)$/.exec(String(id ?? ''));
  if (match === null)
    return null;
  return { num: Number(match[1]), gen: match[2] === '' ? 0 : Number(match[2]) };
}

function sameRef(ref, target) {
  return ref?.objectNumber === target.num && ref?.generationNumber === target.gen;
}

function annotsOf(page, context, PDFName) {
  const annots = context.lookup(page.node.get(PDFName.of('Annots')));
  return typeof annots?.asArray === 'function' ? annots : null;
}

// 1 つの参照とポップアップをコンテキストから消し、外観の参照を appearances へ集める（消すのは dropUnused）。消し忘れると孤児が
// 残り、保存のたびに膨らむ（spec-4-1 事前調査 C）。フォントは消さない（他の注釈と
// 共有かもしれない。spec-4-2 確定事項24）。
function deleteAnnot(context, ref, appearances) {
  const annot = context.lookup(ref);
  // 外観の辞書（/AP）・状態ごとの辞書・流れは、どれも間接参照のことがある。
  const own = new Set();
  const ap = pick(annot, '/AP');
  const take = (value) => {
    if (typeof value?.objectNumber !== 'number')
      return value;
    own.add(value.toString());
    return context.lookup(value);
  };
  // 外観の流れと、その中で使うフォーム・画像（docs/07 決定115 ⑤）。
  const seen = new Set();
  const stack = [];
  for (const [, value] of take(ap)?.entries?.() ?? []) {
    const look = take(value);
    stack.push(...(typeof look?.entries === 'function' ? look.entries().map(([, state]) => take(state)) : [look]));
  }
  while (stack.length > 0) {
    const look = stack.pop();
    if (look?.dict === undefined || seen.has(look))
      continue;
    seen.add(look);
    const inner = take(pick(take(pick(look.dict, '/Resources')), '/XObject'));
    for (const [, value] of inner?.entries?.() ?? [])
      stack.push(take(value));
    stack.push(take(pick(look.dict, '/SMask')));
  }
  appearances.push(...own);
  const popup = pick(annot, '/Popup');
  if (typeof popup?.objectNumber === 'number')
    context.delete(popup);
  context.delete(ref);
  return popup;
}

// 値の中から直接指している参照を into に集める（指す先までは辿らない）。
function collectRefs(value, into) {
  if (typeof value?.objectNumber === 'number')
    into.add(value.toString());
  else if (typeof value?.asArray === 'function')
    value.asArray().forEach((item) => collectRefs(item, into));
  else if (typeof value?.entries === 'function')
    value.entries().forEach(([, item]) => collectRefs(item, into));
  else if (typeof value?.dict?.entries === 'function')
    collectRefs(value.dict, into);
}

// 外した注釈の外観のうち、ほかから使われていないものだけを消す。同じスタンプを複数置く PDF では、注釈が外観を共有していて、無条件に
// 消すと残した注釈まで見えなくなっていた（docs/07 決定113 ⑮）。
function dropUnused(context, appearances) {
  if (appearances.length === 0)
    return;
  // 辞書 → 状態の辞書 → 流れの順に使われなくなるので、消えるものが無くなるまで見直す。
  let rest = new Set(appearances);
  for (let before = Infinity; rest.size > 0 && rest.size < before;) {
    before = rest.size;
    const used = new Set();
    for (const [, value] of context.enumerateIndirectObjects())
      collectRefs(value, used);
    const unused = new Set([...rest].filter((name) => !used.has(name)));
    for (const [ref] of context.enumerateIndirectObjects()) {
      if (unused.has(ref.toString()))
        context.delete(ref);
    }
    rest = new Set([...rest].filter((name) => used.has(name)));
  }
}

// remove[] の注釈を全ページの /Annots から外す。無いものは黙って飛ばす。
function removeAnnotations(doc, remove, tools) {
  const { PDFName } = tools;
  const targets = remove.map(parseRef).filter((ref) => ref !== null);
  if (targets.length === 0)
    return 0;
  const context = doc.context;
  const appearances = [];
  let removed = 0;
  for (const page of doc.getPages()) {
    const annots = annotsOf(page, context, PDFName);
    if (annots === null)
      continue;
    const kept = [];
    const popups = [];
    for (const ref of annots.asArray()) {
      const hit = typeof ref?.objectNumber === 'number' && targets.some((target) => sameRef(ref, target));
      if (!hit) {
        kept.push(ref);
        continue;
      }
      removed += 1;
      const popup = deleteAnnot(context, ref, appearances);
      if (popup !== undefined)
        popups.push(popup);
    }
    // 消した注釈のポップアップも同じ /Annots に並んでいるので外す。
    const remaining = kept.filter((ref) => !popups.some((popup) => sameRef(ref, { num: popup.objectNumber, gen: popup.generationNumber })));
    if (remaining.length !== annots.asArray().length)
      page.node.set(PDFName.of('Annots'), context.obj(remaining));
  }
  dropUnused(context, appearances);
  return removed;
}

module.exports = { parseRef, sameRef, annotsOf, deleteAnnot, removeAnnotations };
