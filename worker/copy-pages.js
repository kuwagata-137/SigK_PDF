'use strict';

// 選んだページだけを別の文書へ複製する（docs/07 決定112 ①）。抽出・写し・分割・結合・差し込みが、copyPages を直接呼ばずにここを通る。
//
// copyPages は、ページから参照で辿れるものをすべて複製する。リンクの行き先（/Dest・/A）・入力欄の親（/Parent → /Kids → /P）・記事の
// 流れ（/B）などの先に別のページがあると、**選んでいないページの中身まで**出力に入る（実測）。ページ木に無いので画面には出ないが、
// ファイルからは読み取れる。複製のあとに、次の順で取り除く。
//
//   1. 注釈の /P を複製したページへ向け直し、入力欄は親から切り離す（見た目に要る値は親から写す）。
//   2. 今回の複製で増えた、選んでいないページと、選んだページに無い入力欄・書き込みと、構造ツリーを null にする。参照だけ残して消すと、あとの編集で同じ番号が
//      別のものに使われ、リンクがそこを指すので、番号は null で埋めておく。
//   3. 複製したページの /Resources を、使う名前だけに絞る（resource-narrow.js）。複数のページが 1 つの /Resources を共有する PDF では、
//      選んでいないページだけが使う画像やフォームも、そこから辿れて残るため（docs/07 決定114 ①）。
//   4. 呼ぶ側の掃除（clean）のあと、複製したページから辿れなくなったものを消す。
//   5. 残ったレイヤーの表示・非表示を、複製先の文書へ写す（layer-settings.js）。
//
// pdf-lib は require しない。テストは node_modules、配布物は vendor の pdf-lib を使い、型が別になるので、形で見分ける。

// 入力欄が親から受け継ぐ値（ISO 32000-1 の表 220・222・228〜232）。/V は値、/DA は文字の見た目。
const INHERITED_FIELD_KEYS = new Set(['/FT', '/Ff', '/V', '/DV', '/DA', '/Q', '/DS', '/RV', '/MaxLen', '/Opt', '/TU', '/T']);
const MAX_FIELD_DEPTH = 64;

const { narrowPages } = require('./resource-narrow.js');
const { tagLayers, takeCopies, copySettings } = require('./layer-settings.js');

const isRef = (value) => Number.isInteger(value?.objectNumber) && Number.isInteger(value?.generationNumber);
const isDict = (value) => typeof value?.entries === 'function' && typeof value?.get === 'function' && typeof value?.asArray !== 'function';
const isArray = (value) => typeof value?.asArray === 'function';

function entryOf(dict, name) {
  if (!isDict(dict))
    return undefined;
  return dict.entries().find(([key]) => key.asString() === name);
}

function pick(dict, name) {
  return entryOf(dict, name)?.[1];
}

function has(dict, name) {
  return entryOf(dict, name) !== undefined;
}

function nameOf(context, dict, name) {
  return context.lookup(pick(dict, name))?.asString?.();
}

// ページ・ページ木・カタログ。/Type の無いページは、中身（/Contents）と資源か用紙を持つ辞書として見分ける（注釈の /Contents は文字で、
// 資源も用紙も持たない）。
function isPageLike(context, dict) {
  const type = nameOf(context, dict, '/Type');
  if (type === '/Page' || type === '/Pages' || type === '/Catalog')
    return true;
  return type === undefined && has(dict, '/Contents') && (has(dict, '/Resources') || has(dict, '/MediaBox'));
}

function isField(dict) {
  return has(dict, '/FT') || (has(dict, '/T') && has(dict, '/Kids'));
}

// 構造ツリーの根と要素（/Type は省ける）。リンクの行き先（/SD）から木の全体が辿れ、ほかのページの読み上げの文字が付いてくる。
function isStructure(context, dict) {
  const type = nameOf(context, dict, '/Type');
  if (type !== undefined)
    return type === '/StructTreeRoot' || type === '/StructElem';
  // /S と /P は、動画や音声の再生の辞書（Rendition）にもある（決定115 ③）。親をたどって構造ツリーに着くものだけを要素とみなす。
  const seen = new Set();
  for (let node = dict; isDict(node) && !seen.has(node); node = context.lookup(pick(node, '/P'))) {
    seen.add(node);
    const own = nameOf(context, node, '/Type');
    if (own !== undefined)
      return own === '/StructTreeRoot' || own === '/StructElem';
    if (!has(node, '/S'))
      return false;
  }
  return false;
}

// 書き込みの辞書か。選んだページに無いものは、表示を切り替えるリンク（/Hide）などから辿れるほかのページのもの（決定115 ④）。
function isAnnotation(dict) {
  return has(dict, '/Subtype') && has(dict, '/Rect');
}

function annotationsOf(context, page) {
  const annots = context.lookup(pick(page.node, '/Annots'));
  return isArray(annots) ? annots.asArray() : [];
}

// 入力欄を親から切り離す。親には、ほかのページの欄とその値がぶら下がっている。
function detachField(context, widget) {
  let parent = context.lookup(pick(widget, '/Parent'));
  for (let depth = 0; isDict(parent) && depth < MAX_FIELD_DEPTH; depth += 1) {
    for (const [key, value] of parent.entries()) {
      if (INHERITED_FIELD_KEYS.has(key.asString()) && !has(widget, key.asString()))
        widget.set(key, value);
    }
    parent = context.lookup(pick(parent, '/Parent'));
  }
  const link = entryOf(widget, '/Parent');
  if (link !== undefined)
    widget.delete(link[0]);
}

// 選んだページに付いている注釈を整え、その辞書の集まりを返す。
function settleAnnotations(context, pages) {
  const kept = new Set();
  for (const page of pages) {
    for (const item of annotationsOf(context, page)) {
      const annot = context.lookup(item);
      if (!isDict(annot))
        continue;
      kept.add(annot);
      const owner = entryOf(annot, '/P');
      if (owner !== undefined)
        annot.set(owner[0], page.ref);
      if (nameOf(context, annot, '/Subtype') === '/Widget')
        detachField(context, annot);
      // ページの /Annots に並んでいないポップアップと返信先も、その書き込みの一部として残す。
      for (const key of ['/Popup', '/IRT']) {
        const partner = context.lookup(pick(annot, key));
        if (isDict(partner))
          kept.add(partner);
      }
    }
  }
  return kept;
}

function reachableFrom(context, starts) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length > 0) {
    const value = stack.pop();
    if (isRef(value)) {
      const key = value.toString();
      if (seen.has(key))
        continue;
      seen.add(key);
      stack.push(context.lookup(value));
    } else if (isArray(value)) {
      // まとめて引数に渡すと、要素が十数万個の配列で失敗する。
      for (const item of value.asArray())
        stack.push(item);
    } else if (isDict(value)) {
      for (const [, item] of value.entries())
        stack.push(item);
    } else if (isDict(value?.dict)) {
      stack.push(value.dict);
    }
  }
  return seen;
}

// source の indices のページを doc へ複製し、doc のページ（まだページ木に入れていない）の配列を返す。source は変えない（レイヤーの印は、複製のあいだだけ付ける）。
// clean(page) は、ページごとの掃除（inserted-annotations.js）。tools は pdf-io.js の TOOLS（doc と同じ pdf-lib のもの）。
async function copySelectedPages(doc, source, indices, { clean = () => {}, tools = null } = {}) {
  const context = doc.context;
  const before = context.largestObjectNumber;
  const layers = tagLayers(source);
  let pages;
  try {
    pages = await doc.copyPages(source, indices);
  } finally {
    layers?.untag();
  }
  const added = () => context.enumerateIndirectObjects().filter(([ref]) => ref.objectNumber > before);

  const own = new Set(pages.map((page) => page.ref.toString()));
  const kept = settleAnnotations(context, pages);
  // 構造ツリーの要素は親をたどって見分けるので、先に全部選んでから null にする。
  const unwanted = added().filter(([ref, value]) => !own.has(ref.toString()) && isDict(value) && !kept.has(value)
    && (isPageLike(context, value) || isField(value) || isAnnotation(value) || isStructure(context, value)));
  for (const [ref] of unwanted)
    context.assign(ref, context.obj(null));

  // 全部のページを選んだときは、残って困るものが無いので絞らない（内容の流れをほどく時間がかかる）。
  if (typeof tools?.decodePDFRawStream === 'function' && new Set(indices).size < source.getPageCount())
    narrowPages(doc, pages, tools);
  for (const page of pages)
    clean(page);

  const reachable = reachableFrom(context, pages.map((page) => page.ref));
  for (const [ref] of added()) {
    if (!reachable.has(ref.toString()))
      context.delete(ref);
  }
  if (layers !== null)
    copySettings(doc, source, takeCopies(context, added(), layers.refs));
  return pages;
}

module.exports = { copySelectedPages };
