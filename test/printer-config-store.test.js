'use strict';

// 取得できたプリンターの設定をファイルに残す（printer-config-store.js。docs/07 決定105 の追加）。
// ファイルは試験ごとの一時フォルダに書く。プリンター名は試験用の架空の名前にする。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FILE_NAME, MAX_PRINTERS, createPrinterConfigStore } = require('../printer-config-store.js');

const A4 = { id: 'psk:ISOA4', name: 'A4', width: 210000, height: 297000 };
const A3 = { id: 'psk:ISOA3', name: 'A3', width: 297000, height: 420000 };
const config = (paper = A4) => ({ ok: true, source: 'printer', paper, imageable: { x: 4230, y: 4230, width: 201540, height: 288540 }, paperSizes: [A4, A3] });

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-printer-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('残した設定は、アプリを起動し直した後（別の読み込み）でも読める。一覧に無いプリンターは返さない', (t) => {
  const dir = tempDir(t);
  const first = createPrinterConfigStore({ dir });
  first.put('試験用プリンター', config(A3));
  first.put('試験用プリンター2', config());
  const next = createPrinterConfigStore({ dir });
  assert.deepEqual(next.get(['試験用プリンター', '試験用プリンター3']), { 試験用プリンター: config(A3) });
});

test('取得に失敗した設定（ok: false）と空の名前は残さず、同じ設定は書き直さない', (t) => {
  const dir = tempDir(t);
  const writes = [];
  const store = createPrinterConfigStore({ dir, write: (file, text) => writes.push(text) });
  store.put('試験用', { ...config(), ok: false });
  store.put('', config());
  assert.equal(writes.length, 0);
  store.put('試験用', config());
  store.put('試験用', config());
  assert.equal(writes.length, 1, '同じ設定は書き直さない');
  store.put('試験用', config(A3));
  assert.equal(writes.length, 2);
});

test('残すのは最後に取得した順に決まった台数まで', (t) => {
  const dir = tempDir(t);
  const store = createPrinterConfigStore({ dir });
  for (let i = 0; i <= MAX_PRINTERS; i += 1)
    store.put(`試験用${i}`, config());
  const names = Array.from({ length: MAX_PRINTERS + 1 }, (_, i) => `試験用${i}`);
  const kept = Object.keys(createPrinterConfigStore({ dir }).get(names));
  assert.equal(kept.length, MAX_PRINTERS);
  assert.ok(!kept.includes('試験用0'), 'いちばん古いプリンターを外す');
});

test('壊れたファイル・形の違うファイルは使わずに知らせ、書けない時も止まらない', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, FILE_NAME), '{ 壊れた', 'utf8');
  const errors = [];
  const broken = createPrinterConfigStore({ dir, onError: (error) => errors.push(error) });
  assert.deepEqual(broken.get(['試験用']), {});
  assert.equal(errors.length, 1);

  fs.writeFileSync(path.join(dir, FILE_NAME), JSON.stringify({ version: 1, printers: { 試験用: { ok: true, paper: null } } }), 'utf8');
  assert.deepEqual(createPrinterConfigStore({ dir }).get(['試験用']), {}, '用紙の無い設定は使わない');

  const failing = createPrinterConfigStore({ dir, onError: (error) => errors.push(error), write: () => { throw new Error('EACCES'); } });
  assert.doesNotThrow(() => failing.put('試験用', config()));
  assert.equal(errors.length, 2);
});
