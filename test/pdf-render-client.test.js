'use strict';

// ページの絵をワーカーで描く入口（renderer/pdf-render-client.js。docs/07 決定107。2026-12-21 の受入検査の不合格「6ページ目が飛ぶ」
// 「6ページ目をサムネイルから選択しても5ページ目が選択される」「全体的に表示が重くて鈍重である」の直し）。
// 本物のワーカーの代わりに、送られたメッセージを控え、返事を試験から返せる FakeWorker を使う。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const workers = [];
class FakeWorker {
  constructor(url, options) {
    this.url = String(url);
    this.options = options;
    this.sent = [];
    this.onmessage = null;
    this.onerror = null;
    this.terminated = false;
    workers.push(this);
  }

  postMessage(message, transfer) {
    this.sent.push({ message, transfer });
  }

  reply(data) {
    this.onmessage({ data });
  }

  terminate() {
    this.terminated = true;
  }
}

globalThis.Worker = FakeWorker;
globalThis.OffscreenCanvas = function OffscreenCanvas() {};
globalThis.location = { href: 'app://sigk/index.html' };
require('../renderer/pdf-render-pool.js');
require('../renderer/pdf-render-client.js');
const client = globalThis.SigK.pdfRenderClient;

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(check, label) {
  for (let i = 0; i < 200; i += 1) {
    const value = check();
    if (value)
      return value;
    await tick();
  }
  throw new Error(`待ちきれなかった: ${label}`);
}

// 画面の pdf.js の文書の代わり。getData は呼ばれるたびに新しいバイト列を返す（本物と同じ）。
function fakeDoc({ size = 2032823, storage = null } = {}) {
  return {
    dataCalls: 0,
    async getData() {
      this.dataCalls += 1;
      return new Uint8Array(4);
    },
    async getDownloadInfo() {
      return { length: size };
    },
    annotationStorage: { serializable: storage === null ? { map: null, hash: '' } : { map: new Map(storage.entries), hash: storage.hash } },
  };
}

function fakePage(number) {
  const page = {
    pageNumber: number,
    direct: [],
    render(params) {
      page.direct.push(params);
      return { promise: Promise.resolve(), cancel() {} };
    },
  };
  return page;
}

function fakeTarget(width = 1588, height = 1123) {
  const drawn = [];
  return { drawn, canvas: { width, height }, drawImage: (...args) => drawn.push(args) };
}

const viewport = { viewBox: [0, 0, 1191.1, 841.9], userUnit: 1, scale: 1.333, rotation: 0 };

function fakeBitmap() {
  return { closed: false, close() { this.closed = true; } };
}

// index 番のワーカーに、type のメッセージが n 件目まで届くのを待つ。
async function message(index, type, n = 1) {
  return until(() => workers[index]?.sent.filter((s) => s.message.type === type)[n - 1], `${index} 番の ${type}`);
}

test('ページの表示はワーカーで描き、届いた絵を canvas に描き込む（画面の処理は page.render を呼ばない）', async () => {
  const doc = fakeDoc({ storage: { hash: 'h1', entries: [['12R', { noView: true }]] } });
  const page = fakePage(3);
  const target = fakeTarget();
  const task = client.render(page, { doc, canvasContext: target, viewport, annotationMode: 2 });

  // 0 番（サムネイル用）を先に作り、ページの表示は 1 番で開く。
  const open = await message(1, 'open');
  assert.equal(workers[1].url, 'app://sigk/renderer/pdf-render-worker.mjs');
  assert.deepEqual(workers[1].options, { type: 'module' });
  assert.deepEqual(open.message.options, { gpu: true, webgpu: true });
  assert.equal(open.transfer.length, 1, 'バイト列は移す（写しを残さない）');
  workers[1].reply({ type: 'opened', id: open.message.id });

  const request = (await message(1, 'render')).message;
  assert.equal(request.id, open.message.id);
  assert.equal(request.page, 3);
  assert.deepEqual(request.viewBox, viewport.viewBox);
  assert.equal(request.scale, 1.333);
  assert.equal(request.rotation, 0);
  assert.equal(request.width, 1588);
  assert.equal(request.height, 1123);
  assert.equal(request.annotationMode, 2);
  assert.equal(request.cpu, false);
  assert.deepEqual(request.storage, { hash: 'h1', entries: [['12R', { noView: true }]] }, '読み込んだ書き込みの noView の印も送る');

  const bitmap = fakeBitmap();
  workers[1].reply({ type: 'done', job: request.job, bitmap });
  await task.promise;
  assert.deepEqual(target.drawn, [[bitmap, 0, 0]]);
  assert.equal(bitmap.closed, true);
  assert.equal(page.direct.length, 0);
});

test('サムネイル（cpu）は 0 番のワーカーで描き、ページの表示は 1・2 番のうち描いている数の少ないほうで描く', async () => {
  const doc = fakeDoc();
  const thumb = client.render(fakePage(1), { doc, canvasContext: fakeTarget(240, 170), viewport, cpu: true });
  const open0 = await message(0, 'open');
  workers[0].reply({ type: 'opened', id: open0.message.id });
  const thumbRequest = (await message(0, 'render')).message;
  assert.equal(thumbRequest.cpu, true);

  const first = client.render(fakePage(2), { doc, canvasContext: fakeTarget(), viewport });
  const open1 = await message(1, 'open', 2);
  workers[1].reply({ type: 'opened', id: open1.message.id });
  const firstRequest = (await message(1, 'render', 2)).message;
  // 1 番が描いている間に頼んだページは 2 番へ。
  const second = client.render(fakePage(3), { doc, canvasContext: fakeTarget(), viewport });
  const open2 = await message(2, 'open');
  workers[2].reply({ type: 'opened', id: open2.message.id });
  const secondRequest = (await message(2, 'render')).message;
  assert.equal(secondRequest.page, 3);

  workers[0].reply({ type: 'done', job: thumbRequest.job, bitmap: fakeBitmap() });
  workers[1].reply({ type: 'done', job: firstRequest.job, bitmap: fakeBitmap() });
  workers[2].reply({ type: 'done', job: secondRequest.job, bitmap: fakeBitmap() });
  await Promise.all([thumb.promise, first.promise, second.promise]);
  assert.equal(doc.dataCalls, 3, 'ワーカーごとに 1 回ずつ開く');
});

test('64MB を超える文書は 0 番のワーカーだけで描く（ワーカーごとに開いてメモリーを使いすぎないため）', async () => {
  const doc = fakeDoc({ size: 64 * 1024 * 1024 + 1 });
  const before = [1, 2].map((index) => workers[index].sent.length);
  const task = client.render(fakePage(1), { doc, canvasContext: fakeTarget(), viewport });
  const open = await message(0, 'open', 2);
  workers[0].reply({ type: 'opened', id: open.message.id });
  const request = (await until(() => workers[0].sent.find((s) => s.message.type === 'render' && s.message.id === open.message.id), '0 番の render')).message;
  assert.equal(request.cpu, false);
  workers[0].reply({ type: 'done', job: request.job, bitmap: fakeBitmap() });
  await task.promise;
  assert.deepEqual([1, 2].map((index) => workers[index].sent.length), before);
});

test('ワーカーで開けなかった文書（パスワード付きなど）は、画面の処理で page.render を呼ぶ', async () => {
  const doc = fakeDoc();
  const page = fakePage(1);
  const target = fakeTarget();
  const task = client.render(page, { doc, canvasContext: target, viewport, annotationMode: 2 });
  const open = await until(() => workers[1].sent.concat(workers[2].sent).find((s) => s.message.type === 'open' && s.message.id > 3), 'open');
  const index = workers[1].sent.includes(open) ? 1 : 2;
  workers[index].reply({ type: 'open-failed', id: open.message.id, name: 'PasswordException', message: 'No password given' });
  await task.promise;
  assert.equal(page.direct.length, 1);
  assert.equal(page.direct[0].canvasContext, target);
  assert.equal(page.direct[0].annotationMode, 2);
});

test('取り消すと、ワーカーへ取り消しを送り、RenderingCancelledException で終わる（スクロールで捨てた描画は失敗ではない）', async () => {
  const doc = fakeDoc();
  const task = client.render(fakePage(4), { doc, canvasContext: fakeTarget(), viewport });
  const open = await until(() => workers[1].sent.concat(workers[2].sent).find((s) => s.message.type === 'open' && s.message.id === 5), 'open');
  const index = workers[1].sent.includes(open) ? 1 : 2;
  workers[index].reply({ type: 'opened', id: open.message.id });
  const request = (await until(() => workers[index].sent.find((s) => s.message.type === 'render' && s.message.id === 5), 'render')).message;
  task.cancel();
  await assert.rejects(task.promise, { name: 'RenderingCancelledException' });
  assert.ok(workers[index].sent.some((s) => s.message.type === 'cancel' && s.message.job === request.job));
  // 取り消した後に届いた絵は捨てる。
  const late = fakeBitmap();
  workers[index].reply({ type: 'done', job: request.job, bitmap: late });
  assert.equal(late.closed, true);
});

test('ワーカーで描けなかったページは、画面の処理で描き直す', async () => {
  const doc = fakeDoc();
  const page = fakePage(2);
  const task = client.render(page, { doc, canvasContext: fakeTarget(), viewport });
  const open = await until(() => workers[1].sent.concat(workers[2].sent).find((s) => s.message.type === 'open' && s.message.id === 6), 'open');
  const index = workers[1].sent.includes(open) ? 1 : 2;
  workers[index].reply({ type: 'opened', id: open.message.id });
  const request = (await until(() => workers[index].sent.find((s) => s.message.type === 'render' && s.message.id === 6), 'render')).message;
  workers[index].reply({ type: 'failed', job: request.job, name: 'Error', message: 'something' });
  await task.promise;
  assert.equal(page.direct.length, 1);
});

test('画面の文書を手放すと、開いたワーカーの文書を閉じる', async () => {
  const doc = fakeDoc();
  const task = client.render(fakePage(1), { doc, canvasContext: fakeTarget(240, 170), viewport, cpu: true });
  const open = await until(() => workers[0].sent.find((s) => s.message.type === 'open' && s.message.id === 7), 'open');
  workers[0].reply({ type: 'opened', id: 7 });
  const request = (await until(() => workers[0].sent.find((s) => s.message.type === 'render' && s.message.id === 7), 'render')).message;
  workers[0].reply({ type: 'done', job: request.job, bitmap: fakeBitmap() });
  await task.promise;
  client.forget(doc);
  await until(() => workers[0].sent.some((s) => s.message.type === 'close' && s.message.id === open.message.id), 'close');
});

test('ワーカーが止まったら、描いている途中のページを画面の処理で描き直し、以後そのワーカーには頼まない', async () => {
  const doc = fakeDoc();
  const page = fakePage(1);
  const task = client.render(page, { doc, canvasContext: fakeTarget(240, 170), viewport, cpu: true });
  const open = await until(() => workers[0].sent.find((s) => s.message.type === 'open' && s.message.id === 8), 'open');
  workers[0].reply({ type: 'opened', id: open.message.id });
  await until(() => workers[0].sent.find((s) => s.message.type === 'render' && s.message.id === 8), 'render');
  workers[0].onerror({ message: 'crash', preventDefault() {} });
  await task.promise;
  assert.equal(page.direct.length, 1);
  assert.equal(workers[0].terminated, true);
  // 0 番が止まった後のサムネイルは、ページの表示用のワーカーで描く。
  const next = client.render(fakePage(2), { doc, canvasContext: fakeTarget(240, 170), viewport, cpu: true });
  const reopened = await until(() => workers[1].sent.concat(workers[2].sent).find((s) => s.message.type === 'open' && s.message.id === 8), 'open');
  const index = workers[1].sent.includes(reopened) ? 1 : 2;
  workers[index].reply({ type: 'opened', id: 8 });
  const request = (await until(() => workers[index].sent.find((s) => s.message.type === 'render' && s.message.id === 8), 'render')).message;
  workers[index].reply({ type: 'done', job: request.job, bitmap: fakeBitmap() });
  await next.promise;
});

test('ワーカーの側は、画面の文書（document）を使わない設定で pdf.js を開く', () => {
  const source = fs.readFileSync(path.join(ROOT, 'renderer/pdf-render-worker.mjs'), 'utf8');
  assert.match(source, /import \* as pdfjsLib from '\.\.\/vendor\/pdf\.mjs';/);
  assert.match(source, /useWorkerFetch: true,/, 'document.baseURI を読む既定の判定を通らない');
  assert.match(source, /ownerDocument: fontDocument,/);
  assert.match(source, /FilterFactory: NoFilterFactory,/);
  assert.match(source, /isEvalSupported: false,/, 'PDF に埋め込まれた JavaScript の実行経路を塞ぐ（docs/02 第6章）');
  assert.match(source, /willReadFrequently: cpu === true/, 'サムネイルは CPU で描く（決定100 ⑤）');
});

test('index.html が受け渡しの処理を読み込み、ページの表示とサムネイルがそれを使う', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /<script src="renderer\/pdf-render-pool\.js"><\/script>\s*<script src="renderer\/pdf-render-client\.js"><\/script>/, 'ワーカーの管理を先に読み込む');
  const pageRender = fs.readFileSync(path.join(ROOT, 'renderer/page-render.js'), 'utf8');
  assert.match(pageRender, /entry\.task = renderTo\(page, \{ doc: entry\.source\?\.doc,/);
  const thumbnails = fs.readFileSync(path.join(ROOT, 'renderer/thumbnails.js'), 'utf8');
  assert.match(thumbnails, /client\.render\(page, \{ \.\.\.params, doc: source\.doc, cpu: true \}\)/);
  const viewer = fs.readFileSync(path.join(ROOT, 'renderer/viewer.js'), 'utf8');
  assert.match(viewer, /root\.SigK\.pdfRenderClient\?\.forget\(doc\);/);
});

test('文書を開いた時点で、使えるワーカーで開き始める（64MB を超える文書は 0 番だけ。0 番は前の試験で止めた）', async () => {
  const doc = fakeDoc();
  client.prepare(doc);
  for (const index of [1, 2])
    await until(() => workers[index].sent.find((s) => s.message.type === 'open' && s.message.id === 9), `${index} 番の open`);
  const big = fakeDoc({ size: 64 * 1024 * 1024 + 1 });
  client.prepare(big);
  for (let i = 0; i < 20; i += 1)
    await tick();
  assert.equal(workers.some((worker) => worker.sent.some((s) => s.message.type === 'open' && s.message.id === 10)), false, '0 番が止まっているので開かない');
});
