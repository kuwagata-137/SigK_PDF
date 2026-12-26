'use strict';

// 設定の保存。JSON 1ファイル、アトミック書き込み。
// 壊れていたら既定値で起動し、エラーログに残す（spec-0 確定事項7）。
// このファイルは Electron を require しない。ディレクトリは呼び出し側が渡す。

const fs = require('node:fs');
const path = require('node:path');

const { DEFAULT_WINDOW, MIN_WINDOW } = require('./security-policy.js');
const { normalizeList } = require('./recent-documents.js');
const {
  ANNOT_DEFAULTS, ANNOT_FONT_SIZES, ANNOT_LINE_WIDTH_MIN, ANNOT_LINE_WIDTH_MAX, ANNOT_OPACITY_MIN, ANNOT_LINE_STYLES,
  ANNOT_SHAPE_KINDS, ANNOT_AUTHOR_MAX,
  pickAnnotAuthor, pickAnnotSettings, mergeAnnotUi,
} = require('./annotation-settings.js');
const { PREFERENCE_DEFAULTS, mergePreferences } = require('./preferences.js');

const DEFAULTS = {
  version: 1,
  window: { width: DEFAULT_WINDOW.width, height: DEFAULT_WINDOW.height, x: null, y: null, maximized: false },
  sidePanel: { open: true, width: 240 },
  mode: 'view',
  // 閲覧モードのページの並べ方（spec-2-3 確定事項5）。'single' が縦1列、
  // 'facing' が見開き。アプリ全体の設定で、文書ごとには持たない。
  pageLayout: 'single',
  // 編集モードの左に出すもの（spec-4b-1a 確定事項17）。'thumbs' がサムネイル、'list' が注釈一覧。
  editSide: 'thumbs',
  // 閲覧・ページ編集の［選択］［ハンド］（spec-2-5 確定事項K5・K7）。アプリ全体で 1 つを覚え、次の起動でも続く。
  viewPointer: 'select',
  // 注釈の設定（色・塗り・線なし・線種・文字の大きさ・線の太さ・図形の種類・不透明度・作成者・色の移し替えの印）は
  // annotation-settings.js が持つ。
  ...structuredClone(ANNOT_DEFAULTS),
  recent: [],
  // 設定の窓の値（spec-6-1 タスク E）。中身の確かめは preferences.js が持つ。
  preferences: structuredClone(PREFERENCE_DEFAULTS),
};

// ツールレールの4つのモード。renderer/shell.js の MODES と同じ並びであること。
// プロセスが違うので import はできない。test/settings.test.js が一致を見張る。
const UI_MODES = ['view', 'pages', 'annot', 'tools'];
// ページの並べ方。renderer/shell.js の PAGE_LAYOUTS と同じ並びであること。
const PAGE_LAYOUTS = ['single', 'facing'];
// 編集モードの左に出すもの。renderer/shell.js の EDIT_SIDES と同じ並びであること。
const EDIT_SIDES = ['thumbs', 'list'];
// 閲覧の［選択］［ハンド］。renderer/pointer-mode-rules.js の VIEW_POINTERS と同じ並びであること。
const VIEW_POINTERS = ['select', 'hand'];

const SIDE_PANEL_MIN = 180;
const SIDE_PANEL_MAX = 420;
const RENAME_RETRIES = 3;
const RENAME_RETRY_DELAY_MS = 50;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function pickNullableNumber(value) {
  return Number.isFinite(value) ? value : null;
}

function pickBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

// 型が合わないキーは既定値へ落とし、未知のキーは捨てる。
function mergeDefaults(raw) {
  if (!isPlainObject(raw))
    return structuredClone(DEFAULTS);

  const window = isPlainObject(raw.window) ? raw.window : {};
  const sidePanel = isPlainObject(raw.sidePanel) ? raw.sidePanel : {};

  return {
    version: DEFAULTS.version,
    window: {
      width: pickNumber(window.width, DEFAULTS.window.width),
      height: pickNumber(window.height, DEFAULTS.window.height),
      x: pickNullableNumber(window.x),
      y: pickNullableNumber(window.y),
      maximized: pickBoolean(window.maximized, DEFAULTS.window.maximized),
    },
    sidePanel: {
      open: pickBoolean(sidePanel.open, DEFAULTS.sidePanel.open),
      width: clampSidePanelWidth(pickNumber(sidePanel.width, DEFAULTS.sidePanel.width)),
    },
    mode: isValidMode(raw.mode) ? raw.mode : DEFAULTS.mode,
    pageLayout: isValidPageLayout(raw.pageLayout) ? raw.pageLayout : DEFAULTS.pageLayout,
    editSide: EDIT_SIDES.includes(raw.editSide) ? raw.editSide : DEFAULTS.editSide,
    viewPointer: VIEW_POINTERS.includes(raw.viewPointer) ? raw.viewPointer : DEFAULTS.viewPointer,
    ...pickAnnotSettings(raw),
    // 履歴の正規化（重複排除・10件で打ち切り）は recent-documents.js が持つ。
    recent: normalizeList(raw.recent),
    preferences: mergePreferences(raw.preferences),
  };
}

function isValidMode(mode) {
  return UI_MODES.includes(mode);
}

function isValidPageLayout(layout) {
  return PAGE_LAYOUTS.includes(layout);
}

// 画面の見た目に関する設定だけを取り出す。レンダラーへ渡すのはこれだけで、
// ウィンドウの位置や履歴は渡さない（spec-1-3 確定事項33、spec-2-3 確定事項5）。
function pickUi(settings) {
  // 色の移し替えの印はメインだけが使う（spec-4b-1b 確定事項15）。レンダラーへは渡さない。
  const annot = pickAnnotSettings(settings);
  delete annot.annotPaletteVersion;
  return {
    mode: settings.mode,
    pageLayout: settings.pageLayout,
    editSide: EDIT_SIDES.includes(settings.editSide) ? settings.editSide : DEFAULTS.editSide,
    viewPointer: VIEW_POINTERS.includes(settings.viewPointer) ? settings.viewPointer : DEFAULTS.viewPointer,
    sidePanel: { open: settings.sidePanel.open, width: settings.sidePanel.width },
    ...annot,
  };
}

// 部分更新。sidePanel は入れ子なので丸ごと置き換えず、キー単位で重ねる。
// これが無いと { sidePanel: { open: false } } を送っただけで幅が既定へ戻る。
function mergeUi(current, patch) {
  const next = isPlainObject(patch) ? patch : {};
  const sidePanel = isPlainObject(next.sidePanel) ? next.sidePanel : {};
  return {
    mode: isValidMode(next.mode) ? next.mode : current.mode,
    // 古い settings.json から来た current には無いことがある。既定へ落とす。
    pageLayout: isValidPageLayout(next.pageLayout)
      ? next.pageLayout
      : (isValidPageLayout(current.pageLayout) ? current.pageLayout : DEFAULTS.pageLayout),
    editSide: EDIT_SIDES.includes(next.editSide)
      ? next.editSide
      : (EDIT_SIDES.includes(current.editSide) ? current.editSide : DEFAULTS.editSide),
    viewPointer: VIEW_POINTERS.includes(next.viewPointer)
      ? next.viewPointer
      : (VIEW_POINTERS.includes(current.viewPointer) ? current.viewPointer : DEFAULTS.viewPointer),
    sidePanel: {
      open: pickBoolean(sidePanel.open, current.sidePanel.open),
      width: clampSidePanelWidth(pickNumber(sidePanel.width, current.sidePanel.width)),
    },
    // 注釈のキーは種類ごとに重ねる（annotation-settings.js）。
    ...mergeAnnotUi(current, next),
  };
}

// レンダラーへ渡す直前に、空の作成者を OS のユーザー名で埋める（spec-4-4 確定事項39）。settings.json には
// 空のまま残す（ユーザーが名前を消したら、次回もその時点の OS のユーザー名になる）。
function fillAuthor(ui, fallback) {
  if (typeof ui?.annotAuthor === 'string' && ui.annotAuthor !== '')
    return ui;
  return { ...ui, annotAuthor: pickAnnotAuthor(fallback, '') };
}

function clampSidePanelWidth(px) {
  if (!Number.isFinite(px))
    return DEFAULTS.sidePanel.width;
  return Math.min(SIDE_PANEL_MAX, Math.max(SIDE_PANEL_MIN, Math.round(px)));
}

function overlapArea(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

// モニタを外した後などに、ウィンドウが画面の外へ復元されるのを防ぐ。
// どの作業領域とも十分に重ならなければ、最初の作業領域の中央へ寄せる。
function clampWindowBounds(bounds, workAreas = []) {
  const width = Math.max(MIN_WINDOW.width, pickNumber(bounds?.width, DEFAULTS.window.width));
  const height = Math.max(MIN_WINDOW.height, pickNumber(bounds?.height, DEFAULTS.window.height));
  const x = pickNullableNumber(bounds?.x);
  const y = pickNullableNumber(bounds?.y);

  if (workAreas.length === 0 || x === null || y === null)
    return { width, height, x: null, y: null };

  const candidate = { x, y, width, height };
  const visible = workAreas.some((area) => overlapArea(candidate, area) >= 80 * 80);
  if (visible)
    return candidate;

  const primary = workAreas[0];
  return {
    width: Math.min(width, primary.width),
    height: Math.min(height, primary.height),
    x: Math.round(primary.x + (primary.width - Math.min(width, primary.width)) / 2),
    y: Math.round(primary.y + (primary.height - Math.min(height, primary.height)) / 2),
  };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 一時ファイルへ書いてから rename で置換する。書きかけのファイルを残さない。
// Windows ではウイルス対策ソフト等がファイルを掴んでいると EPERM / EBUSY になるため再試行する。
function writeFileAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);

  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmpPath, text, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const retriable = err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES';
        if (!retriable || attempt >= RENAME_RETRIES - 1)
          throw err;
        sleepSync(RENAME_RETRY_DELAY_MS);
      }
    }
  } finally {
    if (fs.existsSync(tmpPath))
      fs.rmSync(tmpPath, { force: true });
  }
}

function createSettingsStore({ dir, fileName = 'settings.json', onError = () => {} } = {}) {
  if (!dir)
    throw new Error('createSettingsStore: dir が必要です');

  const filePath = path.join(dir, fileName);
  let current = structuredClone(DEFAULTS);
  // 設定ファイルはあるのに読めなかったか。読めるまでは書かない（既定値で上書きして、履歴と設定を失わないため。docs/07 決定113 ⑦）。
  let unread = false;
  // 読めない間の変更（今の設定 → 変える値）。読めたら、読んだ設定に順に当て直す。値で持つと、既定値から作った履歴や画面の設定の全体で
  // 元の値を上書きしてしまう（docs/07 決定114 ⑭）。
  let changes = [];

  // 読めなかった設定を、もう一度読む。使う前と書く前に呼ぶ。
  function recover() {
    if (!unread)
      return;
    const waiting = changes;
    const shown = current;
    load();
    if (unread) {
      changes = waiting;
      current = shown;
      return;
    }
    waiting.forEach(apply);
  }

  function load() {
    const failedBefore = unread;
    unread = false;
    changes = [];
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      // 無いのは初回起動で、エラーではない。ほかのアプリが使っているなどで読めないときは、あとで読み直す。
      unread = error?.code !== 'ENOENT';
      if (unread && !failedBefore)
        onError({ level: 'warn', message: '設定ファイルを読めないため、いったん既定値で動かします', stack: error?.stack, context: { filePath, code: error?.code ?? null } });
      current = structuredClone(DEFAULTS);
      return current;
    }

    try {
      // メモ帳などで手編集すると BOM が付くことがある。JSON.parse は BOM で落ちる。
      current = mergeDefaults(JSON.parse(text.replace(/^﻿/, '')));
    } catch {
      onError({
        level: 'warn',
        message: '設定ファイルが壊れているため既定値で起動しました',
        context: { filePath },
      });
      current = structuredClone(DEFAULTS);
    }
    return current;
  }

  function get() {
    recover();
    return current;
  }

  function apply(change) {
    current = mergeDefaults({ ...current, ...change(current) });
  }

  // patch は変える値か、今の設定から変える値を返す関数。今の値を元に作るときは関数で渡す。
  function set(patch) {
    recover();
    const change = typeof patch === 'function' ? patch : () => patch;
    if (unread)
      changes.push(change);
    apply(change);
    return current;
  }

  function save() {
    recover();
    if (unread)
      return false;
    try {
      writeFileAtomic(filePath, `${JSON.stringify(current, null, 2)}\n`);
      return true;
    } catch (err) {
      onError({ level: 'error', message: '設定の保存に失敗しました', stack: err.stack, context: { filePath } });
      return false;
    }
  }

  return { filePath, load, get, set, save };
}

module.exports = {
  DEFAULTS,
  UI_MODES,
  PAGE_LAYOUTS,
  EDIT_SIDES,
  VIEW_POINTERS,
  ANNOT_FONT_SIZES,
  ANNOT_LINE_WIDTH_MIN,
  ANNOT_LINE_WIDTH_MAX,
  ANNOT_OPACITY_MIN,
  ANNOT_LINE_STYLES,
  ANNOT_SHAPE_KINDS,
  ANNOT_AUTHOR_MAX,
  SIDE_PANEL_MIN,
  SIDE_PANEL_MAX,
  isValidMode,
  isValidPageLayout,
  pickUi,
  mergeUi,
  fillAuthor,
  mergeDefaults,
  clampSidePanelWidth,
  clampWindowBounds,
  writeFileAtomic,
  createSettingsStore,
};
