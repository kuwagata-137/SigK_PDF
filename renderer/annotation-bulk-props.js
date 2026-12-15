(function (root) {
  'use strict';

  // 2 件以上を選んでいるときの右パネル（spec-4b-3a 確定事項I。モック screenshots/phase4b-3-multi.png）。
  //
  // 見出しは「書き込み N 件（種類・種類）」、回転・本文・作成者・対象の文字は隠し、ページを出し、削除を押せるようにする。文字の大きさは
  // テキストが 1 件でもあれば見た目の行と一緒に出す（spec-4b-4a 確定事項G5）。annotation-props.js の refresh が、2 件以上のときにここへ回す。

  function styleRows() {
    return root.SigK.annotationStyleRows;
  }

  // 見出しの種類（描く順に、重なりを除いて「・」でつなぐ。表示のみは subtype の名前）。
  function kindsOf(entries) {
    const labels = entries.map((entry) => root.SigK.annotationIndex.labelOf(entry));
    return [...new Set(labels)].join('・');
  }

  function displayNumberOf(src) {
    const index = root.SigK.viewer?.getPlan().findIndex((page) => page.src === src) ?? -1;
    return index < 0 ? '' : String(index + 1);
  }

  function show(doc, id, visible) {
    const node = doc.getElementById(id);
    if (node !== null)
      node.hidden = !visible;
  }

  function render(doc, entries) {
    doc.getElementById('props-kind').textContent = `書き込み ${entries.length} 件（${kindsOf(entries)}）`;
    // 見た目の行は、1 件でも持てる欄を出し、そろっていない値は「混在」にする（確定事項I1）。
    styleRows()?.render(entries.map((entry) => root.SigK.annotationStylePatch.targetOf(entry)));
    root.SigK.annotationNoteRows?.render({ text: null, author: null, editable: false });
    root.SigK.annotationAngleRow?.render(null);
    // 大きさと縦横比を固定の行は、複数選択では表示しない（spec-7-9 確定事項D4）。
    root.SigK.annotationSizeRow?.render(null);
    root.SigK.annotationFitRow?.render(entries);
    root.SigK.markingProps?.render(null);
    show(doc, 'props-text-row', false);
    show(doc, 'props-page-row', true);
    doc.getElementById('props-page').textContent = displayNumberOf(entries[0]?.src);
    doc.getElementById('props-hint').textContent = root.SigK.annotationHints.HINTS.multi;
    doc.getElementById('props-delete').removeAttribute('aria-disabled');
    return true;
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.annotationBulkProps = { kindsOf, render };
})(typeof window !== 'undefined' ? window : globalThis);
