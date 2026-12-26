'use strict';

// 監査で見つかった「中」「低」の不具合の再発を防ぐ試験（docs/07 決定113）。画面。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createShell, createPdfjsStub, makeSource, A4 } = require('./harness.js');

const pathOf = (name) => `C:\\work\\${name}.pdf`;
const plain = (value) => JSON.parse(JSON.stringify(value));

async function setup(t, names, options = {}) {
  const files = Object.fromEntries(['a', 'b'].map((name) => [pathOf(name), makeSource({ path: pathOf(name), name: `${name}.pdf`, size: 1024, mtimeMs: 1000 })]));
  const shell = await createShell({ files, ...options });
  t.after(() => shell.cleanup());
  for (const name of names)
    await shell.SigK.tabs.openPath(pathOf(name));
  await shell.flush();
  return shell;
}

const idOf = (shell, name) => shell.SigK.tabs.list().find((tab) => tab.name === `${name}.pdf`).id;
const planOf = (shell, name) => plain(shell.SigK.tabs.peek(idOf(shell, name)).plan.map((page) => page.src ?? 'new'));

// 差し込みの準備（ワーカーの返事）を止める。
async function startInsert(shell) {
  const gate = Promise.withResolvers();
  shell.window.taskAPI.run = async () => {
    await gate.promise;
    return { ok: true, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), pages: [{ width: A4.width, height: A4.height }], kind: 'jpeg' };
  };
  const inserting = shell.SigK.insert.run();
  await shell.flush();
  return { finish: () => { gate.resolve(); return inserting; } };
}

// 仕込みは使うと減るので、試験ごとに作る。
const photo = () => ({ insertSourceResults: [{ path: 'C:\\work\\photo.jpg' }] });

test('差し込みの準備中にタブを替えても、元のタブへ差し込む', async (t) => {
  const shell = await setup(t, ['a', 'b'], photo());
  shell.SigK.tabs.activate(idOf(shell, 'a'));
  const insert = await startInsert(shell);
  shell.SigK.tabs.activate(idOf(shell, 'b'));
  assert.equal((await insert.finish()).ok, true);
  assert.equal(shell.SigK.tabs.activeId(), idOf(shell, 'b'), '見ているタブは替えない');
  assert.deepEqual(planOf(shell, 'a'), [0, 1, 2, 'new']);
  assert.deepEqual(planOf(shell, 'b'), [0, 1, 2]);
});

test('差し込みの準備中にページの並びを変えるかタブを閉じたら、差し込まずに知らせる', async (t) => {
  for (const act of [
    (shell) => shell.SigK.pageEdit.commit(shell.SigK.viewer.getPlan().slice(1), { before: [], after: [] }),
    (shell) => shell.SigK.tabs.closeActive(),
  ]) {
    const shell = await setup(t, ['a'], photo());
    const insert = await startInsert(shell);
    act(shell);
    assert.equal((await insert.finish()).canceled, true);
    assert.match(shell.SigK.viewBanner.text(), /差し込みを中止しました/);
  }
});

test('テキストの入力欄を開いている間は、フォーカスが外れていても Backspace で書き込みを削除しない', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.shell.setMode(shell.document, 'annot');
  let removed = 0;
  shell.SigK.annotate.remove = () => { removed += 1; };
  const press = () => shell.document.body.dispatchEvent(new shell.window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
  const { isEditing } = shell.SigK.freeTextEditor;
  shell.SigK.freeTextEditor.isEditing = () => true;
  press();
  assert.equal(removed, 0);
  shell.SigK.freeTextEditor.isEditing = isEditing;
  press();
  assert.equal(removed, 1);
});

// n ページ目の文字の取り出しを、gate まで止めるか失敗させる。
function control(shell, { gate = null, fail = null }) {
  for (const doc of shell.pdfjs.documents) {
    const getPage = doc.getPage.bind(doc);
    doc.getPage = async (number) => {
      const page = await getPage(number);
      const read = page.getTextContent.bind(page);
      page.getTextContent = async (...args) => {
        await gate;
        if (number === fail)
          throw new Error('broken');
        return read(...args);
      };
      return page;
    };
  }
}

const COUNT = (shell) => shell.document.getElementById('find-count').textContent;
const textPages = () => ({ pdfjs: createPdfjsStub({ pageTextItems: [['請求書'], ['請求書'], ['ほか']] }) });

test('検索の途中でタブを替えて戻ると、「0 件」にせず検索し直す', async (t) => {
  const shell = await setup(t, ['b', 'a'], textPages());
  const gate = Promise.withResolvers();
  control(shell, { gate: gate.promise });
  shell.SigK.findBar.open();
  shell.SigK.find.run('請求書');
  await shell.flush();
  shell.SigK.tabs.activate(idOf(shell, 'b'));
  await shell.flush();
  shell.SigK.tabs.activate(idOf(shell, 'a'));
  assert.notEqual(COUNT(shell), '0 件');
  gate.resolve();
  await shell.flush();
  await shell.flush();
  assert.equal(COUNT(shell), '1 / 2');
});

test('文字を取り出せないページがあっても、ほかのページは検索し、そのことを表示する', async (t) => {
  const shell = await setup(t, ['a'], textPages());
  control(shell, { fail: 1 });
  shell.SigK.findBar.open();
  await shell.SigK.find.run('請求書');
  assert.equal(COUNT(shell), '1 / 1（1 ページは検索できません）');
});

test('保存中に閉じて［保存］を選ぶと、走っている保存を待ってから閉じる', async (t) => {
  const shell = await setup(t, ['a']);
  shell.SigK.pageEdit.rotate(90, [0]);
  const gate = Promise.withResolvers();
  let runs = 0;
  shell.window.taskAPI.run = async (_id, spec) => {
    runs += 1;
    await gate.promise;
    return { ok: true, path: spec.target, signature: { size: 1, mtimeMs: 2000 } };
  };
  const saving = shell.SigK.save.saveActive();
  await shell.flush();
  const closing = shell.SigK.tabs.closeActive();
  shell.document.getElementById('confirm-discard-save').click();
  await shell.flush();
  assert.equal(shell.SigK.tabs.list().length, 1);
  gate.resolve();
  await saving;
  assert.equal(await closing, true);
  assert.equal(shell.SigK.tabs.list().length, 0);
  assert.equal(runs, 1, '変更が残っていなければ、もう一度は書かない');
});

test('ファイルが残っているのに開けなかったときは、最近使ったファイルから消さない', async (t) => {
  const files = { [pathOf('a')]: { error: '画像の読み込み中に問題が起きたため中止しました。' }, [pathOf('b')]: { error: 'ファイルが見つかりません。', code: 'ENOENT' } };
  const shell = await createShell({ files, recent: ['a', 'b'].map((name) => ({ path: pathOf(name), name: `${name}.pdf`, openedAt: null })) });
  t.after(() => shell.cleanup());
  await shell.SigK.tabs.openPath(pathOf('a'));
  await shell.SigK.tabs.openPath(pathOf('b'));
  await shell.flush();
  const listed = await shell.window.recentAPI.list();
  assert.deepEqual(plain(listed.recent.map((entry) => entry.name)), ['a.pdf']);
});
