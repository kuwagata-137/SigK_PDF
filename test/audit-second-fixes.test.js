'use strict';

// 2 回目の監査（3 体）で見つかった不具合の再発を防ぐ試験（docs/07 決定114・決定115）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');

const { PDFDocument, PDFName, PDFString, PDFRawStream, decodePDFRawStream } = require('pdf-lib');
const { runTask } = require('../worker/pdf-task.js');
const { decodeTiff } = require('../worker/decode-tiff.js');
const { createTaskRunner } = require('../task-runner.js');
const { writeDocument, readSignature, tempPathFor, backupPathFor, backupTempPathFor } = require('../pdf-write.js');
const { createSettingsStore, pickUi, mergeUi } = require('../settings.js');
const { createImageIo } = require('../image-io.js');
const { pngBytes } = require('./fixtures/mosaic-sample.js');
const { createShell, makeSource } = require('./harness.js');

const N = PDFName.of;

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-second-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name) => path.join(dir, name);
}

async function contentsOf(file) {
  const doc = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  return doc.context.enumerateIndirectObjects().filter(([, value]) => value instanceof PDFRawStream)
    .map(([, value]) => Buffer.from(decodePDFRawStream(value).decode()).toString('latin1')).join('\n');
}

// 2 ページが、/Pages の 1 つの /Resources を共有する。1 ページ目は A（中で C を使う）、2 ページ目は B を描く。
async function shared(file) {
  const doc = await PDFDocument.create();
  const { context } = doc;
  const form = (text) => context.register(context.flateStream(text, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] }));
  const pages = [doc.addPage([200, 200]), doc.addPage([200, 200])];
  pages.forEach((page, index) => {
    page.node.delete(N('Resources'));
    page.node.set(N('Contents'), context.register(context.flateStream(`/${'AB'[index]} Do`)));
  });
  doc.catalog.Pages().set(N('Resources'), context.register(context.obj({ XObject: { A: form('% PUBLIC\n/C Do'), B: form('% SECRET'), C: form('% NESTED') } })));
  fs.writeFileSync(file, await doc.save());
  return file;
}

const SPECS = {
  extract: (source, target) => ({ kind: 'extract', source, target, pages: [{ src: 0, rotate: 0 }] }),
  split: (source, target) => ({ kind: 'split', source, parts: [{ pages: [0], target }] }),
  merge: (source, target) => ({ kind: 'merge', inputs: [{ path: source, pages: [0] }], target }),
  save: (source, target) => ({ kind: 'save', source, target, pages: [{ insert: 0, rotate: 0 }], inserts: [{ path: source, page: 0 }] }),
};

for (const kind of ['extract', 'split', 'merge']) {
  test(`${kind}: 資源を共有する PDF でも、選んでいないページだけが使う中身は出力に入らない`, async (t) => {
    const file = workspace(t);
    const result = await runTask(SPECS[kind](await shared(file('in.pdf')), file('out.pdf')));
    assert.equal(result.ok, true, result.error);
    const text = await contentsOf(file('out.pdf'));
    assert.match(text, /PUBLIC/);
    assert.match(text, /NESTED/, '描くフォームが借りている分は残す');
    assert.doesNotMatch(text, /SECRET/);
  });
}

test('差し込みでも、選んでいないページだけが使う中身は入らない', async (t) => {
  const file = workspace(t);
  const base = await PDFDocument.create();
  base.addPage([200, 200]);
  fs.writeFileSync(file('base.pdf'), await base.save());
  const result = await runTask({ ...SPECS.save(await shared(file('in.pdf')), file('out.pdf')), source: file('base.pdf') });
  assert.equal(result.ok, true, result.error);
  const text = await contentsOf(file('out.pdf'));
  assert.match(text, /PUBLIC/);
  assert.doesNotMatch(text, /SECRET/);
});

test('同じページを 2 回指す PDF で片方を削除しても、モザイクのある保存で残したページは白紙にならない', async (t) => {
  const file = workspace(t);
  const doc = await PDFDocument.create();
  const { context } = doc;
  const pages = [doc.addPage([200, 200]), doc.addPage([200, 200])];
  pages.forEach((page, index) => page.node.set(N('Contents'), context.register(context.flateStream(`% PAGE${index}`))));
  doc.catalog.Pages().lookup(N('Kids')).push(pages[1].ref);
  doc.catalog.Pages().set(N('Count'), context.obj(3));
  fs.writeFileSync(file('in.pdf'), await doc.save({ useObjectStreams: false }));
  const result = await runTask({
    kind: 'save', source: file('in.pdf'), target: file('out.pdf'), pages: [{ src: 0, rotate: 0 }, { src: 1, rotate: 0 }],
    mosaics: [{ src: 0, kind: 'png', box: [0, 0, 200, 200], bytes: pngBytes() }],
  });
  assert.equal(result.ok, true, result.error);
  assert.match(await contentsOf(file('out.pdf')), /PAGE1/);
});

test('画像より極端に大きいタイルを並べた TIFF は、伸長せずに断る', () => {
  const rows = 50;
  const offsets = 8 + 2 + 10 * 12 + 4;
  const bytes = Buffer.alloc(offsets + rows * 8);
  bytes.write('II', 0);
  bytes.writeUInt16LE(42, 2);
  bytes.writeUInt32LE(8, 4);
  bytes.writeUInt16LE(10, 8);
  const tags = [[256, 16], [257, rows], [258, 8], [259, 1], [262, 1], [277, 1], [322, 40000000], [323, 1], [324, offsets, rows], [325, offsets + rows * 4, rows]];
  tags.forEach(([tag, value, count = 1], index) => {
    const at = 10 + index * 12;
    bytes.writeUInt16LE(tag, at);
    bytes.writeUInt16LE(4, at + 2);
    bytes.writeUInt32LE(count, at + 4);
    bytes.writeUInt32LE(value, at + 8);
  });
  for (let index = 0; index < rows; index += 1) {
    bytes.writeUInt32LE(8, offsets + index * 4);
    bytes.writeUInt32LE(1, offsets + rows * 4 + index * 4);
  }
  assert.equal(decodeTiff(bytes).error, '画像が大きすぎます。');
});

// 保存のワーカーが、files のとおりにファイルを置いたところで止まる。
function stoppedRunner(files) {
  let ready = null;
  const stopped = new Promise((resolve) => { ready = resolve; });
  const utilityProcess = {
    fork() {
      const child = new EventEmitter();
      child.postMessage = () => {
        child.emit('message', { type: 'progress', phase: 'write' });
        files(child);
        ready();
      };
      child.kill = () => setImmediate(() => child.emit('exit', 0));
      setImmediate(() => child.emit('spawn'));
      return child;
    },
  };
  return { runner: createTaskRunner({ utilityProcess, workerPath: 'w.js' }), stopped };
}

test('本体を置き換えた直後に中止すると、元の内容をバックアップファイルに残し、保存できたことを返す', async (t) => {
  const file = workspace(t);
  const target = file('a.pdf');
  fs.writeFileSync(target, 'OLDER');
  const { runner, stopped } = stoppedRunner(() => {
    fs.writeFileSync(target, 'NEW');
    fs.writeFileSync(backupTempPathFor(target), 'OLD');
  });
  const saving = runner.run('s', { kind: 'save', target, makeBackup: true, pages: [{}] });
  await stopped;
  runner.cancel('s');
  const result = await saving;
  assert.equal(result.ok, true);
  assert.equal(result.signature.size, 3);
  assert.equal(result.backupMissed, false);
  assert.equal(fs.readFileSync(backupPathFor(target), 'utf8'), 'OLD');
  assert.equal(fs.existsSync(backupTempPathFor(target)), false);
});

test('バックアップファイルを作らない保存でも、置き換えたあとの中止は「変更していない」にしない', async (t) => {
  const file = workspace(t);
  const target = file('a.pdf');
  const { runner, stopped } = stoppedRunner((child) => {
    fs.writeFileSync(target, 'NEW');
    fs.writeFileSync(backupPathFor(target), 'BEFORE');
    child.emit('message', { type: 'replaced' });
  });
  const saving = runner.run('s', { kind: 'save', target, dropBackup: true, pages: [{}] });
  await stopped;
  runner.cancel('s');
  const result = await saving;
  assert.equal(result.ok, true);
  assert.equal(result.backupLeft, true, '消すはずの前のバックアップファイルが残っていることを知らせる');
});

test('置き換える前に中止したら、書きかけを消し、前のバックアップファイルは変えない', async (t) => {
  const file = workspace(t);
  const target = file('a.pdf');
  fs.writeFileSync(target, 'NOW');
  fs.writeFileSync(backupPathFor(target), 'BEFORE');
  const { runner, stopped } = stoppedRunner(() => {
    fs.writeFileSync(tempPathFor(target), 'NE');
    fs.writeFileSync(backupTempPathFor(target), 'N');
  });
  const saving = runner.run('s', { kind: 'save', target, makeBackup: true, pages: [{}] });
  await stopped;
  runner.cancel('s');
  assert.deepEqual(await saving, { canceled: true });
  assert.deepEqual(fs.readdirSync(path.dirname(target)).sort(), ['a.pdf', 'a.pdf.bak']);
  assert.equal(fs.readFileSync(backupPathFor(target), 'utf8'), 'BEFORE');
});

test('前に強制終了したときの控えの写しが残っていても、置き換えていない保存を「保存できた」にせず、写しと前の控えを変えない', async (t) => {
  for (const how of ['error', 'cancel']) {
    const file = workspace(t);
    const target = file('a.pdf');
    fs.writeFileSync(target, 'NOW');
    fs.writeFileSync(backupPathFor(target), 'BEFORE');
    fs.writeFileSync(backupTempPathFor(target), 'STALE');
    const { runner, stopped } = stoppedRunner((child) => {
      if (how === 'error')
        child.emit('message', { type: 'done', result: { error: '読み取り専用' } });
    });
    const saving = runner.run('s', { kind: 'save', target, makeBackup: true, pages: [{}] });
    await stopped;
    runner.cancel('s');
    assert.deepEqual(await saving, how === 'error' ? { error: '読み取り専用' } : { canceled: true });
    assert.equal(fs.readFileSync(target, 'utf8'), 'NOW');
    assert.equal(fs.readFileSync(backupPathFor(target), 'utf8'), 'BEFORE');
    if (how === 'error')
      assert.equal(fs.readFileSync(backupTempPathFor(target), 'utf8'), 'STALE');
  }
});

test('本体を置き換えた直後に、そのことを知らせる', async (t) => {
  const file = workspace(t);
  const target = file('a.pdf');
  fs.writeFileSync(target, 'OLD');
  let seen = null;
  await writeDocument(target, Buffer.from('NEW'), { makeBackup: true, onReplaced: () => { seen = [fs.readFileSync(target, 'utf8'), fs.existsSync(backupTempPathFor(target))]; } });
  assert.deepEqual(seen, ['NEW', true]);
});

test('画像の上書き保存で、バックアップファイルを更新できなかったことを返す', async (t) => {
  const file = workspace(t);
  const target = file('a.png');
  fs.writeFileSync(target, 'OLD');
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to.endsWith('.bak'))
      throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return rename(from, to);
  });
  const result = await createImageIo({ dialog: {} }).write(target, pngBytes(), { makeBackup: true });
  assert.equal(result.ok, true);
  assert.equal(result.backupMissed, true);
});

test('終了する前に、画像の書き出しが終わるのを待つ', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const quit = /app\.on\('will-quit', \(event\) => \{([\s\S]*?)\n\}\);/.exec(main)[1];
  assert.match(quit, /imageWrites\.size === 0/);
  assert.match(quit, /allSettled\(\[\.\.\.imageWrites\]\)/);
});

// 文書の中の、流れと辞書の文字をすべて並べる。
async function everythingIn(file) {
  const doc = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  return `${doc.context.enumerateIndirectObjects().map(([, value]) => value.toString()).join('\n')}\n${await contentsOf(file)}`;
}

test('モザイクのある保存で、削除したページの書き込みと入力欄の値が、構造ツリーから辿れても残らない', async (t) => {
  const file = workspace(t);
  const doc = await PDFDocument.create();
  const { context } = doc;
  const pages = [0, 1, 2].map(() => doc.addPage([200, 200]));
  const annot = (extra) => context.register(context.obj({ Type: 'Annot', Rect: [0, 0, 9, 9], ...extra }));
  const refs = [
    annot({ Subtype: 'FreeText', Contents: PDFString.of('DELNOTE') }),
    annot({ Subtype: 'Widget', FT: 'Tx', T: PDFString.of('f'), V: PDFString.of('DELVALUE') }),
  ];
  pages[1].node.set(N('Annots'), context.obj(refs));
  const stays = annot({ Subtype: 'FreeText', Contents: PDFString.of('STAYNOTE') });
  pages[2].node.set(N('Annots'), context.obj([stays]));
  const element = (page, obj) => context.register(context.obj({ S: 'Form', Pg: page.ref, K: { Type: 'OBJR', Obj: obj } }));
  doc.catalog.set(N('StructTreeRoot'), context.register(context.obj({ Type: 'StructTreeRoot', K: [...refs.map((ref) => element(pages[1], ref)), element(pages[2], stays)] })));
  doc.catalog.set(N('AcroForm'), context.obj({ Fields: [refs[1]] }));
  fs.writeFileSync(file('in.pdf'), await doc.save({ useObjectStreams: false }));
  const result = await runTask({
    kind: 'save', source: file('in.pdf'), target: file('out.pdf'), pages: [{ src: 0, rotate: 0 }, { src: 2, rotate: 0 }],
    mosaics: [{ src: 0, kind: 'png', box: [0, 0, 200, 200], bytes: pngBytes() }],
  });
  assert.equal(result.ok, true, result.error);
  const text = await everythingIn(file('out.pdf'));
  assert.doesNotMatch(text, /DELNOTE|DELVALUE/);
  assert.match(text, /STAYNOTE/);
});

test('抽出の出力に、リンクの構造への行き先から辿れるほかのページの文字と、要素の多い配列の失敗が無い', async (t) => {
  const file = workspace(t);
  const doc = await PDFDocument.create();
  const { context } = doc;
  const pages = [doc.addPage([200, 200]), doc.addPage([200, 200])];
  const root = context.register(context.obj({ Type: 'StructTreeRoot' }));
  const elements = ['OWNTEXT', 'OTHERTEXT'].map((text, index) => context.register(context.obj({ S: 'P', P: root, Pg: pages[index].ref, ActualText: PDFString.of(text) })));
  context.lookup(root).set(N('K'), context.obj(elements));
  doc.catalog.set(N('StructTreeRoot'), root);
  pages[0].node.set(N('Annots'), context.obj([context.register(context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 9, 9], A: { S: 'GoTo', D: [pages[1].ref, 'Fit'], SD: [elements[0], 'Fit'] } }))]));
  pages[0].node.set(N('PieceInfo'), context.obj({ Big: Array.from({ length: 200000 }, () => 0) }));
  fs.writeFileSync(file('in.pdf'), await doc.save());
  const result = await runTask(SPECS.extract(file('in.pdf'), file('out.pdf')));
  assert.equal(result.ok, true, result.error);
  assert.doesNotMatch(await everythingIn(file('out.pdf')), /OTHERTEXT/);
});

test('外観の辞書が間接参照でも、削除した書き込みの外観は残らない', async (t) => {
  const file = workspace(t);
  const doc = await PDFDocument.create();
  const { context } = doc;
  const page = doc.addPage([200, 200]);
  const look = (text, extra) => context.register(context.flateStream(text, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], ...extra }));
  const common = look('% STAYCOMMON');
  const inner = { Resources: { XObject: { I: look('% GONEINNER'), C: common } } };
  const states = context.register(context.obj({ On: look('% GONELOOK', inner) }));
  const stamp = (ap) => context.register(context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 9, 9], AS: 'On', AP: ap }));
  const refs = [stamp(context.register(context.obj({ N: states }))), stamp(context.obj({ N: look('% STAYLOOK', { Resources: { XObject: { C: common } } }) }))];
  page.node.set(N('Annots'), context.obj(refs));
  fs.writeFileSync(file('in.pdf'), await doc.save({ useObjectStreams: false }));
  const result = await runTask({ kind: 'save', source: file('in.pdf'), target: file('out.pdf'), pages: [{ src: 0, rotate: 0 }], annotations: { add: [], remove: [`${refs[0].objectNumber}R`] } });
  assert.equal(result.ok, true, result.error);
  const text = await contentsOf(file('out.pdf'));
  assert.doesNotMatch(text, /GONELOOK|GONEINNER/);
  assert.match(text, /STAYLOOK/);
  assert.match(text, /STAYCOMMON/, '残した書き込みも使う分は消さない');
});

test('差分符号（Predictor）で圧縮したページを抽出しても、使っている図とフォントが残り、ほかのページの分は残らない', async (t) => {
  const file = workspace(t);
  for (const [predictor, kind] of [[12, 2], [15, 4], [15, 3], [11, 1], [2, null]]) {
    const doc = await PDFDocument.create();
    const { context } = doc;
    const pages = [doc.addPage([200, 200]), doc.addPage([200, 200])];
    const form = (text) => context.register(context.flateStream(text, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] }));
    const resources = context.register(context.obj({ XObject: { A: form('% USEDFORM'), B: form('% OTHERFORM') } }));
    pages.forEach((page, index) => {
      const plain = Buffer.from(`q 1 0 0 1 20 100 cm /${'AB'[index]} Do Q  `.padEnd(40));
      page.node.set(N('Resources'), resources);
      page.node.set(N('Contents'), context.register(context.stream(zlib.deflateSync(encode(plain, 8, kind)), { Filter: ['FlateDecode'], DecodeParms: [{ Predictor: predictor, Columns: 8 }] })));
    });
    fs.writeFileSync(file('in.pdf'), await doc.save());
    const result = await runTask(SPECS.extract(file('in.pdf'), file('out.pdf')));
    assert.equal(result.ok, true, result.error);
    const text = await contentsOf(file('out.pdf'));
    assert.match(text, /USEDFORM/, `Predictor ${predictor}・種類 ${kind}`);
    assert.doesNotMatch(text, /OTHERFORM/);
  }
});

// PNG の種類 kind で差分を取る（null は TIFF の Predictor 2）。
function encode(plain, columns, kind) {
  const rows = [];
  for (let from = 0; from < plain.length; from += columns) {
    const at = (index, up) => (index < 0 || from - up < 0 ? 0 : plain[from - up + index]);
    const row = Array.from({ length: columns }, (_unused, index) => {
      const [left, up, corner] = [at(index - 1, 0), at(index, columns), at(index - 1, columns)];
      const guess = left + up - corner;
      const nearest = [left, up, corner].reduce((best, value) => (Math.abs(guess - value) < Math.abs(guess - best) ? value : best));
      return (plain[from + index] - [0, left, up, (left + up) >> 1, nearest][kind ?? 1]) & 255;
    });
    rows.push(...(kind === null ? [] : [kind]), ...row);
  }
  return Buffer.from(rows);
}

test('抽出で、ほかのページの書き込みの本文は残らず、再生の辞書とポップアップは残る', async (t) => {
  const file = workspace(t);
  const doc = await PDFDocument.create();
  const { context } = doc;
  const pages = [doc.addPage([200, 200]), doc.addPage([200, 200])];
  const annot = (extra) => context.register(context.obj({ Type: 'Annot', Rect: [0, 0, 9, 9], ...extra }));
  const other = annot({ Subtype: 'FreeText', Contents: PDFString.of('OTHERNOTE') });
  pages[1].node.set(N('Annots'), context.obj([other]));
  const rendition = context.register(context.obj({ S: 'MR', C: { S: 'MCD', D: PDFString.of('CLIP') }, P: { MH: { C: true } } }));
  pages[0].node.set(N('Annots'), context.obj([
    annot({ Subtype: 'Link', A: { S: 'Hide', T: other } }), annot({ Subtype: 'Screen', A: { S: 'Rendition', R: rendition, OP: 0 } }),
    annot({ Subtype: 'Text', Contents: PDFString.of('OWNNOTE'), Popup: annot({ Subtype: 'Popup', Contents: PDFString.of('OWNPOPUP') }) }),
  ]));
  fs.writeFileSync(file('in.pdf'), await doc.save());
  const result = await runTask(SPECS.extract(file('in.pdf'), file('out.pdf')));
  assert.equal(result.ok, true, result.error);
  const text = await everythingIn(file('out.pdf'));
  assert.doesNotMatch(text, /OTHERNOTE/);
  for (const word of [/CLIP/, /OWNNOTE/, /OWNPOPUP/])
    assert.match(text, word);
});

test('同じ圧縮データを何本もの帯が指す TIFF は、途中で断る', () => {
  const rows = 40;
  const packed = zlib.deflateSync(Buffer.alloc(50 * 1000 * 1000));
  const tags = [[256, 16], [257, rows], [258, 8], [259, 8], [262, 1], [273, 0, rows], [277, 1], [278, 1], [279, 0, rows]];
  const lists = 8 + 2 + tags.length * 12 + 4;
  const data = lists + rows * 8;
  const bytes = Buffer.alloc(data + packed.length);
  bytes.write('II', 0);
  bytes.writeUInt16LE(42, 2);
  bytes.writeUInt32LE(8, 4);
  bytes.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, value, count = 1], index) => {
    const at = 10 + index * 12;
    bytes.writeUInt16LE(tag, at);
    bytes.writeUInt16LE(4, at + 2);
    bytes.writeUInt32LE(count, at + 4);
    bytes.writeUInt32LE({ 273: lists, 279: lists + rows * 4 }[tag] ?? value, at + 8);
  });
  for (let index = 0; index < rows; index += 1) {
    bytes.writeUInt32LE(data, lists + index * 4);
    bytes.writeUInt32LE(packed.length, lists + (rows + index) * 4);
  }
  packed.copy(bytes, data);
  assert.match(decodeTiff(bytes).error, /読み込めませんでした/);
});

test('設定ファイルを読めない間の変更は、読めたときの設定に当て直し、履歴と作成者名を失わない', (t) => {
  const file = workspace(t);
  const dir = path.dirname(file('x'));
  const first = createSettingsStore({ dir });
  first.load();
  first.set({ recent: [{ path: 'C:\\old.pdf', name: 'old.pdf', openedAt: null }], annotAuthor: 'KEEP', mode: 'tools' });
  assert.equal(first.save(), true);
  const original = fs.readFileSync;
  let locked = true;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (locked && String(target).endsWith('settings.json'))
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return original(target, ...rest);
  });
  const store = createSettingsStore({ dir });
  store.load();
  store.set((now) => ({ recent: [{ path: 'C:\\new.pdf', name: 'new.pdf', openedAt: null }, ...now.recent] }));
  store.set((now) => mergeUi(pickUi(now), { sidePanel: { open: false } }));
  assert.equal(store.save(), false);
  assert.equal(store.get().recent.length, 1, '読めない間も、変えた値は使える');
  locked = false;
  assert.equal(store.save(), true);
  const saved = JSON.parse(original(file('settings.json'), 'utf8'));
  assert.deepEqual(saved.recent.map((entry) => entry.name), ['new.pdf', 'old.pdf']);
  assert.deepEqual([saved.annotAuthor, saved.mode, saved.sidePanel.open], ['KEEP', 'tools', false]);
});

// ---- 画面 ----

test('保存後に読み直せなくても、次の保存で並べ替えと回転を二重に当てない', async (t) => {
  const file = workspace(t);
  const target = file('a.pdf');
  const doc = await PDFDocument.create();
  [101, 102, 103].forEach((width) => doc.addPage([width, 200]));
  fs.writeFileSync(target, await doc.save());
  const stat = await readSignature(target);
  const shell = await createShell({ files: { [target]: makeSource({ path: target, name: 'a.pdf', size: stat.size, mtimeMs: stat.mtimeMs }) } });
  t.after(() => shell.cleanup());
  await shell.SigK.tabs.openPath(target);
  await shell.flush();
  // 画面の偽の文書は中身を持たないので、保存前の中身を本物のバイト列で渡す。
  const opened = new Uint8Array(fs.readFileSync(target));
  shell.pdfjs.documents[0].getData = async () => opened;
  shell.window.taskAPI.run = (_id, spec) => runTask(spec);
  shell.window.pdfAPI.read = async () => ({ error: '使用中', code: 'EBUSY' });
  const shape = async () => (await PDFDocument.load(fs.readFileSync(target))).getPages().map((page) => `${page.getWidth()}@${page.getRotation().angle}`).join(' ');

  const plan = shell.SigK.viewer.getPlan();
  shell.SigK.pageEdit.commit([{ ...plan[1] }, { ...plan[0], rotate: 90 }, plan[2]], { before: [], after: [] });
  assert.equal((await shell.SigK.save.saveActive()).ok, true);
  assert.equal(await shape(), '102@0 101@90 103@0');
  assert.equal(shell.SigK.viewer.isDirty(), false);
  shell.SigK.pageEdit.rotate(90, [2]);
  const second = await shell.SigK.save.saveActive();
  assert.equal(second.ok, true, second.error);
  assert.equal(await shape(), '102@0 101@90 103@90');
});

const pathOf = (name) => `C:\\work\\${name}.pdf`;
const idOf = (shell, name) => shell.SigK.tabs.list().find((tab) => tab.name === `${name}.pdf`).id;

async function setup(t, names) {
  const files = Object.fromEntries(['a', 'b', 'c'].map((name) => [pathOf(name), makeSource({ path: pathOf(name), name: `${name}.pdf`, size: 1024, mtimeMs: 1000 })]));
  const shell = await createShell({ files });
  t.after(() => shell.cleanup());
  for (const name of names)
    await shell.SigK.tabs.openPath(pathOf(name));
  await shell.flush();
  return shell;
}

function dirty(shell, name) {
  shell.SigK.tabs.activate(idOf(shell, name));
  shell.SigK.pageEdit.rotate(90, [0]);
}

const question = (shell) => shell.document.getElementById('confirm-discard-text').textContent;
const press = (shell, answer) => shell.document.getElementById(`confirm-discard-${answer}`).click();

test('タブを閉じる確認の途中でウインドウを閉じても、ほかのタブは改めて確認する', async (t) => {
  const shell = await setup(t, ['a', 'b']);
  dirty(shell, 'a');
  dirty(shell, 'b');
  const closing = shell.SigK.tabs.closeTab(idOf(shell, 'b'));
  const leaving = shell.SigK.confirmDiscard.askAll();
  assert.equal(shell.SigK.confirmDiscard.askAll(), leaving, '重ねて閉じても確認は 1 本');
  await shell.flush();
  assert.match(question(shell), /b\.pdf/);
  press(shell, 'discard');
  assert.equal(await closing, true);
  await shell.flush();
  assert.equal(shell.SigK.confirmDiscard.isOpen(), true);
  assert.match(question(shell), /a\.pdf/);
  press(shell, 'cancel');
  assert.equal(await leaving, false);
  assert.equal(shell.SigK.tabs.isDirty(idOf(shell, 'a')), true);
});

test('読み込みの途中の Ctrl+Z で、元に戻す記録を失わない', async (t) => {
  const shell = await setup(t, ['a', 'b']);
  const { toolHistory, tabs } = shell.SigK;
  shell.SigK.shell.setMode(shell.document, 'tools');
  tabs.activate(idOf(shell, 'b'));
  assert.equal(shell.SigK.pageTransfer.move([0], 3), true);
  tabs.activate(idOf(shell, 'a'));
  const { isOpening } = tabs;
  tabs.isOpening = () => true;
  assert.equal(toolHistory.undo(), false);
  tabs.isOpening = isOpening;
  assert.equal(toolHistory.undo(), true);
  assert.equal(tabs.isDirty(idOf(shell, 'b')), false);
});

test('保存中に編集した帯は、変更が無ければ開き直してからツールを実行し、変更があれば［保存せずに実行］を使わせない', async (t) => {
  const shell = await setup(t, ['a']);
  const id = idOf(shell, 'a');
  dirty(shell, 'a');
  const gate = Promise.withResolvers();
  shell.window.taskAPI.run = async (_id, spec) => {
    await gate.promise;
    return { ok: true, path: spec.target, signature: { size: 2048, mtimeMs: 2000 } };
  };
  const saving = shell.SigK.save.saveActive();
  await shell.flush();
  shell.SigK.pageEdit.rotate(90, [1]);
  gate.resolve();
  assert.equal((await saving).edited, true);

  const { confirmUnsavedRun, runGuard } = shell.SigK;
  let asked = null;
  confirmUnsavedRun.ask = async (options) => { asked = options; return 'cancel'; };
  await runGuard.confirmUnsaved([id], { verb: '結合' });
  assert.equal(asked.canRun, false);
  assert.match(asked.note, /読み直していない/);

  shell.SigK.pageEdit.undo();
  assert.equal(shell.SigK.tabs.isDirty(id), false);
  shell.window.pdfAPI.read = async () => makeSource({ path: pathOf('a'), name: 'a.pdf', size: 2048, mtimeMs: 2000 });
  shell.window.pdfAPI.stat = async () => ({ ok: true, size: 2048, mtimeMs: 2000 });
  const guarded = await runGuard.confirmUnsaved([id], { verb: '結合' });
  assert.equal(guarded.go, true, guarded.error);
});

test('保存の通知は、バックアップファイルの問題と、保存中に加えた変更の両方を伝える', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.save.showSaved(true, { backupMissed: true });
  assert.match(shell.SigK.viewBanner.text(), /更新できませんでした.*もう一度保存してください/);
  shell.SigK.save.showSaved(true, { backupLeft: true });
  assert.match(shell.SigK.viewBanner.text(), /手動で削除してください.*もう一度保存してください/);
});
