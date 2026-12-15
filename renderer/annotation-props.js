(function (root) {
  'use strict';

  // 右のプロパティ（spec-4-1 確定事項4・33、spec-4-2 確定事項2、spec-4-3 確定事項2・7、spec-4-4 確定事項3〜6、
  // spec-4b-1b 確定事項1〜9）。編集モードの間は常に出す。
  //
  // 出し入れは CSS（html[data-mode="annot"] のときだけ表示）が持ち、ここは中身を実態に合わせるだけである。選んでいる書き込みが
  // あればその書き込み、無ければ「次に付ける書き込み」（持っている道具）の種類と値を見せる。色・塗り・線種・線の太さ・不透明度の
  // 行は annotation-style-rows.js、ノートの「本文」「作成者」の行は annotation-note-rows.js、四角・丸の「回転」の行は
  // annotation-angle-row.js（spec-4b-2）、ヒントの文言は annotation-hints.js が
  // 持ち、ここは種類・ページ・対象の文字・ヒント・「削除」の出し入れを受け持つ。「文字の大きさ」の行は annotation-text-rows.js で、
  // 見た目の行と同じ形から annotation-style-rows.js が出し入れする（spec-4b-4a）。「削除」は annotate.remove へ流す。表示のみの書き込みは種類名に「（表示のみ）」を添え、見た目の行を出さない。

  // 「本文」の行に出す文字数の上限。
  const TEXT_PREVIEW = 200;

  let el = null;

  function annotate() {
    return root.SigK.annotate;
  }

  function viewer() {
    return root.SigK.viewer;
  }

  function presets() {
    return root.SigK.annotationPresets;
  }

  function noteRows() {
    return root.SigK.annotationNoteRows;
  }

  function styleRows() {
    return root.SigK.annotationStyleRows;
  }

  function hints() {
    return root.SigK.annotationHints;
  }

  function isNoteKind(kind) {
    return root.SigK.annotationEntry?.isNoteKind(kind) === true;
  }

  // 元ページ番号 src を、いま画面に出ている位置（1 始まり）にする。
  function displayNumberOf(src) {
    const plan = viewer()?.getPlan() ?? [];
    const index = plan.findIndex((page) => page.src === src);
    return index < 0 ? null : index + 1;
  }

  function setRow(row, value, node) {
    row.hidden = value === null;
    node.textContent = value ?? '';
  }

  function previewOf(text) {
    const flat = text.replace(/\s*\n\s*/g, ' ');
    return flat.length > TEXT_PREVIEW ? `${flat.slice(0, TEXT_PREVIEW)}…` : flat;
  }

  // 種類の見出し。表示のみは subtype の種類名に「（表示のみ）」（spec-4-4 確定事項6）。吹き出しは「吹き出し」（spec-4b-4b 確定事項F6）。
  function kindLabelOf(entry) {
    if (entry.readonly === true)
      return `${presets().readonlyLabelOf(entry.subtype)}（表示のみ）`;
    return annotate().TOOL_LABELS[presets().kindOf(entry)];
  }

  function refreshSelected(entry) {
    const isText = entry.kind === 'text';
    const isNote = isNoteKind(entry.kind);
    el.kind.textContent = kindLabelOf(entry);
    // 見た目の行と文字の大きさの行（表示のみには出さない）。
    styleRows()?.render(root.SigK.annotationStylePatch.targetOf(entry));
    noteRows()?.render({ text: isNote ? entry.text : null, author: isNote ? (entry.author ?? '') : null, editable: false });
    // 回転の行は四角・丸を選んでいるときだけ（spec-4b-2 確定事項25）。
    root.SigK.annotationAngleRow?.render(entry);
    // 大きさ（幅・高さ）と縦横比を固定の行は四角・丸・×印を選んでいるときだけ（spec-7-9 確定事項D1）。
    root.SigK.annotationSizeRow?.render(entry);
    root.SigK.annotationFitRow?.render([entry]);
    // マーキングの形・大きさ・番号の行（spec-7-9 確定事項F2・F4）。
    root.SigK.markingProps?.render(entry);
    setRow(el.pageRow, displayNumberOf(entry.src), el.page);
    el.textLabel.textContent = isText ? '本文' : '対象文字列';
    setRow(el.textRow, !isNote && entry.text ? `「${previewOf(entry.text)}」` : null, el.text);
    el.hint.textContent = hints().forSelected(entry);
    setDeleteEnabled(true);
  }

  function setDeleteEnabled(enabled) {
    if (enabled)
      el.remove.removeAttribute('aria-disabled');
    else
      el.remove.setAttribute('aria-disabled', 'true');
  }

  // テキストの道具（tool が 'callout' なら吹き出しの道具）の次に付ける書式（右パネルの形。太さの行は枠線があるときだけ。
  // spec-4b-4a 確定事項G1・H、spec-4b-4b 確定事項F3）。
  function textToolTarget(tool) {
    const { fontSize, bold, italic, fill, border, borderWidth, font } = annotate().getTextStyle(tool);
    return { fontSize: tool === 'callout' ? fontSize : annotate().getFontSize(), bold, italic, fill, border, lineWidth: border === null ? null : borderWidth, font };
  }

  // 道具が描く種類（図形は道具の段で選んだ種類、ペンは ink、ほかは道具の名前）。
  function kindOfTool(tool) {
    return root.SigK.annotateShape?.kindOfTool(tool) ?? tool;
  }

  // プロパティパネルに表示する設定があるか（spec-7-9 確定事項E1。質問 SH4「案A 設定表示時開閉」）。書き込みを選択している時と、
  // ［選択］［ハンド］以外の書き込みツール（トリミング・モザイク・消しゴムを含む）を選択している時だけ開く。
  const PANEL_LESS_TOOLS = Object.freeze(['select', 'hand']);
  function wantsOpen() {
    const tool = annotate().getTool();
    return annotate().getSelection().length > 0 || (tool !== null && !PANEL_LESS_TOOLS.includes(tool));
  }

  function refresh() {
    if (el === null)
      return false;
    const done = renderBody();
    root.SigK.shell?.setPropsOpen(el.doc, wantsOpen());
    return done;
  }

  function renderBody() {
    // トリミングの道具を持っている間は、その行とボタンだけを出す（spec-4b-6a 確定事項17。trim-props.js）。モザイクの道具も同じく、
    // その行とボタンだけ（spec-4b-6b 確定事項14。mosaic-props.js）。どちらも必ず呼ぶ（持っていない側は自分の行を隠す。持ち替えたときに
    // 前の道具の行が残らないように。コードの点検で直した）。
    const trim = root.SigK.trimProps?.render(el) === true;
    const mosaic = root.SigK.mosaicProps?.render(el) === true;
    if (trim || mosaic)
      return true;
    // 2 件以上を選んでいれば、まとめた出し方（spec-4b-3a 確定事項I）。
    if (annotate().getSelection().length > 1)
      return root.SigK.annotationBulkProps.render(el.doc, annotate().selectedEntries());
    const entry = annotate().selectedEntry();
    if (entry !== null) {
      refreshSelected(entry);
      return true;
    }
    // 図形は道具の段で選んだ種類の名前を出す（「四角（次に付ける）」。spec-4b-1a 確定事項8）。「選択」など描かない道具なら出さない。
    const tool = annotate().drawingTool();
    const kind = tool === null ? null : kindOfTool(tool);
    // 吹き出しの道具はテキストと同じ行を出す（spec-4b-4b 確定事項F6）。マーカーの道具はペンと同じ行（spec-4b-5b 確定事項30）。
    const rowKind = { callout: 'text', marker: 'ink' }[kind] ?? kind;
    el.kind.textContent = tool === null ? '–' : `${annotate().TOOL_LABELS[kind]}（次に追加する書き込み）`;
    styleRows()?.render(tool === null ? null : {
      kind: rowKind, ...annotate().nextStyleOf(kind), lineWidth: annotate().getLineWidth(kind), opacity: annotate().getOpacity(kind),
      ...(rowKind === 'text' ? textToolTarget(kind) : { fontSize: null, bold: null, italic: null, border: null }),
    });
    noteRows()?.render({ text: null, author: tool === 'note' ? annotate().getAuthor() : null, editable: true });
    root.SigK.annotationAngleRow?.render(null);
    // 四角・丸・×印の書き込みツールでは、縦横比を固定のチェック欄だけを表示する（spec-7-9 確定事項D1）。
    root.SigK.annotationSizeRow?.render(null, kind);
    root.SigK.annotationFitRow?.render([]);
    root.SigK.markingProps?.render(null, kind);
    setRow(el.pageRow, null, el.page);
    setRow(el.textRow, null, el.text);
    el.hint.textContent = hints().forTool(annotate().getTool(), kind, kind === null ? null : annotate().fillOf(kind));
    setDeleteEnabled(false);
    return true;
  }

  // 「本文」欄にフォーカスを移す（置いた直後・ダブルクリック・Enter）。行は annotation-note-rows.js が持つ。
  function focusContents() {
    return noteRows()?.focusContents() === true;
  }

  function init(doc, win) {
    if (win.__sigkAnnotationPropsReady === true)
      return false;
    const panel = doc.getElementById('props');
    if (panel === null)
      return false;
    win.__sigkAnnotationPropsReady = true;
    el = {
      doc,
      panel,
      kind: doc.getElementById('props-kind'),
      pageRow: doc.getElementById('props-page-row'),
      page: doc.getElementById('props-page'),
      textRow: doc.getElementById('props-text-row'),
      textLabel: doc.getElementById('props-text-label'),
      text: doc.getElementById('props-text'),
      hint: doc.getElementById('props-hint'),
      remove: doc.getElementById('props-delete'),
    };
    // 見た目の行とパレットの窓、本文と作成者の行。refresh より先に結ぶ。
    root.SigK.colorPopover?.init(doc, win);
    // 色の一覧の［その他の色…］で開く「色の設定」の画面（spec-7-2 確定事項C）。
    root.SigK.colorDialog?.init(doc, win);
    styleRows()?.init(doc, win);
    noteRows()?.init(doc, win);
    root.SigK.annotationAngleRow?.init(doc, win);
    root.SigK.annotationSizeRow?.init(doc, win);
    root.SigK.annotationFitRow?.init(doc, win);
    root.SigK.markingProps?.init(doc, win);
    root.SigK.annotationTextRows?.init(doc, win);
    root.SigK.trimProps?.init(doc, win);
    root.SigK.mosaicProps?.init(doc, win);
    el.remove.addEventListener('click', () => {
      if (el.remove.getAttribute('aria-disabled') !== 'true')
        annotate().remove();
    });
    refresh();
    return true;
  }

  const SigK = (root.SigK = root.SigK || {});
  // HINTS は今までの呼び口（テストが文言を引く）。中身は annotation-hints.js。
  SigK.annotationProps = { HINTS: root.SigK.annotationHints?.HINTS, TEXT_PREVIEW, init, refresh, focusContents };
})(typeof window !== 'undefined' ? window : globalThis);
