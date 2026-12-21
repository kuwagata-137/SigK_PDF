(function (root) {
  'use strict';

  // pdf.js が描画の途中で作る作業用の canvas（透明のマスク〔SMask〕・透明のグループ・タイル模様・グラデーション）の作り方
  // （2026-12-21 の不具合「スクロールが 1 ページ飛ぶ」の直し。docs/07 決定106）。renderer/pdfjs-bridge.mjs が getDocument の CanvasFactory に渡す。
  //
  // pdf.js の既定（enableHWA: false）は、作業用の canvas をすべて CPU で描く（willReadFrequently）。図形ごとにページの大きさの
  // 透明のマスクやタイル模様を持つ PDF（Office から書き出したグラデーションの図形など）では、作業用の canvas を重ねる drawImage が
  // ページの大きさの範囲を何度も CPU で塗り、1 ページを描く間に画面の処理が 0.3〜0.9 秒ずつ止まった。止まっている間のホイールは
  // まとめて流れ、スクロールが飛んで、ページ番号欄も遅れて変わった。
  //
  // 大きい canvas だけを GPU で描く。小さい canvas を GPU で描くと、同時に何枚も描いた時に字の形が一部しか描かれないことがある
  // （Chromium の中の不具合。docs/07 決定100 ⑤・spec-2-5。左パネルのサムネイルと帯・盤の紙が CPU で描く理由）。サムネイルと帯の紙の
  // 作業用の canvas は、この大きさより小さいので CPU のまま。ページの表示の作業用の canvas は、A4 の 50%（約 400×560）より大きいと GPU で描く。
  const GPU_MIN_PIXELS = 512 * 512;

  function usesGpu(width, height) {
    return width * height >= GPU_MIN_PIXELS;
  }

  // pdf.js の DOMCanvasFactory（BaseCanvasFactory）と同じ口（create・reset・destroy）を持つ。違うのは、create が canvas の大きさで
  // GPU と CPU を選ぶ所だけ。pdf.js は new CanvasFactory({ ownerDocument, enableHWA }) で作る（enableHWA は使わない）。
  class CanvasFactory {
    constructor({ ownerDocument = root.document } = {}) {
      this._document = ownerDocument;
    }

    create(width, height) {
      if (width <= 0 || height <= 0)
        throw new Error('Invalid canvas size');
      const canvas = this._document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return { canvas, context: canvas.getContext('2d', { willReadFrequently: !usesGpu(width, height) }) };
    }

    reset(canvasAndContext, width, height) {
      if (!canvasAndContext.canvas)
        throw new Error('Canvas is not specified');
      if (width <= 0 || height <= 0)
        throw new Error('Invalid canvas size');
      canvasAndContext.canvas.width = width;
      canvasAndContext.canvas.height = height;
    }

    destroy(canvasAndContext) {
      if (!canvasAndContext.canvas)
        throw new Error('Canvas is not specified');
      canvasAndContext.canvas.width = 0;
      canvasAndContext.canvas.height = 0;
      canvasAndContext.canvas = null;
      canvasAndContext.context = null;
    }
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.pdfCanvasFactory = { GPU_MIN_PIXELS, usesGpu, CanvasFactory };
})(typeof window !== 'undefined' ? window : globalThis);
