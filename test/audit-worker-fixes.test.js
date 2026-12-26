'use strict';

// 監査で見つかった「中」「低」の不具合の再発を防ぐ試験（docs/07 決定113）。PDF と画像の加工。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PDFDocument, PDFName, PDFString, PDFRawStream, StandardFonts, decodePDFRawStream } = require('pdf-lib');
const { runTask } = require('../worker/pdf-task.js');
const { applyWatermark } = require('../worker/op-watermark.js');
const { decodeTiff } = require('../worker/decode-tiff.js');
const { decodeGif } = require('../worker/decode-gif.js');
const { TOOLS } = require('../worker/pdf-io.js');
const { pngBytes } = require('./fixtures/mosaic-sample.js');
const { makeTiff } = require('./fixtures/tiff.js');

const N = PDFName.of;
const keep = (...list) => list.map((src) => ({ src, rotate: 0 }));

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name) => path.join(dir, name);
}

const load = (file) => PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });

async function textOf(file) {
  const doc = await load(file);
  let text = '';
  for (const [, value] of doc.context.enumerateIndirectObjects())
    text += value instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(value).decode()).toString('latin1') : value.toString();
  for (const [, hex] of text.matchAll(/<([0-9A-Fa-f]+)>/g))
    text += Buffer.from(hex, 'hex').toString('latin1');
  return text;
}

async function build(file, count, edit) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = Array.from({ length: count }, () => doc.addPage([300, 400]));
  await edit({ doc, pages, font, context: doc.context, stream: (text, dict = {}) => doc.context.register(doc.context.flateStream(text, dict)) });
  fs.writeFileSync(file, await doc.save({ useObjectStreams: false }));
  return file;
}

async function save(file, source, spec) {
  const result = await runTask({ kind: 'save', source, target: file('out.pdf'), ...spec });
  assert.equal(result.ok, true, result.error);
  return file('out.pdf');
}

const mosaicOn = (src) => [{ src, kind: 'png', box: [0, 0, 300, 400], bytes: pngBytes() }];

test('モザイクのある保存では、透明のマスクが共有する資源からも、消した文字を辿れない', async (t) => {
  const file = workspace(t);
  const source = await build(file('in.pdf'), 2, ({ pages, context, stream }) => {
    const shared = context.obj({});
    const ref = context.register(shared);
    const secret = stream('% FORMSECRET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Resources: {} });
    const mask = stream('1 g 0 0 9 9 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Resources: ref });
    shared.set(N('XObject'), context.obj({ Secret: secret }));
    shared.set(N('ExtGState'), context.obj({ GS: { SMask: { S: 'Luminosity', G: mask } } }));
    pages.forEach((page) => page.node.set(N('Resources'), ref));
    pages[0].node.set(N('Contents'), stream('/Secret Do'));
    pages[1].node.set(N('Contents'), stream('/GS gs 0 0 9 9 re f'));
  });
  assert.equal((await textOf(await save(file, source, { pages: keep(0, 1), mosaics: mosaicOn(0) }))).includes('FORMSECRET'), false);
});

test('モザイクのある保存で、マスクが借りている資源と、名前を書かずに使う色空間は残す', async (t) => {
  const file = workspace(t);
  const source = await build(file('in.pdf'), 2, ({ pages, context, stream }) => {
    const inner = stream('% MASKPART', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Resources: {} });
    const mask = stream('/Inner Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] });
    const resources = context.register(context.obj({
      XObject: { Inner: inner }, ExtGState: { GS: { SMask: { S: 'Luminosity', G: mask } } }, ColorSpace: { DefaultRGB: 'DeviceRGB', Unused: 'DeviceGray' },
    }));
    pages.forEach((page) => page.node.set(N('Resources'), resources));
    pages[1].node.set(N('Contents'), stream('/GS gs 0 0 9 9 re f'));
  });
  const doc = await load(await save(file, source, { pages: keep(0, 1), mosaics: mosaicOn(0) }));
  const resources = doc.getPage(1).node.Resources();
  assert.notEqual(resources.lookup(N('XObject')).get(N('Inner')), undefined);
  assert.notEqual(resources.lookup(N('ColorSpace')).get(N('DefaultRGB')), undefined);
  assert.equal(resources.lookup(N('ColorSpace')).get(N('Unused')), undefined);
});

const WAYS = {
  'リンク': ({ pages, context }) => pages[2].node.set(N('Annots'), context.obj([
    context.register(context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], Dest: [pages[1].ref, 'Fit'] })),
  ])),
  '開いた時の動作': ({ doc, pages, context }) => doc.catalog.set(N('OpenAction'), context.obj({ S: 'GoTo', D: [pages[1].ref, 'Fit'] })),
  '構造ツリー': ({ doc, pages, context }) => doc.catalog.set(N('StructTreeRoot'), context.register(context.obj({
    Type: 'StructTreeRoot', K: [context.register(context.obj({ Type: 'StructElem', S: 'P', Pg: pages[1].ref, K: 0, ActualText: PDFString.of('DELSECRET') }))],
  }))),
  '入力欄の値': ({ doc, pages }) => {
    const field = doc.getForm().createTextField('group.gone');
    field.addToPage(pages[1], { x: 0, y: 0, width: 90, height: 20 });
    field.setText('DELSECRET');
    const other = doc.getForm().createTextField('group.stay');
    other.addToPage(pages[2], { x: 0, y: 0, width: 90, height: 20 });
    other.setText('STAYVALUE');
  },
};

for (const [name, edit] of Object.entries(WAYS)) {
  test(`モザイクのある保存では、削除したページの中身が残らない（${name}）`, async (t) => {
    const file = workspace(t);
    const source = await build(file('in.pdf'), 3, (tools) => {
      tools.pages.forEach((page, index) => page.node.set(N('Contents'), tools.stream(`% ${['FIRST', 'DELSECRET', 'KEEPPAGE'][index]}`)));
      edit(tools);
    });
    const out = await save(file, source, { pages: keep(0, 2), mosaics: mosaicOn(0) });
    const text = (await textOf(out)).replaceAll('\0', '');
    assert.equal(text.includes('DELSECRET'), false);
    assert.equal(text.includes('KEEPPAGE'), true);
    if (name === '入力欄の値')
      assert.equal(text.includes('STAYVALUE'), true, '残したページの欄はそのまま');
  });
}

async function layered(file) {
  return build(file, 2, ({ doc, pages, context, stream }) => {
    const [shown, hidden, other] = ['shown', 'hidden', 'other'].map((name) => context.register(context.obj({ Type: 'OCG', Name: PDFString.of(name) })));
    pages[0].node.set(N('Resources'), context.obj({ Properties: { A: shown, B: hidden } }));
    pages[1].node.set(N('Resources'), context.obj({ Properties: { C: other } }));
    pages.forEach((page, index) => page.node.set(N('Contents'), stream(['/OC /A BDC EMC /OC /B BDC EMC', '/OC /C BDC EMC'][index])));
    doc.catalog.set(N('OCProperties'), context.obj({
      OCGs: [shown, hidden, other], D: { OFF: [hidden, other], Order: [PDFString.of('group'), [shown, hidden], other], Locked: [hidden] },
    }));
  });
}

const LAYER_OPERATIONS = {
  extract: (source, target) => ({ kind: 'extract', source, target, pages: keep(0) }),
  split: (source, target) => ({ kind: 'split', source, parts: [{ pages: [0], target }] }),
  merge: (source, target) => ({ kind: 'merge', inputs: [{ path: source, pages: [0] }], target }),
};

function layerNames(doc, list) {
  return (list?.asArray() ?? []).map((ref) => doc.context.lookup(ref)).map((layer) => layer.lookup(N('Name')).decodeText());
}

for (const [operation, specOf] of Object.entries(LAYER_OPERATIONS)) {
  test(`${operation}: 非表示のレイヤーは、出力でも非表示のまま`, async (t) => {
    const file = workspace(t);
    const source = await layered(file('in.pdf'));
    const result = await runTask(specOf(source, file('out.pdf')));
    assert.equal(result.ok, true, result.error);
    const doc = await load(file('out.pdf'));
    const properties = doc.catalog.lookup(N('OCProperties'));
    const config = properties.lookup(N('D'));
    assert.deepEqual(layerNames(doc, properties.lookup(N('OCGs'))).sort(), ['hidden', 'shown'], '選んだページのレイヤーだけ');
    assert.deepEqual(layerNames(doc, config.lookup(N('OFF'))), ['hidden']);
    assert.deepEqual(layerNames(doc, config.lookup(N('Locked'))), ['hidden']);
    assert.equal((await textOf(file('out.pdf'))).includes('SigKLayerCopy'), false, '対応を取る印は残さない');
  });
}

test('差し込み: 保存先のレイヤーの設定に、差し込んだページの分を足す', async (t) => {
  const file = workspace(t);
  const source = await layered(file('base.pdf'));
  const out = await save(file, source, { pages: [...keep(0, 1), { insert: 0, rotate: 0 }], inserts: [{ path: await layered(file('in.pdf')), page: 0 }] });
  const doc = await load(out);
  const config = doc.catalog.lookup(N('OCProperties')).lookup(N('D'));
  assert.deepEqual(layerNames(doc, config.lookup(N('OFF'))), ['hidden', 'other', 'hidden']);
});

test('透かしは、内容の並びを共有しているほかのページには入らない', async () => {
  const doc = await PDFDocument.create();
  const { context } = doc;
  const contents = context.register(context.obj([context.register(context.flateStream('% body'))]));
  const pages = [doc.addPage([300, 400]), doc.addPage([300, 400])];
  pages.forEach((page) => page.node.set(N('Contents'), contents));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-mark-')), 'in.pdf');
  fs.writeFileSync(file, await doc.save());
  const opened = await TOOLS.PDFDocument.load(fs.readFileSync(file));
  const mark = { type: 'image', image: 'm.png', opacity: 0.5, angle: 0, size: 'small', position: require('../worker/watermark-layout.js').POSITIONS[0] };
  assert.equal((await applyWatermark(opened, { pages: [0], mark }, TOOLS, { readFile: async () => pngBytes() })).ok, true);
  const key = TOOLS.PDFName.of('Contents');
  const sizeOf = (index) => opened.context.lookup(opened.getPage(index).node.get(key)).size();
  assert.ok(sizeOf(0) > 1);
  assert.equal(sizeOf(1), 1);
});

test('外観を共有する書き込みの一方を削除しても、残した方の外観は消えない', async (t) => {
  const file = workspace(t);
  let removed = null;
  const source = await build(file('in.pdf'), 1, ({ pages, context, stream }) => {
    const appearance = stream('0 0 9 9 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] });
    const refs = [0, 1].map(() => context.register(context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 9, 9], AP: { N: appearance } })));
    pages[0].node.set(N('Annots'), context.obj(refs));
    removed = `${refs[0].objectNumber}R`;
  });
  const doc = await load(await save(file, source, { pages: keep(0), annotations: { add: [], remove: [removed] } }));
  const annots = doc.getPage(0).node.Annots();
  assert.equal(annots.size(), 1);
  assert.ok(annots.lookup(0).lookup(N('AP')).lookup(N('N')) instanceof PDFRawStream);
});

test('差し込む PDF の寸法は、回転と切り取りを当てた大きさ', async (t) => {
  const file = workspace(t);
  const source = await build(file('in.pdf'), 3, ({ pages, context }) => {
    pages[1].node.set(N('Rotate'), context.obj(90));
    pages[2].node.set(N('Rotate'), context.obj(90));
    pages[2].node.set(N('CropBox'), context.obj([100, 100, 900, 200]));
  });
  const result = await runTask({ kind: 'insert-preview', path: source, base: { width: 1, height: 1 } });
  assert.deepEqual(result.pages, [{ width: 300, height: 400 }, { width: 400, height: 300 }, { width: 100, height: 200 }]);
});

// 横の差分（Predictor 2）を、幅 width の行ごとに書く。
function difference(pixels, width, samples) {
  const out = new Uint8Array(pixels);
  const row = width * samples;
  for (let at = 0; at < out.length; at += row)
    for (let x = row - 1; x >= samples; x -= 1)
      out[at + x] = (pixels[at + x] - pixels[at + x - samples]) & 255;
  return out;
}

test('タイル形式で横の差分を使う TIFF を、崩さずに読む', () => {
  const width = 20;
  const height = 10;
  const tile = { width: 16, height: 16 };
  const pixels = Uint8Array.from({ length: width * height }, (_value, index) => (index * 37) & 255);
  // 差分はタイルごとに取るので、タイルの境（16 画素目）で切る。
  const written = new Uint8Array(pixels);
  for (let y = 0; y < height; y += 1) {
    written.set(difference(pixels.slice(y * width, y * width + 16), 16, 1), y * width);
    written.set(difference(pixels.slice(y * width + 16, (y + 1) * width), 4, 1), y * width + 16);
  }
  const bytes = makeTiff([{ width, height, bitsPerSample: [8], photometric: 1, compression: 8, pixels: written, tile, extra: [[317, 3, [2]]] }]);
  const decoded = decodeTiff(bytes);
  assert.equal(decoded.ok, true, decoded.error);
  assert.deepEqual([...decoded.bytes], [...pixels]);
});

test('帯の行数が仕様の既定（4294967295）の TIFF を、すぐに読み終える', () => {
  const pixels = new Uint8Array(16 * 8 * 3).fill(1);
  const started = Date.now();
  const decoded = decodeTiff(makeTiff([{
    width: 16, height: 8, bitsPerSample: [8, 8, 8], photometric: 2, compression: 5, pixels, rowsPerStrip: 4294967295, extra: [[317, 3, [2]]],
  }]));
  assert.equal(decoded.ok, true, decoded.error);
  assert.ok(Date.now() - started < 5000);
});

test('タイルの大きさが 0 の TIFF は断る', () => {
  const page = { width: 16, height: 8, bitsPerSample: [8], photometric: 1, compression: 1, pixels: new Uint8Array(128), tile: { width: 16, height: 16 } };
  const bytes = makeTiff([page]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = view.getUint32(4, true);
  for (let index = 0; index < view.getUint16(directory, true); index += 1) {
    const at = directory + 2 + index * 12;
    if (view.getUint16(at, true) === 322)
      view.setUint32(at + 8, 0, true);
  }
  assert.match(decodeTiff(bytes).error, /壊れている可能性/);
});

test('画面は小さいのに中の絵が大きすぎる GIF は、展開せずに断る', () => {
  const size = [0x40, 0x9c]; // 40000
  const bytes = Uint8Array.from([
    ...Buffer.from('GIF89a'), 2, 0, 2, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255,
    0x2c, 0, 0, 0, 0, ...size, ...size, 0, 2, 1, 0x44, 0, 0x3b,
  ]);
  assert.equal(decodeGif(bytes).error, '画像が大きすぎます。');
});
