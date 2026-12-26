'use strict';

// 監査で見つかった「中」「低」の不具合の再発を防ぐ試験（docs/07 決定113）。終了・設定・控え・保存の画面。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { RUNNING_DIALOG, FROZEN_DIALOG, createCloseGuard } = require('../close-guard.js');
const { createTaskRunner } = require('../task-runner.js');
const { createSettingsStore } = require('../settings.js');
const { writeDocument, backupPathFor, tempPathFor } = require('../pdf-write.js');
const { pickSavePath } = require('../file-io.js');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name) => path.join(dir, name);
}

test('閉じる前の確認は、閉じない側を最初の選択にし、［中止して終了］［終了］だけを「閉じてよい」とする', async () => {
  const shown = [];
  let answer = 1;
  const guard = createCloseGuard({ dialog: { showMessageBox: async (_win, options) => { shown.push(options); return { response: answer }; } } });
  assert.equal(await guard.askRunning({}), true);
  answer = 0;
  assert.equal(await guard.askFrozen({}), false);
  assert.deepEqual(shown.map((options) => options.message), [RUNNING_DIALOG.message, FROZEN_DIALOG.message]);
  assert.ok(shown.every((options) => options.defaultId === 0 && options.cancelId === 0));
});

test('閉じる前の確認は、聞いている間に重ねて出さない', async () => {
  const gate = Promise.withResolvers();
  let count = 0;
  const guard = createCloseGuard({ dialog: { showMessageBox: () => { count += 1; return gate.promise; } } });
  const first = guard.askRunning({});
  assert.equal(await guard.askRunning({}), false);
  gate.resolve({ response: 1 });
  assert.equal(await first, true);
  assert.equal(count, 1);
});

test('before-quit ではワーカーを止めず、ウインドウを閉じ終えてから止める', () => {
  const before = /app\.on\('before-quit', \(\) => \{([\s\S]*?)\n\}\);/.exec(MAIN)[1];
  assert.doesNotMatch(before, /cancelAll|stopAll/);
  assert.match(MAIN, /app\.on\('will-quit', \(event\) => \{[\s\S]*?taskRunner\?\.stopAll\(/);
});

function runnerWith(react = () => {}) {
  const utilityProcess = {
    fork() {
      const child = new EventEmitter();
      child.postMessage = (message) => react(child, message);
      child.kill = () => setImmediate(() => child.emit('exit', 0));
      setImmediate(() => child.emit('spawn'));
      return child;
    },
  };
  return createTaskRunner({ utilityProcess, workerPath: 'w.js' });
}

test('書き出している処理だけを「書き出し中」とし、stopAll は書きかけを消し終えるまで待つ', async (t) => {
  const file = workspace(t);
  const target = file('out.pdf');
  const runner = runnerWith();
  const reading = runner.run('r', { kind: 'image-open', path: 'a.png' });
  assert.equal(runner.isWriting(), false);
  const writing = runner.run('w', { kind: 'save', target });
  assert.equal(runner.isWriting(), true);
  fs.writeFileSync(tempPathFor(target), 'x');
  await runner.stopAll({ timeoutMs: 5000 });
  assert.equal(fs.existsSync(tempPathFor(target)), false);
  assert.equal(runner.hasWork(), false);
  assert.deepEqual(await Promise.all([reading, writing]), [{ canceled: true }, { canceled: true }]);
});

test('ワーカーの異常終了の文は、処理の種類に合わせる', async () => {
  const runner = runnerWith((child) => child.emit('exit', 1));
  assert.equal((await runner.run('a', { kind: 'image-open', path: 'a.png' })).error, '画像の読み込み中に問題が起きたため中止しました。');
  assert.equal((await runner.run('b', { kind: 'merge', target: 'x.pdf' })).error, '結合中に問題が起きたため中止しましたが、元のファイルは変更していません。');
});

test('設定ファイルを読めない間は書かず、読めたら元の設定に、変えた値だけを重ねる', (t) => {
  const file = workspace(t);
  fs.writeFileSync(file('settings.json'), JSON.stringify({ window: { width: 1000, height: 700 }, recent: [{ path: 'C:\\a.pdf', name: 'a.pdf' }] }));
  const original = fs.readFileSync;
  let locked = true;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (locked && String(target).endsWith('settings.json'))
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return original(target, ...rest);
  });
  const logged = [];
  const store = createSettingsStore({ dir: path.dirname(file('x')), onError: (entry) => logged.push(entry) });
  assert.equal(store.load().recent.length, 0);
  store.set({ window: { ...store.get().window, width: 1111 } });
  assert.equal(store.save(), false);
  assert.equal(JSON.parse(original(file('settings.json'), 'utf8')).recent.length, 1);
  locked = false;
  assert.equal(store.save(), true);
  const saved = JSON.parse(original(file('settings.json'), 'utf8'));
  assert.equal(saved.recent.length, 1);
  assert.equal(saved.window.width, 1111);
  assert.equal(logged.length, 1, '記録は 1 回だけ');
});

test('控えの写しが途中で失敗しても、前の控えは壊れない', async (t) => {
  const file = workspace(t);
  fs.writeFileSync(file('a.pdf'), 'NOW');
  fs.writeFileSync(backupPathFor(file('a.pdf')), 'BEFORE');
  const fsLike = {
    promises: { ...fs.promises, copyFile: async (_from, to) => { fs.writeFileSync(to, 'N'); throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } },
  };
  const result = await writeDocument(file('a.pdf'), Buffer.from('NEW'), { makeBackup: true, fsLike });
  assert.equal(result.phase, 'backup');
  assert.equal(fs.readFileSync(file('a.pdf'), 'utf8'), 'NOW');
  assert.deepEqual(fs.readdirSync(path.dirname(file('x'))).sort(), ['a.pdf', 'a.pdf.bak']);
  assert.equal(fs.readFileSync(backupPathFor(file('a.pdf')), 'utf8'), 'BEFORE');
});

test('拡張子を足して別の名前になったときだけ、同じ名前のファイルがあれば聞く', async (t) => {
  const file = workspace(t);
  fs.writeFileSync(file('v1.2.pdf'), 'x');
  const asked = [];
  let response = 1;
  const pick = (name) => pickSavePath({
    dialogLike: {
      showSaveDialog: async () => ({ canceled: false, filePath: file(name) }),
      showMessageBox: async (options) => { asked.push(options.message); return { response }; },
    },
  });
  assert.deepEqual(await pick('v1.2'), { canceled: true });
  response = 0;
  assert.equal((await pick('v1.2')).path, file('v1.2.pdf'));
  assert.equal(asked.length, 2);
  assert.equal((await pick('v1.2.pdf')).path, file('v1.2.pdf'));
  assert.equal((await pick('新しい')).path, file('新しい.pdf'));
  assert.equal(asked.length, 2, 'OS の画面が確認した名前と、無い名前では聞かない');
});
