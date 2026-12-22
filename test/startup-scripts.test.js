'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { BUNDLE_PATH, listScripts, createStartupScripts } = require('../startup-scripts.js');

const ROOT = path.resolve(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function makeApp(t, scripts, { missing = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigk-startup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tags = Object.keys(scripts).concat(missing).map((name) => `<script src="${name}"></script>`);
  fs.writeFileSync(path.join(dir, 'index.html'), `<body>\n<script type="module" src="bridge.mjs"></script>\n${tags.join('\n')}\n</body>\n`);
  for (const [name, text] of Object.entries(scripts))
    fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

function runBundle(source) {
  const reported = [];
  const context = vm.createContext({ order: [], reportError: (error) => reported.push(error) });
  vm.runInContext(source, context, { filename: `app://sigk${BUNDLE_PATH}?v=1` });
  return { order: [...context.order], reported };
}

test('index.html のスクリプトを、書いてある順にすべて連結する', () => {
  const listed = listScripts(INDEX);
  assert.ok(listed.length > 300, `拾えた数が少なすぎる（${listed.length} 件）`);
  assert.equal(listed.length, (INDEX.match(/<script\b/g) ?? []).length - 1, 'module 以外のスクリプトをすべて拾う');

  const startup = createStartupScripts({ rootDir: ROOT });
  const source = startup.answer(BUNDLE_PATH);
  let from = 0;
  for (const name of listed) {
    const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    const at = source.indexOf(text, from);
    assert.ok(at >= from, `連結した中に順番どおりに無い: ${name}`);
    from = at + text.length;
  }
  assert.doesNotThrow(() => new vm.Script(source), '連結した結果が構文エラーにならない');
});

test('画面へ返す index.html は、連結したスクリプト 1 本と pdf.js の module だけを読む', () => {
  const html = createStartupScripts({ rootDir: ROOT }).answer('/index.html');
  const tags = html.match(/<script\b[^>]*>/g);
  assert.equal(tags.length, 2);
  assert.equal(tags[0], '<script type="module" src="renderer/pdfjs-bridge.mjs">');
  assert.match(tags[1], /^<script src="startup-bundle\.js\?v=[0-9a-f]+">$/);
  assert.equal(html.replace(/<script\b.*<\/script>\r?\n?/g, ''), INDEX.replace(/<script\b.*<\/script>\r?\n?/g, ''), 'スクリプト以外は変えない');
});

test('/ も index.html として答え、ほかのパスには答えない', () => {
  const startup = createStartupScripts({ rootDir: ROOT });
  assert.equal(startup.answer('/'), startup.answer('/index.html'));
  assert.equal(startup.answer('/renderer/app.js'), null);
});

test('途中のスクリプトが例外を投げても、後のスクリプトが動き、例外は window の error に届く', (t) => {
  const dir = makeApp(t, { 'a.js': "order.push('a') // 改行なしのコメント", 'b.js': "throw new Error('b の失敗');", 'c.js': "order.push('c');" });
  const { order, reported } = runBundle(createStartupScripts({ rootDir: dir }).answer(BUNDLE_PATH));
  assert.deepEqual(order, ['a', 'c']);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].message, 'b の失敗');
});

test('エラーの記録の場所を、元のファイル名と行番号に戻す', (t) => {
  const dir = makeApp(t, { 'a.js': "order.push('a');\n\n", 'b.js': "\n\nthrow new Error('b の失敗');\n" });
  const startup = createStartupScripts({ rootDir: dir });
  const { reported } = runBundle(startup.answer(BUNDLE_PATH));
  const line = Number(/startup-bundle\.js\?v=1:(\d+):/.exec(reported[0].stack)[1]);

  const entry = startup.restoreEntry({
    message: 'x', stack: reported[0].stack,
    context: { source: 'window.error', url: 'app://sigk/startup-bundle.js?v=1', line, column: 7 },
  });
  assert.match(entry.stack, /app:\/\/sigk\/b\.js:3:7/);
  assert.doesNotMatch(entry.stack, /startup-bundle/);
  assert.deepEqual(entry.context, { source: 'window.error', url: 'app://sigk/b.js', line: 3, column: 7 });
});

test('連結したスクリプトと関係ない記録は変えない', () => {
  const startup = createStartupScripts({ rootDir: ROOT });
  const entry = { message: 'x', stack: 'Error: x\n    at app://sigk/vendor/pdf.mjs:10:2', context: { url: null, line: null } };
  assert.deepEqual(startup.restoreEntry(entry), entry);
  assert.equal(startup.restoreEntry(null), null);
});

test('読めないスクリプトがあれば連結せず、1 個ずつ読む今までの形に任せる', (t) => {
  const errors = [];
  const dir = makeApp(t, { 'a.js': "order.push('a');" }, { missing: ['none.js'] });
  const startup = createStartupScripts({ rootDir: dir, onError: (error) => errors.push(error) });
  assert.equal(startup.answer('/index.html'), null);
  assert.equal(startup.answer(BUNDLE_PATH), null);
  assert.equal(errors.length, 1, '記録は 1 回だけ');
});
