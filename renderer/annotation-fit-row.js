(function (root) {
  'use strict';

  // プロパティパネルのチェック欄「幅自動調整」（docs/07 決定104 ①）。テキスト・吹き出しを選択している時だけ表示する。
  //
  // チェックありは自動の幅（全角 12 字で折り返し、箱の幅は最長行に合わせる）、チェックなしは固定の幅（今の幅のまま、入力した文字は
  // その幅で折り返す）。高さはどちらも行数に合わせる。幅のハンドルをドラッグすると固定の幅になるので、チェックが外れる。複数選択で
  // そろっていない時は、どちらでもない表示（indeterminate）にする。値を当てるのは annotate-text-style.js の setFitWidth（1 世代）。
  // annotation-props.js・annotation-bulk-props.js・trim-props.js・mosaic-props.js が render を呼ぶ。

  let el = null;

  // entries は選択中の書き込み（無ければ空）。テキスト・吹き出しがあれば表示して true。
  function render(entries = []) {
    if (el === null)
      return false;
    const texts = (entries ?? []).filter((entry) => entry?.kind === 'text' && entry.readonly !== true);
    el.row.hidden = texts.length === 0;
    if (texts.length === 0)
      return false;
    const fits = texts.map((entry) => typeof entry.width !== 'number');
    el.check.checked = fits.at(-1);
    el.check.indeterminate = fits.some((fit) => fit !== fits.at(-1));
    return true;
  }

  function init(doc, win) {
    if (win.__sigkFitRowReady === true)
      return false;
    const row = doc.getElementById('props-fit-width-row');
    const check = doc.getElementById('props-fit-width');
    if (row === null || check === null)
      return false;
    win.__sigkFitRowReady = true;
    el = { row, check };
    check.addEventListener('change', () => root.SigK.annotateTextStyle?.setFitWidth(check.checked));
    root.SigK.fieldEscape?.bind(check);
    return true;
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.annotationFitRow = { init, render };
})(typeof window !== 'undefined' ? window : globalThis);
