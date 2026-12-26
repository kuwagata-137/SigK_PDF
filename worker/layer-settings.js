'use strict';

// 複製したページのレイヤー（OCG）の表示・非表示を、複製先の文書へ写す（docs/07 決定113 ⑬）。copy-pages.js が使う。
//
// レイヤーを表示するかは、ページではなくカタログの /OCProperties が持つ（ISO 32000-1 の 8.11.4）。copyPages はページから辿れるものだけを
// 写すので、前は設定が失われ、元の文書で非表示のレイヤーが、抽出・分割・結合・差し込みの出力では表示されていた。
//
// 複製したレイヤーは番号が変わる。元のレイヤーに印（TAG）を付けてから複製し、複製に付いてきた印で対応を取る。印はどちらからも外す。
// 写すのは、レイヤーの一覧（/OCGs）と、既定の設定（/D）の表示・非表示・並び（/Order）・鍵（/Locked）・排他の組（/RBGroups）・
// 自動の切り替え（/AS）である。pdf-lib は require しない（copy-pages.js と同じ事情で、形で見分ける）。

const TAG = 'SigKLayerCopy';

const isRef = (value) => Number.isInteger(value?.objectNumber) && Number.isInteger(value?.generationNumber);
const isArray = (value) => typeof value?.asArray === 'function';
const isDict = (value) => typeof value?.entries === 'function' && typeof value?.get === 'function' && !isArray(value);

// 名前（PDFName）を、文書の口から作る。
function nameIn(context, text) {
  return context.obj({ [text]: null }).entries()[0][0];
}

function get(context, dict, text) {
  return isDict(dict) ? context.lookup(dict.get(nameIn(context, text))) : undefined;
}

function listOf(context, dict, text) {
  const value = get(context, dict, text);
  return isArray(value) ? value.asArray() : [];
}

// 元の文書のレイヤーに番号の印を付ける。戻り値は { refs（番号 → 参照の文字列）, untag }。レイヤーが無ければ null。
function tagLayers(source) {
  const context = source.context;
  const properties = get(context, source.catalog, 'OCProperties');
  const tag = nameIn(context, TAG);
  const refs = [];
  const tagged = [];
  for (const ref of listOf(context, properties, 'OCGs')) {
    const layer = context.lookup(ref);
    if (!isRef(ref) || !isDict(layer) || tagged.includes(layer))
      continue;
    layer.set(tag, context.obj(refs.length));
    refs.push(ref.toString());
    tagged.push(layer);
  }
  if (refs.length === 0)
    return null;
  return { refs, untag: () => tagged.forEach((layer) => layer.delete(tag)) };
}

// 複製したレイヤー（印の付いた辞書）の対応。元の参照の文字列 → 複製の参照。印は外す。
function takeCopies(context, objects, refs) {
  const tag = nameIn(context, TAG);
  const copies = new Map();
  for (const [ref, value] of objects) {
    const mark = isDict(value) ? value.get(tag) : undefined;
    if (mark === undefined)
      continue;
    value.delete(tag);
    copies.set(refs[mark.asNumber()], ref);
  }
  return copies;
}

// 並び（入れ子の配列と見出しの文字）を複製の参照に直す。レイヤーが残らない枝は落とす。
function mapTree(from, to, items, copies) {
  const mapped = [];
  let found = false;
  for (const item of items) {
    const value = from.lookup(item);
    if (isRef(item) && copies.has(item.toString())) {
      mapped.push(copies.get(item.toString()));
      found = true;
    } else if (isArray(value)) {
      const inner = mapTree(from, to, value.asArray(), copies);
      if (inner !== null) {
        mapped.push(to.obj(inner));
        found = true;
      }
    } else if (typeof value?.decodeText === 'function' && !isRef(item)) {
      mapped.push(value);
    }
  }
  return found ? mapped : null;
}

// 複製先の /OCProperties と /D（無ければ作る）。
function ensureSettings(doc) {
  const context = doc.context;
  let properties = get(context, doc.catalog, 'OCProperties');
  if (!isDict(properties)) {
    properties = context.obj({ OCGs: [], D: { ON: [], OFF: [], Order: [] } });
    doc.catalog.set(nameIn(context, 'OCProperties'), properties);
  }
  let config = get(context, properties, 'D');
  if (!isDict(config)) {
    config = context.obj({});
    properties.set(nameIn(context, 'D'), config);
  }
  return { properties, config };
}

function append(context, dict, text, items) {
  if (items.length === 0)
    return;
  dict.set(nameIn(context, text), context.obj([...listOf(context, dict, text), ...items]));
}

function asText(value) {
  return typeof value?.asString === 'function' ? value.asString() : undefined;
}

// 元の文書で最初に表示されるレイヤーか。/BaseState の既定は /ON（/Unchanged も、開いた時点では表示とみなす）。
function visibilityOf(context, config) {
  const has = (text) => new Set(listOf(context, config, text).map(String));
  const on = has('ON');
  const off = has('OFF');
  const hiddenByDefault = asText(get(context, config, 'BaseState')) === '/OFF';
  return (ref) => (hiddenByDefault ? on.has(ref) : !off.has(ref));
}

// source の設定を、複製したレイヤーの分だけ doc へ足す。
function copySettings(doc, source, copies) {
  if (copies.size === 0)
    return;
  const from = source.context;
  const to = doc.context;
  const original = get(from, get(from, source.catalog, 'OCProperties'), 'D');
  const { properties, config } = ensureSettings(doc);
  const isVisible = visibilityOf(from, original);
  const refs = [...copies.keys()];
  const only = (list) => list.filter((ref) => isRef(ref) && copies.has(ref.toString())).map((ref) => copies.get(ref.toString()));

  append(to, properties, 'OCGs', [...copies.values()]);
  append(to, config, 'ON', refs.filter((ref) => isVisible(ref)).map((ref) => copies.get(ref)));
  append(to, config, 'OFF', refs.filter((ref) => !isVisible(ref)).map((ref) => copies.get(ref)));
  append(to, config, 'Order', mapTree(from, to, listOf(from, original, 'Order'), copies) ?? []);
  append(to, config, 'Locked', only(listOf(from, original, 'Locked')));
  append(to, config, 'RBGroups', listOf(from, original, 'RBGroups')
    .map((group) => from.lookup(group)).filter(isArray).map((group) => only(group.asArray())).filter((group) => group.length > 1)
    .map((group) => to.obj(group)));
  append(to, config, 'AS', listOf(from, original, 'AS').map((item) => {
    const usage = from.lookup(item);
    const layers = only(listOf(from, usage, 'OCGs'));
    const event = asText(get(from, usage, 'Event'));
    const categories = listOf(from, usage, 'Category').map(asText).filter((text) => text !== undefined);
    if (layers.length === 0 || event === undefined)
      return null;
    return to.obj({ Event: event.slice(1), Category: categories.map((text) => nameIn(to, text.slice(1))), OCGs: layers });
  }).filter((item) => item !== null));
}

module.exports = { tagLayers, takeCopies, copySettings };
