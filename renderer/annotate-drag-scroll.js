(function (root) {
  'use strict';

  // 書き込みをドラッグで動かしている間、カーソルをページの表示域（#view）の上下左右の端に寄せたら、表示を自動でスクロールする
  // （docs/07 決定103 ②）。端から 36 px 以内（表示域の外も含む）にカーソルがある間、30 ms ごとに 18 px スクロールする。値はツールモードの
  // 帯の自動スクロール（strip-drag.js の AUTO_SCROLL）と同じ。1 回分の量は page-grid-rules.js の autoScrollStep が決める。
  // スクロールした分を移動量に入れるのは annotate-grab.js（offsetOf）。ここはスクロールすることだけを持つ。

  const AUTO_SCROLL = Object.freeze({ edge: 36, step: 18, interval: 30 });

  const state = { view: null, win: null, timer: 0, step: [0, 0], onTick: null, blurReady: new WeakSet() };

  // カーソルの位置（clientX/Y）での 1 回分のスクロール量 [横, 縦]。表示域の枠線とスクロールバーの幅は除いて測る。
  function stepAt(view, point) {
    const box = view.getBoundingClientRect();
    const rule = root.SigK.pageGridRules.autoScrollStep;
    const { edge, step } = AUTO_SCROLL;
    return [
      rule({ y: point[0] - box.left - view.clientLeft, viewportHeight: view.clientWidth, edge, step }),
      rule({ y: point[1] - box.top - view.clientTop, viewportHeight: view.clientHeight, edge, step }),
    ];
  }

  function stop() {
    if (state.timer !== 0)
      state.win.clearInterval(state.timer);
    Object.assign(state, { timer: 0, step: [0, 0], onTick: null });
  }

  function tick() {
    const { view, step } = state;
    if (view === null || view.isConnected !== true) {
      stop();
      return;
    }
    view.scrollLeft += step[0];
    view.scrollTop += step[1];
    state.onTick?.();
  }

  // ドラッグ中のカーソルが動くたびに呼ぶ。端にあればスクロールを始め（続け）、端から離れたら止める。onTick はスクロールした後に呼ぶ（描き直し）。
  function update({ view, point, onTick }) {
    const win = view?.ownerDocument?.defaultView ?? null;
    if (view === null || view === undefined || win === null) {
      stop();
      return;
    }
    const step = stepAt(view, point);
    if (step[0] === 0 && step[1] === 0) {
      stop();
      return;
    }
    // 窓のフォーカスが外れたら止める（離しが届かないことがあるため。annotate-hand.js と同じ）。
    if (!state.blurReady.has(win)) {
      state.blurReady.add(win);
      win.addEventListener('blur', stop);
    }
    Object.assign(state, { view, win, step, onTick });
    if (state.timer === 0)
      state.timer = win.setInterval(tick, AUTO_SCROLL.interval);
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.annotateDragScroll = { AUTO_SCROLL, update, stop, isScrolling: () => state.timer !== 0 };
})(typeof window !== 'undefined' ? window : globalThis);
