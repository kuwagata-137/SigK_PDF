(function (root) {
  'use strict';

  // 選択中の書き込みを矢印キーで少しずつ動かす（docs/07 決定103 ①）。
  //
  // 動かす物はドラッグと同じ（annotation-moves.js の isMovable。図形・ペン・テキスト・吹き出し・ノート・マーキング）。1 回の押しで画面の 1 px、
  // Shift を押しながらなら 10 px。押し続けると Windows のキーリピートで keydown が続けて届き、続けて動く。押している間は、ドラッグと同じく
  // 書き込みの <g> と枠を CSS の translate で動かすだけにし（annotate-grab.js の paint と同じ方法）、矢印キーを全部離した時に紙の座標の差分に
  // 直して 1 世代にする（Ctrl+Z 1 回で押す前の位置に戻る）。窓の blur・どこかの mousedown・矢印キーと Shift 以外の keydown でも、その前に確定する。
  // keydown の振り分けは viewer-keys.js の handleAnnotKey が持ち（編集モード・入力欄の外だけ）、ここは受けた矢印キーの処理だけを持つ。

  const STEP = 1;
  const SHIFT_STEP = 10;
  const DIRECTIONS = Object.freeze({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] });

  // 動かしている途中のもの { keys, viewport, node, offset(px), held(押している矢印キー), groups }。無ければ null。
  let nudge = null;

  function frame() {
    return root.SigK.annotationFrame;
  }

  function bulk() {
    return root.SigK.annotateBulk;
  }

  // ほかの操作（ドラッグ・描画・範囲選択・描いている途中の多角形）の最中は動かさない。
  function isBusy() {
    return root.SigK.annotateDragRoute?.isBusy() === true || root.SigK.annotatePlacing?.isActive() === true;
  }

  // 一覧・メニュー・選択欄の中の矢印キーは、その欄の項目を移る操作なので奪わない。
  function isListKey(event) {
    return event.defaultPrevented === true || (event.target?.closest?.('select, [role="menu"], [role="listbox"], [role="menubar"]') ?? null) !== null;
  }

  // 枠を表示しているページの表示の換算（viewport）とページの要素を控える。動かせる書き込みを選択していなければ null。
  function start(doc) {
    const keys = bulk()?.movableKeys() ?? [];
    const shown = frame()?.shown() ?? null;
    if (keys.length === 0 || shown === null || shown.viewport === null || shown.viewport === undefined)
      return null;
    const node = doc.querySelector(`.pdf-page[data-page="${shown.index + 1}"]`);
    if (node === null)
      return null;
    return { keys, viewport: shown.viewport, node, offset: [0, 0], held: new Set(), groups: new Map() };
  }

  // 書き込みの <g>。層が描き直されて外れていたら引き直す（annotate-grab.js の groupsOf と同じ）。
  function groupsOf(current) {
    for (const key of current.keys) {
      const group = current.groups.get(key) ?? null;
      if (group === null || group.isConnected !== true)
        current.groups.set(key, current.node.querySelector(`.annot-layer g[data-annot="${key}"]`));
    }
    return [...current.groups.values()].filter((group) => group !== null);
  }

  function paint(current) {
    const [dx, dy] = current.offset;
    const transform = dx === 0 && dy === 0 ? '' : `translate(${dx}px, ${dy}px)`;
    for (const group of groupsOf(current))
      group.style.transform = transform;
    frame()?.translate(dx, dy, current.keys);
  }

  function clearPaint(current) {
    for (const group of groupsOf(current))
      group.style.transform = '';
    frame()?.translate(0, 0);
  }

  // 矢印キーの keydown。動かしたら true（呼ぶ側はそれ以上流さない）。
  function handleKey(event) {
    const direction = DIRECTIONS[event.key];
    if (direction === undefined || event.ctrlKey || event.altKey || event.metaKey || isListKey(event))
      return false;
    if (nudge === null) {
      if (isBusy())
        return false;
      nudge = start(event.target?.ownerDocument ?? root.document);
      if (nudge === null)
        return false;
    }
    event.preventDefault();
    const step = event.shiftKey ? SHIFT_STEP : STEP;
    nudge.held.add(event.key);
    nudge.offset = [nudge.offset[0] + direction[0] * step, nudge.offset[1] + direction[1] * step];
    paint(nudge);
    return true;
  }

  // 動かした分を紙の座標の差分に直して 1 世代にする。動かしていなければ false。
  function flush() {
    const current = nudge;
    if (current === null)
      return false;
    nudge = null;
    clearPaint(current);
    const [dx, dy] = current.offset;
    if (dx === 0 && dy === 0)
      return false;
    const from = current.viewport.convertToPdfPoint(0, 0);
    const to = current.viewport.convertToPdfPoint(dx, dy);
    return bulk().moveSelected([to[0] - from[0], to[1] - from[1]]);
  }

  function onKeyUp(event) {
    if (nudge === null || DIRECTIONS[event.key] === undefined)
      return;
    nudge.held.delete(event.key);
    if (nudge.held.size === 0)
      flush();
  }

  // 矢印キーと Shift 以外のキー（Ctrl+Z・Delete・Esc など）は、先に確定してから通す。
  function onKeyDownCapture(event) {
    if (nudge !== null && DIRECTIONS[event.key] === undefined && event.key !== 'Shift')
      flush();
  }

  function init(doc, win) {
    doc.addEventListener('keydown', onKeyDownCapture, true);
    doc.addEventListener('keyup', onKeyUp);
    doc.addEventListener('mousedown', flush, true);
    win?.addEventListener('blur', flush);
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.annotateNudge = { STEP, SHIFT_STEP, init, handleKey, flush, isNudging: () => nudge !== null };
})(typeof window !== 'undefined' ? window : globalThis);
