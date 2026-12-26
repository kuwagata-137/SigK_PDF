'use strict';

// 設定の窓の値（spec-6-1 タスク E。確定事項E-2・E-4・E-6）。settings.json の preferences の欄に置き、メインが持つ。
// 中身の確かめ（mergePreferences）は settings.js の mergeDefaults から呼ぶ（annotation-settings.js と同じ形）。
// 「最後に書き出したフォルダ」は、書き出しに成功したときにメインが覚え、画面へ知らせる（createPreferencesHost）。
// このファイルは Electron を読まない（テストから直に呼ぶ）。

const fs = require('node:fs');
const path = require('node:path');

const FOLDER_MODES = ['source', 'last', 'fixed'];
// renderer/tools.js の TOOLS の id と同じ並び。
const TOOL_IDS = ['merge', 'split', 'convert', 'toImage', 'watermark', 'flatten'];
const PATH_MAX = 1024;
// 1 つのツールの覚える値の上限（JSON にした字数）。設定のファイルを膨らませない。
const TOOL_VALUES_MAX = 4000;
// フォルダが今あるかを確かめるのを待つ上限（ミリ秒）。届かないネットワークのフォルダは「無い」とする。
const FOLDER_CHECK_TIMEOUT_MS = 1500;

// backupBeforeOverwrite は、上書き保存の前に元のファイルの控え（名前.pdf.bak・名前.png.bak）を作るか。2026-11-12 に既定を作らないへ
// 改めた（spec-7-4 確定事項BK1。質問 BK1 の答え「案A チェック欄を残す」）。前の鍵 makeBackup に保存されている「作る」を引き継がず、
// 今までの設定も作らないへ切り替えるため、鍵の名前を替えた（前の鍵は知らない値として捨てる）。
// confirmImageOverwrite は、画像のタブを上書き保存する前に確認画面を表示するか（spec-7-4 確定事項CF1〜CF3）。
const PREFERENCE_DEFAULTS = Object.freeze({
  outputFolder: Object.freeze({ mode: 'source', fixed: null, last: null }),
  backupBeforeOverwrite: false,
  confirmImageOverwrite: true,
  rememberToolValues: true,
  rememberLastTool: true,
  toolValues: Object.freeze({}),
  lastTool: null,
});

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const pickBoolean = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

// Windows の絶対パスだけを受ける（相対パス・長すぎるものは捨てる）。
function pickFolder(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= PATH_MAX && path.win32.isAbsolute(value) ? value : null;
}

function pickToolValues(raw) {
  const values = {};
  if (!isPlainObject(raw))
    return values;
  for (const id of TOOL_IDS) {
    const value = raw[id];
    if (isPlainObject(value) && JSON.stringify(value).length <= TOOL_VALUES_MAX)
      values[id] = structuredClone(value);
  }
  return values;
}

// 型が合わない値・知らない値は既定へ落とす。
function mergePreferences(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const folder = isPlainObject(source.outputFolder) ? source.outputFolder : {};
  return {
    outputFolder: {
      mode: FOLDER_MODES.includes(folder.mode) ? folder.mode : PREFERENCE_DEFAULTS.outputFolder.mode,
      fixed: pickFolder(folder.fixed),
      last: pickFolder(folder.last),
    },
    backupBeforeOverwrite: pickBoolean(source.backupBeforeOverwrite, PREFERENCE_DEFAULTS.backupBeforeOverwrite),
    confirmImageOverwrite: pickBoolean(source.confirmImageOverwrite, PREFERENCE_DEFAULTS.confirmImageOverwrite),
    rememberToolValues: pickBoolean(source.rememberToolValues, PREFERENCE_DEFAULTS.rememberToolValues),
    rememberLastTool: pickBoolean(source.rememberLastTool, PREFERENCE_DEFAULTS.rememberLastTool),
    toolValues: pickToolValues(source.toolValues),
    lastTool: TOOL_IDS.includes(source.lastTool) ? source.lastTool : null,
  };
}

// 差分だけを当てる。最初のフォルダの欄は欄ごとに、ツールの値はツールごとに重ねる。元は変えない。
function applyPreferencesPatch(current, patch) {
  const base = mergePreferences(current);
  if (!isPlainObject(patch))
    return base;
  return mergePreferences({
    ...base,
    ...patch,
    outputFolder: { ...base.outputFolder, ...(isPlainObject(patch.outputFolder) ? patch.outputFolder : {}) },
    toolValues: { ...base.toolValues, ...(isPlainObject(patch.toolValues) ? patch.toolValues : {}) },
  });
}

// ユーザーのファイルへ書く実行の kind（保存は kind を持たないこともある）。下見・読み取り・写しは書かない。
const WRITING_KINDS = new Set(['save', 'extract', 'merge', 'split', 'convert', 'watermark', 'flatten']);

// 実行の行き先のフォルダ。書かない実行は null。
function outputFolderOf(spec) {
  const kind = spec?.kind ?? 'save';
  if (!WRITING_KINDS.has(kind))
    return null;
  const target = typeof spec?.target === 'string' ? spec.target : Array.isArray(spec?.targets) ? spec.targets[0] : null;
  return typeof target === 'string' && target.length > 0 ? path.win32.dirname(target) : null;
}

// メインが持つ口。settings は settings.js の createSettingsStore の戻り値。isDirectory(folder) はフォルダが今あるか（Promise<boolean>）。
// notify(snapshot) は画面へ知らせる（preferences:changed）。logError(entry) はエラーの記録（errorlog.js）。
//
// フォルダが今あるかは、時間の上限つきの非同期で確かめる（ネットワークのフォルダが届かないときにメインの処理を止めない。点検の直し I-5）。
// 確かめは 1 本の列に並べ、頼まれた順に返す（遅れた古い値が、あとの新しい値を画面で上書きしないように）。
function createPreferencesHost({ settings, isDirectory = isExistingDirectory, notify = () => {}, logError = () => {} }) {
  const current = () => mergePreferences(settings.get().preferences);
  let queue = Promise.resolve();

  async function build() {
    const preferences = current();
    const exists = async (folder) => (folder !== null && await isDirectory(folder) ? folder : null);
    const [last, fixed] = await Promise.all([exists(preferences.outputFolder.last), exists(preferences.outputFolder.fixed)]);
    return { preferences, available: { last, fixed } };
  }

  function snapshot() {
    const next = queue.then(build);
    queue = next.catch(() => {});
    return next;
  }

  function write(patch) {
    settings.set((now) => ({ preferences: applyPreferencesPatch(mergePreferences(now.preferences), patch) }));
    settings.save();
  }

  function set(patch) {
    write(patch);
    return snapshot();
  }

  // 書いたファイルのフォルダを「最後に書き出したフォルダ」として覚える（確定事項E-6）。同じなら書かない。
  // 書き出しの結果を画面へ返すのを妨げないよう、知らせは待たず、失敗は記録に書くだけにする（点検の直し M-4）。
  function rememberWritten(filePath) {
    try {
      const folder = typeof filePath === 'string' && filePath.length > 0 ? path.win32.dirname(filePath) : null;
      if (folder === null || current().outputFolder.last === folder)
        return false;
      write({ outputFolder: { last: folder } });
      snapshot().then(notify).catch((error) => logError({ message: '最後に書き出したフォルダを画面へ知らせられませんでした', stack: error?.stack }));
      return true;
    } catch (error) {
      logError({ message: '最後に書き出したフォルダを覚えられませんでした', stack: error?.stack });
      return false;
    }
  }

  function rememberOutput(spec, result) {
    const folder = result?.ok === true ? outputFolderOf(spec) : null;
    return folder === null ? false : rememberWritten(path.win32.join(folder, '_'));
  }

  return { snapshot, set, rememberWritten, rememberOutput };
}

// 走っている stat（stat の関数ごと・フォルダごとに 1 本）。上限で答えを打ち切っても裏の stat は止まらないので、届かないフォルダへ確かめを
// 頼むたびに stat が積み上がると、ほかのファイルの読み書き（同じ Node の作業の列）を待たせうる。走っている間は新しく始めず、その答えを待つ
// （ブランチ全体の点検の直し M-2）。
const statsInFlight = new WeakMap();

function sharedStat(stat, folder) {
  let byFolder = statsInFlight.get(stat);
  if (byFolder === undefined) {
    byFolder = new Map();
    statsInFlight.set(stat, byFolder);
  }
  if (!byFolder.has(folder)) {
    const check = Promise.resolve().then(() => stat(folder)).then((stats) => stats.isDirectory(), () => false);
    byFolder.set(folder, check.finally(() => byFolder.delete(folder)));
  }
  return byFolder.get(folder);
}

// フォルダが今あるか（createPreferencesHost の isDirectory の既定）。timeoutMs までに分からなければ「無い」とする。stat はテストで差し替える。
function isExistingDirectory(folder, { timeoutMs = FOLDER_CHECK_TIMEOUT_MS, stat = fs.promises.stat } = {}) {
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  return Promise.race([sharedStat(stat, folder), timeout]).finally(() => clearTimeout(timer));
}

module.exports = {
  FOLDER_MODES, TOOL_IDS, TOOL_VALUES_MAX, FOLDER_CHECK_TIMEOUT_MS, PREFERENCE_DEFAULTS,
  mergePreferences, applyPreferencesPatch, outputFolderOf, createPreferencesHost, isExistingDirectory,
};
