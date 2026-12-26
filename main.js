'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeImage, protocol, screen, session, shell, utilityProcess } = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  APP_SCHEME,
  APP_INDEX_URL,
  PRIVILEGED_SCHEME,
  CSP_STRING,
  MIN_WINDOW,
  buildWebPreferences,
  isAllowedRequest,
  isAllowedNavigation,
  resolveAppPath,
  contentTypeFor,
} = require('./security-policy.js');
const { createSettingsStore, clampWindowBounds, pickUi, mergeUi, fillAuthor } = require('./settings.js');
const { createErrorLog } = require('./errorlog.js');
const { createErrorCapture, watchWebContents, watchChildren } = require('./error-capture.js');
const { openLogFolder } = require('./log-folder.js');
const { createPreferencesHost } = require('./preferences.js');
const { handleRendererGone, runCrashCheck } = require('./renderer-gone.js');
const { createFileIo } = require('./file-io.js');
const { createImageIo } = require('./image-io.js');
const { createImageOpener } = require('./image-open.js');
const { createClipboardImageReader, clipboardFor } = require('./clipboard-image.js');
const imageThumbnail = require('./image-thumbnail.js');
const { addRecent, removeRecent, normalizeList } = require('./recent-documents.js');
const { createTaskRunner } = require('./task-runner.js');
const { createCloseGuard } = require('./close-guard.js');
const { parseLaunchArgs } = require('./launch-args.js');
const { createLaunchBatcher } = require('./launch-batch.js');
const { openDefaultAppsSettings } = require('./default-apps-link.js');
const { createPrinterConfig } = require('./printer-config.js');
const { createPrinterConfigStore } = require('./printer-config-store.js');
const { buildPrintSettings } = require('./print-job-options.js');
const { createStartupScripts } = require('./startup-scripts.js');
const { smokeWindowMode } = require('./smoke-window.js');
const smokeRewrite = require('./smoke-rewrite.js');
const smokeSplit = require('./smoke-split.js');
const smokeLaunch = require('./smoke-launch.js');
const smokeAnnotate = require('./smoke-annotate.js');
const smokeKeys = require('./smoke-keys.js');
const smokeDrop = require('./smoke-drop.js');
const smokePrint = require('./smoke-print.js');
const smokeScroll = require('./smoke-scroll.js');
// テキストの書き込みに使えるフォント（版 1.5.0 の③）。初めて聞かれた時に 1 回だけ Windows のフォントを調べる。
const fontCatalog = require('./font-catalog.js').createFontCatalog();

// OS のユーザー名。取れない環境（userInfo が投げる）では空にし、作成者は空のまま渡す。
function osUserName() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

// 起動の時刻の目印（非機能要件の実測。`docs/01_製品要件定義.md` 第4章）。
// ここはトップレベルなので `loaded` には main.js が読まれた時刻がそのまま入る。
// 起点はプロセスが作られた時刻（`process.getCreationTime()`）で、
// SIGK_SMOKE_PERF のときだけ報告に載る。ふだんは Date.now() が3回増えるだけ。
const startupMarks = { loaded: Date.now(), ready: null, shown: null };

// app.whenReady() の中では手遅れになる。トップレベルで登録すること。
// 遅れると app:// が不透明オリジンになり、CSP の 'self' が何も指さなくなる。
protocol.registerSchemesAsPrivileged([PRIVILEGED_SCHEME]);
app.setAppUserModelId('com.kuwagata.sigkpdf');

const ROOT_DIR = __dirname;
// アプリのアイコン（spec-5-2 確定事項B6）。窓の左上・開発ツリーのタスクバー・バージョン情報に使う（配布物でも、exe と同じ ICO なので見た目は同じ）。
const APP_ICON_PATH = path.join(ROOT_DIR, 'assets', 'icon.ico');
// 注釈の辞書の読み戻しの時間の上限（spec-4b-1a 確定事項21）と、タスクの名前に付ける連番。
const ANNOTATION_DETAILS_TIMEOUT_MS = 10000;
let annotationDetailsSerial = 0;
// 紙全体の大きさを読む口（spec-4b-6a 確定事項9）。ファイルを丸ごと読むので、注釈の口より長く待つ。
const PAGE_BOXES_TIMEOUT_MS = 20000;
let pageBoxesSerial = 0;

// 画面のスクリプトを 1 本に連結して返す（docs/07 決定111）。
const startupScripts = createStartupScripts({
  rootDir: ROOT_DIR,
  onError: (err) => logError({ message: '画面のスクリプトを連結できませんでした', stack: err.stack, context: { where: 'startup-scripts' } }),
});

let errorLog = null;
// 記録の受け口（spec-6-1 タスク B）。errorLog ができる前（app ready の前）の分はためておく。
const errorCapture = createErrorCapture({ version: app.getVersion() });
let settings = null;
// 設定の窓の値（spec-6-1 タスク E）。settings.json の preferences の欄をこの口で読み書きする。
let preferences = null;
let fileIo = null;
let imageIo = null;
// 空のタブに貼り付けるクリップボードの画像（spec-7-8 確定事項NT6〜NT8）。
let clipboardImage = null;
let taskRunner = null;
let mainWindow = null;

// 未保存の編集があるタブの数（spec-1-5 確定事項56）。レンダラーが編集の
// たびに知らせてくる。メインがこれを持っておくと、未保存が無いときの終了は
// 従来どおり素通りでき、確認の往復が要るのは実際に未保存があるときだけになる。
let dirtyTabCount = 0;
// 起動要求（docs/03 第3章・spec-1-6 確定事項77）。**レンダラーが購読を始めるまで
// メイン側で保持する。**理由は「読み込みが終わる前だから」ではなく「まだ購読して
// いないから」である。`did-finish-load` を合図に送った分まで消えた（実測で7通中5通）。
let launchReady = false;
const pendingLaunch = [];
// 同じ操作の束の印は、メインに届いた時刻で付ける（spec-5-1 確定事項3）。溜めている間も
// 届いた時刻で決まるので、画面の準備を待つ間に束が割れることはない。
const launchBatcher = createLaunchBatcher();
// 確認が済んで閉じてよい状態。二度目の close で実際に閉じる。
let allowClose = false;
// フルスクリーンモード（版 1.5.0 の①）に入る前に、ウインドウを最大化していたか。フルスクリーンのまま閉じた時に、最大化の状態を覚えるため。
let maximizedBeforeFullScreen = null;
// アプリを終えている途中（before-quit のあと）。画面の処理が止まっても確認の窓を出さない。
let quitting = false;
// 画面の中で書き出しが走っているか（PDF→画像。ワーカーを使わないので、画面が知らせてくる）。
let rendererBusy = false;
// 画像の書き出し（ワーカーを使わず、この処理で直接書く）のうち、まだ終わっていないもの。終了する前に待つ（docs/07 決定114 ⑪）。
const imageWrites = new Set();
let closeGuard = null;
// 終える前の後始末（走っているワーカーを止め、書きかけの一時ファイルを消す）が済んだか。
let workersStopped = false;
// 画面の処理が止まったときにしたこと（renderer-gone.js。起動確認 SIGK_SMOKE_CRASH が読む）。
let rendererGoneOutcome = null;

function logError(entry) {
  errorCapture.record(entry);
}

// 画面の処理が止まったとき（spec-6-1 タスク B の B2）。保存していない変更の数は止まった画面のものなので 0 に戻す
// （開き直した画面で閉じるときに、もう無い変更を聞かないため）。起動の要求の受け取りの印も戻し、開き直した画面が
// shell:ready を送るまで、エクスプローラーから開いたファイルをためておく（確定事項77。点検の直し）。
// 走っているワーカー（止まった画面が頼んだ保存など）は、アプリを終えるときと同じく止める（元のファイルは変わらない。開き直した画面の
// 保存と番号がぶつかったり、同じファイルへ同時に書いたりしないため。ブランチ全体の点検の直し M-3）。
function onRendererGone(win) {
  dirtyTabCount = 0;
  rendererBusy = false;
  launchReady = false;
  taskRunner?.cancelAll();
  rendererGoneOutcome = null;
  handleRendererGone({ win, dialog, app, logError, smoke: process.env.SIGK_SMOKE === '1', quitting })
    .then((outcome) => { rendererGoneOutcome = outcome; });
}

// app:// の応答を組み立てる。
// net.fetch(file://…) は使わない。セッションを経由するため、自分で仕掛けた
// file: の遮断に自分で引っかかり、原因表示のない白画面になる。
function createAppProtocolHandler(rootDir) {
  return async function handleAppRequest(request) {
    const filePath = resolveAppPath(rootDir, request.url);
    if (filePath === null)
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

    try {
      const body = startupScripts.answer(new URL(request.url).pathname) ?? await fs.promises.readFile(filePath);
      const headers = { 'content-type': contentTypeFor(filePath) };
      // CSP は <meta> と両方に置く。片方の書き漏れで穴が空くのを防ぐ。
      if (path.extname(filePath).toLowerCase() === '.html')
        headers['content-security-policy'] = CSP_STRING;
      return new Response(body, { status: 200, headers });
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR')
        return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      logError({ message: 'app:// の応答に失敗しました', stack: err.stack, context: { url: request.url } });
      return new Response('Internal Error', { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  };
}

// 外部との通信を断つ。onBeforeRequest のリスナーは1セッションに1つで後勝ちのため、
// 1セッションにつき1度だけ呼ぶ。
function applySecurity(targetSession) {
  targetSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRequest(details.url) });
  });
}

function hardenWebContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const blockNavigation = (event, url) => {
    if (isAllowedNavigation(url))
      return;
    event.preventDefault();
    logError({ level: 'warn', message: 'アプリ外への遷移を止めました', context: { url } });
  };
  contents.on('will-navigate', blockNavigation);
  contents.on('will-frame-navigate', (event) => blockNavigation(event, event.url));
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

// hidden は窓を出さない起動確認（SIGK_SMOKE_HIDDEN。spec-4-5 確定事項46）。offscreen 描画にする。
// 出していない普通の窓は Chromium が描画を 1 秒に 1 回まで間引き（実測 1 fps。backgroundThrottling や
// 起動スイッチでは変わらなかった）、ページの描画を固定の時間で待つ起動確認の操作が間に合わないため
// （offscreen なら 60 fps で描け、capturePage も撮れる）。ready-to-show でも出さず（maximize も窓を
// 出すので呼ばない）、閉じるときに窓の位置を常用の settings.json へ書かない。
// SIGK_SMOKE_DPR（1 より大きく 3 以下）を付けると、offscreen 描画の拡大率（deviceScaleFactor）にする。
// 拡大率 125%・150% の画面で、印刷画面のプレビューが滲まないことを確認するため（docs/07 決定97 ②）。
function smokeOffscreen() {
  const ratio = Number(process.env.SIGK_SMOKE_DPR);
  return Number.isFinite(ratio) && ratio > 1 && ratio <= 3 ? { deviceScaleFactor: ratio } : true;
}

function createMainWindow({ hidden = false } = {}) {
  const saved = settings.get();
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  const bounds = clampWindowBounds(saved.window, workAreas);

  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x ?? undefined,
    y: bounds.y ?? undefined,
    minWidth: MIN_WINDOW.width,
    minHeight: MIN_WINDOW.height,
    frame: true,
    backgroundColor: '#eef1f5',
    show: false,
    title: 'SigK PDF',
    icon: APP_ICON_PATH,
    webPreferences: {
      ...buildWebPreferences({ preloadPath: path.join(ROOT_DIR, 'preload.js') }),
      ...(hidden ? { offscreen: smokeOffscreen() } : {}),
    },
  });
  if (hidden)
    win.webContents.setFrameRate(60);
  // 画面の処理が止まった・応答しない・preload の失敗を記録する（spec-6-1 タスク B）。
  watchWebContents(win.webContents, logError, () => onRendererGone(win));

  win.once('ready-to-show', () => {
    if (hidden)
      return;
    if (saved.window.maximized)
      win.maximize();
    win.show();
    // 要件が言う「ウィンドウ表示まで」の到達点はここである。
    startupMarks.shown = Date.now();
  });

  // Windows のログオフ・シャットダウンでは before-quit が来ない（Electron の仕様）。画面の処理が先に落とされても確認の窓を出さない（点検の直し）。
  win.on('session-end', () => {
    quitting = true;
  });

  // フルスクリーン（版 1.5.0 の①）が、Windows の操作などで変わったことを画面へ伝える（renderer/fullscreen-mode.js が表示を合わせる）。
  win.on('enter-full-screen', () => win.webContents.send('window:fullScreenChanged', true));
  win.on('leave-full-screen', () => win.webContents.send('window:fullScreenChanged', false));

  // 画面が応答しない間は、閉じる前の確認を画面に頼めない（docs/07 決定113 ⑥）。
  let frozen = false;
  // 書き出しを打ち切ってよいと答えたか。
  let stopConfirmed = false;
  win.webContents.on('unresponsive', () => { frozen = true; });
  win.webContents.on('responsive', () => { frozen = false; });

  function saveBounds() {
    if (hidden)
      return;
    const normal = win.getNormalBounds();
    settings.set({
      window: { width: normal.width, height: normal.height, x: normal.x, y: normal.y, maximized: win.isFullScreen() ? maximizedBeforeFullScreen === true : win.isMaximized() },
    });
    settings.save();
  }

  // ファイルを書き出している途中か。起動確認では、押す人がいないので聞かない。
  const isWriting = () => process.env.SIGK_SMOKE !== '1' && (rendererBusy || taskRunner?.isWriting() === true);

  win.on('close', (event) => {
    // 未保存があれば、閉じる前にレンダラーへ確認を頼む（確定事項56）。
    // 確認のダイアログはアプリ内の <dialog> なので、レンダラーでしか出せない。
    //
    // レンダラーが死んでいるときは聞けない。そのまま閉じる（聞けないせいで
    // 二度と閉じられなくなるほうが困る）。
    const canAsk = !win.webContents.isDestroyed() && !win.webContents.isCrashed();
    if (!allowClose && dirtyTabCount > 0 && canAsk && frozen) {
      event.preventDefault();
      quitting = false;
      closeGuard.askFrozen(win).then((leave) => {
        // 待っている間に応答が戻っていたら、ふつうの確認からやり直す。
        if (!leave || win.isDestroyed())
          return;
        if (!frozen) {
          win.close();
          return;
        }
        saveBounds();
        win.destroy();
      });
      return;
    }
    if (!allowClose && dirtyTabCount > 0 && canAsk) {
      event.preventDefault();
      // 確認で取りやめられたらアプリは終わらないので、「終えている途中」の印を戻す（了承されれば app.quit でまた立つ。点検の直し）。
      quitting = false;
      win.webContents.send('app:closeRequest');
      return;
    }

    // 書き出している途中なら、打ち切ってよいかを聞く（spec-1-6 確定事項9。docs/07 決定113 ⑤）。
    if (!stopConfirmed && isWriting()) {
      event.preventDefault();
      quitting = false;
      // 続けることにしたら、次に閉じるときは、未保存の確認からやり直す。
      allowClose = false;
      closeGuard.askRunning(win).then((leave) => {
        if (!leave || win.isDestroyed())
          return;
        stopConfirmed = true;
        allowClose = true;
        win.close();
      });
      return;
    }

    saveBounds();
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL(APP_INDEX_URL);
  return win;
}

function showAboutDialog() {
  dialog.showMessageBox(mainWindow ?? undefined, {
    type: 'info',
    title: 'SigK PDF について',
    icon: nativeImage.createFromPath(APP_ICON_PATH),
    message: `SigK PDF ${app.getVersion()}`,
    detail: [
      `Electron ${process.versions.electron}`,
      `Chromium ${process.versions.chrome}`,
      `Node.js ${process.versions.node}`,
    ].join('\n'),
    buttons: ['閉じる'],
  });
}

// 開く経路はレンダラーに1本だけ持たせる。メニューはその引き金を引くだけにして、
// ツールバーからの経路と分岐させない（spec-1-1 確定事項10・spec-1-2 確定事項18）。
// パスを渡さなければレンダラーがダイアログを出す。
// 実在するファイルか。引数の絞り込みの3つ目の条件（確定事項75）。
function isExistingFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch (error) {
    return false;
  }
}

function sendLaunch(request) {
  if (!launchReady) {
    pendingLaunch.push(request);
    return;
  }
  mainWindow?.webContents.send('shell:launch', request);
}

// 起動引数を1件の要求にし、同じ操作の束の印を付けて流す（spec-5-1 確定事項1・3〜5）。
//
// 右クリックで N 個選ぶと、シェルは N 本のプロセスを起こし、要求は 1 件ずつ届く。
// **静まるのを待ってまとめることはしない。**届くたびにすぐ渡し、束の印（`batch`）を
// 見て画面が一覧へまとめる（`renderer/launch.js`）。パスの無い要求は渡さない。
function queueLaunch(argv) {
  const request = parseLaunchArgs(argv, { isFile: isExistingFile });
  if (request === null || request.paths.length === 0)
    return;
  sendLaunch(launchBatcher.assign(request));
}

function requestOpen(filePath = null) {
  mainWindow?.webContents.send('pdf:openRequest', filePath);
}

function requestDocInfo() {
  mainWindow?.webContents.send('pdf:docInfoRequest');
}

// メニュー「ファイル」→「設定…」（spec-6-1 タスク E の確定事項E-1）。開くかどうかは画面が決める（ほかの窓が開いていれば開かない）。
function requestSettings() {
  mainWindow?.webContents.send('preferences:openRequest');
}

// メニュー「ヘルプ」→「使い方」（spec-4b-7b 確定事項A4）。開くかどうかは画面が決める（窓が開いていれば開かない）。
function requestHelp() {
  mainWindow?.webContents.send('pdf:helpRequest');
}

// メニュー「ヘルプ」→「既定のアプリの設定…」（spec-5-2 確定事項C2）。Windows の設定の、SigK PDF のページを開く。
// 押しただけでは既定にならない（アプリは自分で既定のアプリになれない。docs/03 1-3）。開けなかったらログに残す。
function requestDefaultAppsSettings() {
  openDefaultAppsSettings({ shell, appName: app.getName(), logError });
}

// メニュー「ヘルプ」→「エラーの記録のフォルダを開く」（spec-6-1 タスク B。決定81 ⑧）。
function requestLogFolder() {
  openLogFolder({ dir: path.dirname(errorLog.filePath), shell, logError });
}

// メニュー「ヘルプ」の並び（spec-5-2 確定事項C1）と、アプリのアイコンを読めるか。起動確認の報告に載せる（確定事項E1）。
// 配布物では app.asar の中のアイコンを読む。並びが違う・読めないときは problems に積む。
const HELP_MENU_ORDER = ['使い方', '既定のアプリの設定…', 'エラーログフォルダを開く', '-', 'バージョン情報'];
function readAppShellState(problems) {
  const helpMenu = Menu.getApplicationMenu()?.items.find((item) => item.label === 'ヘルプ');
  const labels = helpMenu?.submenu?.items.map((item) => (item.type === 'separator' ? '-' : item.label)) ?? null;
  const appIcon = nativeImage.createFromPath(APP_ICON_PATH);
  if (JSON.stringify(labels) !== JSON.stringify(HELP_MENU_ORDER))
    problems.push(`appShell: メニュー「ヘルプ」の並び順が違います（${JSON.stringify(labels)}）`);
  if (appIcon.isEmpty())
    problems.push(`appShell: アイコンを読み込めません（${APP_ICON_PATH}）`);
  return { helpMenu: labels, icon: { empty: appIcon.isEmpty(), ...appIcon.getSize() } };
}

// 保存も開くのと同じで、経路はレンダラーに1本だけ持たせる（確定事項23）。
// mode は 'save'（上書き）か 'saveAs'（名前を付けて保存）。
function requestSave(mode) {
  mainWindow?.webContents.send('pdf:saveRequest', mode);
}

// 最近使ったファイルのサブメニュー（spec-1-2 確定事項9）。
// 履歴が空のときは、押せない1項目を出す。項目ごと消すと、メニューの並びが
// 履歴の有無で動いてしまい、狙って押せなくなる。
function buildRecentSubmenu() {
  const recent = normalizeList(settings.get().recent);
  if (recent.length === 0)
    return [{ label: '（履歴なし）', enabled: false }];

  return recent.map((entry) => ({
    // & はメニューでアクセスキーの指定として食われる。ファイル名に含まれ得るので潰す。
    label: entry.name.replace(/&/g, '&&'),
    toolTip: entry.path,
    click: () => requestOpen(entry.path),
  }));
}

// 実際に動く項目だけを並べる。動かない項目をメニューに出さない。
function buildAppMenu() {
  const template = [
    {
      label: 'ファイル',
      submenu: [
        { label: '開く…', accelerator: 'CmdOrCtrl+O', click: () => requestOpen(null) },
        { label: '最近使ったファイル', submenu: buildRecentSubmenu() },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => requestSave('save') },
        { label: '名前を付けて保存…', accelerator: 'CmdOrCtrl+Shift+S', click: () => requestSave('saveAs') },
        { type: 'separator' },
        { label: '文書情報…', accelerator: 'CmdOrCtrl+I', click: requestDocInfo },
        { label: '設定…', accelerator: 'CmdOrCtrl+,', click: requestSettings },
        { type: 'separator' },
        { label: '終了', role: 'quit' },
      ],
    },
    {
      label: 'ヘルプ',
      submenu: [
        // F1 は画面の側（viewer-keys.js）で受ける 1 本にする（spec-4b-7b 確定事項A2）。ここはキーを表示するだけで登録しない。
        { label: '使い方', accelerator: 'F1', registerAccelerator: false, click: requestHelp },
        { label: '既定のアプリの設定…', click: requestDefaultAppsSettings },
        { label: 'エラーログフォルダを開く', click: requestLogFolder },
        { type: 'separator' },
        { label: 'バージョン情報', click: showAboutDialog },
      ],
    },
  ];

  if (!app.isPackaged) {
    template.splice(1, 0, {
      label: '開発',
      submenu: [
        { label: '再読み込み', role: 'reload' },
        { label: '開発者ツール', role: 'toggleDevTools' },
      ],
    });
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    ok: true,
    name: 'SigK PDF',
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
  }));

  ipcMain.handle('log:error', (_event, entry) => ({ ok: errorCapture.fromRenderer(startupScripts.restoreEntry(entry)) }));

  // レンダラーが購読を始めた合図（確定事項77）。溜めていた要求をここで流す。
  ipcMain.on('shell:ready', () => {
    launchReady = true;
    while (pendingLaunch.length > 0)
      mainWindow?.webContents.send('shell:launch', pendingLaunch.shift());
  });

  // 未保存の数（spec-1-5 確定事項56）。返事は要らないので send で受ける。
  ipcMain.on('app:dirty', (_event, count) => {
    dirtyTabCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  });

  ipcMain.on('app:busy', (_event, busy) => {
    rendererBusy = busy === true;
  });

  // フルスクリーンモード（版 1.5.0 の①。renderer/fullscreen-mode.js）。ウインドウを画面全体に広げる・戻す。{ ok, fullScreen }。
  // ウインドウを表示しない起動確認（offscreen）では、ウインドウを表示させないために広げず、値だけを返す。
  // テキストの書き込みに使えるフォント（版 1.5.0 の③。font-catalog.js）。[{ id, bold }]（bold は太字の書体があるか）。
  ipcMain.handle('fonts:list', () => fontCatalog.list());

  ipcMain.handle('window:setFullScreen', (event, on) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win === null)
      return { ok: false };
    const next = on === true;
    if (win.webContents.isOffscreen())
      return { ok: true, fullScreen: next, skipped: true };
    if (next && !win.isFullScreen())
      maximizedBeforeFullScreen = win.isMaximized();
    win.setFullScreen(next);
    return { ok: true, fullScreen: next };
  });

  // 確認の答え。閉じてよければ、もう一度 close を通して実際に閉じる。
  ipcMain.handle('app:closeConfirm', (_event, ok) => {
    if (ok !== true)
      return { ok: false };
    allowClose = true;
    mainWindow?.close();
    return { ok: true };
  });

  ipcMain.handle('pdf:open', () => fileIo.open(mainWindow));
  ipcMain.handle('pdf:read', (_event, filePath) => fileIo.read(filePath));
  // 大きさと更新日時だけ（spec-2-2b 確定事項D7。分割の画面の書き換わりの照らし）。
  ipcMain.handle('pdf:stat', (_event, filePath) => fileIo.stat(filePath));
  ipcMain.handle('pdf:pickSavePath', (_event, options = {}) => fileIo.pickSavePath(mainWindow, options));
  ipcMain.handle('pdf:pickInsertSource', (_event, options = {}) => fileIo.pickInsertSource(mainWindow, options));
  // 結合の入力の複数選択と、出力先の同名判定（spec-2-1 確定事項9・28）。
  ipcMain.handle('pdf:pickMergeSources', (_event, options = {}) => fileIo.pickMergeSources(mainWindow, options));
  ipcMain.handle('pdf:pickOpenSources', (_event, options = {}) => fileIo.pickOpenSources(mainWindow, options));
  ipcMain.handle('pdf:exists', (_event, filePath) => fileIo.exists(filePath));
  // 出力フォルダの選択（spec-2-2 確定事項14）。
  ipcMain.handle('pdf:pickFolder', (_event, options = {}) => fileIo.pickFolder(mainWindow, options));
  // 変換の入力の複数選択と、画像の形式・画素数の読み取り（spec-3-1 確定事項2・4）。
  ipcMain.handle('pdf:pickConvertSources', (_event, options = {}) => imageIo.pickSources(mainWindow, options));
  ipcMain.handle('pdf:inspectImage', (_event, filePath) => imageIo.inspect(filePath));
  // 透かしにする画像を 1 枚選ぶ・丸ごと読む（spec-4-5 確定事項35・36）。
  ipcMain.handle('pdf:pickWatermarkImage', (_event, options = {}) => imageIo.pickWatermark(mainWindow, options));
  ipcMain.handle('pdf:readWatermarkImage', (_event, filePath) => imageIo.readWatermark(filePath));
  // PDF→画像（spec-3-3 確定事項19）。レンダラーが描いた 1 ページぶんを書く。
  // 書けたら「最後に書き出したフォルダ」として覚える（spec-6-1 確定事項E-6）。
  // 画像のタブの上書き保存は、控え（.bak）と外部変更の照合を options で頼む（spec-7-1 確定事項B1）。
  ipcMain.handle('image:write', async (_event, target, bytes, options = {}) => {
    const job = imageIo.write(target, bytes, options);
    imageWrites.add(job);
    let result;
    try {
      result = await job;
    } finally {
      imageWrites.delete(job);
    }
    if (result?.ok === true)
      preferences.rememberWritten(target);
    return result;
  });
  // 空のタブで Ctrl+V を押したときの、クリップボードの画像（spec-7-8 確定事項NT6〜NT8）。画像を開く口と同じく、ワーカーで PDF に組み立てて返す。
  ipcMain.handle('clipboard:readImage', () => clipboardImage.read());
  // 「変換する画像」の帯のサムネイル（spec-2-5 確定事項H5）。画像の拡張子の絶対パスだけ受け、data URL で返す。
  ipcMain.handle('image:thumbnail', (_event, filePath, size) => imageThumbnail.createThumbnail(filePath, { nativeImageLike: nativeImage, size: imageThumbnail.thumbSize(size) }));
  // 分割の出力をエクスプローラーで見せる（spec-2-2 確定事項30）。レンダラーから
  // 任意のパスでエクスプローラーを開かせないよう、実在するファイルに限る。
  ipcMain.handle('shell:showInFolder', (_event, filePath) => {
    if (typeof filePath !== 'string' || !isExistingFile(filePath))
      return { ok: false };
    shell.showItemInFolder(filePath);
    return { ok: true };
  });

  // ワーカーへの委譲（spec-1-6 確定事項1〜10）。進捗は要求元の webContents へ
  // 返す。タスク1本につきプロセスを1つ立てて、終わったら落とすのは
  // task-runner.js の仕事である。
  ipcMain.handle('task:run', async (event, taskId, spec) => {
    const result = await taskRunner.run(taskId, spec, {
      onProgress: (progress) => {
        if (!event.sender.isDestroyed())
          event.sender.send('task:progress', progress);
      },
    });
    // 書き出しに成功したら、行き先のフォルダを「最後に書き出したフォルダ」として覚える（spec-6-1 確定事項E-6）。
    preferences.rememberOutput(spec, result);
    return result;
  });
  ipcMain.handle('task:cancel', (_event, taskId) => taskRunner.cancel(taskId));

  // 注釈の辞書の読み戻し（spec-4b-1a 確定事項20〜22）。保存や透かしと同じワーカーで読むが、通知バーも「実行中」の
  // 表示も出さず、進捗も返さない。形の確かめはワーカーが持ち、ここはパスが実在するファイルかだけを見る。
  // 10 秒で答えが無ければ打ち切る（開いたときに 1 回だけ呼ぶので、待たせすぎない）。
  ipcMain.handle('annotation:readDetails', async (_event, spec) => {
    if (typeof spec?.source !== 'string' || !isExistingFile(spec.source))
      return { ok: false, reason: 'invalid' };
    annotationDetailsSerial += 1;
    const result = await taskRunner.run(`annotation-details-${annotationDetailsSerial}`, {
      kind: 'annotation-details', source: spec.source, expect: spec.expect, refs: spec.refs,
    }, { timeoutMs: ANNOTATION_DETAILS_TIMEOUT_MS });
    if (result?.timedOut === true)
      return { ok: false, reason: 'timeout' };
    if (result?.ok === true)
      return { ok: true, details: result.details ?? {} };
    return { ok: false, reason: typeof result?.reason === 'string' ? result.reason : 'unreadable' };
  });

  // 紙全体の大きさ（MediaBox）の読み取り（spec-4b-6a 確定事項9・10）。トリミングの道具を初めて持ったときに 1 回だけ呼ぶ。
  // 注釈の口と同じく、通知バーも「実行中」の表示も出さず、進捗も返さない。
  ipcMain.handle('pdf:readBoxes', async (_event, spec) => {
    if (typeof spec?.source !== 'string' || !isExistingFile(spec.source))
      return { ok: false, reason: 'invalid' };
    pageBoxesSerial += 1;
    const result = await taskRunner.run(`page-boxes-${pageBoxesSerial}`, {
      kind: 'page-boxes', source: spec.source, expect: spec.expect,
    }, { timeoutMs: PAGE_BOXES_TIMEOUT_MS });
    if (result?.timedOut === true)
      return { ok: false, reason: 'timeout' };
    if (result?.ok === true && Array.isArray(result.boxes))
      return { ok: true, boxes: result.boxes };
    return { ok: false, reason: typeof result?.reason === 'string' ? result.reason : 'unreadable' };
  });

  // 画面の見た目（モード・サイドパネルの開閉と幅）を覚える。
  // sandbox: true のため、fs に触るのはメインだけである（spec-1-3 確定事項32）。
  // ノートの作成者が空なら OS のユーザー名で埋めて渡す（spec-4-4 確定事項39）。
  const uiForRenderer = () => fillAuthor(pickUi(settings.get()), osUserName());
  ipcMain.handle('settings:getUi', () => ({ ok: true, ui: uiForRenderer() }));
  // 設定の窓の値（spec-6-1 タスク E の確定事項E-4）。set は差分を受け、確かめた全体と今あるフォルダを返す。
  ipcMain.handle('preferences:get', async () => ({ ok: true, ...(await preferences.snapshot()) }));
  ipcMain.handle('preferences:set', async (_event, patch) => ({ ok: true, ...(await preferences.set(patch)) }));
  ipcMain.handle('preferences:openDefaultApps', () => requestDefaultAppsSettings());
  ipcMain.handle('settings:setUi', (_event, patch) => {
    settings.set((now) => mergeUi(pickUi(now), patch));
    settings.save();
    return { ok: true, ui: uiForRenderer() };
  });

  // 印刷画面のプリンターの一覧・既定のプリンター・プリンターごとの用紙などの初期値・印刷設定の画面
  // （spec-7-7 確定事項C3・質問 PR1 案A）。プリンター名は、一覧にあるものだけを外部のコマンドへ渡す。
  // 取得できた設定は printer-configs.json に残し、次に起動した後の最初の印刷画面で、取得を待たずにプレビューを描く（決定105 の追加）。
  const printerStore = createPrinterConfigStore({
    dir: app.getPath('userData'),
    onError: (err) => logError({ message: 'プリンターの設定を保存・読み込みできませんでした', stack: err?.stack, context: { where: 'printer-config-store' } }),
  });
  const printers = createPrinterConfig({ execFile, spawn, logError, store: printerStore });
  const knownPrinter = async (contents, name) => {
    if (typeof name !== 'string' || name === '')
      return false;
    const list = await contents.getPrintersAsync().catch(() => []);
    return list.some((printer) => printer.name === name);
  };
  ipcMain.handle('print:listPrinters', async (event) => {
    const listing = event.sender.getPrintersAsync().catch((err) => {
      logError({ message: 'プリンターの一覧を取得できませんでした', stack: err?.stack, context: { where: 'print:listPrinters' } });
      return [];
    });
    // reg.exe で読んだ既定のプリンターの名前は、一覧にある時だけ使う（文字コードの読み違いを使わないため。default-printer.js）。
    const isListed = async (name) => (await listing).some((printer) => printer.name === name);
    const [list, defaultName] = await Promise.all([
      listing,
      // 既定のプリンターが分かったら、その設定の取得をすぐに始める（決定105）。印刷画面は既定のプリンターの設定を続けて求めるので、
      // 一覧の取得と、レンダラーからの問い合わせを待つ間に PowerShell を進めておく（取得中の結果は printer-config.js が使い回す）。
      printers.defaultPrinter(isListed).then((name) => {
        if (name !== null)
          printers.config(name);
        return name;
      }),
    ]);
    // known: 前に取得してファイルに残した設定。レンダラーは、取得し直す前にこの設定でプレビューを描く（決定105 の追加）。
    return {
      ok: true, printers: list.map(({ name, displayName }) => ({ name, displayName: displayName || name })), defaultName,
      known: printers.remembered(list.map((printer) => printer.name)),
    };
  });
  ipcMain.handle('print:printerConfig', async (event, name) => {
    if (!(await knownPrinter(event.sender, name)))
      return { ok: false, reason: 'unknown' };
    return printers.config(name);
  });
  ipcMain.handle('print:openPreferences', async (event, name) => {
    if (!(await knownPrinter(event.sender, name)))
      return { ok: false, reason: 'unknown' };
    const opened = await printers.openPreferences(name);
    if (opened.ok !== true)
      return opened;
    return { ok: true, config: await printers.config(name) };
  });

  // 印刷（spec-1-4 確定事項28〜30・spec-7-7）。レンダラーが印刷用のコンテナへ用紙 1 枚ぶんずつの画像を
  // 並べ終えてから呼ぶ。印刷画面の［印刷］は silent: true で、選んだプリンターへ直接送る（質問 PR1 案A）。
  // 取り消しは失敗ではないので、理由を見て分けて返す。
  ipcMain.handle('print:run', (event, options = {}) => new Promise((resolve) => {
    const contents = event.sender;
    const settingsForPrint = buildPrintSettings(options);
    try {
      contents.print(settingsForPrint, (success, reason) => {
        const canceled = success !== true && /cancel/i.test(String(reason ?? ''));
        resolve({ ok: success === true, canceled, reason: success === true ? null : String(reason ?? '') });
      });
    } catch (err) {
      logError({ message: '印刷に失敗しました', stack: err.stack, context: { where: 'print:run' } });
      resolve({ ok: false, canceled: false, reason: err.message });
    }
  }));

  ipcMain.handle('recent:list', () => ({ ok: true, recent: normalizeList(settings.get().recent) }));
  ipcMain.handle('recent:add', (_event, entry) => updateRecent((recent) => addRecent(recent, entry)));
  ipcMain.handle('recent:remove', (_event, filePath) => updateRecent((recent) => removeRecent(recent, filePath)));
}

// 履歴が変われば、保存とメニューの作り直しを必ず同時に行う。片方だけ更新すると
// メニューだけ古いまま残る。呼び出し側が忘れないよう、この1本にまとめる。
function updateRecent(change) {
  settings.set((now) => ({ recent: change(now.recent) }));
  settings.save();
  buildAppMenu();
  return { ok: true, recent: normalizeList(settings.get().recent) };
}

// SIGK_SMOKE=1 で起動すると、画面が読み込めたかを標準出力へ書いて終了する。
// 人が窓を見なくても「app:// から読み込まれ、コンソールにエラーが無い」ことを
// 確かめられるようにするためで、CI からも同じ判定ができる。
// SIGK_SMOKE_DISPLAY=<番号|secondary> を付けると、起動確認のウィンドウを
// そのディスプレイの中央へ寄せる。確認のたびに作業中の画面へ窓が出てくるのを
// 避けるためである。
//
// 移した位置は settings.json にそのまま残り、次からは通常の起動もその
// ディスプレイに出る（ユーザー判断 2026-09-01）。戻したいときは窓を動かして
// 閉じれば、その位置が覚え直される。
function displayWorkArea(spec) {
  const displays = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  if (spec === 'secondary')
    return (displays.find((display) => display.id !== primaryId) ?? displays[0]).workArea;
  return (displays[Number(spec)] ?? displays[0]).workArea;
}

function moveToDisplay(win, spec) {
  const area = displayWorkArea(spec);
  const size = win.getBounds();
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  win.setBounds({
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height,
  });
}

// アプリ全体の実メモリ。`getAppMetrics()` はレンダラー・GPU・ユーティリティ
// （ワーカー）まで含めて返すので、これを足したものが要件の 1.5GB と比べる値に
// なる。`workingSetSize` の単位は KB である。
//
// pdf.js（レンダラー）と pdf-lib（ワーカー）の合算が取れていなかった宿題
// （spec-1-5 と spec-1-6）も、これで一度に埋まる。
function memorySnapshot() {
  const metrics = app.getAppMetrics();
  const kb = (entry) => entry.memory?.workingSetSize ?? 0;
  const mb = (value) => Math.round(value / 1024 * 10) / 10;
  return {
    totalMb: mb(metrics.reduce((sum, entry) => sum + kb(entry), 0)),
    byType: metrics.map((entry) => ({ type: entry.type, mb: mb(kb(entry)) })),
  };
}

function installSmokeCheck(win, mode) {
  const problems = [];
  if (mode.warning !== null)
    problems.push(mode.warning);

  // 実メモリの山を捉える。開く・編集する・保存するのどこで一番使うかは
  // 事前に分からないので、始めから終わりまで一定の間隔で見ておく。
  const perfPath = process.env.SIGK_SMOKE_PERF;
  let peakMemoryMb = 0;
  // 節目の値も山に混ぜる。等間隔の見張りだけだと、間で立った山を取りこぼす
  // （実測で、開いた直後の 589MB を山が 536MB と報告した）。
  const snapshotMemory = () => {
    const snapshot = memorySnapshot();
    peakMemoryMb = Math.max(peakMemoryMb, snapshot.totalMb);
    return snapshot;
  };
  const memoryTimer = perfPath === undefined ? null : setInterval(snapshotMemory, 200);
  memoryTimer?.unref?.();

  if (mode.display !== null) {
    if (win.isMaximized())
      win.unmaximize();
    moveToDisplay(win, mode.display);
  }
  win.webContents.on('console-message', (event) => {
    if (event.level === 'error')
      problems.push(`console: ${event.message}`);
  });
  win.webContents.on('did-fail-load', (_e, code, description, url) => {
    problems.push(`did-fail-load: ${code} ${description} ${url}`);
  });
  // CSP の script-src に 'wasm-unsafe-eval' を足した効果を、その場で確かめる。
  // pdf.js が wasm を使うのは JBIG2・JPEG2000・ICC を含む PDF に限られるため、
  // 手元の検証用 PDF を開くだけでは通ったかどうかが分からない。
  const readShellState = `(async () => {
    const root = document.documentElement;
    let wasm = 'ok';
    try {
      await WebAssembly.compile(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    } catch (err) {
      wasm = err.message;
    }
    return {
      wasm,
      mode: root.getAttribute('data-mode'),
      panel: root.getAttribute('data-panel'),
      railItems: document.querySelectorAll('.rail-item').length,
      icons: document.querySelectorAll('svg').length,
      unfilledIcons: document.querySelectorAll('[data-icon]:empty').length,
      sideTitle: document.getElementById('side-title')?.textContent ?? null,
      version: document.getElementById('status-version')?.textContent ?? null,
      metrics: ['#tabbar', '#toolbar', '#rail', '#side', '#view', '#status'].reduce((acc, sel) => {
        const el = document.querySelector(sel);
        const rect = el.getBoundingClientRect();
        acc[sel] = { w: Math.round(rect.width), h: Math.round(rect.height), bg: getComputedStyle(el).backgroundColor };
        return acc;
      }, {}),
      activeRailColor: getComputedStyle(document.querySelector('.rail-item.active')).color,
      viewClient: { w: document.getElementById('view').clientWidth, h: document.getElementById('view').clientHeight },
    };
  })()`;

  // 窓を出さない起動確認（SIGK_SMOKE_HIDDEN）でも描画が回っているかを見る（spec-4-5 確定事項46）。
  // 隠れたページでは Chromium が requestAnimationFrame を止めたり間引いたりすることがあるので、
  // 1 秒の間に何回回ったかを返す。
  const windowStateScript = `(async () => {
    const frames = await new Promise((resolve) => {
      let count = 0;
      let running = true;
      const tick = () => {
        if (!running)
          return;
        count += 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      setTimeout(() => { running = false; resolve(count); }, 1000);
    });
    return { visibilityState: document.visibilityState, raf: frames > 0, framesPerSecond: frames };
  })()`;

  // SIGK_SMOKE_TABS=<path1>,<path2> を付けると、2つの PDF をタブで開き、
  // 切り替えで読み位置が戻るか、文書情報が埋まるかまで確かめる（spec-1-2）。
  // ドロップだけは自動化できない。代わりに、パスを取り出す橋（webUtils）が
  // 生きているかをここで見る。橋が死んでいれば ドラッグ＆ドロップ は必ず失敗する。
  const tabsScript = (paths) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tabs = window.SigK.tabs;
    const paths = ${JSON.stringify(paths)};

    for (const p of paths) {
      await tabs.openPath(p);
      await wait(700);
    }
    const names = [...document.querySelectorAll('#tabbar .tab .name')].map((el) => el.textContent);

    // 2枚目を 200% の3ページ目にしてから1枚目へ移り、戻して位置を見る。
    window.SigK.viewer.setZoom(2);
    window.SigK.viewer.goToPage(2);
    await wait(500);
    const marked = window.SigK.viewer.getState();

    const ids = tabs.list().map((t) => t.id);
    tabs.activate(ids[0]);
    await wait(700);
    const onFirst = window.SigK.viewer.getState();

    tabs.activate(ids[1]);
    await wait(700);
    const back = window.SigK.viewer.getState();

    await window.SigK.docInfo.open(document);
    const info = [...document.querySelectorAll('#doc-info-body dd')].map((el) => el.textContent);
    const infoOpen = document.getElementById('doc-info').hasAttribute('open');

    // ドロップ由来でない File には '' が返る。例外にならず null が返れば橋は生きている。
    let bridge = 'missing';
    try {
      bridge = String(window.pdfAPI.pathForFile(new File([], 'probe.pdf')));
    } catch (err) {
      bridge = 'threw: ' + err.message;
    }

    // スクリーンショットはこの後で撮る。モーダルを閉じ、素直に読める状態へ戻す。
    window.SigK.docInfo.close(document);
    window.SigK.viewer.applyFit('width');
    window.SigK.viewer.goToPage(0);
    await wait(900);

    const box = document.querySelector('.pdf-page').getBoundingClientRect();
    const canvas = document.querySelector('.pdf-page canvas');

    return {
      names,
      tabCount: tabs.count(),
      canvasCount: document.querySelectorAll('.pdf-page canvas').length,
      pageBox: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) },
      canvasPixels: canvas === null ? null : { w: canvas.width, h: canvas.height },
      marked: { zoom: Math.round(marked.zoom * 1000) / 1000, current: marked.current },
      onFirst: { name: onFirst.file && onFirst.file.name, current: onFirst.current, fit: onFirst.fit },
      back: { name: back.file && back.file.name, zoom: Math.round(back.zoom * 1000) / 1000, current: back.current },
      infoOpen,
      info,
      bridge,
      title: document.title,
    };
  })()`;

  // SIGK_SMOKE_PDF=<path> を付けると、その PDF を実際に開いて結果を報告する。
  // pdf.js が app:// で本当に動いているかを、目で見なくても確かめられるようにする。
  const openPdfScript = (filePath) => `(async () => {
    const result = await window.pdfAPI.read(${JSON.stringify(filePath)});
    if (result.error !== undefined)
      return { error: result.error };
    const opened = await window.SigK.viewer.open(result);
    // 可視ページの描画が終わるのを待つ。
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const state = window.SigK.viewer.getState();
    const box = document.querySelector('.pdf-page')?.getBoundingClientRect() ?? null;
    const canvas = document.querySelector('.pdf-page canvas') ?? null;
    const message = document.getElementById('view-message');
    return {
      opened,
      name: result.name,
      pageCount: state.pageCount,
      zoom: Math.round(state.zoom * 1000) / 1000,
      fit: state.fit,
      rendered: state.rendered,
      canvasCount: document.querySelectorAll('.pdf-page canvas').length,
      pageBox: box === null ? null : { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) },
      viewBox: (() => { const r = document.getElementById('view').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; })(),
      canvasPixels: canvas === null ? null : { w: canvas.width, h: canvas.height },
      status: document.getElementById('status-pages').textContent,
      message: message.hidden ? null : message.textContent,
      // 途中まで飛んで、描画が付いてきて、要らなくなった canvas が捨てられるか。
      afterJump: await (async () => {
        const target = Math.min(19, state.pageCount - 1);
        window.SigK.viewer.goToPage(target);
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const after = window.SigK.viewer.getState();
        // スクリーンショットはこの後で撮る。先頭に戻しておく。
        window.SigK.viewer.goToPage(0);
        await new Promise((resolve) => setTimeout(resolve, 600));
        return {
          target,
          current: after.current,
          rendered: after.rendered,
          canvasCount: document.querySelectorAll('.pdf-page canvas').length,
          scrollTop: document.getElementById('view').scrollTop,
        };
      })(),
    };
  })()`;

  // SIGK_SMOKE_PERF=<path> を付けると、非機能要件（`docs/01` 第4章）のうち
  // 「ファイル表示」を実測する。要件は **10MB・50ページ程度の PDF で、開いて
  // から最初のページが描画されるまで2秒以内**。検体は `npm run fixtures:perf`
  // で作る。
  //
  // 終わりの合図は **`.pdf-page` の中に canvas が入ったこと**にする。
  // `page-render.js` は `page.render()` が終わってから canvas を貼るので、
  // これが「描き終えて画面に載った」ことを表す。`viewer.getState().rendered` は
  // 描き始めた時点で載るので、ここでは使えない。
  //
  // SIGK_SMOKE_PDF とは併用しない（同じファイルを2回開くと、2回目は温まった
  // 状態の測定になって要件と合わない）。
  const perfOpenScript = (filePath) => `(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const t0 = performance.now();
    const result = await window.pdfAPI.read(${JSON.stringify(filePath)});
    if (result.error !== undefined)
      return { error: result.error };
    const tRead = performance.now();
    const opened = await window.SigK.viewer.open(result);
    const tOpen = performance.now();

    let canvas = null;
    while (canvas === null && performance.now() - t0 < 20000) {
      await frame();
      canvas = document.querySelector('.pdf-page canvas');
    }
    // 貼った直後の1フレームぶんを足す。ここまでが「目に入るまで」である。
    await frame();
    const tPainted = performance.now();

    const state = window.SigK.viewer.getState();
    return {
      opened,
      name: result.name,
      pageCount: state.pageCount,
      painted: canvas !== null,
      canvasPixels: canvas === null ? null : { w: canvas.width, h: canvas.height },
      readMs: Math.round(tRead - t0),
      openMs: Math.round(tOpen - tRead),
      paintMs: Math.round(tPainted - tOpen),
      totalMs: Math.round(tPainted - t0),
    };
  })()`;

  // SIGK_SMOKE_TEXT=1 を付けると、テキストレイヤーとサムネイルの実測を出す
  // （spec-1-3 確定事項27）。jsdom は CSS を解釈せず getBoundingClientRect が
  // すべて 0 を返すため、「文字がページ枠に重なっているか」「実際に選べるか」
  // 「サイドパネルの幅にサムネイルが追従するか」はここでしか確かめられない。
  // SIGK_SMOKE_PDF と一緒に使う（文書が開いていないと測るものが無い）。
  const textScript = `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // 時間で待つと、初回起動（フォントの取得を伴う）で取りこぼす。状態で待つ。
    const until = async (check, limit = 8000) => {
      for (let waited = 0; waited < limit; waited += 100) {
        if (check())
          return true;
        await wait(100);
      }
      return false;
    };

    const layerReady = await until(() => document.querySelector('.pdf-page .textLayer') !== null);
    const round = (rect) => rect === null ? null : {
      x: Math.round(rect.x), y: Math.round(rect.y),
      w: Math.round(rect.width), h: Math.round(rect.height),
    };

    const page = document.querySelector('.pdf-page');
    const layer = page === null ? null : page.querySelector('.textLayer');
    const pageBox = page === null ? null : page.getBoundingClientRect();
    const layerBox = layer === null ? null : layer.getBoundingClientRect();

    // 本当に選べるか。ページ1枚ぶんを選び、取り出せた文字を見る。
    let selected = null;
    if (layer !== null) {
      const range = document.createRange();
      range.selectNodeContents(layer);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      selected = selection.toString();
      selection.removeAllRanges();
    }

    const measureThumbs = () => {
      const list = [...document.querySelectorAll('#thumbs .thumb')];
      const current = document.querySelector('#thumbs .thumb.current');
      return {
        count: list.length,
        canvasCount: document.querySelectorAll('#thumbs canvas').length,
        cssVar: document.documentElement.style.getPropertyValue('--side-width'),
        sideWidth: document.getElementById('side').clientWidth,
        scrollWidth: document.getElementById('side-scroll').clientWidth,
        columnWidth: window.SigK.thumbnails.getState().columnWidth,
        first: list.length === 0 ? null : round(list[0].getBoundingClientRect()),
        currentPage: current === null ? null : current.dataset.page,
        currentBox: current === null ? null : round(current.getBoundingClientRect()),
      };
    };

    // 紙の幅がサイドパネルの実幅に追従するか（確定事項5）。
    const measureAt = async (width) => {
      const before = window.SigK.thumbnails.getState().columnWidth;
      window.SigK.shell.setSidePanelWidth(document, width);
      await until(() => window.SigK.thumbnails.getState().columnWidth !== before);
      await wait(400);
      return measureThumbs();
    };

    const atDefault = measureThumbs();
    const atMin = await measureAt(180);
    const atMax = await measureAt(420);
    await measureAt(240);

    return {
      // テキストレイヤーが使える状態か。pdf.js の読み込みに失敗していれば false。
      available: window.SigK.textLayer.available(),
      textLayerClass: typeof (window.SigK.pdfjs.lib || {}).TextLayer,
      layerReady,
      spans: layer === null ? 0 : layer.querySelectorAll('span').length,
      pageBox: round(pageBox),
      layerBox: round(layerBox),
      // ページ枠に対するずれ。0 でなければ CSS 変数か viewport の渡し方が違う。
      offset: layerBox === null || pageBox === null ? null : {
        dx: Math.round(layerBox.x - pageBox.x),
        dy: Math.round(layerBox.y - pageBox.y),
        dw: Math.round(layerBox.width - pageBox.width),
        dh: Math.round(layerBox.height - pageBox.height),
      },
      scaleFactor: page === null ? null : page.style.getPropertyValue('--total-scale-factor'),
      selectedLength: selected === null ? null : selected.length,
      selectedHead: selected === null ? null : selected.slice(0, 40),
      thumbs: { atDefault, atMin, atMax },
    };
  })()`;

  // SIGK_SMOKE_FIND=<語> を付けると、検索の実測を出す（spec-1-4 の完了判定）。
  // ヒット数・現在位置・ハイライトの数と緑の位置は jsdom でも見られるが、
  // 全ページのテキスト取り出しにかかる時間と検索バーの実寸はここでしか測れない。
  // SIGK_SMOKE_PDF と一緒に使う。
  const findScript = (term) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const until = async (check, limit = 8000) => {
      for (let waited = 0; waited < limit; waited += 100) {
        if (check())
          return true;
        await wait(100);
      }
      return false;
    };
    const round = (rect) => rect === null ? null : {
      x: Math.round(rect.x), y: Math.round(rect.y),
      w: Math.round(rect.width), h: Math.round(rect.height),
    };
    const boxOf = (selector) => {
      const node = document.querySelector(selector);
      return node === null ? null : round(node.getBoundingClientRect());
    };

    const layerReady = await until(() => document.querySelector('.pdf-page .textLayer') !== null);
    window.SigK.findBar.open();
    // 人が打ったときと同じ見た目にする（画面写真のため）。探すのは下で直接呼ぶ。
    document.getElementById('find-input').value = ${JSON.stringify(term)};

    // 1回目は全ページのテキスト取り出しを含む。2回目は取り出し済みなので、
    // 差が取り出しにかかった時間の目安になる（確定事項2 の根拠）。
    const t0 = performance.now();
    const first = await window.SigK.find.run(${JSON.stringify(term)}, { matchCase: false });
    const firstMs = Math.round(performance.now() - t0);
    const t1 = performance.now();
    await window.SigK.find.run(${JSON.stringify(term)} + ' ', { matchCase: false });
    const warmMs = Math.round(performance.now() - t1);
    await window.SigK.find.run(${JSON.stringify(term)}, { matchCase: false });
    await wait(600);

    const pages = window.SigK.find.getPages() || [];
    const chars = pages.reduce((sum, items) => sum + items.join('').length, 0);
    const afterNext = window.SigK.find.step(1);
    await wait(400);
    const afterPrev = window.SigK.find.step(-1);
    await wait(400);

    return {
      layerReady,
      term: ${JSON.stringify(term)},
      total: first.total,
      current: first.current,
      page: first.page,
      textPages: pages.length,
      textChars: chars,
      // 取り出し込みの1回目と、取り出し済みの2回目。
      firstMs,
      warmMs,
      extractMs: firstMs - warmMs,
      highlights: document.querySelectorAll('.textLayer .highlight').length,
      selectedCount: document.querySelectorAll('.textLayer .highlight.selected').length,
      selectedText: (document.querySelector('.textLayer .highlight.selected') || {}).textContent || null,
      selectedBox: boxOf('.textLayer .highlight.selected'),
      afterNext: { current: afterNext.current, page: afterNext.page },
      afterPrev: { current: afterPrev.current, page: afterPrev.page },
      countText: document.getElementById('find-count').textContent,
      barBox: boxOf('#find-bar'),
      barHidden: document.getElementById('find-bar').hidden,
    };
  })()`;

  // SIGK_SMOKE_PAGES=<操作列> を付けると、ページ編集の実測を出す
  // （spec-1-5 の完了判定）。SIGK_SMOKE_PDF と一緒に使う。
  //
  // 操作はカンマ区切りで、次のものを受ける。
  //   select:2 / select:0-4  選ぶ（0 起点）   all  全選択
  //   rotate / rotateLeft    右90度 / 左90度  delete  削除
  //   move:3                 選択を3番の手前へ
  //   undo / redo            元に戻す / やり直し
  //
  // 例: SIGK_SMOKE_PAGES=select:0-1,rotate,move:5,delete,undo
  const pagesScript = (spec) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    const round = (value) => Math.round(value * 100) / 100;

    SigK.shell.setMode(document, 'pages');
    await wait(500);

    const applied = [];
    for (const raw of ${JSON.stringify(spec)}.split(',')) {
      const step = raw.trim();
      if (step.length === 0)
        continue;
      const [name, arg] = step.split(':');
      const t0 = performance.now();

      if (name === 'scroll') {
        // サイドパネルを縦に送る。同時に持つサムネイルの上限（確定事項26）を
        // 実際に埋めて測るのに要る。
        document.getElementById('side-scroll').scrollTop = Number(arg);
        await wait(900);
      } else if (name === 'width') {
        // サイドパネルの幅を変える。3列（確定事項23）の実測に要る。
        SigK.shell.setSidePanelWidth(document, Number(arg));
        await wait(400);
      } else if (name === 'select') {
        const parts = String(arg).split('-').map(Number);
        const from = parts[0];
        const to = Number.isFinite(parts[1]) ? parts[1] : from;
        const list = [];
        for (let index = from; index <= to; index += 1)
          list.push(index);
        SigK.pageGrid.setSelection(list);
      } else if (name === 'all') {
        SigK.pageGrid.selectAll();
      } else if (name === 'rotate') {
        SigK.pageEdit.rotate(90);
      } else if (name === 'rotateLeft') {
        SigK.pageEdit.rotate(-90);
      } else if (name === 'delete') {
        SigK.pageEdit.remove();
      } else if (name === 'move') {
        const before = SigK.pageGrid.getSelection();
        const moved = SigK.pagePlan.movePages(SigK.viewer.getPlan(), before, Number(arg));
        SigK.pageEdit.commit(moved.plan, { before, after: moved.selection });
      } else if (name === 'undo') {
        SigK.pageEdit.undo();
      } else if (name === 'redo') {
        SigK.pageEdit.redo();
      }

      // 操作そのものにかかった時間（画面が揃うまでを含む）。
      applied.push({ step, ms: round(performance.now() - t0) });
      await wait(150);
    }

    // ページビューとサムネイルが同じ並びを映しているかを数値で見る
    // （完了判定）。回した紙は縦横比が反転するので、並べ替えと回転を
    // 混ぜた列を通すと、一致していなければ必ず食い違う。
    const viewRatios = [...document.querySelectorAll('#view-pages .pdf-page')]
      .map((node) => Math.round((parseFloat(node.style.width) / parseFloat(node.style.height)) * 100));
    const layout = SigK.thumbnails.getLayout();
    const thumbRatios = layout.pages.map((page) => Math.round((page.sheetWidth / page.sheetHeight) * 100));
    const ratiosMatch = viewRatios.length === thumbRatios.length
      && viewRatios.every((value, index) => Math.abs(value - thumbRatios[index]) <= 1);

    // 並べ替え1回から画面が揃うまで（実測に残すもの）。
    // 履歴は通さず applyPlan だけを測る。戻すのも applyPlan で行う。
    // ここで undo を呼ぶと、操作列で積んだ世代まで1つ戻ってしまう。
    const restore = SigK.viewer.getPlan();
    const r0 = performance.now();
    const shuffled = SigK.pagePlan.movePages(restore, [0], 3);
    const planMs = round(performance.now() - r0);
    const a0 = performance.now();
    SigK.viewer.applyPlan(shuffled.plan);
    const applyMs = round(performance.now() - a0);
    await wait(400);
    SigK.viewer.applyPlan(restore);
    await wait(200);

    const thumbState = SigK.thumbnails.getState();
    const plan = SigK.viewer.getPlan();
    return {
      applied,
      pageCount: SigK.viewer.getState().pageCount,
      basePageCount: SigK.viewer.getBasePageCount(),
      // 先頭20枚を「元ページ:相対角度」で出す。
      plan: plan.slice(0, 20).map((page) => page.src + ':' + page.rotate),
      rotated: plan.filter((page) => page.rotate !== 0).length,
      selection: SigK.pageGrid.getSelection().slice(0, 20),
      dirty: SigK.viewer.isDirty(),
      history: SigK.pageEdit.getHistoryState(),
      statusPages: document.getElementById('status-pages').textContent,
      statusDirty: document.getElementById('status-dirty').hidden === false,
      // SIGK_SMOKE_PDF は viewer.open() を直に呼ぶのでタブが作られない。
      // タブの点を見るには SIGK_SMOKE_TABS と組み合わせる。
      tabCount: SigK.tabs.count(),
      tabDirty: document.querySelector('#tabbar .tab .dirty') !== null,
      undoEnabled: document.getElementById('btn-undo').hasAttribute('aria-disabled') === false,
      deleteEnabled: document.getElementById('act-delete').hasAttribute('aria-disabled') === false,
      // 多列グリッドの実測（確定事項23・26）。
      columns: thumbState.columns,
      columnWidth: thumbState.columnWidth,
      sheetWidth: thumbState.sheetWidth,
      thumbCount: document.querySelectorAll('#thumbs .thumb').length,
      renderedThumbs: thumbState.rendered.length,
      maxThumbs: SigK.viewerLayout.maxThumbs(thumbState.columns),
      viewRatios: viewRatios.slice(0, 12),
      thumbRatios: thumbRatios.slice(0, 12),
      ratiosMatch,
      planMs,
      applyMs,
      heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    };
  })()`;

  // SIGK_SMOKE_SAVE=<出力先> を付けると、保存の経路を丸ごと1回通す
  // （spec-1-6 の完了判定8）。SIGK_SMOKE_PDF と一緒に使う。
  //
  // ここでしか分からないことが2つある。**ワーカーが配布物（asar）の中から
  // fork できるか**と、**レンダラーからワーカーまでが本当につながっているか**
  // である。テストはレンダラー側を偽の taskAPI で、ワーカー側を直接呼びで
  // 見ているので、この2つは通しでしか確かめられない。
  //
  // **名前を付けて保存ではなく上書き保存で通す。**保存ダイアログは OS のもので
  // 自動では押せず、pickSavePath を差し替えて逃げることもできない。
  // contextBridge で公開したオブジェクトへの代入は**例外も出さずに無視される**
  // ためである（実測）。入力を出力先へ複製してから、その複製を開いて上書きする。
  // .bak が出来るかも同時に確かめられる。
  const saveScript = (target) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;

    await SigK.tabs.openPath(${JSON.stringify(target)});
    await wait(700);
    const before = SigK.viewer.getState().pageCount;

    // 1ページ目を90度回して末尾へ送る。保存された中身が plan どおりかを、
    // ページ数と回転で確かめられるようにするためである。
    SigK.shell.setMode(document, 'pages');
    SigK.pageEdit.rotate(90, [0]);
    if (before > 1)
      SigK.viewer.applyPlan(SigK.pagePlan.movePages(SigK.viewer.getPlan(), [0], before).plan);
    await wait(200);
    const dirtyBefore = SigK.viewer.isDirty();

    const started = Date.now();
    const result = await SigK.save.saveActive();
    const ms = Date.now() - started;
    await wait(300);

    const banner = SigK.viewBanner.text();
    const dirtyAfter = SigK.viewer.isDirty();

    // 書いたものを開き直して、並びが移っているかを見る。上書きなので
    // いったん閉じてから開く（同じパスのタブは作り直されない）。
    let reopened = null;
    if (result && result.ok === true) {
      const id = SigK.tabs.activeId();
      SigK.tabs.forceCloseTab(id);
      await wait(200);
      await SigK.tabs.openPath(${JSON.stringify(target)});
      await wait(700);
      const state = SigK.viewer.getState();
      // pdf.js のページから /Rotate を直に読む。開き直したあとの plan は
      // 連番なので、ここに 90 が出れば回転がファイルへ焼き付いたことになる。
      const last = await SigK.viewer.getPage(state.pageCount);
      reopened = {
        pageCount: state.pageCount,
        lastRotation: last ? last.rotate : null,
      };
    }

    return {
      before,
      dirtyBefore,
      ok: result ? result.ok === true : false,
      error: result ? (result.error ?? null) : 'result が無い',
      bytes: result ? (result.bytes ?? null) : null,
      backup: result ? (result.backup ?? null) : null,
      dirtyAfter,
      banner,
      ms,
      reopened,
    };
  })()`;

  // SIGK_SMOKE_MERGE=<a.pdf>;<b.pdf> を付けると、結合の経路を丸ごと1回通す
  // （spec-2-1 の完了判定10）。出力先は SIGK_SMOKE_MERGE_OUT（省略時は
  // 先頭の入力と同じフォルダの _結合.pdf）。
  //
  // 保存ダイアログは OS のもので自動では押せない（saveScript と同じ事情）ので、
  // 画面の「実行」は押さず、同じ spec を SigK.save.runTask へ直接渡す。
  // 画面側は addFromLaunch で入力をタブ（帯）で開いてチェックを入れ（spec-2-5 確定事項E7）、ページ数が読めて実行できる状態に
  // なるところまでを見る。あわせて同名確認の3択（confirm-replace）も、
  // 出力先を先に作っておいて resolveTarget を通し、「上書き」を押して確かめる
  // （完了判定9。画面から到達する経路は塊②）。
  const mergeScript = (inputs, target) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    const inputs = ${JSON.stringify(inputs)};
    const target = ${JSON.stringify(target)};

    await SigK.toolsMerge.addFromLaunch(inputs, {
      batch: null,
      open: async (paths) => {
        for (const filePath of paths)
          await SigK.toolHandoff.openOne(filePath);
      },
    });
    await wait(500);
    const rows = SigK.toolsMerge.rows().map((row) => ({ name: row.name, pageCount: row.pageCount, blocked: row.blocked }));
    const mode = document.documentElement.getAttribute('data-mode');
    const canRun = SigK.toolsMerge.canRun();
    const runDisabled = document.getElementById('merge-run').getAttribute('aria-disabled');

    // 同名確認の3択。出力先はメインが先に作ってある。
    const asked = SigK.toolsMerge.resolveTarget(target);
    await wait(200);
    const dialogOpen = SigK.confirmReplace.isOpen();
    const focusOnCancel = document.activeElement === document.getElementById('confirm-replace-cancel');
    document.getElementById('confirm-replace-ok').click();
    const resolved = await asked;

    const started = Date.now();
    const pending = SigK.save.runTask({
      kind: 'merge',
      label: '結合',
      inputs: SigK.toolsMerge.inputs().map((row) => ({ path: row.path, name: row.name, pages: row.pages })),
      target,
    });
    // SIGK_SMOKE_MERGE_CANCEL=1 なら、通知バーの「中止」を押す（完了判定7）。
    // 1,000ページ×2本なら 2秒ほど掛かるので、少し待ってから押せば途中で止まる。
    let canceledAt = null;
    if (${process.env.SIGK_SMOKE_MERGE_CANCEL === '1'}) {
      await wait(400);
      const action = document.querySelector('#view-banner .banner-action');
      if (action) { action.click(); canceledAt = Date.now() - started; }
    }
    const result = await pending;
    const ms = Date.now() - started;
    await wait(300);

    let opened = null;
    // SIGK_SMOKE_MERGE_STAY=1 なら結合画面に留まる（スクリーンショットを撮るため）。
    if (result && result.ok === true && !${process.env.SIGK_SMOKE_MERGE_STAY === '1'}) {
      const tabsBefore = SigK.tabs.count();
      await SigK.tabs.openPath(target);
      await wait(700);
      // 閲覧へ移してページ数を読むのは起動確認だけの手順。アプリの画面は、2026-10-14 から書いた PDF をツールモードのまま
      // タブで開く（tool-output.js。spec-2-5 確定事項A4）。
      SigK.shell.setMode(document, 'view');
      opened = { tabsBefore, tabsAfter: SigK.tabs.count(), pageCount: SigK.viewer.getState().pageCount };
    }

    return {
      rows, mode, canRun, runDisabled,
      dialogOpen, focusOnCancel, resolved,
      ok: result ? result.ok === true : false,
      canceled: result ? result.canceled === true : false,
      canceledAt,
      banner: SigK.viewBanner.text(),
      error: result ? (result.error ?? null) : 'result が無い',
      pages: result ? (result.pages ?? null) : null,
      labeled: result ? (result.labeled ?? null) : null,
      ms,
      opened,
    };
  })()`;

  // SIGK_SMOKE_FACING=1 を付けると、見開き表示の経路を通す（spec-2-3 確定事項30）。
  // SIGK_SMOKE_PDF と一緒に使う。起動時の並べ方を控え、最後にそれへ戻す
  // （起動確認が利用者の設定を書き換えたままにしない）。
  const facingScript = `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    const viewer = SigK.viewer;
    const layout = SigK.viewerLayout;
    const view = document.getElementById('view');
    const boxes = () => [...document.querySelectorAll('#view-pages .pdf-page')]
      .map((node) => ({ top: parseFloat(node.style.top), left: parseFloat(node.style.left), width: parseFloat(node.style.width) }));
    const startLayout = document.documentElement.getAttribute('data-layout');
    const zoomBefore = viewer.getState().zoom;
    // 前回の起動確認がツールモードで終わっていると、ページビューが隠れたまま
    // 撮ることになる。見開きは閲覧の話なので、閲覧へ戻してから始める。
    SigK.shell.setMode(document, 'view');
    await wait(200);

    const t0 = performance.now();
    SigK.shell.setPageLayout(document, 'facing');
    await wait(400);
    const switchMs = Math.round((performance.now() - t0) * 10) / 10;
    const state = viewer.getState();
    const all = boxes();
    const count = all.length;
    // 1-2 が同じ高さに並び、左右に振り分けられている（確定事項7）。
    const sameRow = count >= 2 && all[0].top === all[1].top && all[0].left < all[1].left;
    // 奇数なら末尾は左に単独（同じ幅の紙なら left は 0）。
    const lastAlone = count % 2 === 1 ? all[count - 1].left === all[0].left : null;
    // 倍率は2枚基準の「幅に合わせる」になっている（確定事項18）。
    const spread = layout.spreadSize(viewer.getSizes(), state.current, true);
    const expectedZoom = layout.fitWidthZoom({ pageWidth: spread.width, viewportWidth: view.clientWidth, gap: layout.FACING_GAP });
    const fitMatches = state.fit === 'width' && Math.abs(state.zoom - expectedZoom) < 1e-9;

    // ◀ ▶ は2ページ動く（確定事項15）。
    viewer.nextPage();
    await wait(200);
    const afterNext = viewer.getState().current;
    // 右ページを指定しても、描画更新のあとで左へ戻らない（確定事項13）。
    viewer.goToPage(3);
    await wait(200);
    view.dispatchEvent(new Event('scroll'));
    await wait(300);
    const keepsRight = viewer.getState().current;
    const rendered = viewer.getState().rendered.slice();

    const ui = window.settingsAPI ? await window.settingsAPI.getUi() : null;
    const saved = ui && ui.ok ? ui.ui.pageLayout : null;
    const active = document.getElementById('btn-facing').classList.contains('active');

    // 起動時の並べ方へ戻す。SIGK_SMOKE_FACING_STAY=1 なら画面は見開きのまま残す
    // （スクリーンショットを撮るため）が、覚える値だけは起動時のものへ戻す。
    const original = startLayout === 'facing' ? 'facing' : 'single';
    if (${process.env.SIGK_SMOKE_FACING_STAY === '1'})
      await window.settingsAPI?.setUi({ pageLayout: original });
    else
      SigK.shell.setPageLayout(document, original);
    await wait(300);
    const restored = viewer.getState();
    return {
      startLayout, count, sameRow, lastAlone,
      boxes: all.slice(0, 5),
      contentWidth: state.contentWidth, viewWidth: view.clientWidth,
      zoomBefore, zoom: state.zoom, expectedZoom, fitMatches,
      afterNext, keepsRight, rendered, saved, active, switchMs,
      restoredLayout: document.documentElement.getAttribute('data-layout'),
      restoredZoom: restored.zoom,
    };
  })()`;

  // SIGK_SMOKE_CONVERT=<a.png>;<b.png> を付けると、画像→PDF の経路を通す
  // （spec-3-1 の完了判定4・5・7・9）。分割と同じ2段構えで、まず画面を組んで
  // 計画（出力先）をメインへ返し、メインが同名確認の下ごしらえをしてから走らせる。
  // BMP・GIF・TIFF（spec-3-2）も同じ経路で、拡張子は見ない。複数ページの TIFF は
  // rows の pages と計画の layouts に出る。
  //
  // 「画像ごと」（_OUTPUT=each）は画面の「実行」と同じ経路（toolsConvert.run）を
  // そのまま回せる。「まとめる」は保存先を OS の保存ダイアログが聞くため自動では
  // 押せないので、結合と同じく同じ spec を SigK.save.runTask へ直接渡す。
  const convertSetupScript = (inputs, settings) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    await SigK.toolsConvert.addFromLaunch(${JSON.stringify(inputs)});
    await wait(500);
    SigK.toolsConvert.setPaper(${JSON.stringify(settings.paper)});
    SigK.toolsConvert.setOrientation(${JSON.stringify(settings.orientation)});
    SigK.toolsConvert.setMargin(${JSON.stringify(settings.margin)});
    SigK.toolsConvert.setOutput(${JSON.stringify(settings.output)});
    if (${JSON.stringify(settings.folder)} !== null)
      SigK.toolsConvert.setFolder(${JSON.stringify(settings.folder)});
    const plan = SigK.toolsConvert.currentPlan();
    return {
      rows: SigK.toolsConvert.rows().map((row) => ({ name: row.name, kind: row.kind, width: row.width, height: row.height, pages: row.pages, blocked: row.blocked })),
      mode: document.documentElement.getAttribute('data-mode'),
      selected: SigK.tools.selected(),
      canRun: SigK.toolsConvert.canRun(),
      runDisabled: document.getElementById('convert-run').getAttribute('aria-disabled'),
      example: document.getElementById('convert-example').textContent,
      summary: document.getElementById('convert-summary').textContent,
      // 「変換する画像」の帯（spec-2-5 確定事項H4〜H8）。画素数・この紙は画像の説明（title）に入っている。
      strip: {
        shown: document.getElementById('image-strip').hidden === false,
        framed: document.getElementById('image-strip').classList.contains('sel'),
        count: document.getElementById('image-strip-count').textContent,
        note: document.getElementById('image-strip-note').textContent,
        items: [...document.querySelectorAll('#image-strip .img-item')].map((node) => ({
          name: node.querySelector('.cap').textContent,
          title: node.title,
          bad: node.classList.contains('bad'),
          thumb: node.querySelector('.img-thumb img') !== null,
          pages: node.querySelector('.img-pages')?.textContent ?? null,
        })),
      },
      planError: plan.error,
      pages: plan.ready ? plan.pages.map((layouts) => layouts.map((layout) => layout.page)) : [],
      totalPages: plan.ready ? plan.totalPages : null,
      targets: plan.ready && ${JSON.stringify(settings.output)} === 'each' ? plan.targets : [],
      singleTarget: SigK.toolsConvert.defaultSingleTarget(),
    };
  })()`;

  const convertRunScript = (target) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    const each = ${JSON.stringify(process.env.SIGK_SMOKE_CONVERT_OUTPUT ?? 'single')} === 'each';
    const started = Date.now();

    // 「画像ごと」は画面と同じ経路。「まとめる」は保存ダイアログを避けて spec を直に渡す。
    const pending = each
      ? SigK.toolsConvert.run()
      : SigK.save.runTask({
          kind: 'convert',
          label: '変換',
          output: 'single',
          images: SigK.toolsConvert.rows().map((row, index) => ({
            path: row.path,
            name: row.name,
            layouts: SigK.toolsConvert.currentPlan().pages[index],
          })),
          target: ${JSON.stringify(target)},
          targets: [${JSON.stringify(target)}],
        });
    await wait(250);
    const dialogOpen = SigK.confirmReplace.isOpen();
    const focusOnCancel = document.activeElement === document.getElementById('confirm-replace-cancel');
    if (dialogOpen)
      document.getElementById('confirm-replace-ok').click();
    // SIGK_SMOKE_CONVERT_CANCEL=1 なら、通知バーの「中止」を押す（完了判定7）。
    let canceledAt = null;
    if (${process.env.SIGK_SMOKE_CONVERT_CANCEL === '1'}) {
      await wait(400);
      const action = document.querySelector('#view-banner .banner-action');
      if (action && action.textContent === '中止') { action.click(); canceledAt = Date.now() - started; }
    }
    const result = await pending;
    const ms = Date.now() - started;
    await wait(300);

    // 「まとめる」はここでタブに開き、閲覧へ移してページ数を読む。閲覧へ移るのは起動確認だけの手順で、アプリの画面の finish は
    // 2026-10-14 からツールモードのまま tool-output.js で開く（spec-2-5 確定事項A4）。
    // SIGK_SMOKE_CONVERT_STAY=1 なら変換画面に留まる（スクリーンショットを撮るため）。
    let opened = null;
    if (!each && result && result.ok === true && !${process.env.SIGK_SMOKE_CONVERT_STAY === '1'}) {
      const tabsBefore = SigK.tabs.count();
      await SigK.tabs.openPath(${JSON.stringify(target)});
      await wait(700);
      SigK.shell.setMode(document, 'view');
      const state = SigK.viewer.getState();
      opened = { tabsBefore, tabsAfter: SigK.tabs.count(), pageCount: state.pageCount };
    }

    return {
      dialogOpen, focusOnCancel,
      ok: result ? result.ok === true : false,
      canceled: result ? result.canceled === true : false,
      canceledAt,
      banner: SigK.viewBanner.text(),
      bannerAction: SigK.viewBanner.action() ? SigK.viewBanner.action().textContent : null,
      error: result ? (result.error ?? null) : 'result が無い',
      pages: result ? (result.pages ?? null) : null,
      written: result ? (result.written ?? null) : null,
      tabs: SigK.tabs.count(),
      mode: document.documentElement.getAttribute('data-mode'),
      // 「画像ごと」は画面の［実行…］と同じ経路なので、できた帯と「できた PDF」のカードが出る（spec-2-5 確定事項H3・H11）。
      strips: document.querySelectorAll('#strips .strip').length,
      resultCard: document.getElementById('convert-result').hidden ? null : {
        title: document.getElementById('convert-result-title').textContent,
        desc: document.getElementById('convert-result-desc').textContent,
      },
      ms,
      opened,
    };
  })()`;

  // 配布物には test/ を同梱しないので、makeSmokeJpeg が image-wide.png の代わりに描く横長の絵。
  // nativeImage.createFromBitmap に渡す BGRA の並びを返す。白地に濃い色の枠（紙の余白との境目）、
  // 上に青の帯（上下の向き）、左下に赤の四角（左右の向き）を置き、変換の結果を目で見て分かるようにする。
  function smokeSampleBitmap(width, height) {
    const bitmap = Buffer.alloc(width * height * 4, 0xff);
    const paint = (left, top, right, bottom, [blue, green, red]) => {
      for (let y = top; y < bottom; y += 1)
        for (let x = left; x < right; x += 1)
          bitmap.set([blue, green, red, 0xff], (y * width + x) * 4);
    };
    paint(0, 0, width, height, [0x30, 0x24, 0x1c]);
    paint(4, 4, width - 4, height - 4, [0xff, 0xff, 0xff]);
    paint(4, 4, width - 4, Math.round(height / 5), [0xeb, 0x6f, 0x2f]);
    paint(Math.round(width / 10), Math.round(height / 2), Math.round(width * 0.35), height - Math.round(height / 10), [0x45, 0x45, 0xd6]);
    return bitmap;
  }

  // SIGK_SMOKE_CONVERT_JPEG=1 のときの検体。fixtures の PNG はヘッダーだけの
  // JPEG を置けない（pdf.js が描けない）ので、ここで本物を作る（spec-3-1「fixture」）。
  // image-wide.png が無い（配布物）ときは smokeSampleBitmap の横長の絵（400×240）から作る。
  function makeSmokeJpeg(dir) {
    const fixture = path.join(__dirname, 'test', 'fixtures', 'image-wide.png');
    const size = { width: 400, height: 240 };
    const image = fs.existsSync(fixture)
      ? nativeImage.createFromBuffer(fs.readFileSync(fixture))
      : nativeImage.createFromBitmap(smokeSampleBitmap(size.width, size.height), size);
    const target = path.join(dir, 'smoke-wide.jpg');
    fs.writeFileSync(target, image.toJPEG(90));
    return target;
  }

  // SIGK_SMOKE_TO_IMAGE=<pdf> を付けると、PDF→画像の経路を丸ごと1回通す
  // （spec-3-3 の完了判定4〜7・10）。ページは SIGK_SMOKE_TO_IMAGE_PAGES（範囲の記法。
  // 省略時はすべて）、形式は _FORMAT（png / jpeg）、解像度は _DPI（72 / 150 / 300）、
  // 出力先は _OUT（省略時は一時フォルダ）。分割と同じ2段構えで、まず画面を組んで
  // 計画（出力先）をメインへ返し、メインが同名確認の下ごしらえをしてから走らせる。
  // 描くのはレンダラーなので、経路は画面の「実行」（toolsToImage.run）そのままである。
  const toImageSetupScript = (source, settings) => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    SigK.shell.setMode(document, 'tools');
    SigK.tools.select('toImage');
    // 対象は選んでいる帯（spec-2-5 確定事項E4）。タブで開くと、それが選んでいる帯になる。
    await SigK.toolHandoff.openOne(${JSON.stringify(source)});
    await wait(500);
    const pages = ${JSON.stringify(settings.pages)};
    SigK.toolsToImage.setPageMode(pages === '' ? 'all' : 'range');
    SigK.toolsToImage.setRange(pages);
    SigK.toolsToImage.setFormat(${JSON.stringify(settings.format)});
    SigK.toolsToImage.setDpi(${JSON.stringify(settings.dpi)});
    SigK.toolsToImage.setFolder(${JSON.stringify(settings.folder)});
    const src = SigK.toolsToImage.source();
    const plan = SigK.toolsToImage.currentPlan();
    return {
      source: src ? { name: src.name, pageCount: src.pageCount, sizes: src.sizes ? src.sizes.length : null, blocked: src.blocked } : null,
      mode: document.documentElement.getAttribute('data-mode'),
      selected: SigK.tools.selected(),
      canRun: SigK.toolsToImage.canRun(),
      runDisabled: document.getElementById('toimage-run').getAttribute('aria-disabled'),
      example: document.getElementById('toimage-example').textContent,
      summary: document.getElementById('toimage-summary').textContent,
      planError: plan.error,
      pixel: plan.ready ? plan.pixel : null,
      targets: plan.ready ? plan.targets : [],
    };
  })()`;

  const toImageRunScript = () => `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const SigK = window.SigK;
    const started = Date.now();
    const pending = SigK.toolsToImage.run();
    await wait(250);
    const dialogOpen = SigK.confirmReplace.isOpen();
    if (dialogOpen)
      document.getElementById('confirm-replace-ok').click();
    await wait(150);
    const bannerWhileRunning = SigK.viewBanner.text();
    // SIGK_SMOKE_TO_IMAGE_CANCEL=1 なら、通知バーの「中止」を押す（完了判定6）。
    let canceledAt = null;
    if (${process.env.SIGK_SMOKE_TO_IMAGE_CANCEL === '1'}) {
      await wait(300);
      const action = document.querySelector('#view-banner .banner-action');
      if (action && action.textContent === '中止') { action.click(); canceledAt = Date.now() - started; }
    }
    const result = await pending;
    const ms = Date.now() - started;
    await wait(300);
    const heapMb = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
    // SIGK_SMOKE_TO_IMAGE_STAY=1 なら画面に留まる（スクリーンショットを撮るため）。
    if (!${process.env.SIGK_SMOKE_TO_IMAGE_STAY === '1'})
      SigK.shell.setMode(document, 'view');
    return {
      dialogOpen,
      bannerWhileRunning,
      ok: result ? result.ok === true : false,
      canceled: result ? result.canceled === true : false,
      canceledAt,
      banner: SigK.viewBanner.text(),
      bannerAction: SigK.viewBanner.action() ? SigK.viewBanner.action().textContent : null,
      error: result ? (result.error ?? null) : 'result が無い',
      written: result ? (result.written ?? null) : null,
      busyAfter: SigK.save.isBusy(),
      tabs: SigK.tabs.count(),
      heapMb,
      ms,
    };
  })()`;

  // SIGK_SMOKE_DRAG=<from>-<to> を付けると、サムネイルのドラッグを
  // Chromium の Input.dispatchMouseEvent で再現する（完了判定の未検証項目）。
  // 送るのは mouse 系だが、Chromium は互換のため pointer 系も一緒に発火する。
  // これが効けば、並べ替えの経路を人の手を借りずに確かめられる。
  async function dispatchPageDrag(from, to) {
    const boxes = await win.webContents.executeJavaScript(`(() => {
      const thumbs = [...document.querySelectorAll('#thumbs .thumb')];
      const box = (index) => {
        const rect = thumbs[index].getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      };
      return { from: box(${from}), to: box(${to}), count: thumbs.length };
    })()`);

    const { debugger: dbg } = win.webContents;
    dbg.attach('1.3');
    try {
      const base = { button: 'left', buttons: 1, clickCount: 1 };
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...boxes.from, ...base });
      // 閾値（5px）を超えるまでを刻んで送る。1回で飛ばすと、掴む判定と
      // 落とす判定が同じフレームに来て挙動が変わる。
      for (const ratio of [0.2, 0.5, 0.8, 1]) {
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(boxes.from.x + (boxes.to.x - boxes.from.x) * ratio),
          y: Math.round(boxes.from.y + (boxes.to.y - boxes.from.y) * ratio),
          button: 'left',
          buttons: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...boxes.to, ...base });
    } finally {
      dbg.detach();
    }
    return boxes;
  }

  const dragResultScript = `(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return {
      plan: window.SigK.viewer.getPlan().slice(0, 12).map((page) => page.src + ':' + page.rotate),
      selection: window.SigK.pageGrid.getSelection(),
      dirty: window.SigK.viewer.isDirty(),
      historyDepth: window.SigK.pageEdit.getHistoryState().depth,
      dragging: window.SigK.pageGrid.isDragging(),
      lineLeft: document.querySelector('.drop-line') === null,
    };
  })()`;

  win.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      const bounds = win.getBounds();
      let shell = null;
      let pdf = null;
      let tabs = null;
      let text = null;
      let find = null;
      let print = null;
      let printPdf = null;
      let pages = null;
      let save = null;
      let sourceChanged = null;
      let abnormal = null;
      let scroll = null;
      let measure = null;
      let merge = null;
      let split = null;
      let convert = null;
      let toImage = null;
      let annotate = null;
      let imageEdit = null;
      let pageRepaint = null;
      let tabRepaint = null;
      let facing = null;
      let launch = null;
      let drag = null;
      let drop = null;
      let watermark = null;
      let flatten = null;
      let keys = null;
      let perfOpen = null;
      const memoryAtRest = perfPath === undefined ? null : snapshotMemory();
      let memoryAfterOpen = null;
      let memoryAfterEdit = null;
      // SIGK_SMOKE_CRASH=1 は画面の処理をわざと止め、記録に残ることと、確認の窓を出す道を通ったことだけを確かめて終わる（spec-6-1 タスク B）。
      if (process.env.SIGK_SMOKE_CRASH === '1') {
        const crash = await runCrashCheck({ win, readLog: () => errorLog.readAll(), outcome: () => rendererGoneOutcome });
        console.log(JSON.stringify({ crash, problems }));
        allowClose = true;
        win.close();
        return;
      }
      try {
        // SIGK_SMOKE_THROW=1 のときだけ、例外がレンダラーからログへ届くかを確かめる。
        if (process.env.SIGK_SMOKE_THROW === '1')
          await win.webContents.executeJavaScript('setTimeout(() => { throw new Error("起動確認の意図的な例外"); }, 0); true');
        shell = await win.webContents.executeJavaScript(readShellState);
        // 起動引数はいちばん先に効くので、ほかの経路より前に見る（スクリプトと使い方は smoke-launch.js）。
        if (process.env.SIGK_SMOKE_LAUNCH) {
          const waitMs = Math.max(300, Number(process.env.SIGK_SMOKE_LAUNCH) || 900);
          launch = await win.webContents.executeJavaScript(smokeLaunch.launchScript(waitMs));
        }
        // 実測は温まっていない状態で採りたいので、ほかの経路より前に置く。
        if (perfPath !== undefined) {
          perfOpen = await win.webContents.executeJavaScript(perfOpenScript(path.resolve(perfPath)));
          memoryAfterOpen = snapshotMemory();
        }
        if (process.env.SIGK_SMOKE_PDF)
          pdf = await win.webContents.executeJavaScript(openPdfScript(path.resolve(process.env.SIGK_SMOKE_PDF)));
        // スクロールの速さと飛び（smoke-scroll.js。docs/07 決定106。2026-12-21 の不具合「スクロールが 1 ページ飛ぶ」）。
        if (process.env.SIGK_SMOKE_SCROLL) {
          scroll = await smokeScroll.run({ win, ...smokeScroll.optionsFromEnv(process.env, (p) => path.resolve(p)) });
          problems.push(...scroll.problems);
        }
        if (process.env.SIGK_SMOKE_TABS) {
          const paths = process.env.SIGK_SMOKE_TABS.split(',').map((p) => path.resolve(p.trim()));
          tabs = await win.webContents.executeJavaScript(tabsScript(paths));
        }
        if (process.env.SIGK_SMOKE_TEXT === '1')
          text = await win.webContents.executeJavaScript(textScript);
        if (process.env.SIGK_SMOKE_FACING === '1')
          facing = await win.webContents.executeJavaScript(facingScript);
        if (process.env.SIGK_SMOKE_FIND)
          find = await win.webContents.executeJavaScript(findScript(process.env.SIGK_SMOKE_FIND));
        // ページ編集を先に済ませてから印刷を測る。回転が印刷の画像に
        // 載るか（確定事項39）を、同じ起動の中で確かめられる。
        if (process.env.SIGK_SMOKE_PAGES) {
          pages = await win.webContents.executeJavaScript(pagesScript(process.env.SIGK_SMOKE_PAGES));
          // 要件が言うメモリは「編集時」である。編集を通した後の値を採る。
          if (perfPath !== undefined)
            memoryAfterEdit = snapshotMemory();
        }
        // 印刷画面と印刷の準備（smoke-print.js。spec-7-7）。SIGK_SMOKE_PRINT_PDF=<出力先> を付けると、準備した用紙を printToPDF で
        // PDF に書き、用紙の枚数と寸法を確かめられるようにする（本物のプリンターには送らない）。
        if (process.env.SIGK_SMOKE_PRINT_PDF) {
          const prepared = await win.webContents.executeJavaScript(smokePrint.preparePdfScript(process.env.SIGK_SMOKE_PRINT ?? 'all'));
          const data = await win.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true, margins: { marginType: 'none' } });
          const out = path.resolve(process.env.SIGK_SMOKE_PRINT_PDF);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, data);
          printPdf = { ...prepared, path: out, bytes: data.length };
        } else if (process.env.SIGK_SMOKE_PRINT) {
          print = await win.webContents.executeJavaScript(smokePrint.printScript(process.env.SIGK_SMOKE_PRINT));
        }
        // 保存はいちばん後ろに置く。前の段（開く・編集）が済んだ状態で通したいのと、
        // 書いたファイルを開き直してタブを増やすためである。
        // 保存の元は SIGK_SMOKE_PDF か、実測のときは SIGK_SMOKE_PERF で開いた
        // ファイル。どちらでも文書は開いているので、保存の経路は同じに通せる。
        // 実測ではこれが要る。**ワーカーが生きている間の実メモリ**を採る唯一の
        // 経路で、pdf.js と pdf-lib の合算という宿題（spec-1-5・spec-1-6）が
        // ここでしか埋まらない。
        const saveSource = process.env.SIGK_SMOKE_PDF ?? perfPath;
        if (process.env.SIGK_SMOKE_ANNOTATE && saveSource !== undefined) {
          const annotateTarget = process.env.SIGK_SMOKE_ANNOTATE_OUT
            ? path.resolve(process.env.SIGK_SMOKE_ANNOTATE_OUT)
            : path.join(app.getPath('temp'), 'sigk-smoke-annotate.pdf');
          // 入力そのものを書き換えないよう、複製を作ってそちらへ付ける。
          fs.copyFileSync(path.resolve(saveSource), annotateTarget);
          const bytesBefore = fs.statSync(annotateTarget).size;
          annotate = await win.webContents.executeJavaScript(smokeAnnotate.annotateScript(annotateTarget, process.env.SIGK_SMOKE_ANNOTATE));
          annotate.target = annotateTarget;
          annotate.bytesOnDisk = fs.statSync(annotateTarget).size;
          annotate.bytesAdded = annotate.bytesOnDisk - bytesBefore;
          // 保存先に埋まったフォント（/Type0）の数。テキストのある保存で 1 度だけ埋まることの証拠。
          annotate.fonts = annotate.save === null ? null : await smokeAnnotate.countEmbeddedFonts(annotateTarget);
          // 保存先の図形・ペンの見た目の欄（spec-4b-1b 完了判定6。/C・/IC・/CA・/BS・/BE・/RD と透明グループ）。
          annotate.written = annotate.save === null ? null : await smokeAnnotate.inspectAnnotations(annotateTarget);
          // 保存先のテキストの欄（spec-4b-4a の起動確認。/DA・/DS・/C・/BS と、半透明の透明グループ・行の数）。
          annotate.writtenTexts = annotate.save === null ? null : await smokeAnnotate.inspectTexts(annotateTarget);
          // 保存先の各ページの /MediaBox と /CropBox（spec-4b-6a の起動確認。切った範囲が /CropBox に入ったか）。
          annotate.writtenBoxes = annotate.save === null ? null : await smokeAnnotate.inspectBoxes(annotateTarget);
          // 保存先のモザイクのページ（spec-4b-6b の起動確認。画像 1 枚になったか・元の文字が残っていないか・控えが無いか）。
          annotate.writtenMosaic = annotate.save === null ? null : await smokeAnnotate.inspectMosaic(annotateTarget, annotate.mosaic?.secrets ?? []);
        }
        if (process.env.SIGK_SMOKE_SAVE && saveSource !== undefined) {
          const savePath = path.resolve(process.env.SIGK_SMOKE_SAVE);
          // 入力そのものを書き換えないよう、複製を作ってそちらを上書きする。
          fs.copyFileSync(path.resolve(saveSource), savePath);
          save = await win.webContents.executeJavaScript(saveScript(savePath));
        }
        // 書き換えられたファイルの上書き保存のメモリの山（spec-6-1 タスク C の C4。smoke-source-changed.js）。
        if (process.env.SIGK_SMOKE_SOURCE_CHANGED && saveSource !== undefined)
          sourceChanged = await require('./smoke-source-changed.js').run({ app, win, source: path.resolve(saveSource), target: path.resolve(process.env.SIGK_SMOKE_SOURCE_CHANGED) });
        // 画像を開いて書き込み、画像のまま保存する（spec-7-1 の完了判定。smoke-image-edit.js）。
        if (process.env.SIGK_SMOKE_IMAGE_EDIT)
          imageEdit = await require('./smoke-image-edit.js').run({ win, dir: path.resolve(process.env.SIGK_SMOKE_IMAGE_EDIT), root: ROOT_DIR, dialog, nativeImage });
        // 並びを変えた時（回転・削除・並べ替え・挿入・トリミングなど）に、絵の無い枠が見えるフレームを数える（docs/07 決定99 ②。smoke-page-repaint.js）。
        if (process.env.SIGK_SMOKE_PAGE_REPAINT)
          pageRepaint = await require('./smoke-page-repaint.js').run({ app, win, dir: path.resolve(process.env.SIGK_SMOKE_PAGE_REPAINT), root: ROOT_DIR, dialog, nativeImage });
        // タブの切り替え・ツールモードから戻った時・左パネルの幅の変更で、絵の無い枠が見えるフレームと、サムネイルの文字欠けを数える
        // （docs/07 決定100。smoke-tab-repaint.js）。
        if (process.env.SIGK_SMOKE_TAB_REPAINT)
          tabRepaint = await require('./smoke-tab-repaint.js').run({ app, win, dir: path.resolve(process.env.SIGK_SMOKE_TAB_REPAINT), root: ROOT_DIR });
        // 異常な PDF を本物の pdf.js で開いたときの様子（spec-6-1 タスク D の D2。smoke-abnormal.js）。
        if (process.env.SIGK_SMOKE_ABNORMAL)
          abnormal = await require('./smoke-abnormal.js').run({ win, paths: process.env.SIGK_SMOKE_ABNORMAL.split(';').map((p) => p.trim()).filter(Boolean).map((p) => path.resolve(p)), zoom: process.env.SIGK_SMOKE_ABNORMAL_ZOOM });
        // 大きな PDF をタブで何本も開いたときの時間とメモリ（spec-6-1 タスク D の D5。smoke-measure.js。窓を出さない）。
        if (process.env.SIGK_SMOKE_MEASURE)
          measure = await require('./smoke-measure.js').run({ app, win, paths: process.env.SIGK_SMOKE_MEASURE.split(';').map((p) => p.trim()).filter(Boolean).map((p) => path.resolve(p)),
            save: process.env.SIGK_SMOKE_MEASURE_SAVE === '1', minFreeMb: Number(process.env.SIGK_SMOKE_MEASURE_MIN_FREE_MB || 1500) });
        if (process.env.SIGK_SMOKE_MERGE) {
          const inputs = process.env.SIGK_SMOKE_MERGE.split(';').map((value) => path.resolve(value.trim())).filter((value) => value !== '');
          const target = process.env.SIGK_SMOKE_MERGE_OUT
            ? path.resolve(process.env.SIGK_SMOKE_MERGE_OUT)
            : inputs[0].replace(/\.pdf$/i, '') + '_結合.pdf';
          // 同名確認の3択を通すため、出力先を先に空で作っておく。
          fs.writeFileSync(target, '');
          merge = await win.webContents.executeJavaScript(mergeScript(inputs, target));
          merge.target = target;
          merge.bytesOnDisk = fs.existsSync(target) ? fs.statSync(target).size : null;
          // 中止でも失敗でも、書きかけの一時ファイルは残らないこと（確定事項23）。
          merge.tempLeft = fs.existsSync(require('./pdf-write.js').tempPathFor(target));
        }
        if (process.env.SIGK_SMOKE_SPLIT) {
          // 分割の台本は smoke-split.js（spec-2-2b 確定事項K1）。操作の列は SIGK_SMOKE_SPLIT_OPS。
          const source = path.resolve(process.env.SIGK_SMOKE_SPLIT);
          // 省略時は一時フォルダへ。fixtures の隣に出力を散らかさない。
          const outDir = process.env.SIGK_SMOKE_SPLIT_OUT
            ? path.resolve(process.env.SIGK_SMOKE_SPLIT_OUT)
            : path.join(app.getPath('temp'), 'sigk-smoke-split');
          fs.mkdirSync(outDir, { recursive: true });
          const setup = await win.webContents.executeJavaScript(smokeSplit.setupScript({
            source, outDir, ops: process.env.SIGK_SMOKE_SPLIT_OPS ?? 'every:10', rule: process.env.SIGK_SMOKE_SPLIT_RULE ?? 'seq',
          }));
          // 留まるなら実行しない（SIGK_SMOKE_SHOT で盤の画面を撮るため）。アプリ全体の実メモリも控える（spec-2-2b 確定事項K2）。
          if (process.env.SIGK_SMOKE_SPLIT_STAY === '1') {
            split = { setup, stayed: true, memory: memorySnapshot() };
          } else {
            // 同名確認の3択を通すため、先頭の出力先を先に空で作っておく。
            if (setup.targets.length > 0)
              fs.writeFileSync(setup.targets[0], '');
            split = await win.webContents.executeJavaScript(smokeSplit.runScript({ cancel: process.env.SIGK_SMOKE_SPLIT_CANCEL === '1' }));
            split.setup = setup;
            split.outDir = outDir;
            split.onDisk = setup.targets.filter((target) => fs.existsSync(target) && fs.statSync(target).size > 0).length;
            split.bytesOnDisk = setup.targets.reduce((sum, target) => sum + (fs.existsSync(target) ? fs.statSync(target).size : 0), 0);
            // 中止でも失敗でも、書きかけの一時ファイルは残らないこと（確定事項25）。
            split.tempLeft = setup.targets.some((target) => fs.existsSync(require('./pdf-write.js').tempPathFor(target)));
          }
        }
        if (process.env.SIGK_SMOKE_CONVERT) {
          // 省略時は一時フォルダへ。fixtures の隣に出力を散らかさない。
          const outDir = process.env.SIGK_SMOKE_CONVERT_OUT
            ? path.resolve(process.env.SIGK_SMOKE_CONVERT_OUT)
            : path.join(app.getPath('temp'), 'sigk-smoke-convert');
          fs.mkdirSync(outDir, { recursive: true });
          const inputs = process.env.SIGK_SMOKE_CONVERT.split(';').map((value) => path.resolve(value.trim())).filter((value) => value !== '');
          if (process.env.SIGK_SMOKE_CONVERT_JPEG === '1')
            inputs.push(makeSmokeJpeg(outDir));
          const output = process.env.SIGK_SMOKE_CONVERT_OUTPUT ?? 'single';
          const setup = await win.webContents.executeJavaScript(convertSetupScript(inputs, {
            paper: process.env.SIGK_SMOKE_CONVERT_PAPER ?? 'a4',
            orientation: process.env.SIGK_SMOKE_CONVERT_ORIENT ?? 'auto',
            margin: process.env.SIGK_SMOKE_CONVERT_MARGIN ?? 'normal',
            output,
            folder: outDir,
          }));
          // まとめるの保存先は画面が決めないので、ここで組む。
          const target = output === 'each' ? null : path.join(outDir, path.basename(setup.singleTarget ?? 'images.pdf'));
          // 同名確認の3択を通すため、先頭の出力先を先に空で作っておく。
          const written = output === 'each' ? setup.targets : (target === null ? [] : [target]);
          if (output === 'each' && written.length > 0)
            fs.writeFileSync(written[0], '');
          convert = await win.webContents.executeJavaScript(convertRunScript(target));
          convert.setup = setup;
          convert.outDir = outDir;
          convert.inputs = inputs;
          convert.targets = written;
          convert.onDisk = written.filter((entry) => fs.existsSync(entry) && fs.statSync(entry).size > 0).length;
          convert.bytesOnDisk = written.reduce((sum, entry) => sum + (fs.existsSync(entry) ? fs.statSync(entry).size : 0), 0);
          // 中止でも失敗でも、書きかけの一時ファイルは残らないこと（確定事項24・25）。
          convert.tempLeft = written.some((entry) => fs.existsSync(require('./pdf-write.js').tempPathFor(entry)));
        }
        if (process.env.SIGK_SMOKE_TO_IMAGE) {
          const source = path.resolve(process.env.SIGK_SMOKE_TO_IMAGE);
          // 省略時は一時フォルダへ。fixtures の隣に出力を散らかさない。
          const outDir = process.env.SIGK_SMOKE_TO_IMAGE_OUT
            ? path.resolve(process.env.SIGK_SMOKE_TO_IMAGE_OUT)
            : path.join(app.getPath('temp'), 'sigk-smoke-to-image');
          fs.mkdirSync(outDir, { recursive: true });
          const memoryBefore = memorySnapshot();
          const setup = await win.webContents.executeJavaScript(toImageSetupScript(source, {
            pages: process.env.SIGK_SMOKE_TO_IMAGE_PAGES ?? '',
            format: process.env.SIGK_SMOKE_TO_IMAGE_FORMAT ?? 'png',
            dpi: Number(process.env.SIGK_SMOKE_TO_IMAGE_DPI ?? 150),
            folder: outDir,
          }));
          // 同名確認の3択を通すため、先頭の出力先を先に空で作っておく。
          if (setup.targets.length > 0)
            fs.writeFileSync(setup.targets[0], '');
          toImage = await win.webContents.executeJavaScript(toImageRunScript());
          toImage.setup = setup;
          toImage.outDir = outDir;
          toImage.memory = { before: memoryBefore.byType, after: memorySnapshot().byType };
          toImage.onDisk = setup.targets.filter((target) => fs.existsSync(target) && fs.statSync(target).size > 0).length;
          toImage.bytesOnDisk = setup.targets.reduce((sum, target) => sum + (fs.existsSync(target) ? fs.statSync(target).size : 0), 0);
          // 先頭の出力を先頭バイトから読み直し、形式と画素数が計画どおりかを見る（完了判定4・5）。
          const first = setup.targets[0];
          if (first !== undefined && fs.existsSync(first) && fs.statSync(first).size > 0) {
            const inspected = require('./worker/image-format.js').inspectImageBytes(fs.readFileSync(first));
            toImage.firstImage = inspected.ok === true ? { kind: inspected.kind, width: inspected.width, height: inspected.height, bytes: fs.statSync(first).size } : { error: inspected.error };
          }
          // 中止でも失敗でも、書きかけの一時ファイルは残らないこと（確定事項19・20）。
          toImage.tempLeft = setup.targets.some((target) => fs.existsSync(require('./pdf-write.js').tempPathFor(target)));
        }
        // 透かし・フラット化（spec-4-5 確定事項48・49。操作列と出力は smoke-rewrite.js の頭に）。
        // 出力の省略時は一時フォルダへ。前回の出力は先に消す（書けたことを取り違えない）。
        if (process.env.SIGK_SMOKE_WATERMARK) {
          const source = path.resolve(process.env.SIGK_SMOKE_WATERMARK);
          const target = process.env.SIGK_SMOKE_WATERMARK_OUT
            ? path.resolve(process.env.SIGK_SMOKE_WATERMARK_OUT)
            : path.join(app.getPath('temp'), 'sigk-smoke-watermark.pdf');
          fs.rmSync(target, { force: true });
          watermark = await win.webContents.executeJavaScript(smokeRewrite.watermarkScript({
            source, target, ops: process.env.SIGK_SMOKE_WATERMARK_OPS ?? 'text:社外秘', stay: process.env.SIGK_SMOKE_WATERMARK_STAY === '1',
          }));
          watermark.target = target;
          if (watermark.ok === true)
            watermark.written = await smokeRewrite.inspectWatermarked(target, ROOT_DIR);
          watermark.tempLeft = fs.existsSync(require('./pdf-write.js').tempPathFor(target));
        }
        if (process.env.SIGK_SMOKE_FLATTEN) {
          const source = path.resolve(process.env.SIGK_SMOKE_FLATTEN);
          const target = process.env.SIGK_SMOKE_FLATTEN_OUT
            ? path.resolve(process.env.SIGK_SMOKE_FLATTEN_OUT)
            : path.join(app.getPath('temp'), 'sigk-smoke-flatten.pdf');
          fs.rmSync(target, { force: true });
          // SIGK_SMOKE_FLATTEN_KINDS（焼き込む種類を , で区切る）・SIGK_SMOKE_FLATTEN_PAGES（範囲）で、右の欄の選び方を通す（spec-2-5 確定事項E5）。
          flatten = await win.webContents.executeJavaScript(smokeRewrite.flattenScript({
            source, target, stay: process.env.SIGK_SMOKE_FLATTEN_STAY ?? null,
            kinds: process.env.SIGK_SMOKE_FLATTEN_KINDS ? process.env.SIGK_SMOKE_FLATTEN_KINDS.split(',') : null,
            range: process.env.SIGK_SMOKE_FLATTEN_PAGES ?? null,
          }));
          flatten.target = target;
          if (flatten.ok === true)
            flatten.written = await smokeRewrite.inspectFlattened(source, target, ROOT_DIR);
          flatten.tempLeft = fs.existsSync(require('./pdf-write.js').tempPathFor(target));
        }
        if (process.env.SIGK_SMOKE_DRAG) {
          const [from, to] = process.env.SIGK_SMOKE_DRAG.split('-').map((value) => Number(value.trim()));
          const boxes = await dispatchPageDrag(from, to);
          drag = { boxes, ...(await win.webContents.executeJavaScript(dragResultScript)) };
        }
        // 本物のドラッグ＆ドロップ（; で区切れば 1 回でまとめて落とす。smoke-drop.js）。
        if (process.env.SIGK_SMOKE_DROP) {
          await smokeDrop.dispatchDrop(win, smokeDrop.dropPaths(process.env.SIGK_SMOKE_DROP));
          drop = await win.webContents.executeJavaScript(smokeDrop.resultScript());
        }
        // 本物のキーとマウスで Esc の順と倍率を確かめる（spec-4b-7a 確定事項J。操作列は smoke-keys.js の頭に）。
        if (process.env.SIGK_SMOKE_KEYS) {
          keys = await smokeKeys.run(win, process.env.SIGK_SMOKE_KEYS);
          problems.push(...keys.problems);
        }
      } catch (err) {
        problems.push(`executeJavaScript: ${err.message}`);
      }
      let windowState = null;
      try {
        windowState = { hidden: mode.hidden, visible: win.isVisible(), ...(await win.webContents.executeJavaScript(windowStateScript)) };
      } catch (err) {
        problems.push(`windowState: ${err.message}`);
      }
      // SIGK_SMOKE_TOOLS_ZOOM=<倍率> なら、画面写真の前にツールモードの紙の倍率を変え、描き直しを待つ（docs/07 決定83。50〜300% の見た目を撮るため）。
      let toolsZoom = null;
      if (process.env.SIGK_SMOKE_TOOLS_ZOOM) {
        try {
          toolsZoom = await win.webContents.executeJavaScript(`(async () => {
            window.SigK.toolsZoom.set(${JSON.stringify(Number(process.env.SIGK_SMOKE_TOOLS_ZOOM))});
            await new Promise((resolve) => setTimeout(resolve, 2500));
            const sheet = document.querySelector('#strips .strip .strip-page .sheet');
            const board = document.querySelector('#split-board-canvas .sb-sheet');
            const image = document.querySelector('#image-strip-items .img-thumb');
            return {
              zoom: window.SigK.toolsZoom.get(), text: document.getElementById('zoom-value').value,
              sheet: sheet === null ? null : [sheet.style.width, sheet.style.height],
              board: board === null ? null : [board.style.width, board.style.height],
              image: image === null ? null : [image.getBoundingClientRect().width, image.getBoundingClientRect().height],
              grayed: ['pager', 'btn-fit-width', 'btn-fit-page', 'btn-facing', 'zoom'].filter((id) => document.getElementById(id).getAttribute('aria-disabled') === 'true'),
            };
          })()`);
        } catch (err) {
          problems.push(`toolsZoom: ${err.message}`);
        }
      }
      let screenshot = null;
      let shot = null;
      if (process.env.SIGK_SMOKE_SHOT) {
        try {
          const image = await win.webContents.capturePage();
          screenshot = path.resolve(process.env.SIGK_SMOKE_SHOT);
          fs.mkdirSync(path.dirname(screenshot), { recursive: true });
          fs.writeFileSync(screenshot, image.toPNG());
          shot = { isEmpty: image.isEmpty(), ...image.getSize() };
          // マーカーの下の文字の画面の画素（spec-4b-5b 完了判定1。画面の乗算が効いているか）。
          if (annotate?.erase?.probe)
            annotate.erase.screenPixels = smokeAnnotate.pixelsIn(image, annotate.erase.probe);
          if (shot.isEmpty)
            problems.push('capturePage: 空の画像が返りました');
        } catch (err) {
          problems.push(`capturePage: ${err.message}`);
        }
      }

      const appShell = readAppShellState(problems);

      if (memoryTimer !== null)
        clearInterval(memoryTimer);
      const created = process.getCreationTime?.() ?? null;
      const since = (mark) => (created === null || mark === null ? null : mark - created);
      const perf = perfPath === undefined ? null : {
        // 要件は「アプリ単体の起動からウィンドウ表示まで3秒以内」。
        // 起点はプロセスが作られた時刻で、Electron が教えてくれる。
        startup: {
          toLoadedMs: since(startupMarks.loaded),
          toReadyMs: since(startupMarks.ready),
          toShownMs: since(startupMarks.shown),
        },
        open: perfOpen,
        memory: {
          atRestMb: memoryAtRest?.totalMb ?? null,
          afterOpenMb: memoryAfterOpen?.totalMb ?? null,
          afterEditMb: memoryAfterEdit?.totalMb ?? null,
          peakMb: peakMemoryMb,
          byType: (memoryAfterEdit ?? memoryAfterOpen ?? memoryAtRest)?.byType ?? null,
        },
      };

      console.log(JSON.stringify({
        url: win.webContents.getURL(),
        bounds: { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y },
        title: win.getTitle(),
        appShell,
        shell,
        pdf,
        tabs,
        text,
        find,
        print,
        printPdf,
        pages,
        save,
        sourceChanged,
        abnormal,
        scroll,
        measure,
        merge,
        split,
        convert,
        toImage,
        annotate,
        imageEdit,
        pageRepaint,
        tabRepaint,
        facing,
        launch,
        drag,
        drop,
        watermark,
        flatten,
        keys,
        perf,
        window: windowState,
        toolsZoom,
        screenshot,
        shot,
        problems,
      }));
      // destroy ではなく close を使う。設定の保存を通す経路と同じにするため。
      //
      // ただし未保存の確認は飛ばす（spec-1-5 確定事項56）。起動確認は編集を
      // する経路（SIGK_SMOKE_PAGES）を持つので、そのまま閉じると確認の
      // ダイアログが出たまま誰も押さず、いつまでも終わらない。
      allowClose = true;
      win.close();
    }, 1500);
  });
}

function start() {
  startupMarks.ready = Date.now();
  const userData = app.getPath('userData');
  errorLog = createErrorLog({ dir: path.join(userData, 'logs') });
  errorCapture.attach(errorLog);
  watchChildren(app, logError);
  settings = createSettingsStore({ dir: userData, onError: logError });
  settings.load();
  preferences = createPreferencesHost({ settings, logError, notify: (snapshot) => mainWindow?.webContents.send('preferences:changed', snapshot) });
  // 画像はワーカーで PDF に組み立ててから開く（spec-7-1 確定事項A4）。taskRunner はこのすぐ下で作るので、呼ぶときに引く。
  // クリップボードの画像（spec-7-8 確定事項NT8）も同じワーカーで組み立てる。起動確認では、ユーザーのクリップボードの代わりに
  // SIGK_SMOKE_CLIPBOARD の画像を使う（NT12。clipboardFor）。
  let imageOpenSerial = 0;
  const runImageOpen = (spec) => {
    imageOpenSerial += 1;
    return taskRunner.run(`image-open-${imageOpenSerial}`, spec);
  };
  const imageOpener = createImageOpener({ run: runImageOpen, onError: logError });
  clipboardImage = createClipboardImageReader({ clipboardLike: clipboardFor(process.env, clipboard), run: runImageOpen, onError: logError });
  fileIo = createFileIo({ dialog, onError: logError, readImage: (filePath) => imageOpener.read(filePath) });
  imageIo = createImageIo({ dialog, onError: logError });
  // ワーカーは asar の中からでも fork できる（spec-1-6 事前調査 A で実測）。
  // require ではなくパスで渡すので、配布物への入れ忘れは
  // test/dist-files.test.js が入口として見張っている。
  taskRunner = createTaskRunner({
    utilityProcess,
    workerPath: path.join(ROOT_DIR, 'worker', 'pdf-task.js'),
    onError: logError,
  });

  closeGuard = createCloseGuard({ dialog, logError });

  protocol.handle(APP_SCHEME, createAppProtocolHandler(ROOT_DIR));
  applySecurity(session.defaultSession);
  buildAppMenu();
  registerIpc();
  const smokeMode = smokeWindowMode(process.env);
  mainWindow = createMainWindow({ hidden: smokeMode.hidden });

  if (smokeMode.smoke)
    installSmokeCheck(mainWindow, smokeMode);

  // 1つ目のプロセス自身の引数も同じ経路に載せる。
  queueLaunch(process.argv);
}

app.on('web-contents-created', (_event, contents) => hardenWebContents(contents));
// before-quit は、ウインドウを閉じる前の確認より先に来る。ここでワーカーを止めると、確認で終了をやめても保存が打ち切られるので、
// 印を付けるだけにする（docs/07 決定113 ⑤）。
app.on('before-quit', () => {
  quitting = true;
});

// ウインドウを閉じ終えた後。残っているワーカーを止め、書きかけの一時ファイルを消すまで待ってから終える。元のファイルは変わらない。
app.on('will-quit', (event) => {
  if (workersStopped || (imageWrites.size === 0 && taskRunner?.hasWork() !== true))
    return;
  event.preventDefault();
  // 画像は途中で止められないので、書き終わるまで待つ（1 枚分）。
  Promise.all([taskRunner?.stopAll({ timeoutMs: 3000 }), Promise.allSettled([...imageWrites])]).then(() => {
    workersStopped = true;
    app.quit();
  });
});

app.on('window-all-closed', () => app.quit());

process.on('uncaughtException', (err) => {
  logError({ message: '捕捉されない例外', stack: err.stack, context: { where: 'main' } });
});
process.on('unhandledRejection', (reason) => {
  logError({ message: '処理されない拒否', stack: reason?.stack, context: { where: 'main', reason: String(reason) } });
});

// 2つ目以降のプロセスは窓を開かず、引数だけを1つ目へ渡して終わる（確定事項80）。
//
// **`app.quit()` ではなく `app.exit(0)` で終わる**（spec-5-1 確定事項6）。引数の転送は
// requestSingleInstanceLock の中で済んでいる。`app.quit()` は Chromium の準備を待ってから
// 終わるので、右クリックで 10 個選ぶと 10 本が約 2 秒ずつ残った（事前調査 A4。exit なら約 0.6 秒）。
// ロックを取る位置を前へ出しても約 20ms しか縮まないので、位置は動かさない。
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    queueLaunch(argv);
    if (mainWindow === null)
      return;
    if (mainWindow.isMinimized())
      mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(start);
}
