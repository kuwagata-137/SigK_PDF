(function (root) {
  'use strict';

  // 印刷画面のプレビュー（docs/spec-7-7-print-dialog.md・ユーザーの画面写真 1・2）。
  //
  // 用紙 1 枚（シート）を縮小して描き、上に用紙の寸法（「297.00 x 210.00 ミリ」）、左上に倍率（サイズの時だけ。「倍率 : 113%」）、
  // 下に［<］スライダー［>］と「1 / 21 ページ」（複数の時は「 (最初のページ番号)」を足す）を表示する。
  // 用紙は、黒い枠（2 px）を含めて 210 × 276 px の中に収める。黒い枠の内側の位置は、内側の大きさ（端数のまま）から
  // 中心がプレビューの内側の左から 150.5 px・上から 185 px になるように四捨五入して決める（画面写真 1 の横の用紙と、2 の縦の用紙の位置が両方合う）。
  // 用紙の寸法の文字は、文字の左端が用紙の左端の 2 px 右・文字の下端が用紙の上の 12 px 上になるように置く（画面写真 1・2 の位置）。
  // 描くのは印刷と同じ合成（print-sheet-render.js）。描いた画素を拡大縮小せずに表示する（決定97 ②。paperLayout）。

  const BOX = Object.freeze({ width: 210, height: 276, border: 2, centerX: 150.5, centerY: 185 });
  const SIZE_LABEL = Object.freeze({ dx: 1, dy: -24 });
  const UM_PER_INCH = 25400;

  // 控える絵の数（決定105。Claude の案。拡大率 200% の A3 でも 1 枚 1 MB 未満なので、16 枚で 16 MB 未満）。
  const KEEP = 16;

  // kept: 描いた絵の控え（キー → canvas。古い順）。印刷画面を開いている間だけ、同じ用紙・同じ設定の絵を描き直さずに使い回す
  // （用紙を行き来した時・設定を戻した時）。開き直した時と閉じた時（reset）に捨てる（書き込みを変えた後に前の絵を見せないため）。
  // shownSheet: 表示している絵の用紙のキー（色の設定を除く）。
  const ctx = { el: null, plan: null, job: null, index: 0, token: 0, mode: 'size', kept: new Map(), shownSheet: null };

  const $ = (id) => ctx.el.doc.getElementById(id);
  const mm = (um) => (um / 1000).toFixed(2);

  function setStatus(text) {
    const node = $('print-preview-status');
    node.textContent = text ?? '';
    node.hidden = text === null || text === undefined || text === '';
  }

  function clearPaper() {
    $('print-preview-paper').replaceChildren();
    ctx.shownSheet = null;
  }

  function clearSheet() {
    $('print-preview-paper').hidden = true;
    clearPaper();
    $('print-preview-size').textContent = '';
    $('print-preview-scale').textContent = '';
    $('print-preview-count').textContent = '';
    for (const id of ['print-preview-prev', 'print-preview-next', 'print-preview-slider'])
      $(id).disabled = true;
  }

  function devicePixelRatioOf(win) {
    const ratio = win?.devicePixelRatio;
    return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  }

  // 用紙の位置と、プレビューに表示する canvas の画素数・表示サイズを決める（DOM に触らない。dpr は devicePixelRatio）。
  // canvas は、用紙を枠に収める倍率に devicePixelRatio を掛けた解像度（dpi）で描き、表示サイズ（css。CSS px）は
  // 「画素数 ÷ devicePixelRatio」にする（描いた画素を拡大縮小せずに表示する）。黒い枠の内側の大きさも css にするので、
  // canvas と枠の内側の差は無い。devicePixelRatio が 1 の時の枠は、以前と同じ大きさ（内側の大きさを四捨五入した整数）。
  function paperLayout(sheet, dpr = 1) {
    const edge = BOX.border * 2;
    const ratio = Math.min((BOX.width - edge) / sheet.width, (BOX.height - edge) / sheet.height);
    const dpi = ratio * UM_PER_INCH * dpr;
    const pixels = root.SigK.printSheetRender.sheetPixels(sheet, dpi);
    return {
      dpi,
      pixels,
      css: { width: pixels.width / dpr, height: pixels.height / dpr },
      left: Math.round(BOX.centerX - (sheet.width * ratio) / 2) - BOX.border,
      top: Math.round(BOX.centerY - (sheet.height * ratio) / 2) - BOX.border,
    };
  }

  // 用紙（黒い枠）と寸法の文字を置く。枠の大きさは、内側の大きさに枠の太さ（2 px × 2）を追加した値。
  function placePaper(layout) {
    const edge = BOX.border * 2;
    const { left, top, css } = layout;
    Object.assign($('print-preview-paper').style, { left: `${left}px`, top: `${top}px`, width: `${css.width + edge}px`, height: `${css.height + edge}px` });
    Object.assign($('print-preview-size').style, { left: `${left + SIZE_LABEL.dx}px`, top: `${top + SIZE_LABEL.dy}px` });
  }

  // canvas の表示サイズを「画素数 ÷ devicePixelRatio」にする（CSS の width:100% で枠に合わせて伸ばすと、1 画素の差で全体が補間されて滲む）。
  function fitCanvas(canvas, dpr) {
    Object.assign(canvas.style, { width: `${canvas.width / dpr}px`, height: `${canvas.height / dpr}px` });
  }

  function renderNav(count) {
    const slider = $('print-preview-slider');
    slider.max = String(Math.max(1, count));
    slider.value = String(ctx.index + 1);
    slider.disabled = count <= 1;
    // Acrobat と同じく、最初と最後の用紙でも［<］［>］は押せる見た目のままにする（押しても何もしない。go を参照）。
    $('print-preview-prev').disabled = false;
    $('print-preview-next').disabled = false;
  }

  function countText(sheet, count) {
    const first = sheet.items.find((item) => item.page !== null)?.page;
    const suffix = ctx.mode === 'multiple' && first !== undefined ? ` (${first})` : '';
    return `${ctx.index + 1} / ${count} ページ${suffix}`;
  }

  // 控えのキー。sheet は用紙とページの配置（用紙の大きさ・ページ番号・位置・倍率・回転）、paint は色と注釈の設定も含めたもの。
  // JSON にできない時（循環した参照）は null（控えない）。
  function keysOf(sheet, layout, job) {
    try {
      const key = JSON.stringify([sheet, layout.dpi]);
      return { sheet: key, paint: JSON.stringify([key, job.grayscale === true, job.inkSave === true, job.annotations ?? null]) };
    } catch {
      return { sheet: null, paint: null };
    }
  }

  function keep(key, canvas) {
    if (key === null)
      return;
    ctx.kept.delete(key);
    ctx.kept.set(key, canvas);
    while (ctx.kept.size > KEEP) {
      const [oldest, old] = ctx.kept.entries().next().value;
      ctx.kept.delete(oldest);
      if (!old.isConnected)
        root.SigK.pageImage.release(old);
    }
  }

  function showCanvas(canvas, keys, dpr) {
    fitCanvas(canvas, dpr);
    $('print-preview-paper').replaceChildren(canvas);
    ctx.shownSheet = keys.sheet;
  }

  // 今のシートを描く。古い描画（設定を続けて変えた時）は token で捨てる。
  // 控えに同じ絵があれば、描かずに表示する。無ければ、新しい絵が届くまでの間、前の絵は同じ用紙の時（色の設定だけを変えた時）だけ残し、
  // ほかの用紙の絵は消して白い用紙を表示する（前の用紙の絵を、新しい用紙の番号と寸法のまま見せない。決定105）。
  async function draw() {
    const { plan, job } = ctx;
    if (plan === null || job === null || plan.sheets.length === 0) {
      clearSheet();
      return;
    }
    const mine = (ctx.token += 1);
    const count = plan.sheets.length;
    ctx.index = Math.min(Math.max(0, ctx.index), count - 1);
    const sheet = plan.sheets[ctx.index];
    setStatus(null);
    const dpr = devicePixelRatioOf(ctx.el.doc.defaultView);
    const layout = paperLayout(sheet, dpr);
    placePaper(layout);
    $('print-preview-paper').hidden = false;
    $('print-preview-size').textContent = `${mm(sheet.width)} x ${mm(sheet.height)} ミリ`;
    $('print-preview-scale').textContent = ctx.mode === 'size' ? `倍率 : ${sheet.scalePercent}%` : '';
    $('print-preview-count').textContent = countText(sheet, count);
    renderNav(count);
    // jsdom（試験）には 2D コンテキストが無い。文字の表示までにする。
    if (!root.SigK.pageImage.hasCanvas(ctx.el.doc.defaultView))
      return;
    const keys = keysOf(sheet, layout, job);
    const kept = keys.paint === null ? undefined : ctx.kept.get(keys.paint);
    if (kept !== undefined) {
      keep(keys.paint, kept);
      showCanvas(kept, keys, dpr);
      return;
    }
    if (keys.sheet === null || keys.sheet !== ctx.shownSheet)
      clearPaper();
    const drawn = await root.SigK.printSheetRender.composeSheet(ctx.el.doc, sheet, {
      dpi: layout.dpi,
      forPrint: false,
      grayscale: job.grayscale,
      inkSave: job.inkSave,
      renderPart: root.SigK.printJob.partRenderer(ctx.el.doc, job.annotations),
      labelOf: root.SigK.printJob.labelMaker(root.SigK.viewer.getState().file?.name, new Date()),
    }).catch(() => ({ canvas: null }));
    // 描いている間に、新しい描画が始まった時・窓を閉じた時（アプリの終了・試験の片付け）は、描いた絵を捨てる。
    if (mine !== ctx.token || $('print-preview-paper') === null) {
      root.SigK.pageImage.release(drawn.canvas);
      return;
    }
    // 描けなかった時は、前の絵を残さない（白い用紙にする）。
    if (drawn.canvas === null) {
      clearPaper();
      return;
    }
    keep(keys.paint, drawn.canvas);
    showCanvas(drawn.canvas, keys, dpr);
  }

  // 配置を受け取って描く。keepIndex なら、今見ている用紙の番号を保つ。
  function show({ plan, job, mode, keepIndex = true }) {
    ctx.plan = plan;
    ctx.job = job;
    ctx.mode = mode ?? 'size';
    if (!keepIndex)
      ctx.index = 0;
    return draw();
  }

  // プリンターの設定を取得している間・ページ指定が読めない時など。
  function showStatus(text) {
    ctx.token += 1;
    ctx.plan = null;
    clearSheet();
    setStatus(text);
  }

  // 印刷画面を開いた時・閉じた時: 描いている途中の絵を捨て、表示している絵と控えを消す（前の文書・前のページの絵を、開き直した時に見せない。決定105）。
  function reset() {
    ctx.token += 1;
    ctx.plan = null;
    ctx.job = null;
    ctx.index = 0;
    if (ctx.el !== null) {
      clearSheet();
      setStatus(null);
    }
    for (const canvas of ctx.kept.values())
      root.SigK.pageImage.release(canvas);
    ctx.kept.clear();
  }

  function go(index) {
    if (ctx.plan === null || index < 0 || index >= ctx.plan.sheets.length || index === ctx.index)
      return;
    ctx.index = index;
    draw();
  }

  function init(doc) {
    if (ctx.el !== null)
      return false;
    ctx.el = { doc };
    $('print-preview-prev').addEventListener('click', () => go(ctx.index - 1));
    $('print-preview-next').addEventListener('click', () => go(ctx.index + 1));
    $('print-preview-slider').addEventListener('input', (event) => go(Number(event.currentTarget.value) - 1));
    return true;
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.printPreview = { BOX, paperLayout, init, show, showStatus, reset, getIndex: () => ctx.index, drawn: () => ctx.token };
})(typeof window !== 'undefined' ? window : globalThis);
