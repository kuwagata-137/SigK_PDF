'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShell, makeSource } = require('./harness.js');

// 書き込みをドラッグで動かしている間の、ページの表示域（#view）の自動スクロール（docs/07 決定103 ②）と、ドラッグ中にスクロールした分を
// 移動量に入れること。jsdom はレイアウトしないので、#view の大きさと位置は差し替える（幅 600・高さ 500、左上が (0,0)）。ページの枠の左上は
// (0,0) のままで、clientX/Y がそのまま .pdf-page 基準の CSS px になる。

const A = 'C:\\work\\a.pdf';
const VIEW = { width: 600, height: 500 };

async function withShell(t) {
  const shell = await createShell({ files: { [A]: makeSource({ path: A, name: 'a.pdf' }) } });
  t.after(() => {
    shell.SigK.annotateDragScroll.stop();
    shell.cleanup();
  });
  await shell.SigK.tabs.openPath(A);
  await shell.flush();
  shell.SigK.shell.setMode(shell.document, 'annot');
  const view = shell.document.getElementById('view');
  Object.defineProperty(view, 'clientWidth', { configurable: true, value: VIEW.width });
  Object.defineProperty(view, 'clientHeight', { configurable: true, value: VIEW.height });
  view.getBoundingClientRect = () => ({ left: 0, top: 0, right: VIEW.width, bottom: VIEW.height, width: VIEW.width, height: VIEW.height, x: 0, y: 0 });
  return shell;
}

const pageNode = (shell) => shell.document.querySelector('.pdf-page[data-page="1"]');
const viewport = (shell) => shell.SigK.viewer.getTextLayer(0).viewport;
const px = (shell, point) => viewport(shell).convertToViewportPoint(point[0], point[1]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mouse(shell, type, target, [x, y]) {
  target.dispatchEvent(new shell.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === 'mouseup' ? 0 : 1 }));
}

function drawSquare(shell, from, to) {
  const { SigK } = shell;
  const tool = SigK.annotate.getTool();
  SigK.annotate.setTool('shape');
  SigK.annotate.setShapeKind('square');
  mouse(shell, 'mousedown', pageNode(shell), px(shell, from));
  mouse(shell, 'mousemove', shell.document.body, px(shell, to));
  mouse(shell, 'mouseup', pageNode(shell), px(shell, to));
  SigK.annotate.setTool(tool);
  SigK.annotate.select(null);
  return SigK.viewer.getAnnotations().added.at(-1).id;
}

// 四角を 2 つ描いて両方を選択し（ハンドルを表示しない）、1 つ目の上の辺を押して、少し動かして掴んだ状態にする。押した点（px）を返す。
function grabTwo(shell) {
  const a = drawSquare(shell, [100, 700], [200, 600]);
  const b = drawSquare(shell, [300, 700], [400, 600]);
  shell.SigK.annotate.selectKeys([a, b]);
  const at = px(shell, [150, 700]);
  mouse(shell, 'mousedown', pageNode(shell), at);
  mouse(shell, 'mousemove', shell.document.body, [at[0] + 10, at[1]]);
  assert.equal(shell.SigK.annotatePointer.isDragging(), true);
  return { a, b, at };
}

const rectOf = (shell, key) => {
  const { SigK } = shell;
  return [...SigK.annotationState.findAnnot(SigK.viewer.getAnnotations(), SigK.viewer.getImported(), key).rect];
};
const near = (actual, expected) => actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) <= 0.05, `${actual} は ${expected} に近くない`));

test('ドラッグ中にスクロールした分も移動量に入る（ホイールでのスクロールも同じ。決定103 ②）', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const { a, at } = grabTwo(shell);
  const view = document.getElementById('view');
  view.scrollTop = 50;
  view.dispatchEvent(new shell.window.Event('scroll'));
  assert.equal(document.querySelector(`.annot-layer g[data-annot="${a}"]`).style.transform, 'translate(10px, 50px)');
  mouse(shell, 'mouseup', pageNode(shell), [at[0] + 10, at[1]]);
  const scale = viewport(shell).scale;
  near(rectOf(shell, a), [100 + 10 / scale, 600 - 50 / scale, 200 + 10 / scale, 700 - 50 / scale]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), false);
});

test('カーソルを表示域の下の端に寄せると下へ自動でスクロールし、書き込みが付いてくる。端から離すと止まる', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const { a, at } = grabTwo(shell);
  const view = document.getElementById('view');
  mouse(shell, 'mousemove', document.body, [at[0], VIEW.height - 10]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), true);
  await wait(120);
  const scrolled = view.scrollTop;
  assert.ok(scrolled >= SigK.annotateDragScroll.AUTO_SCROLL.step, `scrollTop ${scrolled}`);
  assert.equal(document.querySelector(`.annot-layer g[data-annot="${a}"]`).style.transform, `translate(0px, ${VIEW.height - 10 - at[1] + scrolled}px)`);
  mouse(shell, 'mousemove', document.body, [at[0], VIEW.height / 2]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), false);
  await wait(60);
  assert.equal(view.scrollTop, scrolled);
  mouse(shell, 'mouseup', pageNode(shell), [at[0], VIEW.height / 2]);
  const scale = viewport(shell).scale;
  const dy = VIEW.height / 2 - at[1] + scrolled;
  near(rectOf(shell, a), [100, 600 - dy / scale, 200, 700 - dy / scale]);
});

test('表示域の外（上）までカーソルを出しても上へ、左の端では左へスクロールする', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const view = document.getElementById('view');
  view.scrollTop = 300;
  view.scrollLeft = 200;
  const { at } = grabTwo(shell);
  mouse(shell, 'mousemove', document.body, [VIEW.width / 2, -40]);
  await wait(80);
  assert.ok(view.scrollTop < 300, `scrollTop ${view.scrollTop}`);
  assert.equal(view.scrollLeft, 200);
  mouse(shell, 'mousemove', document.body, [5, VIEW.height / 2]);
  await wait(80);
  assert.ok(view.scrollLeft < 200, `scrollLeft ${view.scrollLeft}`);
  mouse(shell, 'mouseup', pageNode(shell), [at[0], at[1]]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), false);
});

test('押しただけ（動かしていない）では、端でも自動でスクロールしない', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  const b = drawSquare(shell, [300, 700], [400, 600]);
  SigK.annotate.selectKeys([a, b]);
  // 表示域を小さくして、押した点を下の端に入れる。
  const at = px(shell, [150, 700]);
  Object.defineProperty(document.getElementById('view'), 'clientHeight', { configurable: true, value: at[1] + 10 });
  mouse(shell, 'mousedown', pageNode(shell), at);
  mouse(shell, 'mousemove', document.body, [at[0] + 1, at[1]]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), false);
  mouse(shell, 'mouseup', pageNode(shell), [at[0] + 1, at[1]]);
});

test('取りやめ（Esc）と窓の blur で、自動スクロールが止まる', async (t) => {
  const shell = await withShell(t);
  const { SigK, document, window } = shell;
  const { at } = grabTwo(shell);
  mouse(shell, 'mousemove', document.body, [at[0], VIEW.height - 5]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), true);
  SigK.annotateGrab.cancel();
  assert.equal(SigK.annotateDragScroll.isScrolling(), false);

  grabTwoAgain(shell, at);
  mouse(shell, 'mousemove', document.body, [at[0], VIEW.height - 5]);
  assert.equal(SigK.annotateDragScroll.isScrolling(), true);
  window.dispatchEvent(new window.Event('blur'));
  assert.equal(SigK.annotateDragScroll.isScrolling(), false);
  mouse(shell, 'mouseup', pageNode(shell), at);
});

function grabTwoAgain(shell, at) {
  mouse(shell, 'mousedown', pageNode(shell), at);
  mouse(shell, 'mousemove', shell.document.body, [at[0] + 10, at[1]]);
  assert.equal(shell.SigK.annotatePointer.isDragging(), true);
}
