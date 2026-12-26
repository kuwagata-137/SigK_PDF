'use strict';

// 画面テストの土台。index.html を jsdom で開き、レンダラーのスクリプトを
// 自前で順に評価する。
//
// runScripts:'outside-only' にすると、文書内の <script src> は実行されず
// window.eval だけが使える。読み込み順をこちらで制御できるのが利点で、
// jsdom の非同期なリソース読み込みに待たされることもない。
//
// CSS は jsdom が解釈しない。getBoundingClientRect() はすべて 0 を返すため、
// 寸法や配色の検証はここでは行わない。見た目は npm start の実測で担保する。

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { JSDOM } = require('jsdom');
const { mergePreferences, applyPreferencesPatch } = require('../preferences.js');

const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');

const DEFAULT_APP_INFO = {
  ok: true,
  name: 'SigK PDF',
  version: '0.0.0-test',
  electron: '0.0.0',
  chrome: '0.0.0',
  node: process.versions.node,
  platform: process.platform,
};

// ビューアが読む寸法だけを与える。jsdom はレイアウトしないので、これが無いと
// 「見えている範囲」が常に空になり、倍率も配置も確かめられない。
const DEFAULT_VIEWPORT = { width: 900, height: 700 };

// サイドパネルのスクロール器の寸法。サムネイルの紙幅はここから決まるので、
// 与えないと枠が1枚も並ばない（spec-1-3 確定事項5）。
const DEFAULT_SIDE = { width: 240, height: 600 };

// ツールモードの帯の器（#strips）の寸法。見えている帯と紙はここから決まる（spec-2-5 確定事項D8）。
const DEFAULT_STRIPS = { width: 900, height: 600 };

// 前回の見た目。settings.json に入っているものと同じ形にする。
const DEFAULT_UI = { mode: 'view', pageLayout: 'single', viewPointer: 'select', sidePanel: { open: true, width: 240 } };

const A4 = { width: 595.28, height: 841.89 };

// index.html が読み込む順に <script src> のパスを返す。
// renderer に新しいファイルを足したのに index.html へ書き忘れる、を検出できる。
function readScriptSources(document) {
  return [...document.querySelectorAll('script[src]')].map((el) => el.getAttribute('src'));
}

// window.eval で動かせるのは classic スクリプトだけである。
// renderer/pdfjs-bridge.mjs は import を含むため評価できない。代わりに
// window.SigK.pdfjs へスタブを差し込む（spec-1-1 確定事項18）。
function readClassicSources(document) {
  return [...document.querySelectorAll('script[src]')]
    .filter((el) => el.getAttribute('type') !== 'module')
    .map((el) => el.getAttribute('src'));
}

// pdf.js の TextLayer の代わり（spec-1-3 確定事項26）。
//
// 本物は canvas の 2D コンテキストでフォントの高さを測るため、jsdom では
// 動かない。ここは「span を items の数だけ並べる」ところまでを真似る。
// 位置の正しさは jsdom では確かめられないので、npm start の実測で担保する。
function createTextLayerStub(layers) {
  return class TextLayerStub {
    constructor({ textContentSource, container, viewport }) {
      this.container = container;
      this.viewport = viewport;
      this.items = textContentSource?.items ?? [];
      this.canceled = false;
      this.settled = null;
      this.spans = [];
      layers.push(this);
    }

    render() {
      const doc = this.container.ownerDocument;
      for (const item of this.items) {
        const span = doc.createElement('span');
        span.textContent = item.str;
        // 位置を持つ item（spec-4-1 のテスト）は、その pt の値を span に残す。
        // jsdom は配置しないので、テストが矩形を作るのに使う。
        if (Array.isArray(item.transform)) {
          span.dataset.x = String(item.transform[4]);
          span.dataset.y = String(item.transform[5]);
          span.dataset.w = String(item.width ?? 0);
          span.dataset.h = String(Math.hypot(item.transform[2], item.transform[3]));
        }
        this.container.append(span);
        this.spans.push(span);
      }
      this.settled = Promise.withResolvers();
      // 本物は読み終えた時点で解決する。ここは次のティックで済ませ、
      // 「解決前に cancel される」経路もテストから作れるようにしておく。
      queueMicrotask(() => {
        if (!this.canceled)
          this.settled.resolve();
      });
      return this.settled.promise;
    }

    // 本物と同じく、まだ終わっていなければ render() の promise を拒否する。
    // DOM は消さない（ページ枠ごと捨てられる前提）。
    cancel() {
      this.canceled = true;
      this.settled?.reject(new Error('TextLayer task cancelled.'));
    }

    get textDivs() {
      return this.spans;
    }

    // 本物と1対1で並ぶ、各 span の元の文字列（spec-1-4 確定事項14）。
    // 検索のハイライトが span の中身を組み替えたあと、元へ戻すのに使う。
    get textContentItemsStr() {
      return this.items.map((item) => item.str);
    }
  };
}

// 角度を 0/90/180/270 に丸める。pdf.js の PageViewport と同じ扱いにする
// （360 で剰余し、負値には +360 する）。
function normalizeAngle(degrees) {
  return (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
}

// pdf.js の PageViewport と同じ式（pdf.js 6.3.289 の page_viewport.js を写した）。viewBox は紙の座標の箱で、原点が 0 でなくてもよい
// （spec-4b-6a 確定事項5。トリミングは getViewport の戻り値の constructor に別の viewBox を渡して作る）。
class FakeViewport {
  constructor({ viewBox, userUnit = 1, scale, rotation }) {
    this.viewBox = viewBox;
    this.userUnit = userUnit;
    this.scale = scale;
    this.rotation = rotation;
    const total = scale * userUnit;
    const centerX = (viewBox[2] + viewBox[0]) / 2;
    const centerY = (viewBox[3] + viewBox[1]) / 2;
    const [a, b, c, d] = { 0: [1, 0, 0, -1], 90: [0, 1, 1, 0], 180: [-1, 0, 0, 1], 270: [0, -1, -1, 0] }[normalizeAngle(rotation)];
    const sideways = a === 0;
    const offsetX = (sideways ? Math.abs(centerY - viewBox[1]) : Math.abs(centerX - viewBox[0])) * total;
    const offsetY = (sideways ? Math.abs(centerX - viewBox[0]) : Math.abs(centerY - viewBox[1])) * total;
    this.width = (sideways ? viewBox[3] - viewBox[1] : viewBox[2] - viewBox[0]) * total;
    this.height = (sideways ? viewBox[2] - viewBox[0] : viewBox[3] - viewBox[1]) * total;
    this.transform = [a * total, b * total, c * total, d * total,
      offsetX - a * total * centerX - c * total * centerY, offsetY - b * total * centerX - d * total * centerY];
  }

  get rawDims() {
    const box = this.viewBox;
    return { pageWidth: box[2] - box[0], pageHeight: box[3] - box[1], pageX: box[0], pageY: box[1] };
  }

  // 本物と同じ座標の往復（spec-4-1 確定事項11）。
  convertToViewportPoint(x, y) {
    const [a, b, c, d, e, f] = this.transform;
    return [a * x + c * y + e, b * x + d * y + f];
  }

  convertToPdfPoint(px, py) {
    const [a, b, c, d, e, f] = this.transform;
    const det = a * d - b * c;
    return [(d * (px - e) - c * (py - f)) / det, (-b * (px - e) + a * (py - f)) / det];
  }
}

// pdf.js の代わり。ページの寸法を返し、描画は即座に終わったことにする。
//
// getDocument() は呼ばれるたびに別の文書を作る。タブは複数の文書を同時に
// 抱えるため、1つを使い回すと「どのタブの文書が破棄されたか」を確かめられない。
function createPdfjsStub({
  sizes = [A4, A4, A4],
  openError = null,
  info = {},
  // ページ1枚あたりのテキスト。null にすると TextLayer ごと使えない状態を作れる。
  textItems = ['あいうえお', 'かきくけこ'],
  // ページごとに違う本文を与えたいとき（検索のテスト）。0 起点の配列で、
  // 埋まっていないページは textItems へ落ちる。
  pageTextItems = null,
  // ページ自身の /Rotate（spec-1-5）。plan の相対角度はこれに足される。
  // 埋まっていないページは 0。
  rotations = null,
  // 開くのに要るパスワード（spec-1-6 確定事項66〜68）。null なら聞いてこない。
  password = null,
  // ページごとの注釈（spec-4-1）。0 起点のページ番号 → pdf.js の getAnnotations() が
  // 返す形 [{ id, subtype, rect, quadPoints, color, opacity }] の配列。
  annotations = {},
  // getTextContent() の styles（fontName → { ascent, descent, vertical }）。
  textStyles = {},
  // ページごとのファイルの見える範囲（本物の page.view。CropBox と MediaBox の重なり。0 起点）。埋まっていないページは
  // [0, 0, 幅, 高さ]（spec-4b-6a。ほかのアプリで切ってあるページを作る）。sizes にはこの箱の幅と高さを渡す。
  views = null,
  // ページごとの UserUnit（本物の page.userUnit。0 起点）。埋まっていないページは 1（spec-4b-6a の寸法）。
  userUnits = null,
} = {}) {
  const rendered = [];
  // 試されたパスワードの並び。何度聞き直したかをテストから見る。
  const passwordAttempts = [];
  // getViewport の呼び出し。どの元ページを、どの回転と倍率で見に行ったかが
  // 残る（spec-1-5 の写像と回転の検証）。jsdom には 2D コンテキストが無く
  // page.render() まで届かないので、rendered だけでは経路を追えない。
  const viewportCalls = [];
  const documents = [];
  const textLayers = [];
  // page.cleanup() が呼ばれたページ番号の並び（spec-3-3 確定事項24）。
  const cleanups = [];
  // page.render() に届いた { page, annotationMode } の並び（spec-4-1 確定事項18）。
  const renderCalls = [];

  // pdf.js の annotationStorage の代わり。setValue / remove / get / size だけ。
  function createAnnotationStorage() {
    const values = new Map();
    return {
      values,
      setValue: (key, value) => { values.set(key, { ...(values.get(key) ?? {}), ...value }); },
      remove: (key) => { values.delete(key); },
      get: (key) => values.get(key),
      get size() { return values.size; },
    };
  }

  // pdf.js 6 の PDFDocumentProxy には destroy() が無い（spec-3-3 事前調査 B）。畳むのは
  // loadingTask.destroy() で、本物と同じく document.loadingTask から辿れるようにしておく。
  function createDocument(task, data) {
    // 本物の getData() は、開いたときに渡したバイト列をそのまま返す（spec-6-1 タスク C）。渡された値はここで写しておく。
    const opened = data instanceof Uint8Array || ArrayBuffer.isView(data) ? Uint8Array.from(data) : new Uint8Array();
    const document = {
      id: documents.length,
      numPages: sizes.length,
      destroyed: false,
      loadingTask: task,
      annotationStorage: createAnnotationStorage(),
      async getMetadata() {
        return { info, metadata: null };
      },
      async getData() {
        if (document.destroyed)
          throw new Error('文書は畳まれています');
        return Uint8Array.from(opened);
      },
      async getPage(number) {
        const size = sizes[number - 1];
        // pdf.js は /Rotate を 90 の倍数へ正規化して持つ。
        const rotate = normalizeAngle(rotations?.[number - 1] ?? 0);
        const view = views?.[number - 1] ?? [0, 0, size.width, size.height];
        const userUnit = userUnits?.[number - 1] ?? 1;
        return {
          // 何ページ目を借りたのかをテストから見る。plan の写像の検証に使う。
          pageNumber: number,
          // どの文書から来たかも見る。差し込んだページは別の文書から引かれる
          // （spec-1-6 確定事項93）ので、これが無いと写像を確かめられない。
          docId: document.id,
          rotate,
          // 本物の page.view（CropBox。紙の座標）。透かしのプレビューが置き方の基準に使う（spec-4-5 確定事項12）。
          view: [...view],
          // 本物と同じく、rotation は絶対値として置き換える。既定値はページ
          // 自身の rotate である（spec-1-5 の事前調査）。
          userUnit,
          getViewport: ({ scale, rotation = rotate }) => {
            const angle = normalizeAngle(rotation);
            viewportCalls.push({ page: number, rotation: angle, scale });
            return new FakeViewport({ viewBox: [...view], userUnit, scale, rotation: angle });
          },
          render: (options = {}) => {
            rendered.push(number);
            renderCalls.push({ page: number, annotationMode: options.annotationMode });
            return { promise: Promise.resolve(), cancel: () => {} };
          },
          // ページの注釈（spec-4-1 確定事項17）。仕込んだものをそのまま返す。
          async getAnnotations() {
            return (annotations[number - 1] ?? []).map((annotation) => ({ ...annotation }));
          },
          // 描いたあとに資源を手放す口（spec-3-3 確定事項24）。呼ばれた回数をテストから見る。
          cleanup: () => {
            cleanups.push(number);
            return true;
          },
          async getTextContent() {
            const items = pageTextItems?.[number - 1] ?? textItems ?? [];
            // 文字列のままか、位置を持つ item（{ str, transform, width, fontName }）か。
            return { items: items.map((item) => (typeof item === 'string' ? { str: item } : { ...item })), styles: structuredClone(textStyles) };
          },
        };
      },
    };
    documents.push(document);
    return document;
  }

  return {
    available: true,
    stub: true,
    rendered,
    passwordAttempts,
    viewportCalls,
    documents,
    textLayers,
    cleanups,
    renderCalls,
    // 本物の pdfjs-bridge.mjs は lib に pdf.js の名前空間をそのまま載せる。
    // text-layer.js が TextLayer をここから取るので、同じ形にしておく。
    lib: {
      TextLayer: textItems === null ? undefined : createTextLayerStub(textLayers),
      // 本物と同じ値（spec-4-1 確定事項18）。
      AnnotationMode: { DISABLE: 0, ENABLE: 1, ENABLE_FORMS: 2, ENABLE_STORAGE: 3 },
    },
    // 最後に開いた文書。1文書しか扱わないテストのための近道。
    get document() {
      return documents.at(-1) ?? null;
    },
    getDocument: ({ data } = {}) => {
      // 本物の getDocument() は loadingTask を返す。onPassword は**戻ってきた
      // あとで**代入されるので、聞くのは1ティック後にする（確定事項66）。
      const task = { onPassword: null, destroyed: false };
      task.destroy = async () => {
        task.destroyed = true;
        for (const document of documents) {
          if (document.loadingTask === task)
            document.destroyed = true;
        }
      };
      if (openError !== null) {
        task.promise = Promise.reject(openError);
        return task;
      }
      if (password === null) {
        task.promise = Promise.resolve(createDocument(task, data));
        return task;
      }

      // 間違えると code = 2 で同じ口をもう一度呼ぶ（確定事項67）。
      passwordAttempts.length = 0;
      task.promise = new Promise((resolve, reject) => {
        const askAgain = () => queueMicrotask(() => {
          if (typeof task.onPassword !== 'function') {
            reject(new Error('onPassword が代入されていない'));
            return;
          }
          task.onPassword((value) => {
            // 本物の pdf.js は `password instanceof Error` で取りやめを見分ける。
            // ここでは使えない。**このスタブは Node の realm、viewer.js は jsdom の
            // realm** にいるので、あちらで作った Error はこちらの Error では
            // ないと判定される。文字列かどうかで見る。
            if (typeof value !== 'string') {
              reject(value);
              return;
            }
            passwordAttempts.push(value);
            if (value === password)
              resolve(createDocument(task, data));
            else
              askAgain();
          }, passwordAttempts.length === 0 ? 1 : 2);
        });
        askAgain();
      });
      return task;
    },
  };
}

// jsdom は構築直後の readyState が 'loading' で、DOMContentLoaded は次の
// ティックで発火する。実際の初期化経路をそのまま通すため、発火を待つ。
function waitForReady(window) {
  if (window.document.readyState !== 'loading')
    return Promise.resolve();
  return new Promise((resolve) => {
    window.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}

function applyViewport(window, viewport) {
  const view = window.document.getElementById('view');
  if (view === null || viewport === null)
    return;
  Object.defineProperty(view, 'clientWidth', { value: viewport.width, configurable: true });
  Object.defineProperty(view, 'clientHeight', { value: viewport.height, configurable: true });
}

function applyStrips(window, size) {
  const strips = window.document.getElementById('strips');
  if (strips === null || size === null)
    return;
  Object.defineProperty(strips, 'clientWidth', { value: size.width, configurable: true });
  Object.defineProperty(strips, 'clientHeight', { value: size.height, configurable: true });
}

function applySide(window, side) {
  const scroll = window.document.getElementById('side-scroll');
  if (scroll === null || side === null)
    return;
  Object.defineProperty(scroll, 'clientWidth', { value: side.width, configurable: true });
  Object.defineProperty(scroll, 'clientHeight', { value: side.height, configurable: true });
}

// 読み込み結果を1つ作る。中身は使われないので、PDF の署名だけ入れておく。
function makeSource({ path = 'C:\\work\\sample.pdf', name = null, size = 2048, mtimeMs = 1 } = {}) {
  return {
    ok: true,
    path,
    name: name ?? path.split(/[\\/]/).pop(),
    size,
    // 保存の直前に外部での書き換えを見分けるための控え（spec-1-6 確定事項21）。
    mtimeMs,
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
  };
}

// ドロップされた File の代わり。webUtils が返すはずのパスを持たせておく。
function makeDroppedFile(name, filePath) {
  return { name, __path: filePath ?? `C:\\work\\${name}` };
}

function makeDataTransfer(files, { types = ['Files'] } = {}) {
  return { types, files, dropEffect: 'none' };
}

// 試験用プリンターの設定（printer-xml.js の buildConfig の形。A4・四辺 4.23 mm・片面・カラー。両面に対応）。spec-7-7。
const TEST_PRINTER_CONFIG = Object.freeze({
  ok: true,
  source: 'printer',
  paper: { id: 'psk:ISOA4', name: 'A4', width: 210000, height: 297000 },
  imageable: { x: 4230, y: 4230, width: 201540, height: 288540 },
  duplex: { supported: true, mode: 'simplex' },
  color: { supported: true, value: true },
  collate: true,
  paperSizes: [
    { id: 'psk:ISOA4', name: 'A4', width: 210000, height: 297000 },
    { id: 'psk:ISOA3', name: 'A3', width: 297000, height: 420000 },
    { id: 'psk:ISOA5', name: 'A5', width: 148000, height: 210000 },
  ],
});

// 図形の書き込みツールごとの値（annotShapeStyles。決定102 ⑨）の部分更新を、メインと同じく種類ごと・欄ごとに重ねる。
function mergeShapeStyles(current, patch) {
  const merged = { ...(current ?? {}) };
  for (const [kind, part] of Object.entries(patch ?? {}))
    merged[kind] = { ...(merged[kind] ?? {}), ...part, hatch: { ...(merged[kind]?.hatch ?? {}), ...(part?.hatch ?? {}) } };
  return merged;
}

async function createShell({
  appInfo = DEFAULT_APP_INFO,
  withApis = true,
  viewport = DEFAULT_VIEWPORT,
  side = DEFAULT_SIDE,
  strips = DEFAULT_STRIPS,
  pdfjs = createPdfjsStub(),
  openResults = [],
  recent = [],
  ui = DEFAULT_UI,
  // fontsAPI.list() が返す、このパソコンで使える Windows のフォント（版 1.5.0 の③。[{ id, bold }]。同梱の Noto Sans JP は先頭に入れる）。
  systemFonts = [],
  // パス → 読み込み結果。pdfAPI.read(path) がここを引く。
  files = {},
  // printAPI.print() が返すもの。取り消しや失敗の経路を作れる（関数なら、届いた指定で答えを変えられる）。
  printResult = { ok: true, canceled: false, reason: null },
  // printAPI.listPrinters() が返すプリンターと既定のプリンター、printerConfig(name) が返す設定（spec-7-7）。
  // プリンター名は試験用の架空の名前にする（社内のプリンター名を書かない）。
  printers = [{ name: '試験用プリンター', displayName: '試験用プリンター' }, { name: '試験用プリンター2', displayName: '試験用プリンター2' }],
  defaultPrinter = '試験用プリンター',
  printerConfigs = {},
  // printAPI.listPrinters() の known（前に起動した時に取得してファイルに残した設定。決定105 の追加）。
  rememberedConfigs = {},
  // taskAPI.run() が返すものの並び。1本ずつ取り出す（spec-1-6）。
  taskResults = [],
  // annotationAPI.readDetails() が返すものの並び（spec-4b-1a 確定事項20）。1 本ずつ取り出し、無ければ
  // { ok: true, details: {} }（読めたが、足す欄が無い）を返す。
  detailsResults = [],
  // pdfAPI.readBoxes() が返すものの並び（spec-4b-6a 確定事項9）。1 本ずつ取り出し（関数なら spec を渡して呼ぶ）、無ければ
  // { ok: false, reason: 'unreadable' }（読めなかった。画面は開いたときの見える範囲で代える）を返す。
  boxesResults = [],
  // pdfAPI.pickSavePath() が返すものの並び。
  savePathResults = [],
  // 設定の窓の値（spec-6-1 タスク E）と、今あるフォルダ（最後に書き出したフォルダ・決めたフォルダのうち、ここにあるものだけが使える）。
  preferences = {},
  existingFolders = [],
  // true なら、preferencesAPI.get の返事を releasePreferences() まで止めておく（起動してすぐ、設定を読み終える前の場面）。
  holdPreferences = false,
  // pdfAPI.pickInsertSource() が返すものの並び（spec-1-6 確定事項53）。
  insertSourceResults = [],
  // pdfAPI.pickMergeSources() が返すものの並びと、pdfAPI.exists() が「ある」と
  // 答えるパス（spec-2-1）。
  mergeSourceResults = [],
  existingPaths = [],
  // pdfAPI.pickOpenSources() が返すものの並び（帯の受け口の［ファイルを開く…］。spec-2-5 確定事項D7）。
  openSourceResults = [],
  // pdfAPI.pickFolder() が返すものの並び（spec-2-2）。
  folderResults = [],
  // pdfAPI.pickConvertSources() が返すもの（PDF と画像のパス。spec-2-5 確定事項H10）の並びと、pdfAPI.inspectImage() が返す
  // 画像の情報（パス → { kind, width, height, frames? } か { error }）（spec-3-1・spec-3-2）。
  // frames を渡すと複数ページ（TIFF）になる。
  convertSourceResults = [],
  imageInfos = {},
  // imageAPI.write() が返すものの並び（spec-3-3）。仕込まなければ、書けたことにして { ok, path, bytes } を返す。
  imageWriteResults = [],
  // imageAPI.thumbnail() が返すもの（パス → { ok, url, width, height } か { error }。spec-2-5 確定事項H5）。
  // 仕込まなければ、作れたことにして小さな data URL を返す。
  imageThumbnails = {},
  // pdfAPI.pickWatermarkImage() が返すものの並びと、readWatermarkImage() が返す画像
  // （パス → { kind, width, height, bytes? } か { error, kind? }）（spec-4-5 確定事項35・36）。
  watermarkImageResults = [],
  watermarkImages = {},
  // shellAPI.ready() を受けたときに流す起動要求の並び。メインが準備前に溜めていた要求を、
  // ready を合図に流すのを真似る（spec-1-6 確定事項77・spec-5-1 確定事項14 の競合）。
  launchOnReady = [],
  // clipboardAPI.readImage() が返すものの並び（空のタブの Ctrl+V。spec-7-8 確定事項NT6〜NT8）。1 本ずつ取り出し（関数なら呼ぶ）、
  // 無ければ { empty: true }（クリップボードに画像が無い）。試験はユーザーのクリップボードに触れない（NT12）。
  clipboardResults = [],
} = {}) {
  const html = fs.readFileSync(INDEX_PATH, 'utf8');
  const dom = new JSDOM(html, {
    url: pathToFileURL(INDEX_PATH).href,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });

  const { window } = dom;
  const logs = [];
  const openRequestHandlers = [];
  const docInfoRequestHandlers = [];
  const helpRequestHandlers = [];
  const recentCalls = [];
  const uiCalls = [];
  const preferencesCalls = [];
  const preferencesChangedHandlers = [];
  const settingsRequestHandlers = [];
  const defaultAppsCalls = [];
  let savedPreferences = mergePreferences(preferences);
  let releasePreferences = () => {};
  const preferencesGate = holdPreferences ? new Promise((resolve) => { releasePreferences = resolve; }) : null;
  const preferencesSnapshot = () => {
    const folder = savedPreferences.outputFolder;
    const exists = (value) => (value !== null && existingFolders.includes(value) ? value : null);
    return { ok: true, preferences: structuredClone(savedPreferences), available: { last: exists(folder.last), fixed: exists(folder.fixed) } };
  };
  const printCalls = [];
  const preferenceCalls = [];
  const closeRequestHandlers = [];
  // メインへ知らせた未保存のタブ数と、確認の答え（spec-1-5 確定事項56）。
  const dirtyCalls = [];
  const closeAnswers = [];
  // windowAPI.setFullScreen() に届いた値の並びと、メインからのフルスクリーンの変化を受ける口（版 1.5.0 の①）。
  const fullScreenCalls = [];
  const fullScreenHandlers = [];
  // taskAPI.run() に届いた spec の並びと、進捗を流す口（spec-1-6）。
  const taskCalls = [];
  // annotationAPI.readDetails() に届いた spec の並び（spec-4b-1a 確定事項20）。
  const detailsCalls = [];
  // pdfAPI.readBoxes() に届いた spec の並び（spec-4b-6a 確定事項9）。
  const boxesCalls = [];
  const taskCancels = [];
  const progressHandlers = [];
  const saveRequestHandlers = [];
  const savePathCalls = [];
  const insertSourceCalls = [];
  const mergeSourceCalls = [];
  const openSourceCalls = [];
  const folderCalls = [];
  const convertSourceCalls = [];
  const watermarkImageCalls = [];
  // imageAPI.write() に届いた { target, bytes } の並び（spec-3-3 確定事項19）。
  const imageWrites = [];
  // imageAPI.thumbnail() に届いたパスの並び（spec-2-5 確定事項H5）。
  const thumbnailCalls = [];
  // そのとき頼んだ大きさ（長い辺 px。ツールモードの紙の倍率で変わる。docs/07 決定83）。thumbnailCalls と同じ順。
  const thumbnailSizes = [];
  // clipboardAPI.readImage() を呼んだ回数（spec-7-8）。
  let clipboardReads = 0;
  // shellAPI.showInFolder() に届いたパスの並び（spec-2-2 確定事項30）。
  const showInFolderCalls = [];
  // 起動要求（spec-1-6 確定事項77）。購読より先に ready が送られていないかを
  // 見たいので、呼ばれた順そのものを控える。
  const launchHandlers = [];
  const shellCalls = [];
  const readyLaunches = [];
  let readyFired = () => {};
  const launchesFired = launchOnReady.length === 0
    ? Promise.resolve()
    : new Promise((resolve) => { readyFired = resolve; });
  let recentList = [...recent];
  let savedUi = structuredClone(ui);

  if (withApis) {
    window.appInfoAPI = { available: true, get: async () => appInfo };
    window.appLogAPI = {
      available: true,
      error: async (entry) => {
        logs.push(entry);
        return { ok: true };
      },
    };
    window.pdfAPI = {
      available: true,
      open: async () => openResults.shift() ?? { canceled: true },
      read: async (filePath) => files[filePath]
        ?? openResults.shift()
        ?? { error: '読み込み結果が用意されていません。', code: 'ENOENT' },
      // 紙全体の大きさ（spec-4b-6a 確定事項9）。実際に読むのはワーカーなので、ここは届いた spec と返す結果だけを扱う。
      readBoxes: async (spec) => {
        boxesCalls.push(structuredClone(spec ?? {}));
        const next = boxesResults.shift();
        return typeof next === 'function' ? next(spec) : (next ?? { ok: false, reason: 'unreadable' });
      },
      // 本物は webUtils.getPathForFile を呼ぶ。ここでは仕込んだパスを返す。
      pathForFile: (file) => file?.__path ?? null,
      onOpenRequest: (callback) => openRequestHandlers.push(callback),
      onDocInfoRequest: (callback) => docInfoRequestHandlers.push(callback),
      // メニュー「ヘルプ」→「使い方」の合図（spec-4b-7b 確定事項A4）。
      onHelpRequest: (callback) => helpRequestHandlers.push(callback),
      // 保存先の選択と、メニューからの合図（spec-1-6 確定事項23・25）。
      pickSavePath: async (options) => {
        savePathCalls.push(structuredClone(options ?? {}));
        return savePathResults.shift() ?? { canceled: true };
      },
      onSaveRequest: (callback) => saveRequestHandlers.push(callback),
      // 差し込む元の選択（確定事項53）。形式の判定はワーカー側なので、
      // ここはパスを返すだけである。
      pickInsertSource: async (options) => {
        insertSourceCalls.push(structuredClone(options ?? {}));
        return insertSourceResults.shift() ?? { canceled: true };
      },
      // 結合の入力の複数選択と、出力先の同名判定（spec-2-1 確定事項9・28）。
      pickMergeSources: async (options) => {
        mergeSourceCalls.push(structuredClone(options ?? {}));
        return mergeSourceResults.shift() ?? { canceled: true };
      },
      pickOpenSources: async (options) => {
        openSourceCalls.push(structuredClone(options ?? {}));
        return openSourceResults.shift() ?? { canceled: true };
      },
      exists: async (filePath) => ({ ok: true, exists: existingPaths.includes(filePath) }),
      // 大きさと更新日時だけ（spec-2-2b 確定事項D7）。files を差し替えると「書き換わった」ことにできる。
      stat: async (filePath) => {
        const file = files[filePath];
        return file?.ok === true ? { ok: true, size: file.size, mtimeMs: file.mtimeMs } : { error: 'ファイルが見つかりません。' };
      },
      // 出力フォルダの選択（spec-2-2 確定事項14）。
      pickFolder: async (options) => {
        folderCalls.push(structuredClone(options ?? {}));
        return folderResults.shift() ?? { canceled: true };
      },
      // 変換の入力の複数選択と、画像の形式・画素数（spec-3-1 確定事項2・4）。
      // 本物は先頭バイトを読む。ここは仕込んだ情報を返すだけである。
      pickConvertSources: async (options) => {
        convertSourceCalls.push(structuredClone(options ?? {}));
        return convertSourceResults.shift() ?? { canceled: true };
      },
      inspectImage: async (filePath) => {
        const info = imageInfos[filePath];
        if (info === undefined)
          return { error: 'ファイルが見つかりません。' };
        if (info.error !== undefined)
          return { error: info.error };
        const frames = Array.isArray(info.frames) ? info.frames : [{ width: info.width, height: info.height }];
        return { ok: true, path: filePath, name: filePath.split(/[\\/]/).pop(), size: info.size ?? 1000, kind: info.kind, width: info.width, height: info.height, pages: frames.length, frames };
      },
      // 透かしの画像（spec-4-5 確定事項35・36）。本物は先頭バイトで PNG・JPEG を見分ける。ここは仕込んだ答えを返す。
      pickWatermarkImage: async (options) => {
        watermarkImageCalls.push(structuredClone(options ?? {}));
        return watermarkImageResults.shift() ?? { canceled: true };
      },
      readWatermarkImage: async (filePath) => {
        const image = watermarkImages[filePath];
        if (image === undefined)
          return { error: 'ファイルが見つかりません。' };
        if (image.error !== undefined)
          return { error: image.error, kind: image.kind ?? null };
        const bytes = image.bytes ?? new window.Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        return { ok: true, path: filePath, name: filePath.split(/[\\/]/).pop(), size: bytes.length, kind: image.kind, width: image.width, height: image.height, bytes };
      },
    };
    // エクスプローラーからの操作の起動要求（spec-1-6 確定事項77・80）。
    window.shellAPI = {
      available: true,
      onLaunch: (callback) => {
        shellCalls.push('onLaunch');
        launchHandlers.push(callback);
      },
      // 実機のメインは shell:ready を受けてから、溜めていた要求を送る。画面に届くのは次のタスク以降。
      ready: () => {
        shellCalls.push('ready');
        if (launchOnReady.length === 0)
          return;
        window.setTimeout(() => {
          for (const request of launchOnReady)
            readyLaunches.push(...launchHandlers.map((handler) => handler(request)));
          readyFired();
        }, 0);
      },
      showInFolder: async (filePath) => {
        showInFolderCalls.push(filePath);
        return { ok: true };
      },
    };
    // 重い処理をワーカーへ出す口（spec-1-6 確定事項1〜10）。実際に書くのは
    // メイン側なので、ここは届いた spec と、返す結果だけを扱う。
    window.taskAPI = {
      available: true,
      run: async (taskId, spec) => {
        taskCalls.push({ taskId, spec: structuredClone(spec ?? {}) });
        return taskResults.shift() ?? { error: '結果が用意されていません。' };
      },
      cancel: async (taskId) => {
        taskCancels.push(taskId);
        return { ok: true };
      },
      onProgress: (callback) => progressHandlers.push(callback),
    };
    // 注釈の辞書の読み戻し（spec-4b-1a 確定事項20〜22）。実際に読むのはワーカーなので、ここは届いた spec と
    // 返す結果だけを扱う。
    window.annotationAPI = {
      available: true,
      readDetails: async (spec) => {
        detailsCalls.push(structuredClone(spec ?? {}));
        const next = detailsResults.shift();
        return typeof next === 'function' ? next(spec) : (next ?? { ok: true, details: {} });
      },
    };
    // 設定の窓の値（spec-6-1 タスク E の確定事項E-4）。中身の確かめはメインと同じ preferences.js を使う。
    window.preferencesAPI = {
      available: true,
      get: async () => {
        if (preferencesGate !== null)
          await preferencesGate;
        return preferencesSnapshot();
      },
      set: async (patch) => {
        preferencesCalls.push(structuredClone(patch ?? {}));
        savedPreferences = applyPreferencesPatch(savedPreferences, patch);
        return preferencesSnapshot();
      },
      onChanged: (callback) => preferencesChangedHandlers.push(callback),
      onOpenRequest: (callback) => settingsRequestHandlers.push(callback),
      openDefaultApps: async () => {
        defaultAppsCalls.push(true);
        return { ok: true };
      },
    };
    window.settingsAPI = {
      available: true,
      // 返すのは呼ばれた時点の値（メインは届いた順に答える）。起動要求を流す場面では、答えが
      // 要求より後に届く実機の順を真似て、次のタスクまで遅らせる（spec-5-1 確定事項14）。
      getUi: async () => {
        const ui = structuredClone(savedUi);
        if (launchOnReady.length > 0)
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        return { ok: true, ui };
      },
      setUi: async (patch) => {
        uiCalls.push(structuredClone(patch));
        savedUi = {
          mode: patch?.mode ?? savedUi.mode,
          // 見開きの選択（spec-2-3 確定事項5）。
          pageLayout: patch?.pageLayout ?? savedUi.pageLayout,
          // 編集モードの左に出すもの（spec-4b-1a 確定事項17）。
          editSide: patch?.editSide ?? savedUi.editSide,
          // 閲覧の［選択］［ハンド］（spec-2-5 確定事項K5）。
          viewPointer: patch?.viewPointer ?? savedUi.viewPointer,
          sidePanel: { ...savedUi.sidePanel, ...(patch?.sidePanel ?? {}) },
          // 注釈の色（spec-4-1 確定事項34）。種類ごとに重ねる。
          annotColors: { ...(savedUi.annotColors ?? {}), ...(patch?.annotColors ?? {}) },
          // 図形の塗り・線なし・線種（spec-4b-1b 確定事項23〜25）。種類ごとに重ねる。
          annotFills: { ...(savedUi.annotFills ?? {}), ...(patch?.annotFills ?? {}) },
          annotStrokeNone: { ...(savedUi.annotStrokeNone ?? {}), ...(patch?.annotStrokeNone ?? {}) },
          annotLineStyles: { ...(savedUi.annotLineStyles ?? {}), ...(patch?.annotLineStyles ?? {}) },
          // 図形の塗りの透明度とハッチング（spec-7-9 確定事項B2・C3）。ハッチングは欄ごとに重ねる。
          annotFillOpacity: { ...(savedUi.annotFillOpacity ?? {}), ...(patch?.annotFillOpacity ?? {}) },
          annotHatch: { shape: { ...(savedUi.annotHatch?.shape ?? {}), ...(patch?.annotHatch?.shape ?? {}) } },
          // 図形の書き込みツールごとの値（決定102 ⑨）。種類ごと・欄ごとに重ね、ハッチングは欄の中まで重ねる。
          annotShapeStyles: mergeShapeStyles(savedUi.annotShapeStyles, patch?.annotShapeStyles),
          // 四角・丸・×印の「縦横比を固定」（spec-7-9 確定事項D3）。
          annotKeepRatio: patch?.annotKeepRatio ?? savedUi.annotKeepRatio,
          // マーキングの次に配置する値（spec-7-9 確定事項F5）。欄ごとに重ねる。
          annotMarking: { ...(savedUi.annotMarking ?? {}), ...(patch?.annotMarking ?? {}) },
          // テキストの文字の大きさ（spec-4-2 確定事項21）。
          annotFontSize: patch?.annotFontSize ?? savedUi.annotFontSize,
          // 図形・ペンの線の太さと図形の種類（spec-4-3 確定事項19）。
          annotLineWidth: patch?.annotLineWidth ?? savedUi.annotLineWidth,
          annotShapeKind: patch?.annotShapeKind ?? savedUi.annotShapeKind,
          // 不透明度（道具ごとに重ねる）とノートの作成者（spec-4-4 確定事項21）。
          annotOpacity: { ...(savedUi.annotOpacity ?? {}), ...(patch?.annotOpacity ?? {}) },
          annotAuthor: patch?.annotAuthor ?? savedUi.annotAuthor,
        };
        return { ok: true, ui: structuredClone(savedUi) };
      },
    };
    // 未保存を持ったまま終了しようとしたときの往復（spec-1-5 確定事項56）。
    // 実際に窓を閉じるのはメイン側なので、ここは往復だけを真似る。
    window.appCloseAPI = {
      available: true,
      setDirty: (count) => dirtyCalls.push(count),
      onCloseRequest: (callback) => closeRequestHandlers.push(callback),
      confirm: async (ok) => {
        closeAnswers.push(ok);
        return { ok: true };
      },
    };
    // ウインドウのフルスクリーン（版 1.5.0 の①）。実際に画面全体へ広げるのはメイン側なので、呼ばれたことだけを控える。
    window.windowAPI = {
      available: true,
      setFullScreen: async (on) => {
        fullScreenCalls.push(on);
        return { ok: true, fullScreen: on === true };
      },
      onFullScreenChanged: (callback) => fullScreenHandlers.push(callback),
    };
    // テキストの書き込みに使えるフォント（版 1.5.0 の③）。実際に Windows のフォントを調べるのはメイン側（font-catalog.js）。
    window.fontsAPI = {
      available: true,
      list: async () => [{ id: 'noto-sans-jp', bold: true }, ...systemFonts],
    };
    // 印刷（spec-1-4 確定事項30）。実際に紙へ送るのはメイン側なので、
    // ここは呼ばれたことと渡された値だけを控える。
    window.printAPI = {
      available: true,
      print: async (options) => {
        printCalls.push(structuredClone(options ?? {}));
        return typeof printResult === 'function' ? printResult(options) : printResult;
      },
      listPrinters: async () => ({
        ok: true, printers: printers.map((printer) => ({ ...printer })), defaultName: defaultPrinter, known: structuredClone(rememberedConfigs),
      }),
      printerConfig: async (name) => structuredClone(printerConfigs[name] ?? TEST_PRINTER_CONFIG),
      openPreferences: async (name) => {
        preferenceCalls.push(name);
        return { ok: true, config: structuredClone(printerConfigs[name] ?? TEST_PRINTER_CONFIG) };
      },
    };
    // PDF→画像の書き出し（spec-3-3 確定事項19）。実際に書くのはメイン側なので、
    // ここは届いた出力先とバイト列を控えるだけである。
    window.imageAPI = {
      available: true,
      // options は画像のタブの上書き保存が渡す { makeBackup, expect }（spec-7-1 確定事項B1）。結果に関数を仕込めば、届いた引数で答えを変えられる。
      write: async (target, bytes, options) => {
        imageWrites.push({ target, bytes, options: options === undefined || options === null ? null : structuredClone(options) });
        const next = imageWriteResults.shift();
        if (typeof next === 'function')
          return next(target, bytes, options);
        return next ?? { ok: true, path: target, bytes: bytes?.length ?? 0 };
      },
      thumbnail: async (filePath, size) => {
        thumbnailCalls.push(filePath);
        thumbnailSizes.push(size ?? null);
        return imageThumbnails[filePath] ?? { ok: true, url: 'data:image/png;base64,AAAA', width: 192, height: 128 };
      },
    };
    // 空のタブの Ctrl+V（spec-7-8 確定事項NT6〜NT8）。実際にクリップボードを読んで PDF に組み立てるのはメイン側なので、ここは仕込んだ結果を返す。
    window.clipboardAPI = {
      available: true,
      readImage: async () => {
        clipboardReads += 1;
        const next = clipboardResults.shift();
        return typeof next === 'function' ? next() : (next ?? { empty: true });
      },
    };
    window.recentAPI = {
      available: true,
      list: async () => ({ ok: true, recent: recentList }),
      add: async (entry) => {
        recentCalls.push({ kind: 'add', entry });
        recentList = [entry, ...recentList.filter((e) => e.path !== entry.path)].slice(0, 10);
        return { ok: true, recent: recentList };
      },
      remove: async (filePath) => {
        recentCalls.push({ kind: 'remove', path: filePath });
        recentList = recentList.filter((e) => e.path !== filePath);
        return { ok: true, recent: recentList };
      },
    };
  }

  if (pdfjs !== null)
    window.SigK = { pdfjs };

  applyViewport(window, viewport);
  applySide(window, side);
  applyStrips(window, strips);

  const sources = readScriptSources(window.document);
  for (const src of readClassicSources(window.document)) {
    const filePath = path.join(ROOT, ...src.split('/'));
    window.eval(fs.readFileSync(filePath, 'utf8'));
  }

  await waitForReady(window);
  // 起動要求の受け口は、前回の見た目の復元が返ってから結線される（spec-5-1 確定事項14）。
  await window.SigK?.app?.ready;

  return {
    dom,
    window,
    document: window.document,
    SigK: window.SigK,
    pdfjs,
    logs,
    sources,
    openResults,
    // pdfAPI.read(path) が返すもの（パス → 読み込み結果）。保存後の開き直し（spec-4-1
    // 確定事項20）で「書き直されたファイル」を装うため、テストから差し替えられる。
    files,
    recentCalls,
    recentList: () => recentList,
    // 覚えた見た目と、そこへ届いた patch の並び。
    uiCalls,
    preferencesCalls,
    defaultAppsCalls,
    existingFolders,
    savedPreferences: () => structuredClone(savedPreferences),
    // holdPreferences で止めていた preferencesAPI.get の返事を出す。
    releasePreferences: () => releasePreferences(),
    // メインが「最後に書き出したフォルダ」を覚えたときなどの知らせ（preferences:changed）の代わり。
    firePreferencesChanged: (patch = {}) => {
      savedPreferences = applyPreferencesPatch(savedPreferences, patch);
      const { ok: _ok, ...snapshot } = preferencesSnapshot();
      preferencesChangedHandlers.forEach((handler) => handler(snapshot));
    },
    // メニュー「ファイル」→「設定…」の合図の代わり。
    fireSettingsRequest: () => settingsRequestHandlers.forEach((handler) => handler()),
    // printAPI.print() に届いたオプションの並び。
    printCalls,
    // printAPI.openPreferences() に届いたプリンター名の並び（［プロパティ(P)］。spec-7-7）。
    preferenceCalls,
    // taskAPI.run() に届いた { taskId, spec } の並び（spec-1-6）。
    taskCalls,
    // taskAPI.cancel() に届いた taskId の並び。
    taskCancels,
    // annotationAPI.readDetails() に届いた spec の並びと、返す結果の並び（テストから足せる）。
    detailsCalls,
    detailsResults,
    // pdfAPI.readBoxes() に届いた spec の並びと、返す結果の並び（spec-4b-6a）。
    boxesCalls,
    boxesResults,
    // pdfAPI.pickSavePath() に届いたオプションの並び。
    savePathCalls,
    insertSourceCalls,
    // pdfAPI.pickMergeSources() に届いたオプションの並び（spec-2-1）。
    mergeSourceCalls,
    // pdfAPI.pickOpenSources() に届いたオプションの並び（spec-2-5 確定事項D7）。
    openSourceCalls,
    folderCalls,
    // pdfAPI.pickConvertSources() に届いたオプションの並びと、inspectImage が返す情報（spec-3-1）。
    convertSourceCalls,
    imageInfos,
    // imageAPI.write() に届いた書き出し（spec-3-3）。
    imageWrites,
    imageWriteResults,
    // imageAPI.thumbnail() に届いたパス（spec-2-5 確定事項H5）。
    thumbnailCalls,
    thumbnailSizes,
    // clipboardAPI.readImage() を呼んだ回数と、返す結果の並び（テストから追加できる。spec-7-8）。
    clipboardReads: () => clipboardReads,
    clipboardResults,
    // pdfAPI.pickWatermarkImage() に届いたオプションと、readWatermarkImage が返す画像（spec-4-5）。
    watermarkImageCalls,
    watermarkImages,
    showInFolderCalls,
    // pdfAPI.exists() が「ある」と答えるパス。テストから足したり消したりできる。
    existingPaths,
    shellCalls,
    // メインから起動要求が届いたことにする。
    fireLaunch: (request) => launchHandlers.map((handler) => handler(request)),
    // launchOnReady で流した要求が、画面に当て終わるのを待つ。
    launchSettled: async () => {
      await launchesFired;
      return Promise.all(readyLaunches);
    },
    // ワーカーからの進捗を流す。
    fireProgress: (progress) => progressHandlers.forEach((handler) => handler(progress)),
    // メニューの「保存」「名前を付けて保存…」から届く合図。
    fireSaveRequest: (mode) => saveRequestHandlers.forEach((handler) => handler(mode)),
    // windowAPI.setFullScreen() に届いた値の並び。fireFullScreenChanged はメインからのフルスクリーンの変化（Windows の操作で戻った時など）。
    fullScreenCalls,
    fireFullScreenChanged: (on) => fullScreenHandlers.forEach((handler) => handler(on)),
    // appCloseAPI.setDirty() に届いた数の並び（最後が「いま」）。
    dirtyCalls,
    // appCloseAPI.confirm() に返した答えの並び。
    closeAnswers,
    // 終了しようとしていることをメインから知らせる。
    fireCloseRequest: () => Promise.all(closeRequestHandlers.map((handler) => handler())),
    savedUi: () => savedUi,
    // メニューの「開く」から届く合図を、テストから引く。パスを渡せば
    // 「最近使ったファイル」から選んだのと同じ経路になる。
    fireOpenRequest: (filePath) => openRequestHandlers.forEach((handler) => handler(filePath)),
    fireDocInfoRequest: () => docInfoRequestHandlers.forEach((handler) => handler()),
    fireHelpRequest: () => helpRequestHandlers.forEach((handler) => handler()),
    // サイドパネルの幅を変えたことにする。jsdom はレイアウトしないので、
    // clientWidth を差し替えてから shell 経由で知らせる。
    resizeSide: (width) => {
      applySide(window, { width, height: side?.height ?? DEFAULT_SIDE.height });
      window.SigK.shell.setSidePanelWidth(window.document, width);
    },
    // ポインタ操作を送る（spec-1-5 のドラッグ並べ替え）。jsdom は
    // setPointerCapture も elementFromPoint も持たないので、実装側はどちらにも
    // 頼らない作りにしてある。座標はそのまま clientX / clientY に載る。
    firePointer: (node, type, { x = 0, y = 0, button = 0 } = {}) => {
      const Ctor = window.PointerEvent ?? window.MouseEvent;
      const event = new Ctor(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button,
        pointerId: 1,
      });
      node.dispatchEvent(event);
      return event;
    },
    // 右パネルの色・塗りのチップ（chipId）を押してパレットの窓を開き、色（#rrggbb）か［なし］（null）を押す
    // （spec-4b-1b 確定事項6）。窓が開かないか、その色が無ければ落とす。線の色の［線なし］は削除した（決定102 ④）ので、
    // 線の色の null は落ちる。
    pickColor: (chipId, color) => {
      window.document.getElementById(chipId).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      const pop = window.document.getElementById('color-pop');
      if (pop.hidden)
        throw new Error(`パレットの窓が開かない: ${chipId}`);
      const target = color === null ? pop.querySelector('.items .none') : pop.querySelector(`.cell[data-color="${color}"]`);
      if (target === null)
        throw new Error(`パレットに無い: ${color}`);
      target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    },
    // 右パネルのスライダー（rangeId）を values の順に動かし（input）、最後の値で離す（change。spec-4b-1b 確定事項8）。
    slide: (rangeId, values) => {
      const range = window.document.getElementById(rangeId);
      for (const value of values) {
        range.value = String(value);
        range.dispatchEvent(new window.Event('input', { bubbles: true }));
      }
      range.dispatchEvent(new window.Event('change', { bubbles: true }));
    },
    // サイドパネルを縦にスクロールしたことにする。
    scrollSide: (top) => {
      const scroll = window.document.getElementById('side-scroll');
      scroll.scrollTop = top;
      scroll.dispatchEvent(new window.Event('scroll'));
    },
    // スクロール後の描画は requestAnimationFrame で1フレーム遅れる。待つための口。
    flush: () => new Promise((resolve) => {
      window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
    }),
    // タイマーが残ると npm test が終わらなくなる。必ず呼ぶこと。
    cleanup: () => window.close(),
  };
}

module.exports = {
  ROOT,
  INDEX_PATH,
  DEFAULT_APP_INFO,
  DEFAULT_VIEWPORT,
  DEFAULT_SIDE,
  DEFAULT_STRIPS,
  DEFAULT_UI,
  A4,
  TEST_PRINTER_CONFIG,
  readScriptSources,
  readClassicSources,
  createPdfjsStub,
  makeSource,
  makeDroppedFile,
  makeDataTransfer,
  waitForReady,
  applyViewport,
  applySide,
  applyStrips,
  createShell,
};
