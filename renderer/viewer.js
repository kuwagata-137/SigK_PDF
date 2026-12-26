(function (root) {
  'use strict';

  // 文書を開き、ページを縦に並べ、見えている範囲だけを描く層。
  // 配置と倍率の計算は viewer-layout.js（純関数）に置き、ここは DOM と
  // pdf.js の呼び出しだけを担う。ツールバーとキー操作の結線は
  // viewer-controls.js にある。
  //
  // 「いま何を描き、何を捨てるか」は page-render.js へ切り出した
  // （spec-1-3 確定事項29）。ここに残るのは文書の開閉・セッションの退避と
  // 復元・倍率・ページ移動である。
  //
  // 画面に映すのは常に1文書だけである。タブの束を持つのは tabs.js の役目で、
  // ここは detach()／attach() で「いま映しているもの」を差し替える口を出す。
  // 非アクティブなタブが canvas を持ち続けないのは、この境界のおかげである
  // （spec-1-2 確定事項1）。

  const EMPTY_MESSAGE = '文書が開かれていません';
  // 画像のタブが持つ写しの鍵（spec-7-1 確定事項A6）。名前の無い帯の鍵（copy-<番号>）や opened-source.js の鍵と混ざらない名前にする。
  const IMAGE_COPY = 'image';
  // 保存中に編集して開き直さなかった文書の、保存前の中身の鍵（keepEditing。opened-source.js の KEY と同じ中身なので同じ名前にする）。
  const OPENED_COPY = 'opened';

  const state = {
    doc: null,
    file: null,
    // 元ファイルのページ寸法（回転を当てる前）。plan から sizes を作り直すのに
    // 使うので、編集しても書き換えない（spec-1-5 確定事項45）。
    basePages: [],
    // 編集後の並び。要素は { src, rotate }（確定事項1）。編集していない状態も
    // これで表す。表示・印刷・保存はすべてこの配列だけを見る。
    plan: [],
    // 最後に保存した並び。未保存かどうかは「plan がこれと違うこと」で決める
    // （spec-1-6 確定事項27）。開いた直後は plan と同じ（＝連番）である。
    //
    // 保存に成功したら保存先を開き直す（spec-4-1 確定事項20。spec-1-6 確定事項29 を
    // 改めた）ので、ここは常に連番になる。開き直すまでの間だけ plan と違い得る。
    savedPlan: [],
    // 注釈の編集（spec-4-1 確定事項16）。{ added, removed } の「ファイルとの差分」で、
    // plan と同じく開いた直後は空である。savedAnnots は保存の基準。
    annots: null,
    savedAnnots: null,
    // ファイルにあった注釈のうち、自前の層で描くもの（読み込んだテキストマークアップ。
    // 確定事項17）。src → [{ ref, kind, color, opacity, quads, rect }]。編集ではないので
    // 履歴には入らない。開いたときに annotate.js が集める。
    imported: {},
    // 差し込んだページの控え（spec-1-6 確定事項93）。要素は
    // { path, page, size, doc }（doc は差し込むページだけを持つ pdf.js の文書）。
    // plan の { insert } がこの配列の番号を指す。
    //
    // 一度足したものは plan から外れても消さない。undo で外れたぶんを redo で
    // 戻せるようにするためで、番号がずれないことのほうが大事である。
    inserts: [],
    // plan から導いた、いま画面に出ている寸法。pageCount はこの長さである。
    sizes: [],
    layout: { pages: [], contentWidth: 0, totalHeight: 0 },
    zoom: 1,
    fit: 'width',
    // 見開き（spec-2-3）。持ち主は shell.js（覚えるのもそちら）で、ここは配置
    // だけを担う。文書に属さないので detach()／attach() では持ち出さない。
    facing: false,
    current: 0,
    rendered: new Map(),
    // 文書やズームが変わったら、飛んでいる描画をすべて捨てるための世代番号。
    token: 0,
    frame: 0,
    // 直前の open() が「パスワードの入力を取りやめて終わった」かどうか
    // （spec-1-6 確定事項68）。失敗と区別するのは、取りやめではタブを
    // 作らないためである（理由を出す場所が要らない）。
    openCanceled: false,
  };

  let el = null;

  // 描画ライフサイクルは page-render.js が持つ。状態と要素はこちらのものを
  // 貸す（複製を持たせると「捨てたはずのページが復活する」食い違いが出る）。
  // el は init() で差し替わるので、値ではなく取り出す関数を渡す。
  const render = root.SigK.pageRender.create({
    state,
    el: () => el,
    report: (error, context) => report(error, context),
    getState: () => getState(),
    syncPage: () => syncPage(),
  });

  function layout() {
    return root.SigK.viewerLayout;
  }

  function controls() {
    return root.SigK.viewerControls;
  }

  function zoomAnchor() {
    return root.SigK.zoomAnchor;
  }

  // 現在ページが変わったことを、それを映しているものへ伝える。ツールバーの
  // ページ番号と、サムネイルの枠が同じ合図で動く（spec-1-3 確定事項6・11）。
  function syncPage() {
    controls()?.syncPage(el.doc, getState());
    root.SigK.thumbnails?.setCurrent(state.current);
    // 右パネルの「このページが切ってあるか」「このページのモザイクの数」（spec-4b-6a 確定事項17、spec-4b-6b 確定事項14）。
    // その道具を持っていなければ何もしない。
    root.SigK.trimProps?.refresh();
    root.SigK.mosaicProps?.refresh();
  }

  function getState() {
    return {
      open: state.doc !== null,
      file: state.file,
      pageCount: state.sizes.length,
      current: state.current,
      zoom: state.zoom,
      fit: state.fit,
      facing: state.facing,
      contentWidth: state.layout.contentWidth,
      totalHeight: state.layout.totalHeight,
      rendered: [...state.rendered.keys()].sort((a, b) => a - b),
    };
  }

  // pdf.js のページを借りる口。検索の全ページ取り出し（spec-1-4 確定事項2）と
  // 印刷の描画（同31。docs/07 決定97 で 300dpi）が使う。文書そのものを渡さないのは、破棄の
  // 責任をこことタブ層に閉じたままにするためである。
  //
  // 表示上の番号から元ファイルのページを引く（spec-1-5 確定事項44）。この写像が
  // あるおかげで、検索も印刷も編集後の並びを自動的に見ることになる。
  function getPage(number) {
    if (state.doc === null || number < 1 || number > state.plan.length)
      return Promise.resolve(null);
    // 差し込んだページは別の文書から来る（spec-1-6 確定事項93）。
    const source = root.SigK.pagePlan.sourceOf(state.plan, number - 1, state);
    return source === null ? Promise.resolve(null) : source.doc.getPage(source.number);
  }

  // そのページに当てる回転。元ページの /Rotate に plan の相対角度を足した
  // 絶対値で、getViewport({ rotation }) にそのまま渡せる（確定事項39）。
  // pdf.js が 360 で剰余するので、ここで丸め直す必要はない。
  function viewportRotation(number, page) {
    return (page?.rotate ?? 0) + (state.plan[number - 1]?.rotate ?? 0);
  }

  // 差し込んだページを控える（spec-1-6 確定事項93）。戻り値は plan に書く番号で、
  // 呼び出し側（insert.js）が `{ insert: <番号>, rotate: 0 }` として並びへ入れる。
  //
  // entries は { path, page, size, doc } の並び。1つの PDF から複数ページを
  // 差し込むと、同じ doc を指す控えが複数できる。帯のページの写し（spec-2-5 確定事項I5）は path が null で、
  // { copy: 鍵, bytes } を持つ（bytes は pdf.js に渡す前に写しておいたもの。保存のときワーカーへ渡す）。
  function addInserts(entries) {
    const first = state.inserts.length;
    state.inserts.push(...entries);
    return entries.map((_entry, index) => first + index);
  }

  // 挿入・貼り付けで新しく入るページを、並びに入れる前に描いておく時間の上限（決定99 ②。Claude の判断）。過ぎたら描画を取り消し、
  // 入れた後に今までどおり描く。描き終えるまで、挿入と貼り付けの完了が遅れるため。
  const PREPARE_LIMIT_MS = 500;

  // 挿入・貼り付けで新しく入るページのうち、入れた後に見えるページ（ページの表示域とサムネイル）を、並びに入れる前に描いておく
  // （決定99 ②。入れた直後に白い枠を表示しない）。at は入れる位置、pages は [{ doc, number, size }]（pdf.js の文書・1 始まりのページ番号・
  // 回転を適用する前の寸法）。描き終えたら true、時間の上限を過ぎたら false。どちらでも、呼んだ側は続けて並びに入れる。
  async function prepareInserts({ at, pages }) {
    if (state.doc === null || !Array.isArray(pages) || pages.length === 0)
      return false;
    const position = Math.max(0, Math.min(at, state.sizes.length));
    const sizes = [...state.sizes.slice(0, position), ...pages.map((page) => page.size), ...state.sizes.slice(position)];
    const added = pages.map((page, offset) => ({ index: position + offset, doc: page.doc, number: page.number }));
    const limit = { cancelled: false, tasks: new Set() };
    let timer = 0;
    const late = new Promise((resolve) => {
      timer = root.setTimeout(() => resolve(false), PREPARE_LIMIT_MS);
    });
    // 描けなくても、挿入と貼り付けは止めない（入れた後に今までどおり描く）。
    const jobs = Promise.all([render.prepare(sizes, added, limit), root.SigK.thumbnails?.prepare?.(sizes, added, limit)]).then(() => true, () => false);
    const finished = await Promise.race([jobs, late]);
    root.clearTimeout(timer);
    limit.cancelled = true;
    for (const task of limit.tasks)
      task.cancel?.();
    return finished;
  }

  // いま画面に出ている寸法（plan の回転を当てたあと）。差し込むページの紙の
  // 大きさを決めるのに使う（確定事項95）。
  function getSizes() {
    return state.sizes.map((size) => ({ width: size.width, height: size.height }));
  }

  // 保存のときワーカーへ渡す形。pdf.js の文書は渡さない（IPC を越えられない）。写しはバイト列も渡さず、鍵だけ（バイト列は getCopies）。
  // ファイルの差し込みは、差し込んだときの元の印（expect）も渡す（spec-6-1 確定事項C-8）。
  function getInserts() {
    return state.inserts.map(({ path, copy, page, size, expect = null }) => (typeof copy === 'string' ? { copy, page, size } : { path, page, size, expect }));
  }

  // 写しのバイト列を鍵ごとに 1 回（spec-2-5 確定事項I5）。今の並びにある差し込みの分と、名前の無い帯ならその中身。保存のときワーカーへ渡す。
  function getCopies() {
    const copies = {};
    for (const page of state.plan) {
      const entry = Number.isInteger(page?.insert) ? state.inserts[page.insert] : undefined;
      if (typeof entry?.copy === 'string')
        copies[entry.copy] = entry.bytes;
    }
    if (typeof state.file?.copy === 'string')
      copies[state.file.copy] = state.file.bytes;
    return copies;
  }

  // 元ファイルのページ数。plan が初期値と一致するか（＝未保存か）を
  // 判定するのに要る（確定事項6）。
  function getBasePageCount() {
    return state.basePages.length;
  }

  // 元ページ src の紙の範囲（pdf.js の page.view）。切ってあれば切った範囲（spec-4b-6a 確定事項8）。分からなければ null。
  function getPaperBox(src) {
    const crop = state.plan.find((page) => page.src === src)?.crop;
    const view = Array.isArray(crop) ? crop : state.basePages[src]?.view;
    return Array.isArray(view) ? [...view] : null;
  }

  // 元ページ src のファイルの見える範囲（page.view）・自身の /Rotate・UserUnit（spec-4b-6a 確定事項14・18・19）。切っても変わらない。
  // 分からなければ null。
  function getBasePage(src) {
    const base = state.basePages[src];
    if (!Array.isArray(base?.view))
      return null;
    return { view: [...base.view], rotate: base.rotate ?? 0, userUnit: base.userUnit ?? 1 };
  }

  function getPlan() {
    return root.SigK.pagePlan.clonePlan(state.plan);
  }

  function isDirty() {
    if (state.doc === null)
      return false;
    // 名前の無い帯（新しい帯）は、ファイルになるまでいつも保存していない（spec-2-5 確定事項I4）。
    if (state.file?.untitled === true)
      return true;
    return !root.SigK.pagePlan.samePlan(state.plan, state.savedPlan)
      || !annotationState().sameAnnots(state.annots, state.savedAnnots);
  }

  function annotationState() {
    return root.SigK.annotationState;
  }

  function getAnnotations() {
    return annotationState().cloneAnnots(state.annots);
  }

  // 注釈の編集を映す（spec-4-1 確定事項18・19）。履歴に積むのは page-edit.js の
  // 仕事で、ここは状態を差し替えて描き直すだけである。ページの枠は作り直さず、
  // 描いてある層だけを描き直す（並びは変わらない）。
  function setAnnotations(next) {
    if (state.doc === null)
      return false;
    state.annots = annotationState().cloneAnnots(next);
    render.redrawAnnotations();
    syncDirty();
    // サイドパネルの一覧も描き直す（spec-4-4 確定事項29）。
    root.SigK.annotationList?.refresh();
    return true;
  }

  function getImported() {
    return state.imported;
  }

  // 読み込んだ注釈を映す（annotation-import.js が集め終えたとき）。rerender の
  // ページは canvas ごと描き直す。pdf.js が描いたぶんを消すためである（確定事項18）。
  function setImported(imported, { rerender = [] } = {}) {
    state.imported = imported ?? {};
    render.redrawAnnotations({ rerender });
    root.SigK.annotationList?.refresh();
    root.SigK.strips?.sync();
    return true;
  }

  // 読み込みが終わった文書の注釈を届ける（spec-4b-1a 確定事項29）。表示中ならすぐ映し、別のタブへ退避して
  // いればそのタブの退避分へ入れる（戻ると attach が映す）。どこにも無ければ（閉じられた）捨てる。
  function deliverImported(doc, imported, options) {
    if (doc !== null && doc !== undefined && state.doc === doc)
      return setImported(imported, options);
    return root.SigK.tabs?.deliverImported(doc, imported) === true;
  }

  // 文書がまだどこかで開かれているか（表示中か、退避しているタブ）。
  function isLive(doc) {
    return doc !== null && doc !== undefined && (state.doc === doc || root.SigK.tabs?.holds(doc) === true);
  }

  function redrawAnnotations(options) {
    if (state.doc === null)
      return false;
    render.redrawAnnotations(options);
    return true;
  }

  // 今の並びと書き込みの控え。保存に渡す時に取り、書いている間に変わったかを見る（docs/07 決定112 ③）。
  function editSnapshot() {
    return { plan: root.SigK.pagePlan.clonePlan(state.plan), annots: annotationState().cloneAnnots(state.annots) };
  }

  // 控えを取ったあとで編集したか。入力の途中のテキストとノートの本文も含める（保存が終わった時に入力欄を閉じないため、確定はしない）。
  function editedSince(written) {
    if (written === null)
      return false;
    if (root.SigK.freeTextEditor?.isEditing() === true)
      return true;
    const typing = root.SigK.annotationNoteRows?.pendingContents() ?? null;
    if (typing !== null && typing.replace(/\r\n?/g, '\n') !== root.SigK.annotate?.selectedEntry()?.text)
      return true;
    return !root.SigK.pagePlan.samePlan(state.plan, written.plan)
      || !annotationState().sameAnnots(state.annots, written.annots);
  }

  // 書いている間に編集していたら、開き直さずに編集を続ける（docs/07 決定112 ③）。書いた分だけを保存済みにし、文書・並び・書き込み・
  // 履歴は残す。画面の文書は保存前の中身のままなので、次の保存は、保存前の中身（copy の鍵のバイト列）に今の編集を当てて書く。
  // 書いたファイルの印は writtenSignature に分けて持つ。size と mtimeMs は画面の文書のもののままにし、ディスクのファイルを読むツールが、
  // 画面と違う中身を黙って加工しないようにする。
  async function keepEditing({ path: nextPath = null, name = null, signature = null, written, image = false }) {
    const doc = state.doc;
    if (doc === null)
      return false;
    const file = state.file;
    let kept = typeof file.copy === 'string' ? { copy: file.copy, bytes: file.bytes } : {};
    if (kept.copy === undefined) {
      try {
        kept = { copy: OPENED_COPY, bytes: await doc.getData() };
      } catch (error) {
        // 読めなければ写しを持たない。次の保存はワーカーが印の違いに気づき、書かずに止まる（opened-source.js）。
        report(error, { path: file.path, keepEditing: true });
      }
    }
    if (state.doc !== doc)
      return false;
    const { untitled, folder, image: kind, ...rest } = file;
    state.file = { ...rest, ...kept, writtenSignature: signature };
    if (image && kind !== undefined)
      state.file.image = kind;
    return markSaved({ path: nextPath, name, written });
  }

  // 保存が成功したら、いまの並びを「保存済み」の基準にする（確定事項27）。
  // 以後はここから動いたときだけ未保存になる。元に戻す履歴は捨てない（確定事項28）
  // ので、Ctrl+Z で戻せば再び未保存になる。
  // 名前を付けて保存ではファイルそのものが移る（確定事項26）ので、
  // 名前・パス・署名も一緒に差し替えられるようにしてある。
  // written は書いたときの並びと書き込み（editSnapshot）。渡せば、保存中に加えた変更は未保存のまま残る（docs/07 決定112 ③）。
  function markSaved({ path: nextPath = null, name = null, signature = null, written = null } = {}) {
    if (state.doc === null)
      return false;
    const saved = written ?? editSnapshot();
    state.savedPlan = root.SigK.pagePlan.clonePlan(saved.plan);
    state.savedAnnots = annotationState().cloneAnnots(saved.annots);
    // 保存した後に同じ欄を変えたら、保存の前の世代に畳まず新しい世代にする（spec-4b-3a 確定事項J4）。
    root.SigK.pageEdit?.forgetGesture?.();

    if (nextPath !== null)
      state.file.path = nextPath;
    if (name !== null)
      state.file.name = name;
    if (signature !== null) {
      state.file.size = signature.size ?? state.file.size;
      state.file.mtimeMs = signature.mtimeMs ?? state.file.mtimeMs;
    }
    if (nextPath !== null || name !== null || signature !== null) {
      root.SigK.shell.setStatus(el.doc, {
        file: state.file.name,
        size: root.SigK.shell.formatFileSize(state.file.size),
      });
    }

    syncDirty();
    return true;
  }

  // plan から画面上の寸法を作り直す。回転が 90/270 のときは幅と高さを
  // 入れ替える（確定事項45）。pageCount は sizes の長さなので、これだけで
  // ページ番号入力・Home/End・印刷範囲・検索の走査本数がすべて追従する。
  function sizesFromPlan(plan) {
    return plan.map((page) => {
      // 切ってあれば、その箱の大きさ（ページ自身の /Rotate と plan の回転、userUnit を込みで。spec-4b-6a 確定事項7）。
      if (Array.isArray(page.crop) && Number.isInteger(page.src)) {
        const own = state.basePages[page.src];
        return root.SigK.pageCrop.sizeOf(page.crop, (own?.rotate ?? 0) + page.rotate, own?.userUnit ?? 1);
      }
      const base = (Number.isInteger(page.insert)
        ? state.inserts[page.insert]?.size
        : state.basePages[page.src]) ?? { width: 0, height: 0 };
      const swapped = page.rotate === 90 || page.rotate === 270;
      return swapped
        ? { width: base.height, height: base.width }
        : { width: base.width, height: base.height };
    });
  }

  // ステータスバーのページ数。塊③-b までは open() で1回書くだけで、以後どこも
  // 更新していなかった（確定事項46 が直す取りこぼし）。
  function syncStatusPages() {
    root.SigK.shell.setStatus(el.doc, { pages: `${state.sizes.length} ページ` });
  }

  // 未保存の印（確定事項49）。ステータスバーの「変更あり」と、タブの点。
  // 編集のたび・文書を開くたび・タブを移るたびに呼ぶ。
  function syncDirty() {
    const mark = el.doc.getElementById('status-dirty');
    if (mark !== null)
      mark.hidden = !isDirty();
    root.SigK.tabs?.render();

    // メインは「未保存があるか」だけを知っていれば、終了時に確認が要るかを
    // 判断できる（確定事項56）。無ければ従来どおり素通りで閉じられる。
    const tabs = root.SigK.tabs;
    const count = tabs === undefined
      ? (isDirty() ? 1 : 0)
      : tabs.list().filter((info) => tabs.isDirty(info.id)).length;
    root.appCloseAPI?.setDirty?.(count);
    // 切った・外した・モザイクを置いた・元に戻した・開き直したあとの右パネル（spec-4b-6a 確定事項17、spec-4b-6b 確定事項14）。
    root.SigK.trimProps?.refresh();
    root.SigK.mosaicProps?.refresh();
  }

  // 編集後の並びを画面へ映す（確定事項43）。ページビュー・ページ番号・
  // サムネイル・印刷のすべてがここを通った結果を見る。
  //
  // 映さないと「サイドパネルだけが新しい並び、中央と印刷は元のまま」という
  // 二重状態になり、塊⑤ の保存が正しいかを目で確かめられない。
  function applyPlan(nextPlan) {
    if (state.doc === null)
      return false;

    // モザイク欄だけが変わった（置いた・削除した・取り消した）ページ位置。ほかの欄も変わっていれば null。
    const repaint = root.SigK.pageMosaic?.changedPages(state.plan, nextPlan) ?? null;
    const previous = state.plan;
    // 並びが変わる時は、枠を作り直す前に、表示している絵を取り出す（決定99 ②）。
    const taken = repaint === null ? render.takePictures() : null;
    state.plan = root.SigK.pagePlan.clonePlan(nextPlan);
    state.sizes = sizesFromPlan(state.plan);
    state.current = Math.min(state.sizes.length - 1, Math.max(0, state.current));

    if (repaint === null) {
      // 並びも寸法も変わる。飛んでいる描画ごと捨てて枠から作り直す。取り出した絵は同じページの新しい枠に置き、新しい絵を描き終えるまで
      // 表示する（決定99 ②。前は、pdf.js が描き終えるまで全部のページの白い背景が見えていた。回転・トリミングしたページは変換して表示する）。
      // ［全体］か［幅］を選んでいる時は、今のページに合わせて倍率を計算し直す（決定100 ④。回転・トリミングで今のページの大きさが
      // 変わると、前は倍率が変わらず、ページが表示域からはみ出したり小さく表示されたりした。refit・setFacing と同じ計算）。
      // 取り出した絵は、新しい倍率で同じページの新しい枠に合わせて置く（page-render.js の placeHeld は今の倍率で変換を計算する）。
      const zoomBefore = state.zoom;
      if (state.fit !== null)
        state.zoom = layout().clampZoom(fitZoomFor(state.fit));
      state.token += 1;
      render.releaseAll();
      buildPages();
      applyLayout();
      render.placePictures(previous, taken);
      if (state.zoom !== zoomBefore)
        goToPage(state.current);
    } else {
      // ページ枠の並びと大きさは変わらないので、枠を作り直さず、モザイクが変わったページだけを描き直す。新しい絵ができるまで前の絵を
      // 残す（2026-11-17 の不具合「モザイクを配置するたびに画面がホワイトアウトする」の修正。前は枠を全部作り直していたので、pdf.js が
      // 描き終えるまでページの白い背景が見えていた。倍率を変えたときの 2026-10-23 の修正と同じ方法）。
      // モザイクを 1 つ追加しただけのページは、描き直さずに、追加した範囲だけを塗る（決定99 ①。page-render.js の appendMosaic）。
      for (const index of repaint) {
        if (!render.appendMosaic(index, previous[index]))
          render.releasePage(index, { keepPicture: true });
      }
    }

    // 検索結果は捨てる（確定事項47）。matches はページ index とページ内
    // オフセットを持つため、並べ替えなら付け替えられても削除では直せない。
    // 半分だけ正しいハイライトは、無いより悪い。
    root.SigK.find?.clear();

    root.SigK.thumbnails?.setPlan(state.plan, state.sizes, state.inserts, { repaint });
    syncStatusPages();
    syncDirty();
    controls()?.syncAll(el.doc, getState());
    render.scheduleUpdate();
    // 並べ替えで一覧の p.N が変わる（spec-4-4 確定事項28）。
    root.SigK.annotationList?.refresh();
    return true;
  }

  // いま描いてあるページのテキストレイヤー。検索のハイライトが span を借りる
  // （spec-1-4 確定事項14）。描いていなければ null。
  function getTextLayer(index) {
    return state.rendered.get(index)?.text ?? null;
  }

  function report(error, context = {}) {
    root.SigK.log.report({
      level: 'error',
      message: error?.message ?? String(error),
      stack: error?.stack,
      context: { source: 'viewer', ...context },
    });
  }

  // 失敗はページビューにその場で出す。ダイアログで画面を塞がない（spec-1-1 確定事項16）。
  // 文言は #view-message、出し入れは器の #view-empty で行う。器には最近使った
  // ファイルの一覧も入るため、textContent で丸ごと書き換えてはいけない。
  // 出し先は「文書が映っているか」で決まる（spec-1-2 確定事項20）。
  // 映っていれば上端の通知バーへ。全面に出すと読んでいる文書が隠れる。
  // 映っていなければ空の表示の文言そのものを差し替える。
  function setMessage(text) {
    if (state.doc !== null) {
      root.SigK.viewBanner.show(text);
      return;
    }
    el.message.textContent = text;
    el.empty.hidden = false;
  }

  // いま出ている文言。tabs.js が失敗の理由をタブへ控えるのに使う。
  function getMessage() {
    return el.message.textContent;
  }

  function setDocumentOpen(open) {
    el.doc.documentElement.setAttribute('data-doc', open ? 'open' : 'empty');
    el.empty.hidden = open;
    el.pages.hidden = !open;
    // 文書が無ければ保存も無い（確定事項24）。
    root.SigK.save?.syncButtons(el.doc);
    // 文書の出入りで注釈の一覧も入れ替わる（spec-4-4 確定事項29）。
    root.SigK.annotationList?.refresh();
  }

  // ---- レイアウト ----

  function buildPages() {
    const nodes = state.sizes.map((_size, index) => {
      const node = el.doc.createElement('div');
      node.className = 'pdf-page';
      node.dataset.page = String(index + 1);
      return node;
    });
    el.pageNodes = nodes;
    el.pages.replaceChildren(...nodes);
  }

  // ページを並べる幅。表示域（#view）の幅と、開いているプロパティパネルの幅の合計（版 1.5.0 の⑪。質問 ZM3「案A 重ね表示」）。
  // プロパティパネルの開閉で、表示倍率（［幅］［全体］の計算）とページの左右の位置を変えないため。開いている間、ページの右側は
  // プロパティパネルの所で隠れ、横にスクロールすると表示される。縦のスクロールバーはプロパティパネルの左に残る。
  function layoutWidth() {
    return el.view.clientWidth + (el.doc.getElementById('props')?.offsetWidth ?? 0);
  }

  // #view-pages を、ページを並べる幅の中央に置く（今までの CSS の margin:auto と同じ位置。プロパティパネルの開閉で動かさない）。
  function center() {
    const width = state.layout?.contentWidth ?? 0;
    el.pages.style.marginLeft = `${Math.max(0, Math.floor((layoutWidth() - width) / 2))}px`;
  }

  function applyLayout() {
    const next = layout().layoutPages({ sizes: state.sizes, zoom: state.zoom, facing: state.facing });
    state.layout = next;
    el.pages.style.width = `${next.contentWidth}px`;
    el.pages.style.height = `${next.totalHeight}px`;
    center();

    for (const page of next.pages) {
      const node = el.pageNodes[page.index];
      node.style.top = `${page.top}px`;
      node.style.left = `${page.left}px`;
      node.style.width = `${page.width}px`;
      node.style.height = `${page.height}px`;
      // テキストレイヤーが寸法の計算に読む変数。倍率と一緒に動くので、
      // ページ枠の寸法を書くこの場所で揃えて置く（spec-1-3 確定事項19）。
      root.SigK.textLayer?.setScaleVariables(node, state.zoom);
    }
  }

  // ---- 倍率 ----

  // anchor（{ clientX, clientY }）を渡すと、その点の下の紙の場所を動かさずに倍率を変える（ホイール。spec-4b-3b 確定事項C4）。
  // 渡さなければ今までどおり今のページの先頭へ送る（「＋」「－」・キー・「幅」「全体」）。
  function setZoom(zoom, { fit = null, anchor = null } = {}) {
    const next = layout().clampZoom(zoom);
    const changed = next !== state.zoom;
    state.zoom = next;
    state.fit = fit;

    if (state.doc !== null && changed) {
      // 並べ直す前に、マウスの下の紙の点を控える（並びはまだ前の倍率のもの）。
      const held = anchor === null ? null : zoomAnchor()?.capture(state.layout.pages, contentPoint(anchor)) ?? null;
      // 倍率が変われば canvas の解像度も変わる。飛んでいる描画ごと捨てる。新しい絵ができるまでは前の絵を引き伸ばして残す
      // （白く光らないため。2026-10-23 の直し）。
      state.token += 1;
      render.releaseAll({ keepPicture: true });
      applyLayout();
      if (held === null || !keepAnchor(held, anchor))
        goToPage(state.current);
    }
    controls()?.syncZoom(el.doc, getState());
    render.scheduleUpdate();
    return state.zoom;
  }

  // client の点を #view-pages の中の点（CSS px）に直す。#view-pages は横に中央寄せ（margin:auto）なので offsetLeft を引く。
  function contentPoint({ clientX, clientY }) {
    const base = el.view.getBoundingClientRect();
    return [
      clientX - base.left - el.view.clientLeft + el.view.scrollLeft - el.pages.offsetLeft,
      clientY - base.top - el.view.clientTop + el.view.scrollTop - el.pages.offsetTop,
    ];
  }

  // 並べ直した後で、控えた紙の点が同じ client の点に来るようにスクロールする。端で動かせない分は寄せられるところまで。
  function keepAnchor(held, { clientX, clientY }) {
    const point = zoomAnchor().place(state.layout.pages, held);
    if (point === null)
      return false;
    const base = el.view.getBoundingClientRect();
    el.view.scrollLeft = point[0] + el.pages.offsetLeft - (clientX - base.left - el.view.clientLeft);
    el.view.scrollTop = point[1] + el.pages.offsetTop - (clientY - base.top - el.view.clientTop);
    return true;
  }

  // 見開きでは組の2枚ぶん（幅の和・高さの最大）に合わせる（spec-2-3 確定事項18〜20）。
  function fitZoomFor(mode) {
    if (state.sizes.length === 0)
      return state.zoom;
    const size = layout().spreadSize(state.sizes, state.current, state.facing);
    const gap = state.facing ? layout().FACING_GAP : 0;
    const viewportWidth = layoutWidth();
    const viewportHeight = el.view.clientHeight;
    if (mode === 'page')
      return layout().fitPageZoom({ pageWidth: size.width, pageHeight: size.height, viewportWidth, viewportHeight, gap });
    return layout().fitWidthZoom({ pageWidth: size.width, viewportWidth, gap });
  }

  function applyFit(mode) {
    return setZoom(fitZoomFor(mode), { fit: mode });
  }

  // 開いた直後の倍率（spec-7-6 確定事項ZV1・ZV2。spec-1-1 確定事項8 の「幅に合わせる」を改めた）。100% で開く。画像だけは、100% で
  // ページ表示に収まらない（［全体］の倍率が 100% より小さい）ときに［全体］で開く。PDF は大きなページでも 100%。
  // 見開きでは、組の 2 ページの幅を表示域の幅に合わせる［幅］で開く（docs/07 決定108。ユーザーの指示）。100% で開くと、右のページが
  // 表示域の右外に隠れて見開きに見えず、スクロールすると偶数ページが飛んで見えた。
  function applyOpeningZoom() {
    if (root.SigK.imageTab?.isImageFile(state.file) === true && fitZoomFor('page') < 1)
      return applyFit('page');
    if (state.facing)
      return applyFit('width');
    return setZoom(1);
  }

  // 単ページ／見開きの切り替え（spec-2-3 確定事項3・4）。呼ぶのは shell.js で、
  // 覚えるのもそちらである。現在ページを保ったまま配置し直し、追従中なら
  // 倍率も計算し直す（2枚に合わせるので約半分になる）。
  function setFacing(on) {
    const next = on === true;
    if (next === state.facing)
      return state.facing;
    state.facing = next;

    if (state.doc !== null) {
      // 見開きにした時は、組の 2 ページの幅を表示域の幅に合わせる（docs/07 決定108。［幅］を選んだ状態にする）。
      if (next)
        state.fit = 'width';
      const zoom = state.fit === null ? state.zoom : layout().clampZoom(fitZoomFor(state.fit));
      if (zoom !== state.zoom) {
        // 倍率が変われば canvas の解像度も変わる。飛んでいる描画ごと捨てる（前の絵は残す。setZoom と同じ）。
        state.zoom = zoom;
        state.token += 1;
        render.releaseAll({ keepPicture: true });
      }
      applyLayout();
      goToPage(state.current);
    }
    if (el !== null)
      controls()?.syncAll(el.doc, getState());
    render.scheduleUpdate();
    return state.facing;
  }

  // ウィンドウやサイドパネルの幅が変わったとき、追従中だけ計算し直す。
  function refit() {
    if (state.doc === null)
      return;
    // 表示域の幅が変わったので、ページの左右の位置を計算し直す（倍率が変わらない時も。今までは CSS の margin:auto が追従していた）。
    center();
    if (state.fit === null) {
      render.scheduleUpdate();
      return;
    }
    applyFit(state.fit);
  }

  // 倍率を変えずに、ページの左右の位置を合わせ、見えているページを描く（プロパティパネルの開閉。shell.js の setPropsOpen）。
  function recenter() {
    if (state.doc === null)
      return;
    center();
    render.scheduleUpdate();
  }

  // ---- ページ移動 ----

  function goToPage(index) {
    if (state.doc === null)
      return state.current;
    const target = Math.min(state.sizes.length - 1, Math.max(0, index));
    el.view.scrollTop = layout().scrollTopForPage({ pages: state.layout.pages, index: target });
    // 見開きでは、移動先のページを横にも表示域に入れる（docs/07 決定108。組の幅が表示域より広い時、右のページは表示域の右外にある）。
    // 単ページでは、横のスクロール位置を変えない。
    if (state.facing) {
      el.view.scrollLeft = layout().scrollLeftForPage({
        page: state.layout.pages[target], offset: Number.parseFloat(el.pages.style.marginLeft) || 0,
        scrollLeft: el.view.scrollLeft, viewportWidth: el.view.clientWidth,
      });
    }
    state.current = target;
    syncPage();
    render.scheduleUpdate();
    return target;
  }

  // ---- 文書 ----

  // 画面を空に戻す。pdf.js の文書は破棄しない（持ち主は tabs.js かもしれない）。
  function resetView() {
    state.token += 1;
    render.releaseAll();
    // 控えた前の絵も、閉じる文書のものなので破棄する（決定99 ②）。
    render.forget();
    // 別の文書に移るのだから、前の文書について出した通知バーは用済みである。ツールモードの通知バーはツールの画面の知らせで、
    // 下で開くタブとは関係が無いので残す（決定80。ツールモードでもタブを開くようにしたため）。
    if (root.SigK.tools?.isToolsMode() !== true)
      root.SigK.viewBanner.hide();
    state.doc = null;
    state.file = null;
    state.basePages = [];
    state.plan = [];
    state.savedPlan = [];
    state.annots = null;
    state.savedAnnots = null;
    state.imported = {};
    state.inserts = [];
    state.sizes = [];
    state.layout = { pages: [], contentWidth: 0, totalHeight: 0 };
    state.current = 0;
    el.pageNodes = [];
    el.pages.replaceChildren();
    root.SigK.thumbnails?.clear();
    // 検索の状態も選択も文書に属する。持ち越すぶんは detach() が先に控えている。
    root.SigK.find?.clear();
    root.SigK.pageGrid?.clearSelection();
    root.SigK.pageEdit?.restore(null);
    // 閉じる文書の下書きは残さない（確定は tabs.js が閉じる前に済ませている）。
    root.SigK.freeTextEditor?.cancel();
    root.SigK.annotate?.select(null);
    setDocumentOpen(false);
    setMessage(EMPTY_MESSAGE);
    root.SigK.shell.setStatus(el.doc, { file: '文書なし', pages: '–', size: '–' });
    const mark = el.doc.getElementById('status-dirty');
    if (mark !== null)
      mark.hidden = true;
    controls()?.syncAll(el.doc, getState());
  }

  // 表示していないタブ 1 つ分のページの絵の画素数の上限（決定100 ①）。超えたら縮めて残す。
  const TAB_PAGE_PIXELS = 4_000_000;

  // タブを移る前に、見えているページの絵とサムネイルの絵を取り出す（決定100 ①）。
  function capturePictures() {
    const pages = render.takeVisible(TAB_PAGE_PIXELS);
    const thumbs = root.SigK.thumbnails?.takeAll?.({ visibleOnly: true }) ?? null;
    const pixels = [...pages.values()].reduce((sum, record) => sum + record.pixels, 0) + (thumbs?.pixels ?? 0);
    return { plan: root.SigK.pagePlan.clonePlan(state.plan), pages, thumbs, pixels };
  }

  // 映すのをやめ、続きから読むために要るものだけを持ち出す（spec-1-2 確定事項2）。
  // 文書は破棄しないので、attach() で元どおりに戻せる。
  // keep は、タブを移る時（tabs.js の stash）だけ true にする。見えているページとサムネイルの絵を残し、戻った時に新しい絵を描き終えるまで
  // 表示する（決定100 ①。前は canvas を持ち越さなかったので〔spec-1-3 確定事項13〕、戻ると描き終えるまで白い背景が見えていた）。
  function detach({ keep = false } = {}) {
    const pictures = keep && state.doc !== null ? capturePictures() : null;
    const session = state.doc === null ? null : {
      doc: state.doc,
      file: state.file,
      // 編集内容はタブごとに持つ（確定事項7）。タブを切り替えても残る。
      basePages: state.basePages,
      plan: state.plan,
      savedPlan: state.savedPlan,
      // 注釈の編集もタブごとに持つ（spec-4-1 確定事項19）。
      annots: state.annots,
      savedAnnots: state.savedAnnots,
      imported: state.imported,
      inserts: state.inserts,
      sizes: state.sizes,
      zoom: state.zoom,
      fit: state.fit,
      current: state.current,
      scrollTop: el.view.scrollTop,
      // canvas は session に持ち越さない。持ち越すのは見ていた場所だけである
      // （spec-1-3 確定事項13）。見えていた絵は、keep の時だけ上限付きで tabPictures に残す（決定100 ①）。
      thumbScrollTop: root.SigK.thumbnails?.getScrollTop() ?? 0,
      // 検索語・取り出した本文・ヒット一覧はタブごとに持つ（spec-1-4 確定事項
      // 3・27）。canvas と違って軽く、タブを戻すたびに読み直す理由がない。
      find: root.SigK.find?.capture() ?? null,
      // 選択も履歴もタブごとである（spec-1-5 確定事項11・14）。
      grid: root.SigK.pageGrid?.capture() ?? null,
      edit: root.SigK.pageEdit?.capture() ?? null,
    };
    resetView();
    if (pictures !== null && session !== null)
      root.SigK.tabPictures?.put(session.doc, pictures, pictures.pixels);
    return session;
  }

  // 映している文書の中身を、外さずに覗く（ツールモードの帯。spec-2-5 確定事項D8）。値は参照のまま返すので、
  // 受け取った側は書き換えない。文書が無ければ null。
  function peek() {
    if (state.doc === null)
      return null;
    const { doc, file, basePages, plan, savedPlan, annots, savedAnnots, imported, inserts, sizes } = state;
    return { doc, file, basePages, plan, savedPlan, annots, savedAnnots, imported, inserts, sizes };
  }

  function attach(session) {
    if (session === null || session === undefined || session.doc === undefined)
      return false;

    // tabs.js は必ず detach してから渡す。ここに何か残っているのは呼び出し側の
    // 不具合であり、黙って捨てると pdf.js の文書が宙に浮く。記録して破棄する。
    if (state.doc !== null) {
      report(new Error('attach: 前の文書が畳まれていません'), { file: state.file?.name });
      close();
    }

    state.token += 1;
    state.doc = session.doc;
    state.file = session.file;
    state.basePages = session.basePages ?? session.sizes;
    state.plan = session.plan ?? root.SigK.pagePlan.createPlan(session.sizes.length);
    state.savedPlan = session.savedPlan ?? root.SigK.pagePlan.createPlan(session.sizes.length);
    state.annots = annotationState().cloneAnnots(session.annots);
    state.savedAnnots = annotationState().cloneAnnots(session.savedAnnots);
    state.imported = session.imported ?? {};
    state.inserts = session.inserts ?? [];
    state.sizes = session.sizes;
    state.zoom = session.zoom;
    state.fit = session.fit;
    state.current = session.current;

    buildPages();
    setDocumentOpen(true);
    applyLayout();
    // タブを移る前に残した絵（決定100 ①）。無ければ null。
    const pictures = root.SigK.tabPictures?.take(state.doc) ?? null;
    root.SigK.thumbnails?.setDocument({
      doc: state.doc,
      sizes: state.sizes,
      plan: state.plan,
      inserts: state.inserts,
      current: state.current,
      scrollTop: session.thumbScrollTop ?? 0,
      pictures: pictures?.thumbs ?? null,
    });
    el.view.scrollTop = session.scrollTop ?? 0;
    // 残した絵を同じページの新しい枠に置き、新しい絵を描き終えるまで表示する。ツールモードで帯の履歴を戻した時などで並びが変わっていても、
    // ページの対応表で同じページへ置く（決定99 ② の placePictures。絵が無い見えているページには、サムネイルの絵を拡大して置く）。
    if (pictures !== null)
      render.placePictures(pictures.plan, pictures.pages);
    syncDirty();
    root.SigK.find?.restore(session.find);
    // 枠が並んだあとで印を付け直す。順番を逆にすると付ける先が無い。
    root.SigK.pageGrid?.restore(session.grid);
    root.SigK.pageEdit?.restore(session.edit);
    root.SigK.shell.setStatus(el.doc, {
      file: session.file.name,
      pages: `${state.sizes.length} ページ`,
      size: root.SigK.shell.formatFileSize(session.file.size),
    });
    controls()?.syncAll(el.doc, getState());
    render.scheduleUpdate();
    return true;
  }

  function close() {
    destroySession(detach());
  }

  // pdf.js の文書を畳む。pdf.js 6 の PDFDocumentProxy には destroy() が無く、
  // 畳む口は loadingTask.destroy() だけである（spec-3-3 確定事項25。以前の
  // doc.destroy?.() は何もしておらず、ワーカー側の文書が残っていた）。
  function releaseDocument(doc) {
    // ページを描くワーカーの文書も閉じる（決定107）。
    root.SigK.pdfRenderClient?.forget(doc);
    doc?.loadingTask?.destroy?.();
  }

  // 映していないタブを閉じるときの後始末。
  //
  // 差し込んだページの文書も畳む（確定事項93）。複数ページの PDF を差し込むと
  // 同じ文書を複数の控えが指すので、実体ごとに1回だけ呼ぶ。
  function destroySession(session) {
    // 閉じるタブのために残した絵も破棄する（決定100 ①）。
    root.SigK.tabPictures?.remove(session?.doc);
    releaseDocument(session?.doc);
    const seen = new Set();
    for (const added of session?.inserts ?? []) {
      if (added?.doc === undefined || added?.doc === null || seen.has(added.doc))
        continue;
      seen.add(added.doc);
      releaseDocument(added.doc);
    }
  }

  // 文書情報（F-01-7）が読む。pdf.js の生の戻り値をそのまま渡し、
  // 人が読む形への整形は doc-info.js が持つ。
  function getMetadata() {
    if (state.doc === null)
      return Promise.resolve(null);
    return state.doc.getMetadata();
  }

  // 全ページの寸法を先に集める。スクロールバーの長さが最初から正しくなり、
  // 読み進めるたびに位置が跳ねるのを防げる（spec-1-1 確定事項9）。
  //
  // ここで集めるのは**元ファイルの並びの寸法**である（state.basePages）。
  // 画面に出す寸法は plan を当てた sizesFromPlan() のほうで、編集のたびに
  // 作り直す（spec-1-5 確定事項45）。
  // view は pdf.js の page.view（紙の座標の [x1 y1 x2 y2]。CropBox）。テキストの自動の幅を紙の長さで抑えるのに使う
  // （spec-4b-4a 確定事項C2。getPaperBox）。
  async function collectSizes(doc) {
    const sizes = [];
    for (let number = 1; number <= doc.numPages; number += 1) {
      // 読めないページがあれば、どのページかを添えて投げる（文書全体は開かない。決定81 ⑬。spec-6-1 確定事項D-4）。
      const page = await doc.getPage(number).catch((error) => {
        throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), { name: 'BrokenPageError', page: number });
      });
      const viewport = page.getViewport({ scale: 1 });
      // rotate と userUnit は、切った範囲の寸法を作るのに要る（spec-4b-6a 確定事項7）。
      sizes.push({ width: viewport.width, height: viewport.height, view: Array.isArray(page.view) ? [...page.view] : null,
        rotate: page.rotate ?? 0, userUnit: page.userUnit ?? 1 });
    }
    return sizes;
  }

  function describeOpenFailure(error) {
    // パスワードは聞けるようになった（確定事項66）。ここへ来るのは、聞いた
    // うえで開けなかったときだけである。
    if (error?.name === 'PasswordException')
      return 'パスワードが違うため、この PDF を開けませんでした。';
    if (error?.name === 'InvalidPDFException')
      return 'PDF として読み込めませんでした。ファイルが壊れている可能性があります。';
    if (error?.name === 'BrokenPageError')
      return `${error.page} ページ目が壊れているので、この PDF を開けませんでした。`;
    return 'この PDF を開けませんでした。';
  }

  // pdf.js がパスワードを聞いてくる口を繋ぐ（確定事項66〜68）。
  //
  // 間違えると同じ口が code = 2 でもう一度呼ばれるので、**何度でも聞き直せる**
  // （確定事項67）。取りやめは Error を渡すと promise が reject する（確定事項68）。
  // 戻り値の asked は「一度でも聞かれたか」で、保存を断る判断に使う（確定事項70）。
  function attachPasswordPrompt(task, source) {
    const outcome = { asked: false };
    task.onPassword = (updatePassword, code) => {
      outcome.asked = true;
      const prompt = root.SigK.passwordPrompt;
      if (prompt === undefined) {
        updatePassword(new Error('パスワード入力画面を表示できません'));
        return;
      }
      prompt
        .ask({ name: source?.name ?? null, retry: code === prompt.INCORRECT_PASSWORD })
        .then((value) => {
          if (value === null) {
            state.openCanceled = true;
            // Error を渡すと promise が reject する。取りやめの合図である。
            updatePassword(new Error('パスワードの入力をキャンセルしました'));
            return;
          }
          updatePassword(value);
        });
    };
    return outcome;
  }

  // 直前の open() が取りやめで終わったか（確定事項68）。tabs.js が
  // 「タブを作らずに戻す」を決めるのに使う。
  function openCanceled() {
    return state.openCanceled;
  }

  async function open(source) {
    if (source?.error !== undefined) {
      setMessage(source.error);
      return false;
    }
    if (root.SigK.pdfjs?.available !== true) {
      setMessage('PDF 表示機能を読み込めませんでした。');
      return false;
    }

    close();
    state.token += 1;
    state.openCanceled = false;
    const token = state.token;
    setMessage('読み込んでいます…');

    // 名前の無い帯の中身は、保存のときワーカーへ渡すので、pdf.js が中身を移して空にする前に写しておく（spec-2-5 確定事項I4）。
    // 画像のタブも、組み立てた PDF を同じく写しておく（PDF での保存と帯のページを写す機能が読む。spec-7-1 確定事項A6）。
    // 名前の無い画像（空のタブに貼り付けた画像。spec-7-8 確定事項NT8）は、両方の欄を持つ（untitledFields）。
    const untitled = source.untitled === true ? untitledFields(source) : imageFields(source);
    try {
      const loaded = await loadDocument(source);
      if (token !== state.token) {
        releaseDocument(loaded.doc);
        return false;
      }
      showOpened(loaded, source, untitled);
      return true;
    } catch (error) {
      setMessage(describeOpenFailure(error));
      // ページの番号を添えた失敗（決定81 ⑬）は、元の例外の名前も残す（点検の直し）。
      report(error, { path: source?.path, ...(Number.isInteger(error?.page) ? { page: error.page, cause: error.cause?.name ?? null } : {}) });
      return false;
    }
  }

  // pdf.js で読み、全ページの寸法と暗号の有無を集める。{ doc, sizes, locked }。失敗したら、読んだ文書か読み込みの途中を畳んでから投げる
  // （畳まないと pdf.js の側に文書が残る。spec-3-3 確定事項25。spec-6-1 タスク D の点検の直し I-3）。
  async function loadDocument(source) {
    const task = root.SigK.pdfjs.getDocument({ data: source.bytes });
    // パスワードを聞く口は getDocument() の**直後**に代入する（確定事項66）。
    // await してからでは、pdf.js が先に呼びに来て取りこぼす。
    const encrypted = attachPasswordPrompt(task, source);
    let doc = null;
    try {
      doc = await task.promise;
      const sizes = await collectSizes(doc);
      // 所有者のパスワードだけの暗号化も、聞いて開いたものと同じく保存できない（spec-6-1 確定事項D-3）。
      const locked = encrypted.asked || (await root.SigK.docInfo?.isEncryptedDocument(doc)) === true;
      return { doc, sizes, locked };
    } catch (error) {
      if (doc !== null)
        releaseDocument(doc);
      else
        task.destroy?.();
      throw error;
    }
  }

  // 画像のタブの欄（spec-7-1 確定事項A4・A6）。image は { kind, frames, original? }。画像でなければ空。
  function imageFields(source) {
    if (source?.image === undefined || source.image === null)
      return {};
    return { image: { ...source.image }, copy: IMAGE_COPY, bytes: source.bytes.slice() };
  }

  // 名前の無い文書の欄（spec-2-5 確定事項I4）。folder は名前を付けて保存の画面の最初のフォルダ（無ければ null）。
  // 名前の無い画像（spec-7-8 確定事項NT8）は、画像のタブの欄 image も持ち、鍵（copy）は画像のタブと同じ IMAGE_COPY にする。こうすると、
  // 保存は名前の無い帯と同じく上書き保存から名前を付けて保存へ回り（save.js）、そこから画像のタブの保存（image-save.js）へ進む。
  // 名前の無い帯の鍵は、作った側（page-transfer.js）が付けた copy-<番号>。
  function untitledFields(source) {
    const image = source.image === undefined || source.image === null ? {} : { image: { ...source.image } };
    return { untitled: true, ...image, copy: source.copy ?? IMAGE_COPY, bytes: source.bytes.slice(), folder: source.folder ?? null };
  }

  // 読んだ文書を映す（状態を作り直し、ページ・サムネイル・状態の欄を組む）。
  function showOpened({ doc, sizes, locked }, source, untitled) {
    state.doc = doc;
    // ページを描くワーカーでも、この文書を開き始める（決定107）。
    root.SigK.pdfRenderClient?.prepare(doc);
    state.file = {
      path: source.path,
      name: source.name,
      size: source.size,
      // 保存の直前に外部での書き換えを見分けるための控え（確定事項21）。
      mtimeMs: source.mtimeMs ?? null,
      // パスワードを聞いて開いた文書と、所有者のパスワードだけの文書は保存できない（確定事項12・70。spec-6-1 確定事項D-3）。
      // 閲覧・検索・印刷・ページ編集はできる。
      encrypted: locked,
      ...untitled,
    };
    state.basePages = sizes;
    // 開いた時点の plan は 0..N-1 の連番である（確定事項5）。編集していない
    // 状態も plan で表し、特別扱いを作らない。
    state.plan = root.SigK.pagePlan.createPlan(sizes.length);
    // 開いた直後は、ファイルの中身と画面の並びが一致している。
    state.savedPlan = root.SigK.pagePlan.clonePlan(state.plan);
    state.annots = annotationState().createAnnots();
    state.savedAnnots = annotationState().createAnnots();
    state.imported = {};
    state.inserts = [];
    state.sizes = sizesFromPlan(state.plan);
    state.current = 0;
    // 履歴は文書ごとに作り直す。前の文書の世代が残っていると、Ctrl+Z で
    // 別の文書の並びへ戻ってしまう（確定事項11）。
    root.SigK.pageEdit?.reset(state.plan, state.annots);

    buildPages();
    setDocumentOpen(true);
    root.SigK.thumbnails?.setDocument({
      doc, sizes: state.sizes, plan: state.plan, inserts: state.inserts, current: 0, scrollTop: 0,
    });
    // ここで一度置いておく。applyFit の中の setZoom は倍率が変わったときしか
    // 配置し直さないため、2つ目の文書が1つ目と同じ倍率になると（同じ紙の
    // 大きさなら普通に起こる）ページの位置と寸法が空のまま残ってしまう。
    applyLayout();
    // 100% で開く。はみ出す画像だけ［全体］（spec-7-6 確定事項ZV1・ZV2）。
    applyOpeningZoom();
    el.view.scrollTop = 0;
    root.SigK.shell.setStatus(el.doc, {
      file: source.name,
      // doc.numPages ではなく、いま映している並びの長さを出す。編集すると
      // ここが動く（確定事項46）。
      pages: `${state.sizes.length} ページ`,
      size: root.SigK.shell.formatFileSize(source.size),
    });
    syncDirty();
    controls()?.syncAll(el.doc, getState());
    // ファイルにある注釈を集める（spec-4-1 確定事項17）。待たない。別のタブへ移っても、閉じられない限り
    // そのタブへ届く（spec-4b-1a 確定事項29）。ファイルの控えは口が照合に使う（確定事項22）。
    root.SigK.annotate?.importDocument(doc, { file: { ...state.file }, isAlive: () => isLive(doc) });
  }

  // 保存に成功したら保存先を開き直す（spec-4-1 確定事項20。spec-1-6 確定事項27〜29 を改めた）。
  //
  // 画面を空にしない。新しい文書を先に読み、寸法が取れてから差し替える。倍率・
  // 「幅／全体」・現在ページ・スクロール位置はそのまま。plan は連番へ戻り、差し込みと
  // 注釈の編集は空になり（ファイルに入った）、履歴は 1 世代目から。**保存前へは
  // Ctrl+Z で戻れない。**開き直さないと、2 回目の保存でワーカーが保存先を読んで
  // plan をもう一度当ててしまう（spec-4-1 事前調査 F）。
  // written（editSnapshot）を渡し、そのあとで編集していたら、何もせずに 'edited' を返す（docs/07 決定112 ③）。
  async function reopen({ path: nextPath = null, name = null, written = null } = {}) {
    if (state.doc === null || root.pdfAPI?.available !== true)
      return false;
    if (editedSince(written))
      return 'edited';
    // 読んでいる間に閉じられた・別のタブへ移された（文書が替わった）ら、読んだものを捨てる（点検の直し。替わった先の文書を差し替えない）。
    const before = state.doc;
    const filePath = nextPath ?? state.file.path;
    const source = await root.pdfAPI.read(filePath);
    if (source?.error !== undefined || state.doc !== before)
      return false;

    // 画像の写しは、pdf.js が中身を移して空にする前に取る（open と同じ）。
    const image = imageFields(source);
    // 失敗したら、読んだ文書か読み込みの途中を畳む（pdf.js の側に残さない。spec-6-1 タスク D の点検の直し I-3）。
    const task = root.SigK.pdfjs.getDocument({ data: source.bytes });
    let doc = null;
    let sizes;
    try {
      doc = await task.promise;
      sizes = await collectSizes(doc);
    } catch (error) {
      if (doc !== null)
        releaseDocument(doc);
      else
        task.destroy?.();
      report(error, { path: filePath, reopen: true });
      return false;
    }
    if (state.doc !== before) {
      releaseDocument(doc);
      return false;
    }
    if (editedSince(written)) {
      releaseDocument(doc);
      return 'edited';
    }

    const previous = { doc: state.doc, inserts: state.inserts };
    const scrollTop = el.view.scrollTop;
    const thumbScrollTop = root.SigK.thumbnails?.getScrollTop() ?? 0;
    // 保存した内容は画面と同じなので、同じ位置で寸法が同じページは、新しい絵を描き終えるまで前の絵を表示する（決定99 ②）。
    const taken = render.takePictures();
    const previousSizes = state.sizes;
    state.token += 1;
    render.releaseAll();
    render.forget();
    state.doc = doc;
    state.file = {
      path: filePath,
      name: name ?? source.name ?? state.file.name,
      size: source.size,
      mtimeMs: source.mtimeMs ?? null,
      // パスワード付きは保存できない（spec-1-6 確定事項12）ので、保存先が暗号化されていることはない。
      encrypted: false,
      // 画像として保存したら、画像のタブとして開き直す（spec-7-1 確定事項B5）。
      ...image,
    };
    state.basePages = sizes;
    state.plan = root.SigK.pagePlan.createPlan(sizes.length);
    state.savedPlan = root.SigK.pagePlan.clonePlan(state.plan);
    state.annots = annotationState().createAnnots();
    state.savedAnnots = annotationState().createAnnots();
    state.imported = {};
    state.inserts = [];
    state.sizes = sizesFromPlan(state.plan);
    state.current = Math.min(state.sizes.length - 1, Math.max(0, state.current));
    root.SigK.pageEdit?.reset(state.plan, state.annots);
    // 検索結果は捨てる（ページ数が変わっていることがある）。ページの選択は
    // 位置がそのままなので残す。注釈の選択は対象がファイルの中身に変わったので解除する。
    root.SigK.find?.clear();
    root.SigK.annotate?.select(null);

    buildPages();
    applyLayout();
    render.fillPictures(taken, previousSizes);
    root.SigK.thumbnails?.setDocument({
      doc, sizes: state.sizes, plan: state.plan, inserts: state.inserts, current: state.current, scrollTop: thumbScrollTop, previousSizes,
    });
    el.view.scrollTop = scrollTop;
    root.SigK.shell.setStatus(el.doc, {
      file: state.file.name,
      pages: `${state.sizes.length} ページ`,
      size: root.SigK.shell.formatFileSize(state.file.size),
    });
    syncStatusPages();
    syncDirty();
    controls()?.syncAll(el.doc, getState());
    render.scheduleUpdate();
    root.SigK.annotate?.importDocument(doc, { file: { ...state.file }, isAlive: () => isLive(doc) });
    destroySession(previous);
    return true;
  }

  // 開く経路は tabs.js に1本だけ持たせる（spec-1-2 確定事項18）。ここは
  // タブ層が居ないとき（ビューア単体のテスト）のための素の経路として残す。
  async function openViaDialog() {
    if (root.SigK.tabs !== undefined)
      return root.SigK.tabs.openViaDialog();

    const api = root.pdfAPI;
    if (!api || api.available !== true) {
      setMessage('ファイルを開く機能を使用できません。');
      return false;
    }
    const result = await api.open();
    if (result?.canceled === true)
      return false;
    return open(result);
  }

  function init(doc, win) {
    if (win.__sigkViewerReady === true)
      return false;

    el = {
      doc,
      view: doc.getElementById('view'),
      pages: doc.getElementById('view-pages'),
      empty: doc.getElementById('view-empty'),
      message: doc.getElementById('view-message'),
      pageNodes: [],
    };
    if (el.view === null || el.pages === null || el.empty === null || el.message === null) {
      el = null;
      return false;
    }
    win.__sigkViewerReady = true;

    el.view.addEventListener('scroll', render.scheduleUpdate);
    win.addEventListener('resize', refit);
    setDocumentOpen(false);
    return true;
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.viewer = {
    EMPTY_MESSAGE,
    init,
    open,
    openViaDialog,
    close,
    detach,
    attach,
    peek,
    destroySession,
    releaseDocument,
    getMetadata,
    getPage,
    viewportRotation,
    getPlan,
    getBasePage,
    applyPlan,
    openCanceled,
    addInserts,
    prepareInserts,
    getInserts,
    getCopies,
    getSizes,
    isDirty,
    markSaved,
    editSnapshot,
    keepEditing,
    reopen,
    getAnnotations,
    setAnnotations,
    getImported,
    setImported,
    deliverImported,
    isLive,
    redrawAnnotations,
    // 今の並びと倍率で描き終えた絵と、その絵に塗った後の記録（決定99。page-render.js の drawnPicture・markDrawn）。
    drawnPicture: (index) => render.drawnPicture(index),
    markDrawn: (index, plan) => render.markDrawn(index, plan),
    getBasePageCount,
    getPaperBox,
    getTextLayer,
    setMessage,
    getMessage,
    getState,
    setZoom,
    applyFit,
    refit,
    recenter,
    setFacing,
    isFacing: () => state.facing,
    goToPage,
    zoomIn: () => setZoom(layout().nextZoom(state.zoom)),
    zoomOut: () => setZoom(layout().prevZoom(state.zoom)),
    actualSize: () => setZoom(1),
    // 見開きでは組の単位（2ページ）で動く（spec-2-3 確定事項15）。右ページに
    // いても組の先頭から数える。
    nextPage: () => goToPage(layout().spreadStart(state.current, state.facing) + (state.facing ? 2 : 1)),
    prevPage: () => goToPage(layout().spreadStart(state.current, state.facing) - (state.facing ? 2 : 1)),
    firstPage: () => goToPage(0),
    lastPage: () => goToPage(state.sizes.length - 1),
  };
})(typeof window !== 'undefined' ? window : globalThis);
