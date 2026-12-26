'use strict';

// 画像を覗く・選ぶ経路（spec-3-1 確定事項2・4）。レンダラーは sandbox: true でファイルに
// 触れないため、変換画面が要る「画素数と形式」はここが先頭バイトを読んで返す。
//
// file-io.js の readPdf は `.pdf` 以外を断るうえ、全体を読んでしまう。画面に要るのは
// 寸法だけで、本体はワーカーが改めて読む（worker/op-convert.js）。だから先頭 64KB だけを
// 読み、寸法が見つからなければ全体を読み直す（事前調査 C）。
//
// Electron の dialog は引数で受け取る（file-io.js と同じ作法。node --test から読める）。
// 戻り値の形も file-io.js に揃える。
//   成功     { ok: true, path, name, size, kind, width, height, pages, frames, rotation? }
//            （pages はページ数、frames はページごとの寸法。複数ページを持つのは TIFF だけ。
//              spec-3-2 確定事項28。寸法は写真の EXIF の向きを当てた後の値で、回すときだけ rotation を添える。
//              spec-7-4 確定事項X4）
//   取り消し { canceled: true }
//   失敗     { error: '人が読める文言' }

const fs = require('node:fs');
const path = require('node:path');

const { detectFormat, isProgressiveJpeg, inspectImageBytes } = require('./worker/image-format.js');
const { rotationOfJpeg, uprightSize } = require('./worker/jpeg-orientation.js');
const { toBytes, describeReadFailure } = require('./file-io.js');
const { writeDocument } = require('./pdf-write.js');

// 画像ファイルの上限（確定事項4）。PDF の 200MB より小さくてよい。
const MAX_IMAGE_BYTES = 100 * 1024 * 1024;

// 先頭だけ読む量。PNG の IHDR は 24 バイト、JPEG の SOF は EXIF のサムネイルの後ろでも
// たいてい 64KB に収まる。TIFF は IFD が末尾に置かれることが多く、そのときは全体を読み直す。
const HEAD_BYTES = 64 * 1024;

// **このフィルターは目安でしかない。**受け付けるかどうかは先頭バイトで判定する。
const IMAGE_FILTERS = [{ name: '画像ファイル', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'] }];

async function readHead(filePath, size, fsLike) {
  const length = Math.min(size, HEAD_BYTES);
  const handle = await fsLike.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return toBytes(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

async function inspectImage(filePath, { fsLike = fs, maxBytes = MAX_IMAGE_BYTES, onError = () => {} } = {}) {
  if (typeof filePath !== 'string' || filePath === '')
    return { error: 'ファイルが指定されていません。' };
  try {
    const stat = await fsLike.promises.stat(filePath);
    if (!stat.isFile())
      return { error: 'ファイルではありません。' };
    if (stat.size > maxBytes)
      return { error: `${Math.floor(maxBytes / 1024 / 1024)}MB までに対応していますが、ファイルが大きすぎます。` };

    let bytes = await readHead(filePath, stat.size, fsLike);
    let inspected = inspectImageBytes(bytes);
    // 先頭だけでは寸法に届かなかった（SOF が 64KB より後ろ）。全体を読み直す。
    if (inspected.incomplete === true && stat.size > HEAD_BYTES) {
      bytes = toBytes(await fsLike.promises.readFile(filePath));
      inspected = inspectImageBytes(bytes);
    }
    if (inspected.ok !== true)
      return { error: inspected.error, kind: inspected.kind ?? null };

    // 写真の EXIF の向きを当てた後の寸法を返す。画面はこの寸法で紙の向きと枠を決め、ワーカーは元の画素を回して載せる
    // （spec-7-4 確定事項X4。EXIF の向きは APP1 の頭にあるので、先頭 64KB で読める）。
    const rotation = inspected.kind === 'jpeg' ? rotationOfJpeg(bytes) : 0;
    const frames = inspected.frames.map((frame) => uprightSize(frame, rotation));
    return {
      ok: true,
      path: filePath,
      name: path.basename(filePath),
      size: stat.size,
      kind: inspected.kind,
      width: frames[0].width,
      height: frames[0].height,
      pages: inspected.pages,
      frames,
      ...(rotation === 0 ? {} : { rotation }),
    };
  } catch (error) {
    onError({ message: '画像を読めませんでした', stack: error?.stack, context: { path: filePath, code: error?.code } });
    return { error: describeReadFailure(error) };
  }
}

// 画像→PDF を選んでいるときの帯の受け口の［ファイルを開く…］（spec-2-5 確定事項H10）。PDF と画像をまとめて選ばせ、画面が PDF は帯、
// 画像は「変換する画像」の帯へ振り分ける。選んだ順が戻り値の順である。2026-10-15 に、画像だけを選ぶ窓（pickImageSources）からこれへ替えた。
const CONVERT_SOURCE_FILTERS = [
  { name: 'PDF と画像', extensions: ['pdf', ...IMAGE_FILTERS[0].extensions] },
  { name: 'PDF', extensions: ['pdf'] },
  ...IMAGE_FILTERS,
];

async function pickConvertSources({ dialogLike, parentWindow = null, defaultPath = undefined }) {
  const options = {
    title: 'PDF か変換する画像を選択',
    properties: ['openFile', 'multiSelections'],
    filters: CONVERT_SOURCE_FILTERS,
    defaultPath,
  };
  // showOpenDialog(options) と showOpenDialog(window, options) は別の呼び出しである
  // （file-io.js と同じ事情）。親が無いのに undefined を渡さない。
  const result = parentWindow === null
    ? await dialogLike.showOpenDialog(options)
    : await dialogLike.showOpenDialog(parentWindow, options);

  if (result?.canceled === true || !Array.isArray(result?.filePaths) || result.filePaths.length === 0)
    return { canceled: true };
  return { paths: result.filePaths.filter((entry) => typeof entry === 'string' && entry.length > 0) };
}

// ---- 透かしの画像（spec-4-5 確定事項35・36。論点7） ----
//
// 透かしにできるのは PNG と JPEG だけ（GIF・BMP・TIFF は読み込みで透過が白く塗られ、白い四角が
// 重なるため）。受け付けるかどうかは先頭バイトで判定し、文言はワーカー（worker/op-watermark.js）と揃える。

const WATERMARK_IMAGE_FILTERS = [{ name: 'PNG・JPEG 画像', extensions: ['png', 'jpg', 'jpeg'] }];
const WATERMARK_IMAGE_TITLE = '透かしに使う画像を選択';
const WATERMARK_KIND_ERROR = 'PNG 画像か JPEG 画像を選択してください。';

// 透かしにする画像を 1 枚選ばせる。戻り値 { path } / { canceled }。
async function pickWatermarkImage({ dialogLike, parentWindow = null, defaultPath = undefined }) {
  const options = { title: WATERMARK_IMAGE_TITLE, properties: ['openFile'], filters: WATERMARK_IMAGE_FILTERS, defaultPath };
  // showOpenDialog(options) と showOpenDialog(window, options) は別の呼び出しである（pickConvertSources と同じ）。
  const result = parentWindow === null
    ? await dialogLike.showOpenDialog(options)
    : await dialogLike.showOpenDialog(parentWindow, options);
  const [filePath] = Array.isArray(result?.filePaths) ? result.filePaths : [];
  if (result?.canceled === true || typeof filePath !== 'string' || filePath === '')
    return { canceled: true };
  return { path: filePath };
}

// 透かしの画像を丸ごと読む（画面のプレビューに出すため。書くときはワーカーがパスから読み直す）。
// 戻り値 { ok, path, name, size, kind, width, height, bytes } / { error, kind? }。
async function readWatermarkImage(filePath, { fsLike = fs, maxBytes = MAX_IMAGE_BYTES, onError = () => {} } = {}) {
  if (typeof filePath !== 'string' || filePath === '')
    return { error: 'ファイルが指定されていません。' };
  try {
    const stat = await fsLike.promises.stat(filePath);
    if (!stat.isFile())
      return { error: 'ファイルではありません。' };
    if (stat.size > maxBytes)
      return { error: `${Math.floor(maxBytes / 1024 / 1024)}MB までに対応していますが、ファイルが大きすぎます。` };
    const bytes = toBytes(await fsLike.promises.readFile(filePath));
    const kind = detectFormat(bytes);
    if (kind !== 'png' && kind !== 'jpeg')
      return { error: WATERMARK_KIND_ERROR, kind };
    if (kind === 'jpeg' && isProgressiveJpeg(bytes))
      return { error: 'この JPEG はプログレッシブ形式なので、透かしに使用できません。', kind };
    const inspected = inspectImageBytes(bytes);
    if (inspected.ok !== true)
      return { error: inspected.error, kind };
    return { ok: true, path: filePath, name: path.basename(filePath), size: stat.size, kind, width: inspected.width, height: inspected.height, bytes };
  } catch (error) {
    onError({ message: '透かしの画像を読めませんでした', stack: error?.stack, context: { path: filePath, code: error?.code } });
    return { error: describeReadFailure(error) };
  }
}

// PDF→画像が書き出す拡張子（spec-3-3 確定事項11・19）。レンダラーが組んだ出力先を
// そのまま書くので、画像以外の名前が来たら断る防具を置く。
const IMAGE_WRITE_EXTENSIONS = ['.png', '.jpg', '.jpeg'];

function isImageWritePath(target) {
  return typeof target === 'string' && IMAGE_WRITE_EXTENSIONS.includes(path.extname(target).toLowerCase());
}

// レンダラーが描いた 1 ページぶんのバイト列を書く（spec-3-3 確定事項19）。
// 一時ファイル → rename は pdf-write.js に任せる。PDF→画像は新しく作るファイルなので、.bak は作らず、外部変更の照合も
// しない（同名の確認は画面が実行前に済ませている）。
// 画像のタブの上書き保存（spec-7-1 確定事項B1）は、makeBackup で控えを残し、expect（開いたときの大きさと更新時刻）で
// 外部変更を照らす。食い違えば何も書かずに { changed: true }（画面が確認の窓を出して、expect を外して書き直す）。
// 戻り値 { ok, path, bytes, signature, backup, backupMissed } / { changed } / { error }。
async function writeImage(target, bytes, { fsLike = fs, makeBackup = false, expect = null } = {}) {
  if (!isImageWritePath(target))
    return { error: '出力先が画像ファイルではありません。' };
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (!(view instanceof Uint8Array) || view.length === 0)
    return { error: '書き出す画像がありません。' };
  const written = await writeDocument(target, view, { fsLike, makeBackup: makeBackup === true, expect: expect ?? null });
  if (written.changed === true)
    return { changed: true };
  if (written.ok !== true)
    return { error: written.error ?? '画像を保存できませんでした。' };
  return { ok: true, path: target, bytes: written.bytes, signature: written.signature ?? null, backup: written.backup ?? null, backupMissed: written.backupMissed === true };
}

function createImageIo({ dialog, onError = () => {} }) {
  return {
    MAX_IMAGE_BYTES,
    inspect: (filePath) => inspectImage(filePath, { onError }),
    pickSources: (parentWindow = null, { defaultPath } = {}) =>
      pickConvertSources({ dialogLike: dialog, parentWindow, defaultPath }),
    pickWatermark: (parentWindow = null, { defaultPath } = {}) =>
      pickWatermarkImage({ dialogLike: dialog, parentWindow, defaultPath }),
    readWatermark: (filePath) => readWatermarkImage(filePath, { onError }),
    // options は { makeBackup, expect } だけを通す（画面から fsLike を渡させない）。
    write: (target, bytes, { makeBackup = false, expect = null } = {}) => writeImage(target, bytes, { makeBackup, expect }),
  };
}

module.exports = {
  MAX_IMAGE_BYTES, HEAD_BYTES, IMAGE_FILTERS, CONVERT_SOURCE_FILTERS, IMAGE_WRITE_EXTENSIONS,
  WATERMARK_IMAGE_FILTERS, WATERMARK_IMAGE_TITLE, WATERMARK_KIND_ERROR,
  inspectImage, pickConvertSources, pickWatermarkImage, readWatermarkImage, isImageWritePath, writeImage, createImageIo,
};
