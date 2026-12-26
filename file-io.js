'use strict';

// PDF をディスクから読む経路。レンダラーは sandbox: true でファイルに触れないため、
// 読み込みはすべてここを通る（docs/02 第6章）。
//
// Electron の dialog は引数で受け取る。このファイルが electron を require すると
// node --test から読めなくなるためで、security-policy.js と同じ作法である。
//
// 戻り値の形は docs/02 第5章に揃える。
//   成功     { ok: true, path, name, size, mtimeMs, bytes }
//   取り消し { canceled: true }
//   失敗     { error: '人が読める文言' }
// レンダラー側で例外を投げない。

const fs = require('node:fs');
const path = require('node:path');

// docs/01 第2章の想定上限。超えるものは読まずに断る（spec-1-1 確定事項14）。
// 黙って数十秒固まるより、理由を出して断るほうがよい。
const MAX_PDF_BYTES = 200 * 1024 * 1024;

const PDF_FILTERS = [{ name: 'PDF ファイル', extensions: ['pdf'] }];

// 開ける画像（spec-7-1 確定事項A1・A5）。画像→PDF と同じ 7 つの拡張子（launch-args.js の EXTENSIONS.toPdf。一致はテストが見張る）。
// 画像は image-open.js がワーカーで PDF に組み立ててから開く。
const IMAGE_OPEN_EXTENSIONS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'];

// 開く窓のフィルター。最初の 1 つが既定で、PDF と画像の両方が見える。
const OPEN_FILTERS = [
  { name: 'PDF と画像', extensions: ['pdf', ...IMAGE_OPEN_EXTENSIONS] },
  { name: 'PDF ファイル', extensions: ['pdf'] },
  { name: '画像ファイル', extensions: IMAGE_OPEN_EXTENSIONS },
];

// 画像のタブの名前を付けて保存で選べる形式（spec-7-1 確定事項B2）。並びが窓のフィルターの並びで、最初が既定。
const SAVE_FORMAT_FILTERS = {
  png: { name: 'PNG 画像', extensions: ['png'] },
  jpeg: { name: 'JPEG 画像', extensions: ['jpg', 'jpeg'] },
  pdf: { name: 'PDF ファイル', extensions: ['pdf'] },
};

// 差し込めるもの（spec-1-6 確定事項53）。**このフィルターは目安でしかない。**
// 実際に受け付けるかどうかはワーカーが先頭バイトで判定し、既定拒否にする
// （拡張子は中身と食い違うことがある）。
const INSERT_FILTERS = [
  { name: '差し込めるファイル', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'] },
  { name: 'PDF ファイル', extensions: ['pdf'] },
  { name: '画像ファイル', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'] },
];

function isPdfPath(filePath) {
  return typeof filePath === 'string' && path.extname(filePath).toLowerCase() === '.pdf';
}

function isImagePath(filePath) {
  return typeof filePath === 'string' && IMAGE_OPEN_EXTENSIONS.includes(path.extname(filePath).toLowerCase().slice(1));
}

function describeReadFailure(error) {
  switch (error?.code) {
    case 'ENOENT':
      return 'ファイルが見つかりません。';
    case 'EACCES':
    case 'EPERM':
      return 'ファイルを読み取る権限がありません。';
    case 'EBUSY':
      return 'ファイルが他のプログラムで使われています。';
    case 'EISDIR':
      return 'フォルダは開けません。';
    default:
      return 'ファイルを読み込めませんでした。';
  }
}

// Buffer は小さいときプールを共有する。そのまま view を作ると隣の内容まで
// 見せかねないので、専有しているときだけ複製を省く。
function toBytes(buffer) {
  if (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength)
    return new Uint8Array(buffer.buffer);
  return new Uint8Array(buffer);
}

async function readPdf(filePath, { fsLike = fs, maxBytes = MAX_PDF_BYTES, onError = () => {} } = {}) {
  if (!isPdfPath(filePath))
    return { error: 'PDF ファイルではありません。' };

  try {
    const stat = await fsLike.promises.stat(filePath);
    if (!stat.isFile())
      return { error: 'ファイルではありません。' };
    if (stat.size > maxBytes)
      return { error: `${Math.floor(maxBytes / 1024 / 1024)}MB までに対応していますが、ファイルが大きすぎます。` };

    const buffer = await fsLike.promises.readFile(filePath);
    // mtimeMs は、保存の直前に「開いたあとで外から書き換えられていないか」を
    // 見るのに使う（spec-1-6 確定事項21）。stat はもう取っているので只である。
    return {
      ok: true,
      path: filePath,
      name: path.basename(filePath),
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      bytes: toBytes(buffer),
    };
  } catch (error) {
    onError({ message: 'PDF を読めませんでした', stack: error?.stack, context: { path: filePath, code: error?.code } });
    // code は、画面が「ほかのプログラムが使っている（EBUSY）なら最近使ったファイルから消さない」を見分けるのに使う（spec-6-1 確定事項D-7）。
    return { error: describeReadFailure(error), code: error?.code ?? null };
  }
}

// 大きさと更新日時だけを読む（spec-2-2b 確定事項D7）。分割の画面が、読んだあとで書き換わっていないかを、
// 中身を読み直さずに照らすのに使う。{ ok, size, mtimeMs } / { error }。
async function statPdf(filePath, { fsLike = fs } = {}) {
  if (!isPdfPath(filePath))
    return { error: 'PDF ファイルではありません。' };
  try {
    const stat = await fsLike.promises.stat(filePath);
    if (!stat.isFile())
      return { error: 'ファイルではありません。' };
    return { ok: true, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  } catch (error) {
    return { error: describeReadFailure(error) };
  }
}

async function pickPdf({ dialogLike, parentWindow = null, defaultPath = undefined }) {
  const options = {
    title: 'PDF か画像を開く',
    properties: ['openFile'],
    filters: OPEN_FILTERS,
    defaultPath,
  };
  // showOpenDialog(options) と showOpenDialog(window, options) は別の呼び出しである。
  // 親が無いのに undefined を渡すと、options を親として解釈されてしまう。
  const result = parentWindow === null
    ? await dialogLike.showOpenDialog(options)
    : await dialogLike.showOpenDialog(parentWindow, options);

  if (result?.canceled === true || !Array.isArray(result?.filePaths) || result.filePaths.length === 0)
    return { canceled: true };
  return { path: result.filePaths[0] };
}

// 差し込む1ファイルを選ばせる（確定事項53）。pickPdf と同じ作法で、
// 親の有無で呼び分ける。
async function pickInsertSource({ dialogLike, parentWindow = null, defaultPath = undefined }) {
  const options = {
    title: '差し込むファイルを選択',
    properties: ['openFile'],
    filters: INSERT_FILTERS,
    defaultPath,
  };
  const result = parentWindow === null
    ? await dialogLike.showOpenDialog(options)
    : await dialogLike.showOpenDialog(parentWindow, options);

  if (result?.canceled === true || !Array.isArray(result?.filePaths) || result.filePaths.length === 0)
    return { canceled: true };
  return { path: result.filePaths[0] };
}

// ツールの入力に PDF を選ばせる。結合は複数、分割は1本（spec-2-1 確定事項9・
// spec-2-2 確定事項2）。pickPdf は読み込みまで行うので、パスだけを返す口を別に持つ。
// 選んだ順が戻り値の順である。
async function pickPdfPaths({ dialogLike, parentWindow = null, defaultPath = undefined, title, multiple = false }) {
  const options = {
    title,
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: PDF_FILTERS,
    defaultPath,
  };
  const result = parentWindow === null
    ? await dialogLike.showOpenDialog(options)
    : await dialogLike.showOpenDialog(parentWindow, options);

  if (result?.canceled === true || !Array.isArray(result?.filePaths) || result.filePaths.length === 0)
    return { canceled: true };
  return { paths: result.filePaths.filter((entry) => typeof entry === 'string' && entry.length > 0) };
}

function pickMergeSources(options) {
  return pickPdfPaths({ ...options, title: '結合する PDF を選択', multiple: true });
}

// ツールモードの帯の受け口の［ファイルを開く…］（spec-2-5 確定事項D7。PR-2 の起草者の判断）。複数を選び、選んだものをタブで開く。
function pickOpenSources(options) {
  return pickPdfPaths({ ...options, title: '開く PDF を選択', multiple: true });
}

// 分割・PDF→画像の対象を 1 本選ぶ窓（pickSplitSource・pickToolSource）は、対象が選んでいる帯になったので無くした
// （PDF→画像は spec-2-5 確定事項E4〔PR-2〕、分割は G14〔PR-3〕。帯の受け口の［ファイルを開く…］で開いてから帯を選ぶ）。

// 出力フォルダを選ばせる（spec-2-2 確定事項14）。フィルターは付けない。
async function pickFolder({ dialogLike, parentWindow = null, defaultPath = undefined, title = '出力先フォルダを選択' }) {
  const options = { title, properties: ['openDirectory', 'createDirectory'], defaultPath };
  const result = parentWindow === null
    ? await dialogLike.showOpenDialog(options)
    : await dialogLike.showOpenDialog(parentWindow, options);

  if (result?.canceled === true || !Array.isArray(result?.filePaths) || typeof result.filePaths[0] !== 'string' || result.filePaths[0] === '')
    return { canceled: true };
  return { path: result.filePaths[0] };
}

// 出力先に同名があるか（spec-2-1 確定事項28）。3択を出すかどうかを
// レンダラーが実行前に決めるための口で、ワーカーの write は黙って置き換える。
async function exists(filePath, { fsLike = fs } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0)
    return { ok: true, exists: false };
  try {
    await fsLike.promises.access(filePath);
    return { ok: true, exists: true };
  } catch {
    return { ok: true, exists: false };
  }
}

// 拡張子を落として保存しようとすることがある。フィルターがあれば OS が足すが、
// 環境によっては足さないので、こちらでも揃えておく。
function withPdfExtension(filePath) {
  return isPdfPath(filePath) ? filePath : `${filePath}.pdf`;
}

// 保存の形式の並び（formats）を、使える形式だけに絞る。無ければ PDF だけ（今までの保存の窓）。
function saveFormatsOf(formats) {
  const known = Array.isArray(formats) ? formats.filter((format) => SAVE_FORMAT_FILTERS[format] !== undefined) : [];
  return known.length > 0 ? [...new Set(known)] : ['pdf'];
}

// 選んだパスの形式。拡張子が選べる形式のどれでもなければ、最初の形式の拡張子を足す（spec-7-1 確定事項B2。PDF だけのときは今までの
// withPdfExtension と同じ）。
function withFormatExtension(filePath, formats) {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  const matched = formats.find((format) => SAVE_FORMAT_FILTERS[format].extensions.includes(ext));
  if (matched !== undefined)
    return { path: filePath, format: matched };
  return { path: `${filePath}.${SAVE_FORMAT_FILTERS[formats[0]].extensions[0]}`, format: formats[0] };
}

// 保存先を選ばせる（spec-1-6 確定事項25・49）。
//
// 同名ファイルの確認は showSaveDialog が OS の作法で出すので、アプリ側では
// 重ねて聞かない（確定事項22）。docs/04 第7章の3択は、出力先を自分で
// 組み立てる Phase 2 の結合・分割の話である。
//
// formats は選べる形式の並び（'png'・'jpeg'・'pdf'）。画像のタブだけが渡す（spec-7-1 確定事項B2）。戻り値の format は選んだ形式。
async function pickSavePath({ dialogLike, parentWindow = null, defaultPath = undefined, title = 'PDF を保存', formats = ['pdf'] }) {
  const allowed = saveFormatsOf(formats);
  const options = {
    title,
    filters: allowed.map((format) => SAVE_FORMAT_FILTERS[format]),
    defaultPath,
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  };
  // pickPdf と同じ事情で、親の有無で呼び分ける。undefined を渡すと options を
  // 親として解釈されてしまう。
  const result = parentWindow === null
    ? await dialogLike.showSaveDialog(options)
    : await dialogLike.showSaveDialog(parentWindow, options);

  if (result?.canceled === true || typeof result?.filePath !== 'string' || result.filePath.length === 0)
    return { canceled: true };
  const picked = withFormatExtension(result.filePath, allowed);
  // 同名の確認は OS の画面が済ませている（確定事項22）。こちらで拡張子を足して別の名前になったときだけ、その名前で確かめる
  // （docs/07 決定113 ⑩）。
  if (picked.path !== result.filePath && (await exists(picked.path)).exists && !(await confirmReplace({ dialogLike, parentWindow, target: picked.path })))
    return { canceled: true };
  return picked;
}

async function confirmReplace({ dialogLike, parentWindow, target }) {
  const options = {
    type: 'warning',
    title: 'SigK PDF',
    message: `「${path.basename(target)}」はすでにあります。置き換えますか？`,
    buttons: ['置き換える', 'キャンセル'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } = parentWindow === null
    ? await dialogLike.showMessageBox(options)
    : await dialogLike.showMessageBox(parentWindow, options);
  return response === 0;
}

// readImage(filePath) は画像を開く口（image-open.js。main.js が渡す）。無ければ画像も readPdf に渡し、PDF ではないとして断る。
function createFileIo({ dialog, onError = () => {}, readImage = null }) {
  const read = (filePath) => (isImagePath(filePath) && typeof readImage === 'function' ? readImage(filePath) : readPdf(filePath, { onError }));
  return {
    MAX_PDF_BYTES,
    read,
    stat: (filePath) => statPdf(filePath),
    async open(parentWindow = null) {
      const picked = await pickPdf({ dialogLike: dialog, parentWindow });
      if (picked.canceled === true)
        return picked;
      return read(picked.path);
    },
    pickSavePath: (parentWindow = null, { defaultPath, title, formats } = {}) =>
      pickSavePath({ dialogLike: dialog, parentWindow, defaultPath, title, formats }),
    pickInsertSource: (parentWindow = null, { defaultPath } = {}) =>
      pickInsertSource({ dialogLike: dialog, parentWindow, defaultPath }),
    pickMergeSources: (parentWindow = null, { defaultPath } = {}) =>
      pickMergeSources({ dialogLike: dialog, parentWindow, defaultPath }),
    pickOpenSources: (parentWindow = null, { defaultPath } = {}) =>
      pickOpenSources({ dialogLike: dialog, parentWindow, defaultPath }),
    // 題は画面が決める（設定の窓の［変更…］の「決めたフォルダを選ぶ」）。無い・空なら pickFolder の既定。
    pickFolder: (parentWindow = null, { defaultPath, title } = {}) =>
      pickFolder({ dialogLike: dialog, parentWindow, defaultPath, ...(typeof title === 'string' && title !== '' ? { title } : {}) }),
    exists: (filePath) => exists(filePath),
  };
}

module.exports = {
  MAX_PDF_BYTES,
  PDF_FILTERS,
  IMAGE_OPEN_EXTENSIONS,
  OPEN_FILTERS,
  SAVE_FORMAT_FILTERS,
  INSERT_FILTERS,
  isPdfPath,
  isImagePath,
  withFormatExtension,
  withPdfExtension,
  describeReadFailure,
  toBytes,
  readPdf,
  statPdf,
  pickPdf,
  pickInsertSource,
  pickPdfPaths,
  pickMergeSources,
  pickOpenSources,
  pickFolder,
  exists,
  pickSavePath,
  createFileIo,
};
