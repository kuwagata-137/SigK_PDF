'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShell, createPdfjsStub, makeSource } = require('./harness.js');

// 選択中の書き込みを矢印キーで動かす（docs/07 決定103 ①）。押している間は見た目だけを動かし、矢印キーを全部離した時に 1 世代にする。
// jsdom はレイアウトしないので、画面の px は表示の換算（viewport）の px のまま。

const A = 'C:\\work\\a.pdf';

// 1 ページ目に読み込んだハイライト（12R。動かせない）。
const IMPORTED = {
  0: [
    { id: '12R', subtype: 'Highlight', rect: [48, 300, 232, 310], quadPoints: [48, 310, 232, 310, 48, 300, 232, 300], color: new Uint8ClampedArray([255, 228, 90]), opacity: 1 },
  ],
};

async function withShell(t) {
  const shell = await createShell({
    pdfjs: createPdfjsStub({ annotations: IMPORTED }),
    files: { [A]: makeSource({ path: A, name: 'a.pdf' }) },
  });
  t.after(() => shell.cleanup());
  await shell.SigK.tabs.openPath(A);
  await shell.flush();
  await shell.SigK.annotationImport.settled();
  await shell.flush();
  shell.SigK.shell.setMode(shell.document, 'annot');
  return shell;
}

const pageNode = (shell) => shell.document.querySelector('.pdf-page[data-page="1"]');
const viewport = (shell) => shell.SigK.viewer.getTextLayer(0).viewport;
const px = (shell, point) => viewport(shell).convertToViewportPoint(point[0], point[1]);

function mouse(shell, type, target, [x, y]) {
  target.dispatchEvent(new shell.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === 'mouseup' ? 0 : 1 }));
}

function drawSquare(shell, from, to) {
  const { SigK } = shell;
  SigK.annotate.setTool('shape');
  SigK.annotate.setShapeKind('square');
  mouse(shell, 'mousedown', pageNode(shell), px(shell, from));
  mouse(shell, 'mousemove', shell.document.body, px(shell, to));
  mouse(shell, 'mouseup', pageNode(shell), px(shell, to));
  SigK.annotate.setTool(null);
  SigK.annotate.select(null);
  return SigK.viewer.getAnnotations().added.at(-1).id;
}

function key(shell, type, name, { shift = false, target = shell.document.body } = {}) {
  const event = new shell.window.KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, shiftKey: shift });
  target.dispatchEvent(event);
  return event;
}

// name を times 回押して（キーリピートと同じく keydown だけが続けて届く）、離す。
function press(shell, name, times = 1, options = {}) {
  const events = [];
  for (let i = 0; i < times; i++)
    events.push(key(shell, 'keydown', name, options));
  key(shell, 'keyup', name, options);
  return events;
}

const rectOf = (shell, key) => {
  const { SigK } = shell;
  return [...SigK.annotationState.findAnnot(SigK.viewer.getAnnotations(), SigK.viewer.getImported(), key).rect];
};
const near = (actual, expected) => actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) <= 0.05, `${actual} は ${expected} に近くない`));
const historyAt = (shell) => shell.SigK.pageEdit.getHistoryState().at;

test('矢印キーを 3 回押して離すと、選択中の書き込みが画面の 3 px 分動き、1 世代になる（決定103 ①）', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  SigK.annotate.select(a);
  const scale = viewport(shell).scale;
  const at = historyAt(shell);
  const events = press(shell, 'ArrowRight', 3);
  assert.ok(events.every((event) => event.defaultPrevented));
  near(rectOf(shell, a), [100 + 3 / scale, 600, 200 + 3 / scale, 700]);
  assert.equal(historyAt(shell), at + 1);
  assert.equal(SigK.annotate.getSelected(), a);
  SigK.pageEdit.undo();
  near(rectOf(shell, a), [100, 600, 200, 700]);
});

test('押している間は見た目だけが動き、確定しない。上の矢印キーは紙の上へ動かす', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  SigK.annotate.select(a);
  const at = historyAt(shell);
  key(shell, 'keydown', 'ArrowUp');
  key(shell, 'keydown', 'ArrowUp');
  assert.equal(historyAt(shell), at);
  assert.equal(SigK.annotateNudge.isNudging(), true);
  assert.equal(document.querySelector(`.annot-layer g[data-annot="${a}"]`).style.transform, 'translate(0px, -2px)');
  key(shell, 'keyup', 'ArrowUp');
  assert.equal(historyAt(shell), at + 1);
  assert.equal(SigK.annotateNudge.isNudging(), false);
  const scale = viewport(shell).scale;
  near(rectOf(shell, a), [100, 600 + 2 / scale, 200, 700 + 2 / scale]);
});

test('Shift を押しながらなら 1 回で 10 px。2 つの向きを同時に押すと、両方を離した時に 1 世代', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  SigK.annotate.select(a);
  const scale = viewport(shell).scale;
  const at = historyAt(shell);
  key(shell, 'keydown', 'ArrowLeft', { shift: true });
  key(shell, 'keydown', 'ArrowDown');
  key(shell, 'keyup', 'ArrowLeft');
  assert.equal(historyAt(shell), at);
  key(shell, 'keyup', 'ArrowDown');
  assert.equal(historyAt(shell), at + 1);
  near(rectOf(shell, a), [100 - 10 / scale, 600 - 1 / scale, 200 - 10 / scale, 700 - 1 / scale]);
});

test('選択した全部が同じだけ動き、動かせない書き込み（ハイライト）は動かない', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  const b = drawSquare(shell, [300, 700], [400, 600]);
  SigK.annotate.selectKeys(['12R', a, b]);
  const scale = viewport(shell).scale;
  press(shell, 'ArrowRight', 5);
  near(rectOf(shell, a), [100 + 5 / scale, 600, 200 + 5 / scale, 700]);
  near(rectOf(shell, b), [300 + 5 / scale, 600, 400 + 5 / scale, 700]);
  near(rectOf(shell, '12R'), [48, 300, 232, 310]);
});

test('何も選択していない時と、動かせない書き込みだけを選択している時は、矢印キーを奪わない', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const at = historyAt(shell);
  assert.equal(key(shell, 'keydown', 'ArrowDown').defaultPrevented, false);
  SigK.annotate.selectKeys(['12R']);
  assert.equal(key(shell, 'keydown', 'ArrowDown').defaultPrevented, false);
  assert.equal(historyAt(shell), at);
});

test('検索の欄とプロパティパネルの欄の中の矢印キーは、欄のもの', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  SigK.annotate.select(a);
  const at = historyAt(shell);
  const input = document.createElement('input');
  document.body.append(input);
  assert.equal(key(shell, 'keydown', 'ArrowRight', { target: input }).defaultPrevented, false);
  const field = document.querySelector('#props .props-field');
  if (field !== null)
    assert.equal(key(shell, 'keydown', 'ArrowRight', { target: field }).defaultPrevented, false);
  assert.equal(historyAt(shell), at);
  near(rectOf(shell, a), [100, 600, 200, 700]);
});

test('ほかのモードでは矢印キーで書き込みを動かさない', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  SigK.annotate.select(a);
  SigK.shell.setMode(document, 'view');
  assert.equal(key(shell, 'keydown', 'ArrowRight').defaultPrevented, false);
});

test('押している途中の窓の blur・ほかのキー・クリックで、その前に確定する（離しの取りこぼし）', async (t) => {
  const shell = await withShell(t);
  const { SigK, window } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  SigK.annotate.select(a);
  const scale = viewport(shell).scale;
  const at = historyAt(shell);

  key(shell, 'keydown', 'ArrowRight');
  window.dispatchEvent(new window.Event('blur'));
  assert.equal(historyAt(shell), at + 1);
  near(rectOf(shell, a), [100 + 1 / scale, 600, 200 + 1 / scale, 700]);

  // 押している途中の Ctrl+Z は、先に確定してから、その確定を戻す。
  key(shell, 'keydown', 'ArrowRight');
  const undo = new window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
  shell.document.body.dispatchEvent(undo);
  assert.equal(historyAt(shell), at + 1);
  near(rectOf(shell, a), [100 + 1 / scale, 600, 200 + 1 / scale, 700]);

  key(shell, 'keydown', 'ArrowDown');
  mouse(shell, 'mousedown', shell.document.body, [0, 0]);
  assert.equal(SigK.annotateNudge.isNudging(), false);
  near(rectOf(shell, a), [100 + 1 / scale, 600 - 1 / scale, 200 + 1 / scale, 700 - 1 / scale]);
});

test('ドラッグで動かしている途中は、矢印キーで動かさない', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const a = drawSquare(shell, [100, 700], [200, 600]);
  const b = drawSquare(shell, [300, 700], [400, 600]);
  // 2 つ選択するとハンドルを表示しないので、上の辺を押せば掴む（annotate-grab.test.js と同じ）。
  SigK.annotate.selectKeys([a, b]);
  const at = px(shell, [150, 700]);
  mouse(shell, 'mousedown', pageNode(shell), at);
  mouse(shell, 'mousemove', shell.document.body, [at[0] + 20, at[1]]);
  assert.equal(SigK.annotatePointer.isDragging(), true);
  assert.equal(key(shell, 'keydown', 'ArrowRight').defaultPrevented, false);
  assert.equal(SigK.annotateNudge.isNudging(), false);
  mouse(shell, 'mouseup', pageNode(shell), [at[0] + 20, at[1]]);
});
