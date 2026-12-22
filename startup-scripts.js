'use strict';

// 画面のスクリプトを、起動時に 1 本に連結して返す（docs/07 決定111）。
//
// index.html は 300 個を超えるスクリプトを 1 個ずつ読む。app:// の要求は 1 個ごとに画面の処理とメインの処理を往復するので、
// 数が増えるほど起動が遅くなる。そこで、index.html を返す時に、スクリプトの並びを連結した 1 本（BUNDLE_PATH）へ置き換える。
// 連結はアプリの中で行い、ファイルには書き出さない（ビルドステップを置かない方針のまま。index.html の並びが唯一の元になる）。
// このファイルは Electron を require しない。フォルダは呼び出し側が渡す。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BUNDLE_PATH = '/startup-bundle.js';
const INDEX_PATHS = new Set(['/', '/index.html']);
const SCRIPT_TAG = /<script src="([^"]+)"><\/script>[ \t]*\r?\n?/g;
const BUNDLE_LOCATION = /(app:\/\/[^/\s]+)\/startup-bundle\.js(?:\?[^\s:)]*)?:(\d+)/g;
const BUNDLE_URL = /^(app:\/\/[^/\s]+)\/startup-bundle\.js(?:\?.*)?$/;

// type="module" の 1 本（pdf.js の入口）は含めない。
function listScripts(html) {
  return [...html.matchAll(SCRIPT_TAG)].map((match) => match[1]);
}

// 1 個の例外で後のスクリプトまで止まらないように、1 個ずつ囲む。reportError は window の error に届けるので、
// 別々に読んでいた時と同じく記録される。starts は、各スクリプトの 1 行目が連結した中の何行目か。
function joinScripts(rootDir, names) {
  const parts = [];
  const starts = [];
  let line = 1;
  for (const name of names) {
    const text = fs.readFileSync(path.join(rootDir, name), 'utf8');
    starts.push({ name, line: line + 1 });
    parts.push(`try {\n${text}\n} catch (error) { reportError(error); }\n`);
    line += text.split('\n').length + 2;
  }
  return { source: parts.join(''), starts };
}

function replaceTags(html, version) {
  let placed = false;
  return html.replace(SCRIPT_TAG, () => {
    if (placed)
      return '';
    placed = true;
    return `<script src="${BUNDLE_PATH.slice(1)}?v=${version}"></script>\n`;
  });
}

function build(rootDir) {
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const { source, starts } = joinScripts(rootDir, listScripts(html));
  // 中身が変われば URL も変える。更新の後に、前の版のコンパイル結果（V8 のコードキャッシュ）を使わせないため。
  const version = crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
  return { html: replaceTags(html, version), source, starts };
}

function originalLocation(starts, bundleLine) {
  const found = starts.findLast((start) => start.line <= bundleLine);
  return found === undefined ? null : { name: found.name, line: bundleLine - found.line + 1 };
}

function createStartupScripts({ rootDir, onError = () => {} }) {
  let built;

  // 読めないスクリプトがある時は null。呼ぶ側は元の index.html を返し、画面は 1 個ずつ読む。
  function prepare() {
    if (built !== undefined)
      return built;
    try {
      built = build(rootDir);
    } catch (error) {
      built = null;
      onError(error);
    }
    return built;
  }

  // pathname への応答。このファイルが扱わないパスは null。
  function answer(pathname) {
    if (pathname === BUNDLE_PATH && prepare() !== null)
      return built.source;
    if (INDEX_PATHS.has(pathname) && prepare() !== null)
      return built.html;
    return null;
  }

  function restoreText(text) {
    return text.replace(BUNDLE_LOCATION, (whole, origin, line) => {
      const original = originalLocation(built.starts, Number(line));
      return original === null ? whole : `${origin}/${original.name}:${original.line}`;
    });
  }

  function restoreContext(context) {
    const origin = typeof context?.url === 'string' ? BUNDLE_URL.exec(context.url)?.[1] : undefined;
    const original = origin === undefined ? null : originalLocation(built.starts, Number(context.line));
    return original === null ? context : { ...context, url: `${origin}/${original.name}`, line: original.line };
  }

  // 画面から届いたエラーの記録の場所を、連結する前のファイル名と行番号に戻す。
  function restoreEntry(entry) {
    if (entry === null || typeof entry !== 'object' || !built)
      return entry;
    const restored = { ...entry };
    if (typeof entry.stack === 'string')
      restored.stack = restoreText(entry.stack);
    if (entry.context !== undefined)
      restored.context = restoreContext(entry.context);
    return restored;
  }

  return { prepare, answer, restoreEntry };
}

module.exports = { BUNDLE_PATH, listScripts, createStartupScripts };
