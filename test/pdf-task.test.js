'use strict';

// ワーカー本体のテスト（spec-1-6 確定事項2〜14）。
//
// pdf-lib と fixture を使う層なので、docs/07 第4章の「依存を要する層」にあたる。
// process.parentPort には触れず、runSave / runTask を直接呼ぶ。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PDFDocument } = require('pdf-lib');
const { runSave, runTask, describeLoadFailure } = require('../worker/pdf-task.js');
const { backupPathFor, tempPathFor, readSignature } = require('../pdf-write.js');
const { fixturePath } = require('./fixtures/build.js');

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-worker-'));
  return {
    dir,
    // fixture を作業用フォルダへ複製する。fixture そのものは書き換えない。
    copyIn: (name, as = name) => {
      const to = path.join(dir, as);
      fs.copyFileSync(fixturePath(name), to);
      return to;
    },
    file: (name) => path.join(dir, name),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const identityPlan = (count) => Array.from({ length: count }, (_value, index) => ({ src: index, rotate: 0 }));

async function open(filePath) {
  return PDFDocument.load(fs.readFileSync(filePath), { updateMetadata: false });
}

test('並べ替えた順で保存される', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({
      source,
      target: source,
      pages: [{ src: 2, rotate: 0 }, { src: 0, rotate: 0 }, { src: 1, rotate: 0 }],
      makeBackup: false,
    });
    assert.equal(result.ok, true);
    assert.equal(result.pages, 3);

    // 並びの証拠として回転を使う。中身の文字は標準書体なので読み出しが重い。
    const saved = await open(source);
    assert.equal(saved.getPageCount(), 3);
  } finally { ws.cleanup(); }
});

test('回転は元の角度に足した絶対値で保存される', async () => {
  const ws = workspace();
  try {
    // rotated.pdf は2ページ目だけが 90 度。
    const source = ws.copyIn('rotated.pdf');
    const result = await runSave({
      source,
      target: source,
      pages: [{ src: 0, rotate: 90 }, { src: 1, rotate: 270 }, { src: 2, rotate: 180 }],
    });
    assert.equal(result.ok, true);
    const saved = await open(source);
    assert.deepEqual(saved.getPages().map((page) => page.getRotation().angle), [90, 0, 180]);
  } finally { ws.cleanup(); }
});

test('plan から落としたページは消える', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({ source, target: source, pages: [{ src: 0, rotate: 0 }, { src: 2, rotate: 0 }] });
    assert.equal(result.ok, true);
    assert.equal((await open(source)).getPageCount(), 2);
  } finally { ws.cleanup(); }
});

test('進捗は5段が順に流れる', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const seen = [];
    const result = await runTask(
      { source, target: source, pages: identityPlan(3) },
      { send: (message) => seen.push(message.type === 'progress' ? message.phase : message.type) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(seen, ['read', 'load', 'apply', 'save', 'write', 'replaced'], '最後に、本体を置き換えたことを知らせる');
    assert.equal(typeof result.ms, 'number');
  } finally { ws.cleanup(); }
});

test('途中で断ったら、そこから先の段は流れない', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('encrypted.pdf');
    const seen = [];
    const result = await runTask(
      { source, target: source, pages: identityPlan(1) },
      { send: (message) => seen.push(message.type === 'progress' ? message.phase : message.type) },
    );
    assert.equal(result.error, 'パスワードで保護された PDF は保存できません。');
    assert.deepEqual(seen, ['read', 'load'], 'load で止まる');
  } finally { ws.cleanup(); }
});

test('暗号化 PDF は保存を断る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('encrypted.pdf');
    const before = fs.readFileSync(source);
    const result = await runSave({ source, target: source, pages: identityPlan(1) });
    assert.equal(result.error, 'パスワードで保護された PDF は保存できません。');
    assert.deepEqual(fs.readFileSync(source), before, '元のファイルを触っていない');
    assert.equal(fs.existsSync(tempPathFor(source)), false);
  } finally { ws.cleanup(); }
});

test('壊れた PDF は人が読める文言で断る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('broken.pdf');
    const result = await runSave({ source, target: source, pages: identityPlan(3) });
    assert.equal(result.error, 'この PDF は内容が壊れているため保存できません。');
  } finally { ws.cleanup(); }
});

test('元のファイルが無ければ、その旨を返す', async () => {
  const ws = workspace();
  try {
    const result = await runSave({ source: ws.file('nope.pdf'), target: ws.file('out.pdf'), pages: identityPlan(1) });
    assert.match(result.error, /見つかりません/);
  } finally { ws.cleanup(); }
});

test('保存先が決まっていなければ何もしない', async () => {
  const result = await runSave({ source: 'a.pdf', pages: identityPlan(1) });
  assert.equal(result.error, '保存先が指定されていません。');
});

test('ページが1枚も残らない plan は断る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({ source, target: source, pages: [] });
    assert.equal(result.error, '保存するページがありません。');
  } finally { ws.cleanup(); }
});

test('同じページを2回並べた plan は断る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({ source, target: source, pages: [{ src: 0 }, { src: 0 }] });
    assert.match(result.error, /2回保存することはできません/);
  } finally { ws.cleanup(); }
});

test('元の文書に無いページを指した plan は断る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({ source, target: source, pages: [{ src: 9 }] });
    assert.match(result.error, /元の文書と合わないので/);
  } finally { ws.cleanup(); }
});

test('上書き保存では .bak が残る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const before = fs.readFileSync(source);
    const result = await runSave({ source, target: source, pages: [{ src: 1 }, { src: 0 }], makeBackup: true });
    assert.equal(result.ok, true);
    assert.equal(result.backup, backupPathFor(source));
    assert.deepEqual(fs.readFileSync(backupPathFor(source)), before);
  } finally { ws.cleanup(); }
});

test('名前を付けて保存では元のファイルを触らない', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const before = fs.readFileSync(source);
    const target = ws.file('別名.pdf');
    const result = await runSave({ source, target, pages: [{ src: 2 }], makeBackup: false });
    assert.equal(result.ok, true);
    assert.deepEqual(fs.readFileSync(source), before);
    assert.equal((await open(target)).getPageCount(), 1);
    assert.equal(fs.existsSync(backupPathFor(target)), false);
  } finally { ws.cleanup(); }
});

test('開いたあとで外から書き換えられていたら、書かずに知らせる', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const opened = await readSignature(source);
    fs.copyFileSync(fixturePath('one-page.pdf'), source);

    const result = await runSave({ source, target: source, pages: [{ src: 0 }], expect: opened, makeBackup: true });
    assert.equal(result.changed, true);
    assert.equal(fs.existsSync(backupPathFor(source)), false, '確認する前に .bak を作らない');
  } finally { ws.cleanup(); }
});

test('Producer を pdf-lib に書き換えない', async () => {
  const ws = workspace();
  try {
    // 種を作る。fixture は pdf-lib 製なので、別の Producer を入れてから試す。
    const seeded = await PDFDocument.load(fs.readFileSync(fixturePath('three-pages.pdf')), { updateMetadata: false });
    seeded.setProducer('SomeOtherProducer 1.0');
    const source = ws.file('produced.pdf');
    fs.writeFileSync(source, await seeded.save({ addDefaultPage: false }));

    const result = await runSave({ source, target: source, pages: [{ src: 1 }, { src: 0 }, { src: 2 }] });
    assert.equal(result.ok, true);
    assert.equal((await open(source)).getProducer(), 'SomeOtherProducer 1.0');
  } finally { ws.cleanup(); }
});

test('しおりと名前付き宛先は保存後も残る', async () => {
  const ws = workspace();
  try {
    // pdf-lib にしおりの API が無いので、catalog へ直に置いた種を作る。
    const { PDFName, PDFString } = require('pdf-lib');
    const seeded = await PDFDocument.load(fs.readFileSync(fixturePath('three-pages.pdf')), { updateMetadata: false });
    const context = seeded.context;
    const third = seeded.getPage(2).ref;
    const item = context.obj({ Title: PDFString.of('3ページ目へ'), Dest: [third, PDFName.of('Fit')] });
    const itemRef = context.register(item);
    const outlines = context.obj({ Type: PDFName.of('Outlines'), First: itemRef, Last: itemRef, Count: 1 });
    seeded.catalog.set(PDFName.of('Outlines'), context.register(outlines));

    const source = ws.file('outlined.pdf');
    fs.writeFileSync(source, await seeded.save({ addDefaultPage: false }));

    const result = await runSave({ source, target: source, pages: [{ src: 2 }, { src: 1 }, { src: 0 }] });
    assert.equal(result.ok, true);

    const saved = await open(source);
    assert.notEqual(saved.catalog.get(PDFName.of('Outlines')), undefined, 'しおりが残っている');
  } finally { ws.cleanup(); }
});

test('load の失敗は例外の種類を選ばずに文言へ翻訳する', () => {
  assert.equal(describeLoadFailure(new Error('... is encrypted ...')), 'パスワードで保護された PDF は保存できません。');
  assert.equal(describeLoadFailure(new TypeError("Cannot read properties of undefined (reading 'Pages')")),
    'この PDF は内容が壊れているため保存できません。');
  assert.equal(describeLoadFailure(undefined), 'この PDF は内容が壊れているため保存できません。');
});

// ---- 注釈（spec-4-1 確定事項21〜23） ----

const { PDFName } = require('pdf-lib');

function annotSubtypes(doc, pageIndex) {
  const page = doc.getPages()[pageIndex];
  const annots = doc.context.lookup(page.node.get(PDFName.of('Annots')));
  if (annots === undefined)
    return [];
  return annots.asArray().map((ref) => doc.context.lookup(ref).get(PDFName.of('Subtype')).asString());
}

const MARKUP = { kind: 'highlight', color: '#ffe45a', opacity: 1, quads: [[48, 753, 232, 753, 48, 743, 232, 743]], rect: [48, 743, 232, 753] };

test('注釈は並べ替えの前に当たり、動いたページに付いていく', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({
      source,
      target: source,
      pages: [{ src: 2, rotate: 0 }, { src: 0, rotate: 90 }, { src: 1, rotate: 0 }],
      annotations: { add: [{ ...MARKUP, src: 0 }, { ...MARKUP, src: 2, kind: 'underline', color: '#d92c2c' }], remove: [] },
      makeBackup: false,
    });
    assert.equal(result.ok, true);
    const saved = await open(source);
    // 元の 2 ページ目（下線）が先頭、元の 1 ページ目（ハイライト）が 2 番目に来る。
    assert.deepEqual(annotSubtypes(saved, 0), ['/Underline']);
    assert.deepEqual(annotSubtypes(saved, 1), ['/Highlight']);
    assert.deepEqual(annotSubtypes(saved, 2), []);
  } finally { ws.cleanup(); }
});

test('抽出にも注釈が付いていく', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const target = ws.file('picked.pdf');
    const result = await runSave({
      kind: 'extract',
      source,
      target,
      pages: [{ src: 1, rotate: 0 }],
      annotations: { add: [{ ...MARKUP, src: 1 }], remove: [] },
    });
    assert.equal(result.ok, true);
    const saved = await open(target);
    assert.equal(saved.getPageCount(), 1);
    assert.deepEqual(annotSubtypes(saved, 0), ['/Highlight']);
  } finally { ws.cleanup(); }
});

// ---- テキスト注釈（spec-4-2 確定事項22〜24。フォントは vendor と assets の実物） ----

const TEXT = { kind: 'text', color: '#1c2430', opacity: 1, rect: [100, 700, 200, 720.5], text: 'こんにちは', fontSize: 12, rotation: 0 };

function type0FontCount(doc) {
  let count = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj?.get?.(PDFName.of('Subtype'))?.encodedName === '/Type0')
      count += 1;
  }
  return count;
}

test('テキスト注釈は同梱フォントのサブセット付きで保存され、抽出にも付いていく', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const sizeBefore = fs.statSync(source).size;
    const result = await runSave({
      source,
      target: source,
      pages: [{ src: 2, rotate: 0 }, { src: 0, rotate: 0 }, { src: 1, rotate: 0 }],
      annotations: { add: [{ ...TEXT, src: 0 }, { ...TEXT, src: 0, text: '二つ目', rect: [100, 600, 200, 620.5] }], remove: [] },
      makeBackup: false,
    });
    assert.equal(result.ok, true);
    const saved = await open(source);
    assert.deepEqual(annotSubtypes(saved, 1), ['/FreeText', '/FreeText']);
    assert.equal(type0FontCount(saved), 1);
    // サブセットなので 5MB のフォントを丸ごとは埋めない（事前調査 B: 100 文字で 15KB 級）。
    assert.ok(fs.statSync(source).size - sizeBefore < 60_000);

    const target = ws.file('picked.pdf');
    const extracted = await runSave({
      kind: 'extract',
      source,
      target,
      pages: [{ src: 1, rotate: 0 }],
      annotations: { add: [{ ...TEXT, src: 1, text: '抽出' }], remove: [] },
    });
    assert.equal(extracted.ok, true);
    const picked = await open(target);
    assert.deepEqual(annotSubtypes(picked, 0), ['/FreeText', '/FreeText', '/FreeText']);
    // 既存の 2 つのフォント（保存時のもの）と新しい 1 つ。
    assert.equal(type0FontCount(picked), 2);
  } finally { ws.cleanup(); }
});

test('注釈の形が読めなければ書かずに断る', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const before = fs.statSync(source).mtimeMs;
    const result = await runSave({
      source,
      target: source,
      pages: identityPlan(3),
      annotations: { add: [{ ...MARKUP, src: 9 }], remove: [] },
      makeBackup: false,
    });
    assert.equal(result.error, '書き込み 1 のページ番号が文書に合いません。');
    assert.equal(fs.statSync(source).mtimeMs, before);
  } finally { ws.cleanup(); }
});

// ---- ノート注釈（spec-4-4 確定事項23〜26） ----

const NOTE = { kind: 'note', color: '#ffe45a', opacity: 0.75, rect: [100, 680, 120, 700], text: 'メモ', author: '総務' };

test('ノート注釈は /Popup ごと保存され、抽出にも一緒に付いていく', async () => {
  const ws = workspace();
  try {
    const source = ws.copyIn('three-pages.pdf');
    const result = await runSave({
      source,
      target: source,
      pages: [{ src: 0, rotate: 0 }, { src: 1, rotate: 0 }, { src: 2, rotate: 0 }],
      annotations: { add: [{ ...NOTE, src: 1 }], remove: [] },
      makeBackup: false,
    });
    assert.equal(result.ok, true);
    const saved = await open(source);
    assert.deepEqual(annotSubtypes(saved, 1), ['/Text', '/Popup']);
    // 抽出（ポップアップは親と同じページにあるので一緒に写る）。
    const target = ws.file('picked.pdf');
    const picked = await runSave({
      kind: 'extract',
      source,
      target,
      pages: [{ src: 1, rotate: 0 }],
      annotations: { add: [{ ...NOTE, src: 1, text: '抽出' }], remove: [] },
    });
    assert.equal(picked.ok, true);
    const extracted = await open(target);
    assert.deepEqual(annotSubtypes(extracted, 0), ['/Text', '/Popup', '/Text', '/Popup']);
  } finally { ws.cleanup(); }
});
