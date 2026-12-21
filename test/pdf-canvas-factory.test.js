'use strict';

// pdf.js が描画の途中で作る作業用の canvas の作り方（renderer/pdf-canvas-factory.js。docs/07 決定106。2026-12-21 の不具合
// 「スクロールが 1 ページ飛ぶ」の直し）。大きい canvas だけを GPU で描き、小さい canvas は CPU で描く（willReadFrequently）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('../renderer/pdf-canvas-factory.js');
const factory = globalThis.SigK.pdfCanvasFactory;

const ROOT = path.join(__dirname, '..');

// getContext に渡した引数を控える canvas の代わり。
function fakeDocument() {
  const made = [];
  return {
    made,
    createElement(tag) {
      const canvas = { tag, width: 0, height: 0, contextOptions: null };
      canvas.getContext = (kind, options) => {
        canvas.contextOptions = { kind, ...options };
        return { canvas };
      };
      made.push(canvas);
      return canvas;
    },
  };
}

test('GPU で描くのは 512×512 画素以上の canvas（サムネイル・帯の紙の大きさは CPU のまま。決定100 ⑤）', () => {
  assert.equal(factory.GPU_MIN_PIXELS, 512 * 512);
  assert.equal(factory.usesGpu(512, 512), true);
  assert.equal(factory.usesGpu(1588, 1123), true, 'A3 横の 100%（画面の拡大率 100%）');
  assert.equal(factory.usesGpu(511, 512), false);
  // 左パネルのサムネイル（幅 240px のパネル・1 列・拡大率 200% でも 408×288）と帯の紙。
  assert.equal(factory.usesGpu(408, 288), false);
  assert.equal(factory.usesGpu(1, 1), false);
});

test('create は大きい canvas を GPU で、小さい canvas を CPU で描く 2D コンテキストにする', () => {
  const doc = fakeDocument();
  const made = new factory.CanvasFactory({ ownerDocument: doc });

  const big = made.create(1588, 1123);
  assert.equal(big.canvas.tag, 'canvas');
  assert.deepEqual([big.canvas.width, big.canvas.height], [1588, 1123]);
  assert.deepEqual(big.canvas.contextOptions, { kind: '2d', willReadFrequently: false });
  assert.equal(big.context.canvas, big.canvas);

  const small = made.create(200, 140);
  assert.deepEqual(small.canvas.contextOptions, { kind: '2d', willReadFrequently: true });
  assert.equal(doc.made.length, 2);
});

test('create は幅か高さが 0 以下なら投げる（pdf.js の DOMCanvasFactory と同じ）', () => {
  const made = new factory.CanvasFactory({ ownerDocument: fakeDocument() });
  assert.throws(() => made.create(0, 10), /Invalid canvas size/);
  assert.throws(() => made.create(10, -1), /Invalid canvas size/);
});

test('reset は大きさを変え、destroy は大きさを 0 にして canvas とコンテキストを手放す（pdf.js と同じ）', () => {
  const made = new factory.CanvasFactory({ ownerDocument: fakeDocument() });
  const entry = made.create(600, 600);

  made.reset(entry, 300, 200);
  assert.deepEqual([entry.canvas.width, entry.canvas.height], [300, 200]);
  assert.throws(() => made.reset(entry, 0, 200), /Invalid canvas size/);

  const canvas = entry.canvas;
  made.destroy(entry);
  assert.deepEqual([canvas.width, canvas.height], [0, 0]);
  assert.equal(entry.canvas, null);
  assert.equal(entry.context, null);
  assert.throws(() => made.destroy(entry), /Canvas is not specified/);
  assert.throws(() => made.reset(entry, 10, 10), /Canvas is not specified/);
});

// pdfjs-bridge.mjs は import を含むので jsdom の試験では読めない（test/harness.js）。文書を開く設定に渡していることを、ファイルの記述で確かめる。
test('pdf.js の入口は、文書を開く設定の CanvasFactory にこの作り方を渡し、index.html はこのファイルを classic スクリプトで読む', () => {
  const bridge = fs.readFileSync(path.join(ROOT, 'renderer', 'pdfjs-bridge.mjs'), 'utf8');
  assert.match(bridge, /CanvasFactory: window\.SigK\.pdfCanvasFactory\.CanvasFactory/);
  assert.doesNotMatch(bridge, /enableHWA/, 'すべての作業用の canvas を GPU で描く設定は使わない（小さい canvas で字が欠けるため）');

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /<script src="renderer\/pdf-canvas-factory\.js"><\/script>/);
});
