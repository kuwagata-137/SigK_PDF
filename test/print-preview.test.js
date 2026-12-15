'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShell, makeSource, TEST_PRINTER_CONFIG } = require('./harness.js');

// 印刷画面のプレビューの速さと残像（決定105。docs/spec-7-7-print-dialog.md）。
//
// jsdom には 2D コンテキストが無い。シート合成（print-sheet-render.js の composeSheet）を、本物と同じ画素数で何も描いていない canvas を
// 返すものに差し替え、描いた回数と、プレビューに表示した canvas を見る。描く処理は、CanvasRenderingContext2D がある時だけ合成まで進むので、
// 描き始める操作（withCanvas の中の fn）の間だけ、有ることにする。

const A3 = { id: 'psk:ISOA3', name: 'A3', width: 297000, height: 420000 };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, ng) => {
    resolve = ok;
    reject = ng;
  });
  return { promise, resolve, reject };
}

// composeSheet を差し替える。hold が true の間は、合成の結果を返さずに待たせる（release で返す。fail で失敗させる）。
function fakeCompose(shell) {
  const { SigK } = shell;
  const calls = [];
  const fake = { calls, hold: false, pending: [] };
  SigK.printSheetRender.composeSheet = (doc, sheet, { dpi, grayscale }) => {
    const canvas = doc.createElement('canvas');
    Object.assign(canvas, SigK.printSheetRender.sheetPixels(sheet, dpi));
    canvas.dataset.page = String(sheet.items[0]?.page ?? '');
    canvas.dataset.gray = String(grayscale === true);
    calls.push({ page: sheet.items[0]?.page, width: sheet.width, height: sheet.height });
    if (!fake.hold)
      return Promise.resolve({ canvas, rendered: [] });
    const wait = deferred();
    fake.pending.push({ ...wait, canvas });
    return wait.promise;
  };
  fake.release = () => {
    for (const { resolve, canvas } of fake.pending.splice(0))
      resolve({ canvas, rendered: [] });
  };
  fake.fail = () => {
    for (const { reject } of fake.pending.splice(0))
      reject(new Error('試験の失敗'));
  };
  return fake;
}

function withCanvas(shell, fn) {
  shell.window.CanvasRenderingContext2D = function CanvasRenderingContext2D() {};
  try {
    return fn();
  } finally {
    delete shell.window.CanvasRenderingContext2D;
  }
}

async function setup(t, options = {}) {
  const shell = await createShell(options);
  t.after(() => shell.cleanup());
  await shell.SigK.viewer.open(makeSource({ path: 'C:\\work\\a.pdf' }));
  await shell.flush();
  return { shell, fake: fakeCompose(shell) };
}

// 印刷画面を開き、プリンターの設定が届くのを待って、最初の用紙を描く。
async function openAndDraw(shell) {
  assert.equal(shell.SigK.print.open(), true);
  await shell.SigK.print.whenConfigReady();
  withCanvas(shell, () => shell.SigK.print.refreshPreview(false));
  await shell.flush();
}

const paperOf = (shell) => shell.document.getElementById('print-preview-paper');
const shownCanvas = (shell) => paperOf(shell).querySelector('canvas');

// 一覧の取得を待たせる（開き直した時に、取得の前の画面を見るため）。
function holdPrinterList(shell) {
  const wait = deferred();
  const list = shell.window.printAPI.listPrinters;
  shell.window.printAPI.listPrinters = () => wait.promise.then(() => list());
  return wait;
}

test('印刷画面を閉じて開き直した直後は、前に開いた時のプレビューの絵を表示しない', async (t) => {
  const { shell } = await setup(t);
  await openAndDraw(shell);
  const before = shownCanvas(shell);
  assert.ok(before !== null, '最初に開いた時の絵');

  shell.SigK.print.close();
  const list = holdPrinterList(shell);
  // 開いた直後（一覧の取得を待っている間）に、前の絵が無い。
  assert.equal(shell.SigK.print.open(), true);
  assert.equal(paperOf(shell).contains(before), false, '前の絵を消した');
  list.resolve();
  await shell.SigK.print.whenConfigReady();
});

test('別の文書で印刷画面を開いた時は、前の文書のプレビューの絵を表示せず、新しい文書の用紙を描く', async (t) => {
  const { shell, fake } = await setup(t);
  await openAndDraw(shell);
  const before = shownCanvas(shell);
  shell.SigK.print.close();

  await shell.SigK.viewer.open(makeSource({ path: 'C:\\work\\b.pdf' }));
  await shell.flush();
  fake.hold = true;
  withCanvas(shell, () => assert.equal(shell.SigK.print.open(), true));
  assert.equal(paperOf(shell).contains(before), false, '前の文書の絵を消した');
  assert.equal(shownCanvas(shell), null, '新しい絵が届くまでは、白い用紙');
  fake.release();
  await shell.SigK.print.whenConfigReady();
  await shell.flush();
  assert.ok(shownCanvas(shell) !== null && shownCanvas(shell) !== before, '新しい文書の絵');
});

test('閉じた後に描き終えた絵は、開き直した時に表示しない', async (t) => {
  const { shell, fake } = await setup(t);
  assert.equal(shell.SigK.print.open(), true);
  await shell.SigK.print.whenConfigReady();
  fake.hold = true;
  withCanvas(shell, () => shell.SigK.print.refreshPreview(false));
  const late = fake.pending[0].canvas;

  shell.SigK.print.close();
  fake.release();
  await shell.flush();
  fake.hold = false;
  const list = holdPrinterList(shell);
  assert.equal(shell.SigK.print.open(), true);
  assert.equal(paperOf(shell).contains(late), false, '閉じた後に届いた絵');
  list.resolve();
  await shell.SigK.print.whenConfigReady();
});

test('開き直した時は、前に取得したプリンターの設定で、一覧の取得を待たずにプレビューを描く', async (t) => {
  const { shell, fake } = await setup(t);
  await openAndDraw(shell);
  shell.SigK.print.close();
  const drawnBefore = fake.calls.length;

  const list = holdPrinterList(shell);
  withCanvas(shell, () => assert.equal(shell.SigK.print.open(), true));
  await shell.flush();
  assert.equal(fake.calls.length, drawnBefore + 1, '一覧が届く前に描いた');
  assert.ok(shownCanvas(shell) !== null);
  assert.equal(shell.document.getElementById('print-preview-size').textContent, '210.00 x 297.00 ミリ');

  // 取得し直した設定が前と同じなら、描き直さない。
  list.resolve();
  await shell.SigK.print.whenConfigReady();
  await shell.flush();
  assert.equal(fake.calls.length, drawnBefore + 1, '同じ設定では描き直さない');
});

test('アプリを起動し直した後の最初の印刷画面でも、ファイルに残した設定で、取得を待たずにプレビューを描く（決定105 の追加）', async (t) => {
  const configs = { 試験用プリンター: { ...structuredClone(TEST_PRINTER_CONFIG), paper: A3, imageable: { x: 4230, y: 4230, width: 288540, height: 411540 } } };
  const { shell, fake } = await setup(t, { printerConfigs: configs, rememberedConfigs: { 試験用プリンター: structuredClone(TEST_PRINTER_CONFIG) } });
  // プリンターの設定の取得（PowerShell）を待たせる。
  const wait = deferred();
  const configOf = shell.window.printAPI.printerConfig;
  shell.window.printAPI.printerConfig = (name) => wait.promise.then(() => configOf(name));

  withCanvas(shell, () => assert.equal(shell.SigK.print.open(), true));
  await shell.flush();
  withCanvas(shell, () => shell.SigK.print.refreshPreview(false));
  await shell.flush();
  assert.equal(shell.document.getElementById('print-preview-size').textContent, '210.00 x 297.00 ミリ', 'ファイルに残した設定（A4）で描いた');
  assert.ok(fake.calls.length >= 1);
  assert.ok(shownCanvas(shell) !== null);

  // 取得し終えた設定が違う時は描き直し、［印刷］も新しい設定を使う。
  wait.resolve();
  await shell.SigK.print.whenConfigReady();
  assert.equal(shell.document.getElementById('print-preview-size').textContent, '297.00 x 420.00 ミリ', '取得し直した設定（A3）');
  assert.equal(shell.SigK.printDialog.getConfig().paper.id, A3.id);
});

test('取得し直したプリンターの設定が前と違う時は、新しい設定で描き直し、［印刷］も新しい設定を使う', async (t) => {
  const configs = { 試験用プリンター: structuredClone(TEST_PRINTER_CONFIG) };
  const { shell } = await setup(t, { printerConfigs: configs });
  await openAndDraw(shell);
  shell.SigK.print.close();

  // 開いていない間に、プリンターの用紙が A3 に変わったことにする。
  configs.試験用プリンター = { ...structuredClone(TEST_PRINTER_CONFIG), paper: A3, imageable: { x: 4230, y: 4230, width: 288540, height: 411540 } };
  assert.equal(shell.SigK.print.open(), true);
  assert.equal(shell.document.getElementById('print-preview-size').textContent, '210.00 x 297.00 ミリ', '前に取得した設定（A4）');
  await shell.SigK.print.whenConfigReady();
  assert.equal(shell.document.getElementById('print-preview-size').textContent, '297.00 x 420.00 ミリ', '取得し直した設定（A3）');
  assert.equal(shell.SigK.printDialog.getConfig().paper.id, A3.id);
});

test('別の用紙へ移る時は、新しい絵が届くまで前の用紙の絵を表示しない', async (t) => {
  const { shell, fake } = await setup(t);
  await openAndDraw(shell);
  assert.equal(shownCanvas(shell).dataset.page, '1');

  fake.hold = true;
  withCanvas(shell, () => shell.document.getElementById('print-preview-next').click());
  assert.equal(shell.document.getElementById('print-preview-count').textContent, '2 / 3 ページ');
  assert.equal(shownCanvas(shell), null, '1 ページの絵を消した');
  fake.release();
  await shell.flush();
  assert.equal(shownCanvas(shell).dataset.page, '2');
});

test('用紙の絵を描けなかった時は、前の用紙の絵を残さない', async (t) => {
  const { shell, fake } = await setup(t);
  await openAndDraw(shell);

  fake.hold = true;
  withCanvas(shell, () => shell.document.getElementById('print-preview-next').click());
  fake.fail();
  await shell.flush();
  assert.equal(shownCanvas(shell), null);
  assert.equal(paperOf(shell).hidden, false, '用紙の枠は表示したまま');
});

test('色の設定だけを変えた時は、新しい絵が届くまで同じ用紙の前の絵を表示しておく', async (t) => {
  const { shell, fake } = await setup(t);
  await openAndDraw(shell);
  const before = shownCanvas(shell);

  fake.hold = true;
  withCanvas(shell, () => {
    shell.document.getElementById('print-gray').click();
    shell.SigK.print.refreshPreview();
  });
  assert.equal(shownCanvas(shell), before, '白く点滅させない');
  fake.release();
  await shell.flush();
  assert.equal(shownCanvas(shell).dataset.gray, 'true');
});

test('印刷画面を開いている間は、描いた用紙の絵を使い回す。開き直した時は描き直す', async (t) => {
  const { shell, fake } = await setup(t);
  await openAndDraw(shell);
  const first = shownCanvas(shell);
  const next = () => withCanvas(shell, () => shell.document.getElementById('print-preview-next').click());
  const prev = () => withCanvas(shell, () => shell.document.getElementById('print-preview-prev').click());

  next();
  await shell.flush();
  prev();
  await shell.flush();
  assert.equal(shownCanvas(shell), first, '1 ページの絵を使い回した');
  assert.deepEqual(fake.calls.map((call) => call.page), [1, 2]);
  next();
  await shell.flush();
  assert.deepEqual(fake.calls.map((call) => call.page), [1, 2], '2 ページも描き直さない');

  // 開き直した時は、書き込みを変えたかもしれないので、控えを使わない。
  shell.SigK.print.close();
  await openAndDraw(shell);
  assert.deepEqual(fake.calls.map((call) => call.page), [1, 2, 1]);
  assert.notEqual(shownCanvas(shell), first);
});
