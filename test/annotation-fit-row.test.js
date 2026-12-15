'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShell, makeSource } = require('./harness.js');

// プロパティパネルのチェック欄「幅自動調整」（docs/07 決定104 ①）。チェックありは自動の幅（width 'auto'）、チェックなしは今の幅で固定
// （width が数）。テキスト・吹き出しを選択している時だけ表示し、幅のハンドルで固定の幅にするとチェックが外れる。

const A = 'C:\\work\\a.pdf';

async function withShell(t) {
  const shell = await createShell({ files: { [A]: makeSource({ path: A, name: 'a.pdf' }) } });
  t.after(() => shell.cleanup());
  await shell.SigK.tabs.openPath(A);
  await shell.flush();
  shell.SigK.shell.setMode(shell.document, 'annot');
  return shell;
}

const pageNode = (shell) => shell.document.querySelector('.pdf-page[data-page="1"]');
const px = (shell, point) => shell.SigK.viewer.getTextLayer(0).viewport.convertToViewportPoint(point[0], point[1]);

function mouse(shell, type, target, [x, y]) {
  target.dispatchEvent(new shell.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === 'mouseup' ? 0 : 1 }));
}

// テキストの書き込みツールで point（紙の pt）に置き、body を打って確定する。置いた書き込みの鍵を返す。
function placeText(shell, point, body, tool = 'text') {
  const { SigK, document } = shell;
  SigK.annotate.setTool(tool);
  const at = px(shell, point);
  mouse(shell, 'mousedown', pageNode(shell), at);
  mouse(shell, 'mouseup', pageNode(shell), at);
  const editor = document.querySelector('textarea.free-text-editor');
  editor.value = body;
  editor.dispatchEvent(new shell.window.Event('input', { bubbles: true }));
  editor.dispatchEvent(new shell.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  SigK.annotate.setTool(null);
  return SigK.viewer.getAnnotations().added.at(-1).id;
}

const entryOf = (shell, key) => shell.SigK.annotationState.findAnnot(shell.SigK.viewer.getAnnotations(), shell.SigK.viewer.getImported(), key);
const row = (shell) => shell.document.getElementById('props-fit-width-row');
const check = (shell) => shell.document.getElementById('props-fit-width');

function toggle(shell, checked) {
  check(shell).checked = checked;
  check(shell).dispatchEvent(new shell.window.Event('change', { bubbles: true }));
}

const LONG = 'あいうえおかきくけこさしすせそたちつてと';

test('テキストを選択するとチェック欄が表示され、新しく置いたテキストはチェックあり（自動の幅）', async (t) => {
  const shell = await withShell(t);
  const key = placeText(shell, [100, 700], LONG);
  shell.SigK.annotate.select(key);
  assert.equal(row(shell).hidden, false);
  assert.equal(check(shell).checked, true);
  assert.equal(entryOf(shell, key).width, 'auto');
});

test('チェックを外すと今の幅で固定され、箱も行も変わらず 1 世代。チェックを付けると自動の幅に戻る', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const key = placeText(shell, [100, 700], LONG);
  SigK.annotate.select(key);
  const before = entryOf(shell, key);
  const at = SigK.pageEdit.getHistoryState().at;
  toggle(shell, false);
  const fixed = entryOf(shell, SigK.annotate.getSelected());
  assert.equal(typeof fixed.width, 'number');
  assert.deepEqual(SigK.freeTextMetrics.layoutOfEntry(fixed).lines, SigK.freeTextMetrics.layoutOfEntry(before).lines);
  fixed.rect.forEach((value, index) => assert.ok(Math.abs(value - before.rect[index]) <= 0.05, `${fixed.rect} と ${before.rect}`));
  assert.equal(SigK.pageEdit.getHistoryState().at, at + 1);
  assert.equal(check(shell).checked, false);

  SigK.pageEdit.undo();
  assert.equal(entryOf(shell, key).width, 'auto');
  assert.equal(check(shell).checked, true);
  SigK.pageEdit.redo();
  toggle(shell, true);
  assert.equal(entryOf(shell, SigK.annotate.getSelected()).width, 'auto');
  assert.equal(check(shell).checked, true);
});

test('固定の幅から自動の幅に戻すと、全角 12 字で折り返し直して箱の幅が最長行に合う', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const key = placeText(shell, [100, 700], LONG);
  SigK.annotate.select(key);
  const auto = SigK.freeTextMetrics.layoutOfEntry(entryOf(shell, key));
  // 幅を 5 字分に固定した形にしてから、チェックを付ける。
  const narrow = SigK.freeTextStyle.patchFor('fitWidth', false, entryOf(shell, key));
  assert.notEqual(narrow, null);
  SigK.annotateTextStyle.setFitWidth(false);
  const entry = entryOf(shell, SigK.annotate.getSelected());
  const five = { ...entry, width: entry.fontSize * 5 };
  assert.ok(SigK.freeTextMetrics.layoutOfEntry(five).lines.length > auto.lines.length);
  toggle(shell, true);
  const back = entryOf(shell, SigK.annotate.getSelected());
  assert.deepEqual(SigK.freeTextMetrics.layoutOfEntry(back).lines, auto.lines);
});

test('幅を持たない今までの形はチェックありで表示し、チェックを外すと最長の段落の幅で固定する', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const key = placeText(shell, [100, 700], 'あいう\nかきくけこ');
  const { width, ...old } = entryOf(shell, key);
  assert.equal(width, 'auto');
  assert.equal(SigK.freeTextStyle.patchFor('fitWidth', true, old), null);
  const patch = SigK.freeTextStyle.patchFor('fitWidth', false, old);
  assert.equal(typeof patch.width, 'number');
  assert.deepEqual(SigK.freeTextMetrics.layoutOfEntry({ ...old, ...patch }).lines.length, 2);
});

test('複数選択でそろっていなければどちらでもない表示になり、チェックを付けると全部が自動の幅になる', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const a = placeText(shell, [100, 700], LONG);
  const b = placeText(shell, [100, 500], LONG);
  SigK.annotate.select(a);
  SigK.annotateTextStyle.setFitWidth(false);
  const fixedKey = SigK.annotate.getSelected();
  SigK.annotate.selectKeys([fixedKey, b]);
  assert.equal(row(shell).hidden, false);
  assert.equal(check(shell).indeterminate, true);
  toggle(shell, true);
  for (const key of SigK.annotate.getSelection())
    assert.equal(entryOf(shell, key).width, 'auto');
  assert.equal(check(shell).indeterminate, false);
});

test('吹き出しでも表示し、図形だけの選択・書き込みツールを選択している時は表示しない', async (t) => {
  const shell = await withShell(t);
  const { SigK } = shell;
  const callout = placeText(shell, [100, 700], LONG, 'callout');
  SigK.annotate.select(callout);
  assert.equal(row(shell).hidden, false);
  SigK.annotate.setTool('shape');
  SigK.annotate.setShapeKind('square');
  mouse(shell, 'mousedown', pageNode(shell), px(shell, [100, 400]));
  mouse(shell, 'mousemove', shell.document.body, px(shell, [200, 300]));
  mouse(shell, 'mouseup', pageNode(shell), px(shell, [200, 300]));
  assert.equal(row(shell).hidden, true, '書き込みツールを選択している時');
  SigK.annotate.setTool(null);
  SigK.annotate.select(SigK.viewer.getAnnotations().added.at(-1).id);
  assert.equal(row(shell).hidden, true, '図形だけを選択している時');
});

test('幅のハンドルをドラッグして固定の幅にすると、チェックが外れる', async (t) => {
  const shell = await withShell(t);
  const { SigK, document } = shell;
  const key = placeText(shell, [100, 700], LONG);
  SigK.annotate.select(key);
  assert.equal(check(shell).checked, true);
  const right = SigK.annotationFrame.shown().shape.handles.find((handle) => handle.id === 'right');
  mouse(shell, 'mousedown', pageNode(shell), right.at);
  mouse(shell, 'mousemove', document.body, [right.at[0] - 40, right.at[1]]);
  mouse(shell, 'mouseup', pageNode(shell), [right.at[0] - 40, right.at[1]]);
  assert.equal(typeof entryOf(shell, SigK.annotate.getSelected()).width, 'number');
  assert.equal(check(shell).checked, false);
});
