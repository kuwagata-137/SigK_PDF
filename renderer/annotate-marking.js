(function (root) {
  'use strict';

  // マーキングの指揮（spec-7-9 確定事項F3〜F5）。
  //
  // 配置（place）・次に配置する値（形・大きさ・線の太さ）の記憶・選択中のマーキングの形と大きさと番号の変更を、annotation-state.js の
  // 操作と page-edit.commitAnnots（1 本の履歴）に結ぶ。色と透明度は、ほかの書き込みツールと同じく annotate-next-style.js と
  // annotate-opacity.js が記憶する。押し離しの振り分けは annotate-press.js、ハンドルは marking-handles.js、行は marking-props.js。
  //
  // 番号付き丸の次の番号は、別の状態を持たず、文書の中の番号付き丸の番号の最大値＋1 で求める（取り消し・やり直し・タブの切り替え・
  // 保存し直しで食い違わない。Claude の判断）。コピーした番号付き丸は同じ番号のまま、削除しても番号は詰めない（Claude の判断）。

  const state = { next: null, lineWidth: null };

  function rules() {
    return root.SigK.markingRules;
  }

  function geometry() {
    return root.SigK.markingGeometry;
  }

  function annotate() {
    return root.SigK.annotate;
  }

  function viewer() {
    return root.SigK.viewer;
  }

  function annotationState() {
    return root.SigK.annotationState;
  }

  function refresh() {
    root.SigK.annotationProps?.refresh();
  }

  function round(value) {
    return Math.round(value * 100) / 100;
  }

  // 次に配置する値の記憶 state.next は、番号付き丸の外の円 numberOuter も持つ（決定102 ⑥。marking-rules.js の nextMarkingOf・foldNext）。
  function reset() {
    const { shape, outer, dot, ring, cross, fontSize } = rules().DEFAULTS;
    state.next = { shape, outer, dot, ring, cross, fontSize, numberOuter: rules().NUMBER_OUTER };
    state.lineWidth = rules().DEFAULT_LINE_WIDTH;
  }

  // 次に配置する形と大きさ（番号は持たない。番号付き丸なら外の円は numberOuter）。
  function getNext() {
    return rules().nextMarkingOf(state.next);
  }

  function getLineWidth() {
    return state.lineWidth;
  }

  function persist(partial) {
    root.SigK.shell?.persist?.({ annotMarking: partial });
  }

  // 起動時に settings.json の annotMarking から戻す。範囲の外の欄は今の値のまま（中の円は getNext が外の円で止める）。
  function apply(memo) {
    if (rules().isShape(memo?.shape))
      state.next.shape = memo.shape;
    for (const field of rules().SIZE_FIELDS) {
      if (rules().inRange(field, memo?.[field]))
        state.next[field] = memo[field];
    }
    if (rules().inRange('outer', memo?.numberOuter))
      state.next.numberOuter = memo.numberOuter;
    if (root.SigK.annotationPresets.isLineWidth(memo?.lineWidth))
      state.lineWidth = memo.lineWidth;
    refresh();
    return { ...state.next, lineWidth: state.lineWidth };
  }

  function rememberLineWidth(width) {
    if (!root.SigK.annotationPresets.isLineWidth(width))
      return false;
    state.lineWidth = width;
    persist({ lineWidth: width });
    return true;
  }

  // 次に配置する値の記憶を next（reset と同じ欄）にして、settings.json にも書く（番号は記憶しない）。
  function rememberNext(next) {
    state.next = { ...next };
    persist({ ...state.next });
  }

  // 文書の中の番号付き丸の番号の最大値＋1（無ければ 1。上限 9999）。
  function nextNumber() {
    const view = viewer();
    const annots = view?.getAnnotations() ?? { added: [], removed: [] };
    const imported = Object.values(view?.getImported() ?? {}).flat().filter((entry) => !(annots.removed ?? []).includes(entry.ref));
    const numbers = [...(annots.added ?? []), ...imported].filter((entry) => entry.marking?.shape === 'number').map((entry) => entry.marking.number);
    return Math.min(rules().NUMBER_MAX, Math.max(0, ...numbers) + 1);
  }

  function viewportOf(index) {
    return root.SigK.freeTextEditor?.pageOf(index)?.viewport ?? viewer()?.getTextLayer(index)?.viewport ?? null;
  }

  // 次に配置する値の書き込み（id なし）。marking は形と大きさ（番号付き丸なら次の番号を付ける）、center は中心（pt）。
  // ドラッグの下書き（marking-draft.js）も同じ形で描く。
  function entryOf({ src, center, marking = getNext() }) {
    const sized = marking.shape === 'number' ? { ...marking, number: nextNumber() } : marking;
    return {
      src, kind: 'marking', color: annotate().colorOf('marking'), opacity: root.SigK.annotateOpacity?.opacityOf('marking') ?? 1,
      lineWidth: state.lineWidth, text: '', marking: sized, ...geometry().frameOf(sized, center.map(round)),
    };
  }

  // ドラッグで決めた外の円の直径（pt）の、次に配置する値（決定102 ⑦）。範囲の外は端で止め、中の円は外の円で止める。
  function drawnMarking(outer) {
    return rules().clampedSize(getNext(), 'outer', outer);
  }

  // 中心 center（pt）に配置し、配置した書き込みを選択する（確定事項F3）。
  function placeAt({ src, center, marking }) {
    if (viewer()?.getState().open !== true || !Number.isInteger(src))
      return false;
    const id = annotationState().newId();
    const next = annotationState().addAnnot(viewer().getAnnotations(), { id, ...entryOf({ src, center, marking }) });
    root.SigK.pageEdit.commitAnnots(next, { annot: { before: null, after: id } });
    annotate().select(id);
    return true;
  }

  // マーキングのツールでページをクリックした点（.pdf-page 基準の CSS px）を中心に、次に配置する値で配置する（確定事項F3）。
  function place({ index, point }) {
    const viewport = viewportOf(index);
    if (viewport === null)
      return false;
    return placeAt({ src: viewer()?.getPlan()[index]?.src, center: viewport.convertToPdfPoint(point[0], point[1]) });
  }

  // 1 件だけ選択している、編集できるマーキング。無ければ null。
  function selectedMarking() {
    if (annotate().getSelection().length !== 1)
      return null;
    const entry = annotate().selectedEntry();
    return entry?.kind === 'marking' && entry.readonly !== true ? entry : null;
  }

  // 選択中のマーキングに新しい marking を当て、中心を保って rect を作り直して 1 世代積む。
  function commitMarking(entry, marking) {
    const center = geometry().centerOf(entry.rect).map(round);
    return root.SigK.annotateTransform.commit(entry, { marking, ...geometry().frameOf(marking, center) });
  }

  // 形の行から（確定事項F2）。選択中のマーキングがあればその形を変え、次に配置する形としても記憶する。
  function setShape(shape) {
    if (!rules().isShape(shape))
      return false;
    const entry = selectedMarking();
    if (entry === null && annotate().drawingTool() !== 'marking')
      return false;
    if (entry !== null && entry.marking.shape !== shape)
      commitMarking(entry, rules().withShape(entry.marking, shape, nextNumber()));
    rememberNext({ ...state.next, shape });
    refresh();
    return true;
  }

  // 大きさの数値欄から（確定事項F4）。範囲の外・中の円が外の円より大きくなる値は当てずに false（数値欄は今の値に戻す）。
  function setSize(field, value) {
    const entry = selectedMarking();
    if (entry === null && annotate().drawingTool() !== 'marking')
      return false;
    const marking = rules().withSize(entry?.marking ?? getNext(), field, value);
    if (marking === null)
      return false;
    if (entry !== null)
      commitMarking(entry, marking);
    rememberNext(rules().foldNext(state.next, marking));
    refresh();
    return true;
  }

  // 番号の数値欄から。番号付き丸を選択している時だけ。
  function setNumber(value) {
    const entry = selectedMarking();
    const marking = entry === null ? null : rules().withNumber(entry.marking, value);
    if (marking === null)
      return false;
    commitMarking(entry, marking);
    refresh();
    return true;
  }

  reset();

  const SigK = (root.SigK = root.SigK || {});
  SigK.annotateMarking = {
    reset, apply, getNext, getLineWidth, rememberLineWidth, nextNumber, entryOf, drawnMarking, placeAt, place, selectedMarking, setShape, setSize, setNumber,
  };
})(typeof window !== 'undefined' ? window : globalThis);
