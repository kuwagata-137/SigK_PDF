'use strict';

// pdf.js（vendor/pdf.mjs）の、模様で塗る処理を、塗る範囲だけを描くように差し替える（docs/07 決定110）。
// scripts/vendor.js が、node_modules から vendor/ へ複製した直後に呼ぶ（patchVendoredPdfjs）。
//
// 理由: Chrome（Skia）が書き出した PDF は、半透明の細い線や小さい四角 1 つごとに、ページとほぼ同じ大きさのタイル模様
// （/PatternType 1。中に透明のマスクと、関数で定義したグラデーションを持つ）を使う。pdf.js 6.3.289 は、塗る範囲が 5×21 画素でも、
// ① タイル模様の範囲（/BBox。ページ全体）の大きさの作業用の canvas を作って模様の中身を描き、② その中のグラデーションも、範囲全体
// （100% の表示で約 1,200×1,650 画素）の canvas に描いていた。1 ページに約 340 回あるページでは、100% の表示で 20 秒前後かかった。
//
// 差し替えの内容:
// ・タイル模様: TilingPattern.drawPattern に、塗る範囲（模様の座標。CanvasGraphics.fill が持つ tilingPatternDims）を渡し、作業用の
//   canvas を、模様の範囲と塗る範囲が重なる所（周りに 2 画素の余裕）だけの大きさにする。模様の座標が回転・傾きを含む時と、
//   xstep・ystep が負の時は、今までどおり模様の範囲全体を描く。
// ・メッシュのグラデーション: この一覧の後半のコメントを参照。
//
// 差し替える文字列が 1 か所ずつ見つからない時は、エラーにする（pdf.js の版を上げた時に、黙って差し替えが外れないようにするため）。
// pdf.js のライセンス（Apache-2.0）は、変更したファイルに変更した旨を書くことを求めるので、ファイルの先頭に告知を入れる。

const fs = require('node:fs');
const path = require('node:path');

// 差し替えたファイルの先頭（ライセンスの告知の後）に入れる告知。
const NOTICE = `/**
 * Modified by SigK PDF (scripts/pdfjs-paint-region-patch.js): TilingPattern.drawPattern and
 * MeshShadingPattern.getPattern render only the region being painted.
 */

`;
const NOTICE_ANCHOR = `/**
 * pdfjsVersion = `;

const REPLACEMENTS = [
  {
    label: '_renderTileCanvas の引数',
    from: `  _renderTileCanvas(owner, opIdx, dimx, dimy) {
    const [x0, y0, x1, y1] = this.bbox;
    const tmpCanvas = owner.canvasFactory.create(dimx.size, dimy.size);`,
    to: `  _renderTileCanvas(owner, opIdx, dimx, dimy, region = this.bbox) {
    const [x0, y0, x1, y1] = region;
    const tmpCanvas = owner.canvasFactory.create(dimx.size, dimy.size);`,
  },
  {
    label: 'drawPattern の引数',
    from: `  drawPattern(owner, path, useEOFill = false, [n, m], opIdx) {
    const [x0, y0, x1, y1] = this.bbox;`,
    to: `  drawPattern(owner, path, useEOFill = false, [n, m], opIdx, dims = null) {
    const [x0, y0, x1, y1] = this.bbox;`,
  },
  {
    label: 'drawPattern の作業用の canvas',
    from: `      const bboxWidth = x1 - x0;
      const bboxHeight = y1 - y0;
      const [combinedScaleX, combinedScaleY] = this._getCombinedScales();
      const dimx = this.getSizeAndScale(bboxWidth, this.ctx.canvas.width, combinedScaleX);
      const dimy = this.getSizeAndScale(bboxHeight, this.ctx.canvas.height, combinedScaleY);
      const tmpCanvas = this._renderTileCanvas(owner, opIdx, dimx, dimy);
      owner.ctx.drawImage(tmpCanvas.canvas, x0, y0, bboxWidth, bboxHeight);
      owner.canvasFactory.destroy(tmpCanvas);`,
    to: `      const [combinedScaleX, combinedScaleY] = this._getCombinedScales();
      // SigK PDF の差し替え（scripts/pdfjs-paint-region-patch.js）: 模様の範囲のうち、塗る範囲と重なる所だけを描く。
      let region = this.bbox;
      const base = this.patternBaseMatrix;
      if (dims && base[1] === 0 && base[2] === 0 && this.xstep > 0 && this.ystep > 0 && combinedScaleX > 0 && combinedScaleY > 0) {
        const padX = 2 / combinedScaleX;
        const padY = 2 / combinedScaleY;
        const left = dims[2] - n * this.xstep;
        const top = dims[3] - m * this.ystep;
        region = [Math.max(x0, left - padX), Math.max(y0, top - padY), Math.min(x1, left + dims[0] + padX), Math.min(y1, top + dims[1] + padY)];
      }
      const bboxWidth = region[2] - region[0];
      const bboxHeight = region[3] - region[1];
      if (bboxWidth > 0 && bboxHeight > 0) {
        const dimx = this.getSizeAndScale(bboxWidth, this.ctx.canvas.width, combinedScaleX);
        const dimy = this.getSizeAndScale(bboxHeight, this.ctx.canvas.height, combinedScaleY);
        const tmpCanvas = this._renderTileCanvas(owner, opIdx, dimx, dimy, region);
        owner.ctx.drawImage(tmpCanvas.canvas, region[0], region[1], bboxWidth, bboxHeight);
        owner.canvasFactory.destroy(tmpCanvas);
      }`,
  },
  {
    label: 'fill からの呼び出し',
    from: `        fillColor.drawPattern(this, path, this.pendingEOFill, tileIdx, opIdx);`,
    to: `        fillColor.drawPattern(this, path, this.pendingEOFill, tileIdx, opIdx, dims);`,
  },
  // ---- メッシュのグラデーション（関数で定義したグラデーションなど）を、塗る範囲だけ描く ----
  // タイル模様の中身が、メッシュのグラデーションで塗る四角である。pdf.js は、塗る範囲が 5×21 画素でも、グラデーションの範囲全体
  // （100% の表示で約 1,200×1,650 画素）の canvas を作って GPU で描き、それを模様にして塗っていた（1 回に約 24 ミリ秒、1 ページに
  // 約 340 回）。塗る範囲（周りに 2 画素の余裕）だけの canvas にする。GPU で描かない時（頂点が 48 個以下・WebGPU が使えない時）は、
  // 三角形を描く処理が canvas の外を切り落とさないので、今までどおり範囲全体を描く。
  {
    label: '_createMeshCanvas の引数',
    from: `  _createMeshCanvas(combinedScale, backgroundColor, canvasFactory) {
    const EXPECTED_SCALE = 1.1;
    const MAX_PATTERN_SIZE = 3000;
    const BORDER_SIZE = 2;
    const offsetX = Math.floor(this._bounds[0]);
    const offsetY = Math.floor(this._bounds[1]);
    const boundsWidth = Math.ceil(this._bounds[2]) - offsetX;
    const boundsHeight = Math.ceil(this._bounds[3]) - offsetY;`,
    to: `  _createMeshCanvas(combinedScale, backgroundColor, canvasFactory, region = this._bounds) {
    const EXPECTED_SCALE = 1.1;
    const MAX_PATTERN_SIZE = 3000;
    const BORDER_SIZE = 2;
    const offsetX = Math.floor(region[0]);
    const offsetY = Math.floor(region[1]);
    const boundsWidth = Math.ceil(region[2]) - offsetX;
    const boundsHeight = Math.ceil(region[3]) - offsetY;`,
  },
  {
    label: 'MeshShadingPattern.getPattern の先頭',
    from: `  getPattern(ctx, owner, inverse, pathType) {
    applyBoundingBox(ctx, this._bbox);
    const scale = new Float32Array(2);
    if (pathType === PathType.SHADING) {`,
    to: `  getPattern(ctx, owner, inverse, pathType) {
    // SigK PDF の差し替え（scripts/pdfjs-paint-region-patch.js）: 塗る範囲（グラデーションの座標）を先に求める。
    const region = this._fillRegion(ctx, owner, pathType);
    applyBoundingBox(ctx, this._bbox);
    const scale = new Float32Array(2);
    if (pathType === PathType.SHADING) {`,
  },
  {
    label: 'MeshShadingPattern.getPattern の canvas の作成',
    from: `    const temporaryPatternCanvas = this._createMeshCanvas(scale, pathType === PathType.SHADING ? null : this._background, owner.canvasFactory);`,
    to: `    const temporaryPatternCanvas = this._createMeshCanvas(scale, pathType === PathType.SHADING ? null : this._background, owner.canvasFactory, region ?? undefined);`,
  },
  {
    label: 'MeshShadingPattern に _fillRegion を追加',
    from: `  isModifyingCurrentTransform() {
    return true;
  }
  getPattern(ctx, owner, inverse, pathType) {
    // SigK PDF`,
    to: `  isModifyingCurrentTransform() {
    return true;
  }
  // SigK PDF の差し替え: 塗る範囲を、グラデーションの座標で返す（範囲全体を描く時は null）。
  _fillRegion(ctx, owner, pathType) {
    if (pathType !== PathType.FILL || !isGPUReady() || this._vertexCount <= 48) {
      return null;
    }
    const box = owner.current.getClippedPathBoundingBox(pathType, getCurrentTransform(ctx));
    if (!box) {
      return null;
    }
    const toDevice = this.matrix ? Util.transform(owner.baseTransform, this.matrix) : owner.baseTransform;
    if (toDevice[0] * toDevice[3] - toDevice[1] * toDevice[2] === 0) {
      return null;
    }
    const inv = Util.inverseTransform(toDevice);
    const PAD = 2;
    const xs = [];
    const ys = [];
    for (const [x, y] of [[box[0] - PAD, box[1] - PAD], [box[2] + PAD, box[1] - PAD], [box[0] - PAD, box[3] + PAD], [box[2] + PAD, box[3] + PAD]]) {
      const p = [x, y];
      Util.applyTransform(p, inv);
      xs.push(p[0]);
      ys.push(p[1]);
    }
    const b = this._bounds;
    const region = [Math.max(b[0], Math.min(...xs)), Math.max(b[1], Math.min(...ys)), Math.min(b[2], Math.max(...xs)), Math.min(b[3], Math.max(...ys))];
    return region[2] > region[0] && region[3] > region[1] && region.every(Number.isFinite) ? region : null;
  }
  getPattern(ctx, owner, inverse, pathType) {
    // SigK PDF`,
  },
];

// pdf.mjs の中身（文字列）を受け取り、差し替えた中身を返す。差し替える文字列が 1 か所ちょうどでなければ、エラーにする。
function patchPaintRegion(source) {
  let text = source;
  for (const { label, from, to } of [{ label: '告知', from: NOTICE_ANCHOR, to: NOTICE + NOTICE_ANCHOR }, ...REPLACEMENTS]) {
    const count = text.split(from).length - 1;
    if (count !== 1)
      throw new Error(`pdf.js の差し替え（${label}）: 差し替える箇所が ${count} か所ありました（1 か所のはず）。pdf.js の版を確かめてください。`);
    text = text.replace(from, () => to);
  }
  return text;
}

// vendor/pdf.mjs を差し替えて書き戻す。
function patchVendoredPdfjs(rootDir) {
  const file = path.join(rootDir, 'vendor', 'pdf.mjs');
  fs.writeFileSync(file, patchPaintRegion(fs.readFileSync(file, 'utf8')), 'utf8');
  return file;
}

module.exports = { patchPaintRegion, patchVendoredPdfjs, REPLACEMENTS, NOTICE };
