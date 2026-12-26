'use strict';

// 保存・読み込みの途中の操作で、編集が消えたりタブと中身が食い違ったりしないこと（docs/07 決定112 ②〜④）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createShell, makeSource } = require('./harness.js');

const pathOf = (name) => `C:\\work\\${name}.pdf`;
const A = pathOf('a');
const B = pathOf('b');
const C = pathOf('c');

// jsdom の中で作られた配列は型が違うので、素の値にして比べる。
const plain = (value) => JSON.parse(JSON.stringify(value));

function gate() {
  let open;
  const wait = new Promise((resolve) => { open = resolve; });
  return { wait, open };
}

async function setup(t, names) {
  const files = Object.fromEntries(['a', 'b', 'c'].map((name) => [pathOf(name), makeSource({ path: pathOf(name), name: `${name}.pdf`, size: 1024, mtimeMs: 1000 })]));
  const shell = await createShell({ files });
  t.after(() => shell.cleanup());
  for (const name of names)
    await shell.SigK.tabs.openPath(pathOf(name));
  await shell.flush();
  return shell;
}

// ワーカーの返事を hold まで止める。渡された spec を溜めて返す。
function holdSave(shell, hold = null) {
  const specs = [];
  shell.window.taskAPI.run = async (_id, spec) => {
    specs.push(spec);
    if (hold !== null)
      await hold.wait;
    return { ok: true, path: spec.target, signature: { size: 1, mtimeMs: 2000 + specs.length } };
  };
  return specs;
}

// 次の 1 回の読み込みだけを止める。
function holdOpen(shell) {
  const hold = gate();
  const original = shell.pdfjs.getDocument;
  let first = true;
  shell.pdfjs.getDocument = (options) => {
    const task = original(options);
    if (first) {
      first = false;
      const { promise } = task;
      task.promise = hold.wait.then(() => promise);
    }
    return task;
  };
  return hold;
}

const press = (shell, key, options = {}) => (shell.document.activeElement ?? shell.document.body)
  .dispatchEvent(new shell.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
const names = (shell) => plain(shell.SigK.tabs.list().map((tab) => tab.name));
const activeName = (shell) => shell.SigK.tabs.list().find((tab) => tab.active)?.name;
const rotations = (shell) => plain(shell.SigK.viewer.getPlan().map((page) => page.rotate));
const idOf = (shell, name) => shell.SigK.tabs.list().find((tab) => tab.name === name).id;
const clickTab = (shell, name) => shell.document.querySelector(`.tab[data-tab-id="${idOf(shell, name)}"]`)
  .dispatchEvent(new shell.window.MouseEvent('click', { bubbles: true }));

function typeNote(shell, text) {
  const state = shell.SigK.annotationState;
  const id = state.newId();
  shell.SigK.shell.setMode(shell.document, 'annot');
  shell.SigK.pageEdit.commitAnnots(state.addAnnot(shell.SigK.viewer.getAnnotations(), {
    id, src: 0, kind: 'note', color: '#ffd100', opacity: 1, text: '', author: 'x', rect: [10, 10, 30, 30], quads: [[10, 30, 30, 30, 10, 10, 30, 10]],
  }));
  shell.SigK.annotate.select(id);
  shell.SigK.annotationProps.focusContents();
  const field = shell.document.getElementById('props-contents');
  assert.equal(shell.document.activeElement, field);
  field.value = text;
  return field;
}

test('ノートの本文を書いている途中で保存すると、書いた本文が保存される', async (t) => {
  const shell = await setup(t, ['a']);
  typeNote(shell, '大事なメモ');
  const specs = holdSave(shell);
  await shell.SigK.save.saveActive();
  assert.deepEqual(plain(specs[0].annotations.add.map((entry) => entry.text)), ['大事なメモ']);
});

test('ノートの本文を書いている途中で Ctrl+Tab を押しても、本文が残る', async (t) => {
  const shell = await setup(t, ['b', 'a']);
  typeNote(shell, '大事なメモ');
  press(shell, 'Tab', { ctrlKey: true });
  assert.equal(activeName(shell), 'b.pdf');
  press(shell, 'Tab', { ctrlKey: true });
  assert.deepEqual(plain(shell.SigK.viewer.getAnnotations().added.map((entry) => entry.text)), ['大事なメモ']);
});

test('保存中に加えた変更は未保存として残り、次の保存は保存前の中身に当てる', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.pageEdit.rotate(90, [0]);
  const hold = gate();
  const specs = holdSave(shell, hold);
  const saving = shell.SigK.save.saveActive();
  await shell.flush();
  shell.SigK.pageEdit.rotate(90, [1]);
  hold.open();
  const result = await saving;
  await shell.flush();

  assert.equal(result.edited, true);
  assert.deepEqual(rotations(shell), [90, 90, 0]);
  assert.equal(shell.SigK.viewer.isDirty(), true);
  assert.equal(shell.SigK.pageEdit.canUndo(), true);
  assert.match(shell.SigK.viewBanner.text(), /保存中に加えた変更はまだ保存していない/);

  assert.equal((await shell.SigK.save.saveActive()).ok, true);
  assert.equal(specs.length, 2);
  assert.deepEqual(plain(specs[1].pages.map((page) => page.rotate)), [90, 90, 0]);
  assert.equal(specs[1].sourceCopy, 'opened');
  assert.notEqual(specs[1].copies.opened, undefined);
  assert.deepEqual(plain(specs[1].expect), { size: 1, mtimeMs: 2001 }, '書いたファイルの印と照らす');
  assert.equal(shell.SigK.viewer.isDirty(), false);
  assert.equal(shell.SigK.viewer.getState().file.copy, undefined, '開き直して、ふだんの状態に戻る');
});

test('保存中に加えた変更を元に戻したら未保存ではなくなり、次の保存は書かずに開き直す', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.pageEdit.rotate(90, [0]);
  const hold = gate();
  const specs = holdSave(shell, hold);
  const saving = shell.SigK.save.saveActive();
  await shell.flush();
  shell.SigK.pageEdit.rotate(90, [1]);
  hold.open();
  await saving;
  shell.SigK.pageEdit.undo();
  assert.equal(shell.SigK.viewer.isDirty(), false);
  await shell.SigK.save.saveActive();
  assert.equal(specs.length, 1);
  assert.equal(shell.SigK.viewer.getState().file.writtenSignature, undefined);
});

test('保存中に編集しなければ、今までどおり開き直す', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.pageEdit.rotate(90, [0]);
  holdSave(shell);
  const result = await shell.SigK.save.saveActive();
  assert.equal(result.edited, undefined);
  assert.deepEqual(rotations(shell), [0, 0, 0]);
  assert.equal(shell.SigK.viewBanner.text(), '保存しました。');
});

test('確認画面の［保存］は、その間に別の保存が終わっても、閉じるタブを保存する', async (t) => {
  const shell = await setup(t, ['a', 'b']);
  shell.SigK.tabs.activate(idOf(shell, 'a.pdf'));
  shell.SigK.pageEdit.rotate(90, [0]);
  const hold = gate();
  const specs = holdSave(shell, hold);
  const saving = shell.SigK.save.saveActive();
  await shell.flush();
  shell.SigK.tabs.activate(idOf(shell, 'b.pdf'));
  shell.SigK.pageEdit.rotate(90, [1]);
  const closing = shell.SigK.tabs.closeActive();
  hold.open();
  await saving;
  await shell.flush();
  shell.document.getElementById('confirm-discard-save').click();
  assert.equal(await closing, true);
  assert.deepEqual(specs.map((spec) => spec.target), [A, B]);
  assert.deepEqual(names(shell), ['a.pdf']);
});

test('読み込み中に選んだタブへは、読み終わってから切り替わる', async (t) => {
  const shell = await setup(t, ['a', 'b']);
  shell.SigK.pageEdit.rotate(90, [0]);
  const hold = holdOpen(shell);
  const opening = shell.SigK.tabs.openPath(C);
  await shell.flush();
  clickTab(shell, 'a.pdf');
  hold.open();
  assert.equal(await opening, true);
  await shell.flush();
  assert.equal(activeName(shell), 'a.pdf');
  for (const name of ['c.pdf', 'b.pdf', 'a.pdf']) {
    shell.SigK.tabs.activate(idOf(shell, name));
    assert.equal(shell.SigK.viewer.getState().file.name, name);
  }
  assert.equal(shell.SigK.tabs.isDirty(idOf(shell, 'b.pdf')), true);
  assert.equal(shell.SigK.tabs.isDirty(idOf(shell, 'c.pdf')), false);
});

test('続けて開いたファイルは、1 つずつ読み込んで両方とも開く', async (t) => {
  const shell = await setup(t, ['a']);
  const hold = holdOpen(shell);
  const first = shell.SigK.tabs.openPath(B);
  await shell.flush();
  const second = shell.SigK.tabs.openPath(C);
  await shell.flush();
  hold.open();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(names(shell), ['a.pdf', 'b.pdf', 'c.pdf']);
  for (const name of names(shell)) {
    shell.SigK.tabs.activate(idOf(shell, name));
    assert.equal(shell.SigK.viewer.getState().file.name, name);
  }
});

test('保存が、別のファイルの読み込み中に終わっても、タブと中身が合う', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.pageEdit.rotate(90, [0]);
  const holdA = gate();
  holdSave(shell, holdA);
  const saving = shell.SigK.save.saveActive();
  await shell.flush();
  const holdB = holdOpen(shell);
  const opening = shell.SigK.tabs.openPath(B);
  await shell.flush();
  holdA.open();
  await shell.flush();
  holdB.open();
  assert.equal(await opening, true);
  assert.equal((await saving).ok, true);
  for (const name of ['a.pdf', 'b.pdf']) {
    shell.SigK.tabs.activate(idOf(shell, name));
    assert.equal(shell.SigK.viewer.getState().file.name, name);
    assert.equal(shell.SigK.viewer.isDirty(), false);
  }
});

test('読み込み中に未保存のタブを閉じると、読み終わってから確認する', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.pageEdit.rotate(90, [0]);
  const hold = holdOpen(shell);
  const opening = shell.SigK.tabs.openPath(B);
  await shell.flush();
  const closing = shell.SigK.tabs.closeTab(idOf(shell, 'a.pdf'));
  assert.equal(shell.SigK.confirmDiscard.isOpen(), false);
  hold.open();
  await opening;
  await shell.flush();
  assert.equal(shell.SigK.confirmDiscard.isOpen(), true);
  assert.equal(activeName(shell), 'a.pdf');
  shell.document.getElementById('confirm-discard-discard').click();
  assert.equal(await closing, true);
  assert.deepEqual(names(shell), ['b.pdf']);
});
