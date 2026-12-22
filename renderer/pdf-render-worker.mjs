// ページの絵を、画面の処理と別の処理の流れ（ワーカー）で描く（docs/07 決定107）。
//
// 画面の処理（メインスレッド）で pdf.js にページを描かせると、図形の多いページでは 1 回の描画で 0.3〜0.9 秒ずつ画面の処理が止まる。
// その間はスクロール・ページ番号欄・クリックが溜まり、空いた時にまとめて処理されるので、ページが飛んだように見え、押したサムネイルと
// 違うページが選ばれる（2026-12-21 の受入検査の不合格）。ここで描けば、描画に何秒かかっても画面の処理は止まらない。
//
// pdf-render-client.js が作り、メッセージで次をやり取りする。
//   → { type: 'open', id, data, options }     … 文書を開く（data は doc.getData() のバイト列）。
//   → { type: 'render', job, id, page, viewBox, userUnit, scale, rotation, width, height, annotationMode, storage, cpu }
//   → { type: 'cancel', job } ・ { type: 'close', id }
//   ← { type: 'opened', id } ・ { type: 'open-failed', id, name, message }
//   ← { type: 'done', job, bitmap } ・ { type: 'failed', job, name, message }
//
// このファイルは画面の文書（document）を持たない。pdf.js が DOM を使う 3 か所を、ワーカーで使える物に差し替える。
//   ・フォント: FontLoader は ownerDocument.fonts に FontFace を追加する。ワーカーの self.fonts を渡す（OffscreenCanvas はこれを使う）。
//   ・作業用の canvas: OffscreenCanvas で作る（OffscreenCanvasFactory）。
//   ・SVG のフィルター: ワーカーには SVG の要素が無いので、すべて "none" を返す（BaseFilterFactory と同じ）。透明のマスク（SMask）の
//     輝度・アルファの変換は、pdf.js がフィルターを使えない時の代わりの処理（getImageData で計算する。_bakeSMaskCanvas）で描く。

import * as pdfjsLib from '../vendor/pdf.mjs';

const VENDOR = new URL('../vendor/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = `${VENDOR}pdf.worker.mjs`;

// これ以上の画素の作業用の canvas を GPU で描く（pdf-canvas-factory.js の GPU_MIN_PIXELS と同じ値。決定106・決定100 ⑤）。
const GPU_MIN_PIXELS = 512 * 512;

// 作業用の canvas。gpu が false の文書（サムネイル用）では、すべて CPU で描く。
function factoryFor(gpu) {
  return class OffscreenCanvasFactory {
    create(width, height) {
      if (width <= 0 || height <= 0)
        throw new Error('Invalid canvas size');
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d', { willReadFrequently: !(gpu && width * height >= GPU_MIN_PIXELS) });
      return { canvas, context };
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
  };
}

class NoFilterFactory {
  addFilter() { return 'none'; }
  addHCMFilter() { return 'none'; }
  addAlphaFilter() { return 'none'; }
  addLuminosityFilter() { return 'none'; }
  addKnockoutFilter() { return 'none'; }
  addHighlightHCMFilter() { return 'none'; }
  addSelectionHCMFilter() { return 'none'; }
  addSelectionFilter() { return 'none'; }
  createSelectionStyle() { return null; }
  destroy() {}
}

// FontLoader が使うのは fonts だけ（FontFace の API がある時）。
const fontDocument = { fonts: self.fonts };

// pdf.js の解析用のワーカー（pdf.worker.mjs）は、このワーカーで開く文書すべてで 1 つを使う（文書ごとに作らない）。
let parser = null;
function parserWorker() {
  parser ??= new pdfjsLib.PDFWorker();
  return parser;
}

// id → { doc, storageHash, keys }
const docs = new Map();
// job → pdf.js の RenderTask
const jobs = new Map();

function getDocument(data, options) {
  return pdfjsLib.getDocument({
    data,
    cMapUrl: `${VENDOR}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${VENDOR}standard_fonts/`,
    wasmUrl: `${VENDOR}wasm/`,
    iccUrl: `${VENDOR}iccs/`,
    isEvalSupported: false,
    // 対応表・標準フォント・wasm は pdf.js の解析側（pdf.worker.mjs）が取りに行く。既定の判定は document.baseURI を読むので、明示する。
    useWorkerFetch: true,
    ownerDocument: fontDocument,
    CanvasFactory: factoryFor(options.gpu !== false),
    FilterFactory: NoFilterFactory,
    enableWebGPU: options.webgpu === true,
    worker: parserWorker(),
  });
}

async function open({ id, data, options = {} }) {
  try {
    const task = getDocument(data, options);
    const entry = { task, doc: null, storageHash: null, keys: new Set(), ready: null };
    docs.set(id, entry);
    entry.ready = task.promise.then((doc) => { entry.doc = doc; return doc; });
    await entry.ready;
    self.postMessage({ type: 'opened', id });
  } catch (error) {
    docs.delete(id);
    self.postMessage({ type: 'open-failed', id, name: error?.name ?? 'Error', message: String(error?.message ?? error) });
  }
}

// 画面の文書の注釈の保存領域（noView の印など）を、こちらの文書に同じに付ける。hash が同じなら何もしない。
function syncStorage(entry, storage) {
  if (storage === null || storage === undefined) {
    if (entry.keys.size === 0)
      return;
    for (const key of entry.keys)
      entry.doc.annotationStorage.remove(key);
    entry.keys.clear();
    entry.storageHash = null;
    return;
  }
  if (storage.hash === entry.storageHash)
    return;
  const next = new Set(storage.entries.map(([key]) => key));
  for (const key of entry.keys) {
    if (!next.has(key))
      entry.doc.annotationStorage.remove(key);
  }
  for (const [key, value] of storage.entries)
    entry.doc.annotationStorage.setValue(key, value);
  entry.keys = next;
  entry.storageHash = storage.hash;
}

async function render(message) {
  const { job, id, page: number, viewBox, userUnit, scale, rotation, width, height, annotationMode, storage, cpu } = message;
  try {
    const entry = docs.get(id);
    if (entry === undefined)
      throw new Error(`文書 ${id} を開いていません。`);
    const doc = await entry.ready;
    const page = await doc.getPage(number);
    if (!jobs.has(job))
      return;
    syncStorage(entry, storage);
    const base = page.getViewport({ scale, rotation });
    // 切った範囲（page-viewbox.js の viewportFor）でも同じ viewport になるよう、画面の側の範囲で作る。
    const viewport = new base.constructor({ viewBox, userUnit, scale, rotation });
    const canvas = new OffscreenCanvas(width, height);
    // サムネイル（cpu）は CPU で描く（決定100 ⑤。GPU の小さな canvas に何枚も同時に描くと、字の一部が欠けることがある）。
    const context = canvas.getContext('2d', { willReadFrequently: cpu === true || width * height < GPU_MIN_PIXELS });
    const task = page.render({ canvasContext: context, viewport, annotationMode });
    jobs.set(job, task);
    await task.promise;
    jobs.delete(job);
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage({ type: 'done', job, bitmap }, [bitmap]);
  } catch (error) {
    jobs.delete(job);
    self.postMessage({ type: 'failed', job, name: error?.name ?? 'Error', message: String(error?.message ?? error) });
  }
}

// WebGPU の初期化（約 0.6 秒）と解析用のワーカーの読み込みを、最初の文書を待たずに始める（docs/07 決定111）。文書を開く時に始めると、
// ファイルを指定して起動した時の 1 ページ目が、その分だけ遅れて表示される。pdf.js は初期化だけを行う入口を公開していないので、
// 中身の無い文書を開いて始めさせる。開けないのは想定どおりなので、失敗は捨てる（初期化の結果は pdf.js の中に残る）。
getDocument(new Uint8Array(1), { gpu: false, webgpu: true }).promise.catch(() => {});

self.onmessage = ({ data: message }) => {
  switch (message.type) {
    case 'open':
      open(message);
      break;
    case 'render':
      // 取り消しが描き始める前に届いた時に分かるよう、先に控える（task は描き始めた時に入れる）。
      jobs.set(message.job, null);
      render(message);
      break;
    case 'cancel': {
      const task = jobs.get(message.job);
      jobs.delete(message.job);
      task?.cancel();
      break;
    }
    case 'close': {
      const entry = docs.get(message.id);
      docs.delete(message.id);
      entry?.task.destroy();
      break;
    }
    default:
      break;
  }
};
