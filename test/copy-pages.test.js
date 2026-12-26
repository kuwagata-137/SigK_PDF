'use strict';

// 選んでいないページの中身を出力に残さないこと（docs/07 決定112 ①）と、ページ番号がずれる PDF を断ること（同 ⑤）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PDFDocument, PDFName, PDFString, PDFRawStream, StandardFonts, decodePDFRawStream } = require('pdf-lib');
const { runTask } = require('../worker/pdf-task.js');

const N = PDFName.of;

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name) => path.join(dir, name);
}

async function makePdf(file, count, edit = () => {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < count; index += 1)
    doc.addPage([300, 400]).drawText(`SECRETPAGE${index + 1}`, { x: 20, y: 200, font });
  await edit(doc);
  fs.writeFileSync(file, await doc.save({ useObjectStreams: false }));
  return file;
}

function addAnnot(doc, from, dict) {
  const page = doc.getPage(from);
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Rect: [10, 10, 50, 50], P: page.ref, ...dict }));
  page.node.addAnnot(ref);
  return ref;
}

const link = (doc, from, to) => addAnnot(doc, from, { Subtype: 'Link', Dest: [doc.getPage(to).ref, 'Fit'] });

// ファイルの中のすべてのオブジェクトの文字（流れはほどく。16 進の文字も戻す）。
async function allText(file) {
  const doc = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  let text = '';
  for (const [, value] of doc.context.enumerateIndirectObjects())
    text += value instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(value).decode()).toString('latin1') : value.toString();
  for (const [, hex] of text.matchAll(/<([0-9A-Fa-f]+)>/g))
    text += Buffer.from(hex, 'hex').toString('latin1');
  return text;
}

async function pagesIn(file, count) {
  const text = await allText(file);
  return Array.from({ length: count }, (_value, index) => index + 1).filter((number) => text.includes(`SECRETPAGE${number}`));
}

const OPERATIONS = {
  extract: (source, target) => ({ kind: 'extract', source, target, pages: [{ src: 0, rotate: 0 }] }),
  split: (source, target) => ({ kind: 'split', source, parts: [{ pages: [0], target }] }),
  merge: (source, target) => ({ kind: 'merge', inputs: [{ path: source, pages: [0] }], target }),
};

const LEAKS = {
  'リンク（/Dest）の先': (doc) => { link(doc, 0, 2); link(doc, 2, 4); },
  'リンク（/A の /GoTo と /Next）の先': (doc) => addAnnot(doc, 0, {
    Subtype: 'Link', A: { S: 'URI', URI: PDFString.of('https://example.com/'), Next: { S: 'GoTo', D: [doc.getPage(3).ref, 'Fit'] } },
  }),
  '自分を指すリンクと、別のページを指すページの動作（/AA）': (doc) => {
    link(doc, 0, 0);
    doc.getPage(0).node.set(N('AA'), doc.context.obj({ O: { S: 'GoTo', D: [doc.getPage(1).ref, 'Fit'] } }));
  },
  '複数のページにまたがる入力欄': (doc) => {
    const field = doc.getForm().createTextField('all');
    for (const page of doc.getPages())
      field.addToPage(page, { x: 10, y: 10, width: 100, height: 20 });
  },
};

for (const [operation, specOf] of Object.entries(OPERATIONS)) {
  for (const [name, edit] of Object.entries(LEAKS)) {
    test(`${operation}: ${name}のページは出力に残らない`, async (t) => {
      const file = workspace(t);
      const source = await makePdf(file('in.pdf'), 5, edit);
      const result = await runTask(specOf(source, file('out.pdf')));
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(await pagesIn(file('out.pdf'), 5), [1]);
      assert.equal((await PDFDocument.load(fs.readFileSync(file('out.pdf')))).getPageCount(), 1);
    });
  }
}

test('差し込み: リンクの先のページは保存先に残らない', async (t) => {
  const file = workspace(t);
  const inserted = await makePdf(file('in.pdf'), 5, LEAKS['リンク（/Dest）の先']);
  const base = path.join(path.dirname(inserted), 'base.pdf');
  const blank = await PDFDocument.create();
  blank.addPage([300, 400]);
  fs.writeFileSync(base, await blank.save());
  const result = await runTask({
    kind: 'save', source: base, target: file('out.pdf'), pages: [{ src: 0, rotate: 0 }, { insert: 0, rotate: 0 }], inserts: [{ path: inserted, page: 0 }],
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(await pagesIn(file('out.pdf'), 5), [1]);
});

test('抽出: 入力欄の見た目は残し、別の欄の値は残さない', async (t) => {
  const file = workspace(t);
  const source = await makePdf(file('in.pdf'), 2, (doc) => {
    const form = doc.getForm();
    form.createTextField('group.first').addToPage(doc.getPage(0), { x: 10, y: 10, width: 100, height: 20 });
    form.getTextField('group.first').setText('KEEPVALUE');
    form.createTextField('group.second').addToPage(doc.getPage(1), { x: 10, y: 10, width: 100, height: 20 });
    form.getTextField('group.second').setText('OTHERVALUE');
  });
  const result = await runTask(OPERATIONS.extract(source, file('out.pdf')));
  assert.equal(result.ok, true, result.error);
  const doc = await PDFDocument.load(fs.readFileSync(file('out.pdf')));
  const widget = doc.getPage(0).node.Annots().lookup(0);
  assert.equal(widget.get(N('FT'))?.asString(), '/Tx');
  assert.notEqual(widget.get(N('AP')), undefined);
  assert.equal(widget.get(N('P')).toString(), doc.getPage(0).ref.toString());
  const text = await allText(file('out.pdf'));
  const has = (word) => text.includes(word) || text.includes(Buffer.from(word, 'utf16le').swap16().toString('latin1'));
  assert.equal(has('KEEPVALUE'), true);
  assert.equal(has('OTHERVALUE'), false);
});

// 2 ページ目の /Type を欠いた PDF。pdf.js は 4 ページ、pdf-lib は 3 ページと数える。
async function makeBroken(file) {
  await makePdf(file, 4);
  let seen = 0;
  const text = fs.readFileSync(file).toString('latin1').replace(/\/Type \/Page\n/g, (match) => {
    seen += 1;
    return seen === 2 ? '/Typo /Page\n' : match;
  });
  assert.equal(seen, 4);
  fs.writeFileSync(file, Buffer.from(text, 'latin1'));
  return file;
}

const BROKEN = {
  ...OPERATIONS,
  save: (source, target) => ({ kind: 'save', source, target, pages: [0, 1, 2].map((src) => ({ src, rotate: 0 })) }),
  flatten: (source, target) => ({ kind: 'flatten', source, target, kinds: [] }),
  'copy-pages': (source) => ({ kind: 'copy-pages', source, pages: [{ src: 0, rotate: 0 }] }),
};

for (const [operation, specOf] of Object.entries(BROKEN)) {
  test(`${operation}: 画面とページ番号がずれる PDF は、書かずに断る`, async (t) => {
    const file = workspace(t);
    const result = await runTask(specOf(await makeBroken(file('in.pdf')), file('out.pdf')));
    assert.match(result.error ?? '', /この PDF には壊れたページがあるため保存できません。/);
    assert.equal(fs.existsSync(file('out.pdf')), false);
  });
}

test('同じページを 2 か所から指す PDF は、番号がずれないので断らない', async (t) => {
  const file = workspace(t);
  const source = await makePdf(file('in.pdf'), 2, (doc) => {
    const pages = doc.catalog.Pages();
    pages.Kids().push(doc.getPage(0).ref);
    pages.set(N('Count'), doc.context.obj(3));
  });
  const result = await runTask({ kind: 'merge', inputs: [{ path: source }], target: file('out.pdf') });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pages, 3);
});
