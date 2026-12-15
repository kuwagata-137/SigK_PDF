'use strict';

// 起動確認の、書き込みの矢印キー移動と、ドラッグ中の自動スクロール（docs/07 決定103）。smoke-annotate.js が annotateScript に埋める。
//
// NUDGE_STEPS は smoke-annotate-steps.js の分岐の続き（else if の並び）で、埋め込む先のスクリプトにある
// SigK・name・arg・wait・pageNode・screenPoint・grabPointOf・round を使う。操作は次のもの。
//   nudge:ArrowRight:3        選択中の書き込みに、そのキーの keydown を 3 回（キーリピートと同じ）投げてから keyup を投げる。
//                             :shift を付けると Shift を押したまま。押している間に確定していないか（履歴）と、主の <g> の translate を控える
//   edge-drag:down            主を掴んで少し動かし、カーソルをページの表示域（#view）の下の端（:up は上の端）へ運んで 600 ms 待ち、
//                             真ん中へ戻して離す。待つ前後の scrollTop と、待った後の主の <g> の translate を控える
// 結果は window.__sigkSmokeNudge に積み、NUDGE_REPORT が nudgeReport に組む。文字列の中には ` と ${ を書かない
// （テンプレートの中に埋めるため）。

const NUDGE_STEPS = `
    else if (name === 'nudge') {
      const [key, times, mode] = arg.split(':');
      const shiftKey = mode === 'shift';
      const entry = SigK.annotate.primaryEntry();
      const before = entry.rect.map(round);
      const at = SigK.pageEdit.getHistoryState().at;
      for (let i = 0; i < Number(times); i++) {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
        await wait(30);
      }
      const group = document.querySelector('.annot-layer g[data-annot="' + (entry.ref ?? entry.id) + '"]');
      const holding = { historyDelta: SigK.pageEdit.getHistoryState().at - at, transform: group?.style.transform ?? null };
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key, shiftKey, bubbles: true, cancelable: true }));
      await wait(150);
      const after = SigK.annotate.primaryEntry();
      (window.__sigkSmokeNudge ??= []).push({ step: 'nudge', key, times: Number(times), shiftKey, scale: round(viewportOf(SigK.annotationFrame.shown()?.index ?? 0).scale), before, holding, after: after.rect.map(round), historyDelta: SigK.pageEdit.getHistoryState().at - at });
    } else if (name === 'edge-drag') {
      const entry = SigK.annotate.primaryEntry();
      const index = SigK.viewer.getPlan().findIndex((page) => page.src === entry.src);
      const before = entry.rect.map(round);
      const point = grabPointOf(entry);
      const [sx, sy] = screenPoint(index, point[0], point[1]);
      const view = document.getElementById('view');
      const box = view.getBoundingClientRect();
      const fire = (type, target, x, y) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === 'mouseup' ? 0 : 1 }));
      fire('mousedown', pageNode(index), sx, sy);
      fire('mousemove', document.body, sx + 10, sy);
      const edgeY = arg === 'up' ? box.top + 5 : box.top + view.clientTop + view.clientHeight - 5;
      const scrollBefore = view.scrollTop;
      fire('mousemove', document.body, sx + 10, edgeY);
      const scrolling = SigK.annotateDragScroll.isScrolling();
      await wait(600);
      const scrollAfter = view.scrollTop;
      const group = document.querySelector('.annot-layer g[data-annot="' + (entry.ref ?? entry.id) + '"]');
      const transform = group?.style.transform ?? null;
      const midY = box.top + view.clientHeight / 2;
      fire('mousemove', document.body, sx + 10, midY);
      const stopped = SigK.annotateDragScroll.isScrolling() === false;
      const scrollEnd = view.scrollTop;
      fire('mouseup', pageNode(index), sx + 10, midY);
      await wait(200);
      const after = SigK.annotate.primaryEntry();
      const scale = viewportOf(index).scale;
      (window.__sigkSmokeNudge ??= []).push({
        step: 'edge-drag', to: arg, scrolling, stopped, scrollBefore: round(scrollBefore), scrollAfter: round(scrollAfter), transform,
        expectedDy: round((midY - sy + scrollEnd - scrollBefore) / scale), before, after: after.rect.map(round),
      });
    }`;

const NUDGE_REPORT = `
  const nudgeReport = window.__sigkSmokeNudge ?? [];
`;

module.exports = { NUDGE_STEPS, NUDGE_REPORT };
