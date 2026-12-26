(function (root) {
  'use strict';

  // 開いている文書の束。開く経路はここに1本だけ集める（spec-1-2 確定事項18）。
  //
  // 画面に映るのは常に1文書で、それを持っているのは viewer.js である。
  // 非アクティブなタブは session（文書・寸法・倍率・読み位置）だけを抱え、
  // canvas は持たない（確定事項1）。アクティブなタブの session は null で、
  // 実体は viewer が握っている。この非対称が分かりにくいので、出し入れは
  // stash() と restore() の2つに閉じてある。
  //
  // 空のタブ（ファイルを開いていないタブ。spec-7-8 確定事項NT1〜NT5・NT10）は { blank: true } のタブで、文書を持たない
  // （session も error も null）。タブバーの「＋」で開き、同時に 1 枚だけにする。帯・ツール・終了の確認が使う一覧（list）には入れず、
  // 上限の判定（count・isFull）には数える。空のタブを映している間に開いたファイルは、空のタブの位置に置き換える（NT4。openSource）。
  // 映している間の画面（［ファイルを開く］と案内文）と Ctrl+V は new-tab.js が担当する。

  const MAX_TABS = 20;
  const TITLE = 'SigK PDF';
  // 空のタブのタブ名（spec-7-8 確定事項NT1）と、タブのツールチップ（NT11）。名前の無い PDF のタブのツールチップは spec-2-5 J5。
  const BLANK_NAME = '新しいタブ';
  const BLANK_TIP = 'ファイルを開くか、Ctrl+V でクリップボードの画像を貼り付けるための空のタブです。';
  const UNTITLED_PDF_TIP = 'まだファイルとして保存していない新しい PDF です。';
  const UNTITLED_IMAGE_TIP = 'まだファイルとして保存していない画像です。';

  const state = {
    list: [],
    activeId: null,
    nextId: 1,
    // 文書を読み込んでいる途中の数（前のタブを退かせたまま、activeId が null の間）。帯の操作はこの間止める（spec-2-5 危ない所）。
    opening: 0,
    // 読み込みの終わりを待つ約束（whenIdle）と、読み込みの途中に選ばれたタブ（docs/07 決定112 ④）。
    idle: null,
    wanted: null,
    // パスで開いている途中の読み込み（パスの鍵 → Promise）。同じファイルを続けて開いてもタブを 2 枚にしない（openPath）。
    pending: new Map(),
    // withActive でほかのタブを一時的に映している間の深さ。✂ の盤はこの間の映し替えを、帯が替わったとは受け取らない（選択を外さない）。
    borrowing: 0,
  };

  let el = null;

  function viewer() {
    return root.SigK.viewer;
  }

  // Windows のパスは大文字小文字を区別しない。recent-documents.js と同じ規則。
  function pathKey(filePath) {
    return typeof filePath === 'string' ? filePath.replace(/\//g, '\\').toLowerCase() : null;
  }

  function find(id) {
    return state.list.find((tab) => tab.id === id) ?? null;
  }

  // そのパスを開いているタブ。開く経路（確定事項4）と書き出す先の検査が同じ規則で引く。
  function tabFor(filePath) {
    const key = pathKey(filePath);
    return key === null ? null : state.list.find((tab) => pathKey(tab.path) === key) ?? null;
  }

  function indexOf(id) {
    return state.list.findIndex((tab) => tab.id === id);
  }

  function describe(tab) {
    return { id: tab.id, path: tab.path, name: tab.name, active: tab.id === state.activeId };
  }

  function blankTab() {
    return state.list.find((tab) => tab.blank === true) ?? null;
  }

  // 映しているタブが空のタブか（spec-7-8 確定事項NT2・NT6）。
  function isBlankActive() {
    return find(state.activeId)?.blank === true;
  }

  // 開いているファイルのタブの一覧。空のタブは帯にもツールの対象にもならないので入れない（spec-7-8 確定事項NT10）。
  function list() {
    return state.list.filter((tab) => tab.blank !== true).map(describe);
  }

  // 書き出す先がタブで開いているかを、書き出す側が確かめる口（output-target.js）。
  // 見つかれば list() と同じ形で返す。
  function findByPath(filePath) {
    const tab = tabFor(filePath);
    return tab === null ? null : describe(tab);
  }

  // そのタブに未保存の編集があるか（spec-1-5 確定事項49）。
  //
  // 映しているタブの plan は viewer が握っており、ほかのタブのぶんは
  // session の中にある。この非対称は塊② からの作りで、ここでも同じ形になる。
  function isTabDirty(tab) {
    if (tab === null || tab === undefined)
      return false;
    if (tab.id === state.activeId)
      return root.SigK.viewer?.isDirty() === true;
    if (tab.session === null || tab.session === undefined)
      return false;
    // 名前の無い帯（新しい帯）は、ファイルになるまでいつも保存していない（spec-2-5 確定事項I4。viewer.isDirty と同じ）。
    if (tab.session.file?.untitled === true)
      return true;
    // 保存したあとは「保存した並びと同じか」で決める（spec-1-6 確定事項27）。
    // 注釈の編集も同じ（spec-4-1 確定事項19）。
    const saved = tab.session.savedPlan
      ?? root.SigK.pagePlan.createPlan(tab.session.basePages?.length ?? 0);
    return !root.SigK.pagePlan.samePlan(tab.session.plan ?? [], saved)
      || !root.SigK.annotationState.sameAnnots(tab.session.annots, tab.session.savedAnnots);
  }

  function isDirty(id) {
    return isTabDirty(find(id));
  }

  // アクティブなタブの中身を viewer から引き取る。切り替えの前に必ず呼ぶ。
  // 直前までアクティブだった id を返す（開くのに失敗したとき元へ戻すため）。
  function stash() {
    const previous = state.activeId;
    if (previous === null)
      return null;
    // 開いているテキストの入力欄は、この文書のものとして確定してから引き取る（spec-4-2 確定事項8）。
    root.SigK.annotate?.finishEditing();
    // 押したまま替えた押下は捨てる（替えた先のタブに置かないため。spec-4b-7a 点検の直し）。
    root.SigK.annotatePress?.reset();
    const tab = find(previous);
    // 見えているページとサムネイルの絵を残し、戻った時に新しい絵を描き終えるまで表示する（決定100 ①）。
    const session = viewer().detach({ keep: tab !== null });
    if (tab !== null)
      tab.session = session;
    state.activeId = null;
    return previous;
  }

  // 退避しているタブのうち、その文書を持つもの（spec-4b-1a 確定事項29）。
  function tabHolding(doc) {
    if (doc === null || doc === undefined)
      return null;
    return state.list.find((tab) => tab.session !== null && tab.session !== undefined && tab.session.doc === doc) ?? null;
  }

  // 読み込みが終わった注釈を、退避しているタブへ入れる。タブへ戻ると viewer.attach が映す。
  function deliverImported(doc, imported) {
    const tab = tabHolding(doc);
    if (tab === null)
      return false;
    tab.session.imported = imported;
    root.SigK.strips?.sync();
    return true;
  }

  // タブの中身を、映しているかどうかを問わずに覗く（ツールモードの帯。spec-2-5 確定事項D8）。値は参照のまま返すので、
  // 受け取った側は書き換えない。無い id は null、開けなかったタブ・中身がまだ無いタブは { error }（理由の文。無ければ null）。
  function peek(id) {
    const tab = find(id);
    if (tab === null)
      return null;
    const view = tab.id === state.activeId ? viewer().peek() : tab.session;
    if (view === null || view === undefined)
      return { error: tab.error };
    const { doc, file, basePages, plan, savedPlan, annots, savedAnnots, imported, inserts, sizes } = view;
    return { doc, file, basePages, plan, savedPlan, annots, savedAnnots, imported, inserts, sizes, error: null };
  }

  // タブの並びを替える（帯の［↑］［↓］。spec-2-5 確定事項D4）。ids は今のタブ（空のタブを除く。list と同じ）の id をちょうど 1 回ずつ
  // 並べたもの。映しているタブは変えない。空のタブは帯にならないので、元の位置に残す（spec-7-8 確定事項NT10）。
  function reorder(ids) {
    const files = state.list.filter((tab) => tab.blank !== true);
    if (!Array.isArray(ids) || ids.length !== files.length || new Set(ids).size !== ids.length || !ids.every((id) => files.some((tab) => tab.id === id)))
      return false;
    if (ids.every((id, index) => files[index].id === id))
      return false;
    const next = ids.map(find);
    const blankAt = state.list.findIndex((tab) => tab.blank === true);
    if (blankAt !== -1)
      next.splice(blankAt, 0, state.list[blankAt]);
    state.list = next;
    render();
    return true;
  }

  function restore(tab) {
    if (tab === null || tab === undefined)
      return false;
    state.activeId = tab.id;
    // 開けなかったタブは session を持たない。理由をもう一度出す（確定事項19）。
    // 空のタブも session を持たず、error も null なので、ここで「文書が開かれていません」の画面に戻る。空のタブの画面（［ファイルを開く］と
    // 案内文）は、続く render の中で new-tab.js が表示する（spec-7-8 確定事項NT2）。
    if (tab.session === null) {
      viewer().setMessage(tab.error ?? viewer().EMPTY_MESSAGE);
      if (tab.error !== null)
        reportInTools(tab.error);
      return false;
    }
    viewer().attach(tab.session);
    tab.session = null;
    return true;
  }

  // ---- 表示 ----

  // タブのツールチップの説明（spec-2-5 J5）。名前とフルパスで、まだ場所が無いタブ（名前の無い PDF・貼り付けた画像・空のタブ）は、
  // その旨を表示する（spec-7-8 確定事項NT11）。
  function tipOf(tab) {
    if (tab.blank === true)
      return BLANK_TIP;
    const file = peek(tab.id)?.file;
    if (file?.untitled !== true)
      return tab.path ?? tab.name;
    return file.image === undefined || file.image === null ? UNTITLED_PDF_TIP : UNTITLED_IMAGE_TIP;
  }

  function makeTabNode(tab) {
    const node = el.doc.createElement('div');
    const classes = ['tab'];
    if (tab.id === state.activeId)
      classes.push('active');
    if (tab.error !== null)
      classes.push('failed');
    if (tab.blank === true)
      classes.push('blank');
    node.className = classes.join(' ');
    node.dataset.tabId = String(tab.id);
    root.SigK.tipContent.text(node, tab.name, tipOf(tab));

    const name = el.doc.createElement('span');
    name.className = 'name';
    name.textContent = tab.name;

    // × と未保存の点は絵だけなので、読み上げの名前（aria-label）を付ける（J3）。
    const close = el.doc.createElement('span');
    close.className = 'x';
    close.dataset.tip = 'tab.close';
    close.setAttribute('role', 'button');
    close.setAttribute('aria-label', 'タブを閉じる');
    close.replaceChildren(root.SigK.icons.create(el.doc, 'close', { size: 11, strokeWidth: 2 }));

    // 未保存の点（確定事項49）。CSS は Phase 0 からあったが、dirty になる
    // 経路が無かったので実装は塊④ が初めてである。
    if (isTabDirty(tab)) {
      const dot = el.doc.createElement('span');
      dot.className = 'dirty';
      dot.dataset.tip = 'tab.dirty';
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', '保存していない変更あり');
      node.replaceChildren(dot, name, close);
      return node;
    }

    node.replaceChildren(name, close);
    return node;
  }

  // タイトルバーに出す名前（確定事項14）。document.title を書き換えると
  // Electron が page-title-updated で拾うため、IPC を増やさずに済む。
  function syncTitle() {
    const tab = find(state.activeId);
    el.doc.title = tab === null ? TITLE : `${tab.name} — ${TITLE}`;
  }

  // 上限まで開くとタブバーの幅を超える（20枚 × 最小 96px = 1920px）。
  // Ctrl+Tab で画面外のタブへ移ったとき、選ばれているタブが見えないままに
  // ならないよう寄せる（spec-1-2 確定事項21）。
  function revealActive() {
    const node = el.bar.querySelector('.tab.active');
    // jsdom は scrollIntoView を実装しない。画面テストで落とさないため確かめる。
    if (node === null || typeof node.scrollIntoView !== 'function')
      return false;
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }

  function render() {
    if (el === null)
      return;
    const nodes = state.list.map(makeTabNode);
    // 「＋」は Phase 0 から index.html にある。並べ替えても最後に残す。
    if (el.add !== null) {
      el.add.removeAttribute('aria-disabled');
      nodes.push(el.add);
    }
    el.bar.replaceChildren(...nodes);
    revealActive();
    syncTitle();
    syncEmptyView();
    // ツールモードの帯と右の欄も、タブを描き直すここから合わせる（並び・選択・未保存の印。spec-2-5 確定事項D1〜D4・E2）。
    root.SigK.strips?.sync();
    root.SigK.toolPane?.sync();
  }

  // 文書の無い時の画面（空のタブの画面と、最近使ったファイルの一覧）を、映しているタブに合わせる（spec-7-8 確定事項NT2）。
  // render のほか、空のタブの位置でファイルを読み込み始めた時にも呼ぶ（読み込んでいる間は「読み込んでいます…」を表示する）。
  function syncEmptyView() {
    root.SigK.newTab?.sync();
    root.SigK.recentPanel?.sync();
  }

  // ---- 開く ----

  // 開けなかった理由。ツールモードではページビューがツールの画面の下に隠れて見えないので、帯にも出す（決定80）。
  // ツールモードの帯は、続けて別のタブを開いても消えない（viewer.js の resetView）。
  function reportInTools(text) {
    if (root.SigK.tools?.isToolsMode() === true)
      root.SigK.viewBanner.show(text);
  }

  // 空のタブの画面は「文書が開かれていません」の文言欄（#view-message）を隠しているので、開けなかった理由などは通知バーに表示する
  // （spec-7-8 確定事項NT2。文書を映している時と同じ。spec-1-2 確定事項20）。
  function messageFor(text) {
    if (isBlankActive()) {
      root.SigK.viewBanner.show(text);
      return;
    }
    viewer().setMessage(text);
    reportInTools(text);
  }

  async function rememberRecent(source) {
    const api = root.recentAPI;
    if (!api || api.available !== true || typeof source.path !== 'string')
      return;
    try {
      await api.add({ path: source.path, name: source.name, openedAt: new Date().toISOString() });
      // 一覧の控えが古いままにならないよう読み直す。次にタブを全部閉じたとき、
      // いま開いたファイルが履歴の先頭に出ていてほしい。
      await root.SigK.recentPanel?.refresh();
    } catch {
      // 履歴が残らなくても、文書は開けている。ここで止めない。
    }
  }

  // タブが上限まで開いているか（spec-6-1 確定事項D-7）。空のタブも 1 枚に数える。ただし映している空のタブは、開いたファイルのタブに
  // 置き換わるので数えない（spec-7-8 確定事項NT4・NT10）。
  function isFull() {
    return state.list.length - (isBlankActive() ? 1 : 0) >= MAX_TABS;
  }

  // タブが上限まで開いていたら断る（true）。ファイルを読む前・［開く］の窓を出す前に呼ぶ（spec-6-1 確定事項D-7。前は読んでから断っていた）。
  function refuseCrowded() {
    if (!isFull())
      return false;
    messageFor(`タブは ${MAX_TABS} 個まで開けます。タブが多すぎるので、使わないタブを閉じてください。`);
    return true;
  }

  async function forgetRecent(filePath) {
    const api = root.recentAPI;
    if (!api || api.available !== true || typeof filePath !== 'string')
      return;
    try {
      await api.remove(filePath);
    } catch {
      // 同上。
    }
  }

  function beginOpening() {
    state.opening += 1;
    state.idle = Promise.withResolvers();
  }

  function endOpening() {
    state.opening -= 1;
    state.idle.resolve();
  }

  // 読み込みが終わるのを待つ。終わった直後に次の読み込みが始まることがあるので、呼ぶ側は isOpening を見直す。
  function whenIdle() {
    return state.opening > 0 ? state.idle.promise : Promise.resolve();
  }

  // 読み込みの途中に選ばれたタブへ切り替える。
  function activateWanted() {
    const id = state.wanted;
    state.wanted = null;
    if (id !== null)
      activate(id);
  }

  // 読み込み結果（{ ok, path, name, size, bytes } / { error }）を1枚のタブにする。
  // ファイルは 1 つずつ読み込む。重ねると、あとの読み込みが前の読み込みを追い越し、タブと中身が食い違う（docs/07 決定112 ④）。
  // call は呼び出しごとの控え（取りやめたら canceled を立てる）。runOpenCommand と tool-handoff.js の openOne が渡す。
  async function openSource(source, call = null) {
    while (state.opening > 0)
      await whenIdle();
    if (source?.error !== undefined) {
      messageFor(source.error);
      return false;
    }

    // 同じファイルは2枚にしない（確定事項4）。空のタブを映していても、そのタブへ切り替え、空のタブは残す（spec-7-8 確定事項NT4）。
    const existing = tabFor(source.path);
    if (existing !== null) {
      activate(existing.id);
      return true;
    }

    if (refuseCrowded())
      return false;

    // 空のタブを映していたら、作るタブ（開けなかったタブも）を空のタブの位置に置く（spec-7-8 確定事項NT4）。読み込んでいる間は
    // 空のタブの画面を隠し、「読み込んでいます…」を表示する。
    const blank = isBlankActive() ? find(state.activeId) : null;
    const previous = stash();
    if (blank !== null)
      syncEmptyView();
    let opened;
    beginOpening();
    try {
      opened = await viewer().open(source);
    } finally {
      endOpening();
    }

    // パスワードの入力を取りやめたときだけは、タブを作らずに戻す
    // （spec-1-6 確定事項68）。失敗ではないので、出す理由が無い。
    if (!opened && viewer().openCanceled() === true) {
      if (call !== null)
        call.canceled = true;
      restore(find(previous));
      render();
      activateWanted();
      return false;
    }

    // 開けなくてもタブは作る（確定事項19）。ページビューには理由が出ている。
    // 作らずに前のタブへ戻すと、その理由が上書きされて消えてしまう。
    const tab = {
      id: state.nextId,
      path: source.path ?? null,
      name: source.name ?? '（名前なし）',
      session: null,
      error: opened ? null : viewer().getMessage(),
    };
    state.nextId += 1;
    place(tab, blank);
    state.activeId = tab.id;
    render();
    if (!opened)
      reportInTools(tab.error);
    activateWanted();

    // 開けなかったものは履歴に残さない。押すたびに同じ失敗を繰り返すため。
    if (opened)
      await rememberRecent(source);
    return opened;
  }

  // 作ったタブを並びに入れる。空のタブの位置で開いたときは、空のタブと入れ替える（spec-7-8 確定事項NT4）。読み込んでいる間に空のタブを
  // 閉じていたら、今までどおり右端に追加する。
  function place(tab, blank) {
    const index = blank === null ? -1 : state.list.indexOf(blank);
    if (index === -1)
      state.list.push(tab);
    else
      state.list.splice(index, 1, tab);
  }

  // タブバーの「＋」（spec-7-8 確定事項NT1・NT5）。空のタブは 1 枚だけにし、あればそのタブへ切り替える。無ければ上限を確かめてから、
  // 右端に追加して映す。どのモードでも同じ（ツールモードはタブバーを表示しないので押せない）。
  function openBlankTab() {
    // 読み込みの途中は映しているタブが無いので、終わってから追加する（docs/07 決定112 ④）。
    if (state.opening > 0) {
      whenIdle().then(openBlankTab);
      return true;
    }
    const blank = blankTab();
    if (blank !== null) {
      activate(blank.id);
      return true;
    }
    if (refuseCrowded())
      return false;
    const tab = { id: state.nextId, path: null, name: BLANK_NAME, session: null, error: null, blank: true };
    state.nextId += 1;
    stash();
    state.list.push(tab);
    restore(tab);
    render();
    return true;
  }

  async function openPath(filePath, call = null) {
    const api = root.pdfAPI;
    if (!api || api.available !== true) {
      messageFor('ファイルを開く機能を使用できません。');
      return false;
    }

    // 開いている同じファイルなら、読み直さずに切り替える。書き出したファイルをこの口で
    // 開く経路は、書く前に出力先がタブで開いていないことを確かめてある（output-target.js）。
    const existing = tabFor(filePath);
    if (existing !== null) {
      activate(existing.id);
      return true;
    }

    // 同じファイルを読み込んでいる途中なら、その読み込みの結果を待つ（最近使ったファイルのダブルクリックで 2 枚にしない。点検の直し）。
    const key = pathKey(filePath);
    const pending = key === null ? undefined : state.pending.get(key);
    if (pending !== undefined)
      return pending;
    if (refuseCrowded())
      return false;
    const job = readAndOpen(api, filePath, call);
    if (key === null)
      return job;
    state.pending.set(key, job);
    try {
      return await job;
    } finally {
      state.pending.delete(key);
    }
  }

  async function readAndOpen(api, filePath, call) {
    const result = await api.read(filePath);
    if (result?.error !== undefined) {
      // 消えた・動かされたファイルを履歴に残しても押すたびに失敗する（確定事項10）。ほかのプログラムが使っている
      // （EBUSY。spec-6-1 確定事項D-7）・画像を読むワーカーが失敗したなど、ファイルが残っているときは消さない（docs/07 決定113 ⑨）。
      if (result.code === 'ENOENT' || result.code === 'ENOTDIR')
        await forgetRecent(filePath);
      messageFor(result.error);
      root.SigK.recentPanel?.refresh();
      return false;
    }
    return openSource(result, call);
  }

  async function openViaDialog(call = null) {
    const api = root.pdfAPI;
    if (!api || api.available !== true) {
      messageFor('ファイルを開く機能を使用できません。');
      return false;
    }
    if (refuseCrowded())
      return false;
    const result = await api.open();
    if (result?.canceled === true) {
      if (call !== null)
        call.canceled = true;
      return false;
    }
    if (call !== null)
      call.path = result?.path ?? null;
    return openSource(result, call);
  }

  // 「開く」の口（ツールバーの「開く」・空のタブの［ファイルを開く］・メニューの「開く」（Ctrl+O）と「最近使ったファイル」）。パスが
  // 付いていればそれを開き、無ければファイルを選ぶ窓を出す。
  // 2026-11-13 までは、タブの「＋」もここを呼んでいた（spec-7-8 確定事項NT1 で、空のタブを開くボタンに変更した。openBlankTab）。
  //
  // どのモードで開いてもモードは変えない（決定80。2026-10-08 に「ツールモードで開いたら閲覧モードへ移る」とした
  // spec-2-1 確定事項4 を改めた）。ツールモードでは、開けなかった理由を通知バーに出す（reportInTools）。開いたタブは帯になり、
  // 選んでいる帯としてツールの対象になる（spec-2-5 確定事項A2・G13）。取りやめ（ファイルを選ぶ窓・パスワードの入力）なら何もしない。
  //
  // 取りやめの控えは呼び出しごとに持つ。開く処理の戻り値（開けたか）は呼び出し側が多く使っているので、取りやめと失敗は
  // 控えで分ける（spec-4b-7b 点検の直し。控えが 1 つだと、開く処理が重なったとき別の呼び出しの取りやめに引きずられる）。
  async function runOpenCommand(filePath = null) {
    const given = typeof filePath === 'string' && filePath.length > 0 ? filePath : null;
    const call = { canceled: false, path: given };
    return given !== null ? openPath(given, call) : openViaDialog(call);
  }

  // ---- 切り替えと後始末 ----

  // 読み込みの途中に切り替えると、読み込んだ文書の入る先が無くなるので、選ばれたタブを控え、読み終わってから切り替える
  // （docs/07 決定112 ④）。
  function activate(id) {
    const tab = find(id);
    if (tab === null || id === state.activeId)
      return false;
    if (state.opening > 0) {
      state.wanted = id;
      return false;
    }
    stash();
    restore(tab);
    render();
    return true;
  }

  // 映すタブを一時的に id にして fn を同期で呼び、元のタブへ戻す（spec-2-5 確定事項I7）。ツールモードで、枠の帯（＝映しているタブ）を
  // 替えずに、写した先の帯のページ編集を記録する・戻すのに使う。描き直し（帯・✂ の盤）は戻してから 1 回だけ。戻り値は fn の戻り値。
  function withActive(id, fn) {
    const tab = find(id);
    if (tab === null || (state.opening > 0 && id !== state.activeId))
      return undefined;
    if (id === state.activeId) {
      const result = fn();
      render();
      return result;
    }
    state.borrowing += 1;
    const previous = stash();
    restore(tab);
    try {
      return fn();
    } finally {
      stash();
      restore(find(previous));
      state.borrowing -= 1;
      render();
    }
  }

  // 未保存があるときだけ確認を挟む（確定事項56）。
  //
  // 戻り値は boolean か Promise<boolean> になる。確認が要らない場合まで
  // 非同期にすると、塊② から続く「閉じたら次の行が同期で決まる」という
  // 呼び出し側の前提が崩れるためである。
  function closeTab(id) {
    const tab = find(id);
    if (tab === null)
      return false;
    // 入力中の文字は未保存の編集になる。確定してから dirty を見る（spec-4-2 確定事項8）。
    if (id === state.activeId)
      root.SigK.annotate?.finishEditing();
    if (!isTabDirty(tab))
      return forceCloseTab(id);

    // 読み込みの途中は聞くタブを映せないので、終わってから聞く（docs/07 決定112 ④）。
    if (state.opening > 0)
      return whenIdle().then(() => closeTab(id));

    // 3択のうち「保存」を選ばれたら、保存まで済ませてから閉じる。
    // 保存に失敗したら閉じない（spec-1-6 確定事項34）。
    //
    // 映していないタブなら、聞く前にそのタブを映す。保存（saveActive）は映しているタブが対象で、映さずに聞くと
    // 映しているタブを保存し、閉じるタブの編集を消していた（2026-10-07 の直し）。何について聞かれているかも画面で
    // 分かる（終了の askAll と同じ）。閉じ終えたら元のタブへ戻る（未保存でないタブを閉じるときと同じく、閉じる前後で
    // 映すタブを変えない）。取りやめ・保存の失敗では、聞いたタブを映したままにする（askAll と同じ。失敗の通知バーもそのタブで読める）。
    const previous = state.activeId;
    activate(id);
    return root.SigK.confirmDiscard
      .askAndSave({ name: tab.name, id })
      .then((ok) => {
        if (!ok)
          return false;
        if (previous !== null && previous !== id && find(previous) !== null)
          activate(previous);
        return forceCloseTab(id);
      });
  }

  function forceCloseTab(id) {
    const index = indexOf(id);
    if (index === -1)
      return false;

    const tab = state.list[index];
    const wasActive = tab.id === state.activeId;
    // 帯の描画を、文書を畳む前に手放す（畳んだ文書で描かない・cleanup しない）。
    root.SigK.strips?.forget(id);

    if (wasActive) {
      state.activeId = null;
      viewer().close();
    } else {
      viewer().destroySession(tab.session);
    }
    tab.session = null;
    state.list.splice(index, 1);

    // 右隣へ。右端を閉じたときは左隣（確定事項17）。
    if (wasActive && state.list.length > 0)
      restore(state.list[Math.min(index, state.list.length - 1)]);

    render();
    return true;
  }

  // 名前を付けて保存したら、以後の上書き保存は新しいほうへ行く（確定事項26）。
  // 最近使ったファイルにも新しいほうを載せる。
  async function rename(id, { path: nextPath, name }) {
    const tab = find(id);
    if (tab === null || typeof nextPath !== 'string')
      return false;
    tab.path = nextPath;
    tab.name = name ?? nextPath.split(/[\/]/).pop();
    render();
    syncTitle();
    await rememberRecent({ path: tab.path, name: tab.name });
    return true;
  }

  function closeActive() {
    return state.activeId === null ? false : closeTab(state.activeId);
  }

  function cycle(step) {
    if (state.list.length < 2)
      return false;
    const index = indexOf(state.activeId);
    if (index === -1)
      return false;
    const count = state.list.length;
    const next = ((index + step) % count + count) % count;
    return activate(state.list[next].id);
  }

  // ---- 結線 ----

  function onBarClick(event) {
    const node = event.target.closest?.('[data-tab-id]');
    if (node === null || node === undefined)
      return;
    const id = Number(node.dataset.tabId);
    if (event.target.closest('.x') !== null) {
      closeTab(id);
      return;
    }
    activate(id);
  }

  function init(doc, win) {
    if (win.__sigkTabsReady === true)
      return false;

    const bar = doc.getElementById('tabbar');
    if (bar === null)
      return false;
    win.__sigkTabsReady = true;

    el = { doc, bar, add: doc.querySelector('.tab-add') };

    bar.addEventListener('click', onBarClick);
    // 中クリックで閉じる（docs/04 第3章）。auxclick を使うのは、中ボタンが
    // click として届かないためである。
    bar.addEventListener('auxclick', (event) => {
      if (event.button !== 1)
        return;
      const node = event.target.closest?.('[data-tab-id]');
      if (node !== null && node !== undefined)
        closeTab(Number(node.dataset.tabId));
    });
    el.add?.addEventListener('click', () => openBlankTab());

    render();
    return true;
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.tabs = {
    MAX_TABS,
    TITLE,
    BLANK_NAME,
    init,
    list,
    findByPath,
    activeId: () => state.activeId,
    // タブの数（空のタブを含む。上限の判定に使う。spec-7-8 確定事項NT10）。
    count: () => state.list.length,
    isFull,
    peek,
    reorder,
    isOpening: () => state.opening > 0,
    whenIdle,
    openSource,
    openPath,
    openViaDialog,
    runOpenCommand,
    openBlankTab,
    isBlankActive,
    blankId: () => blankTab()?.id ?? null,
    activate,
    withActive,
    isBorrowing: () => state.borrowing > 0,
    closeTab,
    forceCloseTab,
    rename,
    isDirty,
    closeActive,
    cycle,
    render,
    revealActive,
    holds: (doc) => tabHolding(doc) !== null,
    deliverImported,
  };
})(typeof window !== 'undefined' ? window : globalThis);
