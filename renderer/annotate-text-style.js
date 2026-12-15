(function (root) {
  'use strict';

  // テキストの書式（文字の大きさ・太字・斜体・塗り・枠線・枠線の太さ）を選んでいるテキストに当てるか、次に置く値として覚える指揮
  // （spec-4-2 確定事項2・21・34、spec-4b-3a 確定事項J、spec-4b-4a 確定事項A3・G・H・K1）。当てる値は free-text-style.js が作る。
  // 2 件以上を選んでいれば、annotate-bulk.js の applyField でテキストにだけまとめて当てる。書き込みを直したときも、その値を次に付ける
  // 値にする（今までの色と同じ）。文字の大きさは annotate-tools.js、ほかは settings.json の annotTextStyle に覚える（決定47 ⑨と同じく
  // 道具ごと。起草者の判断）。欄の名前は annotation-style-patch.js と同じで、枠線の太さは lineWidth（右パネルの太さの行）。
  // 吹き出しの道具の分（文字の大きさも含む）は別に持ち、annotCalloutStyle に覚える（spec-4b-4b 確定事項F3）。どちらに覚えるかは、
  // 選んでいる書き込みが吹き出しか、何も選んでいなければ持っている道具で決める。

  // 次に置くテキスト（text）と吹き出し（callout）の書式。border は枠線の色（null は枠線なし）、borderWidth は枠線を付けるときの太さ。
  // font はフォントの id（版 1.5.0 の③）。既定の Noto Sans JP（質問 FT2 の推奨案A）の間は持たない。
  const nextStyles = { text: { bold: false, italic: false, fill: null, border: null, borderWidth: 1 }, callout: { ...root.SigK.annotationPresets.DEFAULT_CALLOUT_STYLE } };
  const SETTING_KEYS = Object.freeze({ text: 'annotTextStyle', callout: 'annotCalloutStyle' });
  // 欄の名前 → 次に付ける値の名前（文字の大きさは annotate-tools.js が覚える）。
  // 枠線「あり」（borderOn。決定102 ④・質問 SH8 案B）は、当てた枠線の色を border に覚える。
  const NEXT_KEYS = Object.freeze({ bold: 'bold', italic: 'italic', fill: 'fill', border: 'border', borderOn: 'border', lineWidth: 'borderWidth', font: 'font' });

  function annotate() {
    return root.SigK.annotate;
  }

  function viewer() {
    return root.SigK.viewer;
  }

  function presets() {
    return root.SigK.annotationPresets;
  }

  // 選んでいる書き込みを patch で直して 1 世代積み、選び直す。読み込んだものは写しに変わり、選択は写しへ移す。
  // gesture は欄の名前（同じ欄を続けて変えたら 1 世代に畳む。spec-4b-3a 確定事項J）。
  function updateSelected(entry, patch, gesture) {
    const annots = viewer().getAnnotations();
    const next = root.SigK.annotationState.updateAnnot(annots, entry, patch);
    if (next === annots)
      return false;
    const before = annotate().getSelected();
    const after = entry.ref !== undefined ? next.added.at(-1).id : before;
    root.SigK.pageEdit.commitAnnots(next, { annot: { before, after }, gesture });
    annotate().select(after);
    return true;
  }

  // 覚える先（text か callout）。選んでいる 1 件が吹き出しなら callout、何も選んでいなければ持っている道具。
  function toolKey() {
    const entry = annotate().selectedEntry();
    const kind = entry === null ? annotate().drawingTool() : presets().kindOf(entry);
    return kind === 'callout' ? 'callout' : 'text';
  }

  // 次に付ける値として覚える。テキストの文字の大きさは annotate-tools.js、ほかは settings.json に書く。
  function rememberFor(field, value, tool = toolKey()) {
    if (field === 'fontSize' && tool === 'text')
      return annotate().rememberFontSize(value);
    const key = field === 'fontSize' ? 'fontSize' : NEXT_KEYS[field];
    if (key === undefined)
      return false;
    nextStyles[tool][key] = value;
    root.SigK.shell?.persist?.({ [SETTING_KEYS[tool]]: { [key]: value } });
    return true;
  }

  // 欄の値を当てる。2 件以上ならテキストにだけまとめて、1 件ならそのテキストに（テキストでなければ当てない）当て、次に付ける値として覚える。
  function applyText(field, value) {
    if (annotate().getSelection().length > 1)
      return root.SigK.annotateBulk.applyField(field, value);
    const entry = annotate().selectedEntry();
    const tool = toolKey();
    const patch = root.SigK.freeTextStyle.patchFor(field, value, entry);
    if (patch !== null)
      updateSelected(entry, patch, field);
    rememberFor(field, value, tool);
    root.SigK.annotationProps?.refresh();
    return true;
  }

  function isColorOrNone(value) {
    return value === null || root.SigK.shapeStyle.isHexColor(value);
  }

  function setFontSize(size) {
    return presets().isFontSize(size) && applyText('fontSize', size);
  }

  // 太字か斜体を付け外しする（spec-4b-4a 確定事項G3）。
  function setTextFlag(field, value) {
    return root.SigK.freeTextStyle.FLAGS.includes(field) && typeof value === 'boolean' && applyText(field, value);
  }

  // 塗り（'#rrggbb' か null。spec-4b-4a 確定事項G4）。
  function setTextFill(color) {
    return isColorOrNone(color) && applyText('fill', color === null ? null : color.toLowerCase());
  }

  // 枠線の色（'#rrggbb' か null）。
  function setBorder(color) {
    return isColorOrNone(color) && applyText('border', color === null ? null : color.toLowerCase());
  }

  // 枠線「なし」（行「枠線」のラジオボタン。決定102 ④・質問 SH8 案B）。1 件の時は、「あり」に戻す時のために元の枠線の色を記憶する
  // （stroke-color-memo.js。2 件以上は annotate-bulk.js が記憶する）。
  function setBorderNone() {
    const entry = annotate().getSelection().length > 1 ? null : annotate().selectedEntry();
    const before = entry?.borderColor ?? null;
    if (!setBorder(null))
      return false;
    if (before !== null && (annotate().selectedEntry()?.borderColor ?? null) === null)
      root.SigK.strokeColorMemo?.remember(annotate().getSelected(), before);
    return true;
  }

  // 枠線「あり」。枠線の無いテキスト・吹き出しに、なしにする前の枠線の色を当てる。記憶が無ければ、行「枠線」の左側のボタンの色
  // （直前の色。color-memory.js）を当てる（Claude の判断）。枠線のあるものは変えない。
  function setBorderOn() {
    const color = root.SigK.colorMemory?.lastOf('line') ?? '#000000';
    if (annotate().getSelection().length > 1)
      return root.SigK.annotateBulk.applyField('borderOn', color);
    const entry = annotate().selectedEntry();
    if ((entry?.borderColor ?? null) !== null)
      return false;
    return setBorder(entry === null ? color : root.SigK.strokeColorMemo.colorOf(entry, color));
  }

  // 枠線の太さ（右パネルの太さの行。1〜40）。
  function setBorderWidth(width) {
    return presets().isLineWidth(width) && applyText('lineWidth', width);
  }

  // フォント（版 1.5.0 の③。このパソコンで使えるフォントの id）。太字は変えない（太字の書体が無いフォントの太字は、文字の線を
  // 太くして描く。質問 FT3「案B 擬似太字」）。
  function setTextFont(id) {
    if (root.SigK.textFonts?.isAvailable(id) !== true)
      return false;
    return applyText('font', id);
  }

  // チェック欄「幅自動調整」（docs/07 決定104 ①）。選択中のテキスト・吹き出しにだけ当て、次に置くテキストの値としては覚えない。
  function setFitWidth(fit) {
    return typeof fit === 'boolean' && annotate().getSelection().length > 0 && applyText('fitWidth', fit);
  }

  // 次に置くテキスト（tool が 'callout' なら吹き出し。文字の大きさも持つ）の書式。
  function getNextStyle(tool = 'text') {
    return { ...nextStyles[tool === 'callout' ? 'callout' : 'text'] };
  }

  // 枠線の太さとして受け取れるか（吹き出しは既定の 1.5 も受ける）。
  function isBorderWidth(value, tool) {
    return presets().isLineWidth(value) || (tool === 'callout' && value === presets().DEFAULT_CALLOUT_STYLE.borderWidth);
  }

  // 起動時に設定から戻す（app.js）。形の合わない欄は今の値のまま。
  function applyNextStyle(style, tool = 'text') {
    const next = nextStyles[tool === 'callout' ? 'callout' : 'text'];
    for (const field of root.SigK.freeTextStyle.FLAGS) {
      if (typeof style?.[field] === 'boolean')
        next[field] = style[field];
    }
    for (const key of ['fill', 'border']) {
      if (style !== null && style !== undefined && isColorOrNone(style[key]))
        next[key] = style[key];
    }
    if (isBorderWidth(style?.borderWidth, tool))
      next.borderWidth = style.borderWidth;
    if (tool === 'callout' && presets().isFontSize(style?.fontSize))
      next.fontSize = style.fontSize;
    if (root.SigK.textFonts?.fontById(style?.font) !== null && typeof style?.font === 'string')
      next.font = style.font;
    root.SigK.annotationProps?.refresh();
    return getNextStyle(tool);
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.annotateTextStyle = { setFontSize, setTextFlag, setTextFill, setBorder, setBorderNone, setBorderOn, setBorderWidth, setTextFont, setFitWidth, getNextStyle, applyNextStyle, rememberFor };
})(typeof window !== 'undefined' ? window : globalThis);
