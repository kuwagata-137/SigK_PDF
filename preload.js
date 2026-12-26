'use strict';

// sandbox: true のため Node の API は使えない（自分のほかのファイルも require できないので、分けずにここへ並べる）。
// ipcRenderer の橋渡しだけを担う。実際に動く API だけを公開する。中身のない口を先に並べない。

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('appInfoAPI', {
  available: true,
  get: () => ipcRenderer.invoke('app:info'),
});

contextBridge.exposeInMainWorld('appLogAPI', {
  available: true,
  error: (entry) => ipcRenderer.invoke('log:error', entry),
});

contextBridge.exposeInMainWorld('pdfAPI', {
  available: true,
  // ネイティブの「開く」ダイアログ。{ ok, path, name, size, bytes } / { canceled } / { error }
  open: () => ipcRenderer.invoke('pdf:open'),
  // パス指定で読む。{ ok, ... } / { error }
  read: (filePath) => ipcRenderer.invoke('pdf:read', filePath),
  // 開いているファイルの紙全体の大きさ（MediaBox）をワーカーで読む（spec-4b-6a 確定事項9）。spec は { source, expect: { size, mtimeMs } }。
  // { ok: true, boxes: [[x1, y1, x2, y2] | null, ...] } / { ok: false, reason: 'invalid' | 'changed' | 'unreadable' | 'timeout' }
  readBoxes: (spec) => ipcRenderer.invoke('pdf:readBoxes', spec),

  // ドロップされた File から実際のパスを取る（spec-1-2 確定事項6）。File.path は Electron 32 で削除されたため、webUtils が唯一の経路
  // （sandbox: true の preload でも使える）。ドロップ由来でない File には '' が返る。例外は握って null にし、
  // 呼び出し側が「パスが取れなかった」1本の分岐で扱えるようにする。
  pathForFile: (file) => {
    try {
      const filePath = webUtils.getPathForFile(file);
      return typeof filePath === 'string' && filePath.length > 0 ? filePath : null;
    } catch {
      return null;
    }
  },

  // メニューの「開く」（Ctrl+O）と「最近使ったファイル」から届く合図。
  // パスが付いていればそれを開き、無ければダイアログを出す。
  // 開く処理はレンダラー側に1本だけ持つ（spec-1-2 確定事項18）。
  onOpenRequest: (callback) => {
    ipcRenderer.removeAllListeners('pdf:openRequest');
    ipcRenderer.on('pdf:openRequest', (_event, filePath = null) => callback(filePath));
  },

  // メニューの「文書情報」（Ctrl+I）から届く合図。
  onDocInfoRequest: (callback) => {
    ipcRenderer.removeAllListeners('pdf:docInfoRequest');
    ipcRenderer.on('pdf:docInfoRequest', () => callback());
  },

  // メニューの「ヘルプ」→「使い方」から届く合図（spec-4b-7b 確定事項A4）。
  onHelpRequest: (callback) => {
    ipcRenderer.removeAllListeners('pdf:helpRequest');
    ipcRenderer.on('pdf:helpRequest', () => callback());
  },

  // 保存先を選ばせる（spec-1-6 確定事項25）。{ path } / { canceled }。
  pickSavePath: (options) => ipcRenderer.invoke('pdf:pickSavePath', options),
  pickInsertSource: (options) => ipcRenderer.invoke('pdf:pickInsertSource', options),
  // 結合する PDF をまとめて選ばせる（spec-2-1 確定事項9）。{ paths } / { canceled }。
  pickMergeSources: (options) => ipcRenderer.invoke('pdf:pickMergeSources', options),
  // ツールモードの帯の受け口で、開く PDF をまとめて選ばせる（spec-2-5 確定事項D7）。{ paths } / { canceled }。
  pickOpenSources: (options) => ipcRenderer.invoke('pdf:pickOpenSources', options),
  // 出力先に同名があるか（spec-2-1 確定事項28）。{ ok, exists }。
  exists: (filePath) => ipcRenderer.invoke('pdf:exists', filePath),
  // 大きさと更新日時だけを読む（spec-2-2b 確定事項D7）。{ ok, size, mtimeMs } / { error }。
  stat: (filePath) => ipcRenderer.invoke('pdf:stat', filePath),
  // 出力フォルダを選ばせる（spec-2-2 確定事項14）。{ path } / { canceled }。
  pickFolder: (options) => ipcRenderer.invoke('pdf:pickFolder', options),
  // 画像→PDF の受け口で、PDF と変換する画像をまとめて選ばせる（spec-2-5 確定事項H10）。{ paths } / { canceled }。
  pickConvertSources: (options) => ipcRenderer.invoke('pdf:pickConvertSources', options),
  // 画像の形式と画素数を先頭バイトから読む（spec-3-1 確定事項4）。
  // { ok, kind, width, height, name, size } / { error }。
  inspectImage: (filePath) => ipcRenderer.invoke('pdf:inspectImage', filePath),
  // 透かしにする画像（PNG・JPEG）を 1 本選ばせる（spec-4-5 確定事項35）。{ path } / { canceled }。
  pickWatermarkImage: (options) => ipcRenderer.invoke('pdf:pickWatermarkImage', options),
  // 透かしの画像を丸ごと読む（プレビュー用。spec-4-5 確定事項36）。
  // { ok, kind, width, height, name, size, bytes } / { error, kind? }。
  readWatermarkImage: (filePath) => ipcRenderer.invoke('pdf:readWatermarkImage', filePath),

  // メニューの「保存」「名前を付けて保存…」（Ctrl+S / Ctrl+Shift+S）から届く合図。レンダラーの keydown には頼らない。
  // viewer-controls.js の handleKey が ctrlKey で早期 return するためで、accelerator で受けるほうが確実である（確定事項39）。
  // mode は 'save' か 'saveAs'。
  onSaveRequest: (callback) => {
    ipcRenderer.removeAllListeners('pdf:saveRequest');
    ipcRenderer.on('pdf:saveRequest', (_event, mode) => callback(mode));
  },
});

// 重い処理をワーカーへ出す口（spec-1-6 確定事項1〜10）。taskId はレンダラーが決める。run() が終わるのを待たずに cancel() を
// 押せるようにするためで、メイン側が採番すると「まだ id を知らないのに中止したい」が起こる。
contextBridge.exposeInMainWorld('taskAPI', {
  available: true,
  // { ok, ... } / { canceled: true } / { changed: true, current } / { error }
  run: (taskId, spec) => ipcRenderer.invoke('task:run', taskId, spec),
  cancel: (taskId) => ipcRenderer.invoke('task:cancel', taskId),
  // { taskId, phase, label, step, total }
  onProgress: (callback) => {
    ipcRenderer.removeAllListeners('task:progress');
    ipcRenderer.on('task:progress', (_event, progress) => callback(progress));
  },
});

// エクスプローラーからの起動要求（docs/03 第3章・spec-1-6 確定事項77・80）。
// **onLaunch を呼んでから ready() を送ること。**購読を始める前にメインが送ると取りこぼす。メイン側は ready を受けるまで要求を溜めている。
contextBridge.exposeInMainWorld('shellAPI', {
  available: true,
  // { intent: 'open'|'merge'|'split'|'toPdf'|'editImage', paths: string[], batch: { id, first } }
  onLaunch: (callback) => {
    ipcRenderer.removeAllListeners('shell:launch');
    ipcRenderer.on('shell:launch', (_event, request) => callback(request));
  },
  ready: () => ipcRenderer.send('shell:ready'),
  // エクスプローラーでそのファイルを選択した状態で開く（spec-2-2 確定事項30）。
  // { ok }。実在するファイルのときだけ開く。
  showInFolder: (filePath) => ipcRenderer.invoke('shell:showInFolder', filePath),
});

// 画面の見た目を覚える（spec-1-3 確定事項31〜35）。覚えるのはモードとサイドパネルの開閉・幅の3つだけで、
// サムネイルのスクロール位置のようなタブごとの一時的な状態は settings.json に置かない。
contextBridge.exposeInMainWorld('settingsAPI', {
  available: true,
  getUi: () => ipcRenderer.invoke('settings:getUi'),
  setUi: (patch) => ipcRenderer.invoke('settings:setUi', patch),
});

// 設定の窓の値（spec-6-1 タスク E の確定事項E-4）。get・set は { ok, preferences, available: { last, fixed } } を返す。
// onChanged は、メインが「最後に書き出したフォルダ」を覚えたときなどに同じ形で呼ばれる。
contextBridge.exposeInMainWorld('preferencesAPI', {
  available: true,
  get: () => ipcRenderer.invoke('preferences:get'),
  set: (patch) => ipcRenderer.invoke('preferences:set', patch),
  onChanged: (callback) => ipcRenderer.on('preferences:changed', (_event, snapshot) => callback(snapshot)),
  // メニュー「ファイル」→「設定…」（Ctrl＋,）から届く合図と、窓の［Windows の設定を開く］（メニュー「ヘルプ」の「既定のアプリの設定…」と同じ所）。
  onOpenRequest: (callback) => {
    ipcRenderer.removeAllListeners('preferences:openRequest');
    ipcRenderer.on('preferences:openRequest', () => callback());
  },
  openDefaultApps: () => ipcRenderer.invoke('preferences:openDefaultApps'),
});

// 未保存の編集を持ったまま終了しようとしたときの往復（spec-1-5 確定事項56）。
// 確認のダイアログはアプリ内の <dialog> なので、レンダラーでしか出せない。
// メイン側は「未保存があるか」だけを持ち、無ければ従来どおり素通りで閉じる。
contextBridge.exposeInMainWorld('appCloseAPI', {
  available: true,
  // 未保存のタブ数を知らせる。返事は要らない。
  setDirty: (count) => ipcRenderer.send('app:dirty', count),
  // 画面の中で書き出しが走っているか（PDF→画像など。ワーカーの処理はメインが知っている）。
  setBusy: (busy) => ipcRenderer.send('app:busy', busy === true),
  // 終了しようとしている合図。
  onCloseRequest: (callback) => {
    ipcRenderer.removeAllListeners('app:closeRequest');
    ipcRenderer.on('app:closeRequest', () => callback());
  },
  // 聞いた結果。true なら閉じてよい。
  confirm: (ok) => ipcRenderer.invoke('app:closeConfirm', ok),
});

// テキストの書き込みに使えるフォント（版 1.5.0 の③。renderer/text-fonts.js の setAvailable へ渡す）。[{ id, bold }]。
contextBridge.exposeInMainWorld('fontsAPI', {
  available: true,
  list: () => ipcRenderer.invoke('fonts:list'),
});

// ウインドウのフルスクリーン（版 1.5.0 の①。フルスクリーンモード。renderer/fullscreen-mode.js）。
contextBridge.exposeInMainWorld('windowAPI', {
  available: true,
  // ウインドウを画面全体に広げる（true）・戻す（false）。{ ok, fullScreen }。
  setFullScreen: (on) => ipcRenderer.invoke('window:setFullScreen', on === true),
  // Windows の操作などでフルスクリーンが変わった時（true・false）。
  onFullScreenChanged: (callback) => {
    ipcRenderer.removeAllListeners('window:fullScreenChanged');
    ipcRenderer.on('window:fullScreenChanged', (_event, on) => callback(on === true));
  },
});

// 印刷（spec-1-4 確定事項30・spec-7-7）。レンダラーが印刷用のコンテナへ用紙 1 枚ぶんずつの画像を並べてから print を呼ぶ。
// 実際に紙へ送るのはメイン側の webContents.print() で、印刷画面の［印刷］は silent: true で選んだプリンターへ直接送る。
// レンダラーの window.print() を使わないのは、オプションを渡せず結果（成功・取り消し・失敗）も受け取れないためである（確定事項29）。
contextBridge.exposeInMainWorld('printAPI', {
  available: true,
  print: (options) => ipcRenderer.invoke('print:run', options),
  // { ok: true, printers: [{ name, displayName }], defaultName }。defaultName は取得できない時 null。
  listPrinters: () => ipcRenderer.invoke('print:listPrinters'),
  // 選んだプリンターの用紙・印刷可能領域（µm）・両面・カラーの初期値。取得できない時は A4 の初期値（ok: false）。
  printerConfig: (name) => ipcRenderer.invoke('print:printerConfig', name),
  // ［プロパティ(P)］。印刷設定の画面を開き、閉じたら取り直した初期値を返す（質問 PR1 案A）。
  openPreferences: (name) => ipcRenderer.invoke('print:openPreferences', name),
});

// 注釈の辞書の読み戻し（spec-4b-1a 確定事項20〜22）。pdf.js が返さない欄（/CA・/IC・/BE・/RD など）を、
// 開いたファイルの注釈についてワーカーで読む。通知バーも「実行中」の表示も出さない。
contextBridge.exposeInMainWorld('annotationAPI', {
  available: true,
  // spec は { source, expect: { size, mtimeMs }, refs: ['12R', ...] }。
  // { ok: true, details: { '12R': {...} } } / { ok: false, reason: 'invalid' | 'changed' | 'unreadable' | 'timeout' }
  readDetails: (spec) => ipcRenderer.invoke('annotation:readDetails', spec),
});

// PDF→画像の書き出し（spec-3-3 確定事項19）。描くのはレンダラー（pdf.js の canvas）で、ここは 1 ページぶんのバイト列をファイルに
// 書くだけである。ほかのツールと向きが逆になる理由は worker/op-convert.js の頭にある。
contextBridge.exposeInMainWorld('imageAPI', {
  available: true,
  // { ok, path, bytes } / { error }
  // options は { makeBackup, expect }（画像のタブの上書き保存。spec-7-1 確定事項B1）。PDF→画像は渡さない。
  write: (target, bytes, options) => ipcRenderer.invoke('image:write', target, bytes, options),
  // 「変換する画像」の帯のサムネイル（spec-2-5 確定事項H5）。{ ok, url, width, height } / { error }
  // size は長い辺の px（ツールモードの紙の倍率で大きくする。docs/07 決定83）。メインが 208px 刻み・上限 624px に収める。
  thumbnail: (filePath, size) => ipcRenderer.invoke('image:thumbnail', filePath, size),
});

// 空のタブで Ctrl+V を押したときに、クリップボードの画像を開く（spec-7-8 確定事項NT6〜NT8）。画像はメインが PDF に組み立てて返す。
contextBridge.exposeInMainWorld('clipboardAPI', {
  available: true,
  // { ok, path: null, name: null, size, mtimeMs: null, bytes, image: { kind, frames } } / { empty: true }（画像が無い）/ { error }
  readImage: () => ipcRenderer.invoke('clipboard:readImage'),
});

// 最近使ったファイル（spec-1-2 確定事項8〜10）。実体は settings.json にあり、
// メニューの再構築もメイン側が持つ。レンダラーは一覧を読んで描くだけ。
contextBridge.exposeInMainWorld('recentAPI', {
  available: true,
  list: () => ipcRenderer.invoke('recent:list'),
  add: (entry) => ipcRenderer.invoke('recent:add', entry),
  remove: (filePath) => ipcRenderer.invoke('recent:remove', filePath),
});
