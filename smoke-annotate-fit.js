'use strict';

// 起動確認の、テキストの幅自動調整とハンドでのダブルクリック編集（docs/07 決定104）。smoke-annotate.js が annotateScript に埋める。
//
// FIT_STEPS は smoke-annotate-steps.js の分岐の続き（else if の並び）で、埋め込む先のスクリプトにある
// SigK・name・arg・wait・pageNode・screenPoint・round を使う。操作は次のもの。
//   fit-width:off / :on  プロパティパネルのチェック欄「幅自動調整」を外す／付ける（change を投げる）。前後の幅と箱、チェック欄の表示を控える
//   hand-dblclick        ハンドを選択し、主（選択中の書き込み）の箱の真ん中をダブルクリックする。入力欄が開いたかを控え、Esc で閉じる
// 結果は window.__sigkSmokeFit に積み、FIT_REPORT が fitReport に組む。文字列の中には ` と ${ を書かない（テンプレートの中に埋めるため）。

const FIT_STEPS = `
    else if (name === 'fit-width') {
      const row = document.getElementById('props-fit-width-row');
      const check = document.getElementById('props-fit-width');
      const before = SigK.annotate.primaryEntry();
      const shownBefore = { hidden: row.hidden, checked: check.checked };
      check.checked = arg === 'on';
      check.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(150);
      const after = SigK.annotate.primaryEntry();
      (window.__sigkSmokeFit ??= []).push({
        step: 'fit-width:' + arg, shownBefore, checkedAfter: check.checked,
        widthBefore: before.width ?? null, widthAfter: after.width ?? null,
        rectBefore: before.rect.map(round), rectAfter: after.rect.map(round),
        lines: SigK.freeTextMetrics.layoutOfEntry(after).lines.length,
      });
    } else if (name === 'hand-dblclick') {
      const entry = SigK.annotate.primaryEntry();
      const index = SigK.viewer.getPlan().findIndex((page) => page.src === entry.src);
      SigK.annotate.setTool('hand');
      await wait(100);
      const [x1, y1, x2, y2] = entry.rect;
      const [sx, sy] = screenPoint(index, (x1 + x2) / 2, (y1 + y2) / 2);
      for (const type of ['mousedown', 'mouseup', 'mousedown', 'mouseup'])
        pageNode(index).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: sx, clientY: sy, button: 0, buttons: type === 'mousedown' ? 1 : 0, detail: 2 }));
      pageNode(index).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, button: 0, detail: 2 }));
      await wait(200);
      const editor = document.querySelector('textarea.free-text-editor');
      const result = { step: 'hand-dblclick', tool: SigK.annotate.getTool(), editorOpened: editor !== null, editorText: editor?.value ?? null };
      editor?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(150);
      SigK.annotate.setTool(null);
      (window.__sigkSmokeFit ??= []).push(result);
    }`;

const FIT_REPORT = `
  const fitReport = window.__sigkSmokeFit ?? [];
`;

module.exports = { FIT_STEPS, FIT_REPORT };
