'use strict';

// 取得できたプリンターの設定（用紙・両面・カラーなど。printer-xml.js の buildConfig の結果）を、ファイルに残す（docs/07 決定105 の追加）。
//
// アプリを起動し直した後の最初の印刷画面で、PowerShell の取得（約 1.4 秒）を待たずにプレビューを描くために使う。印刷には使わない
// （［印刷］は取得し直した設定を待つ。renderer/print-printers.js）。ファイルはユーザーのデータのフォルダの printer-configs.json。
// プリンターは、最後に取得した順に MAX_PRINTERS 台まで残す。このファイルは Electron を require しない（フォルダは呼び出し側が渡す）。

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('./settings.js');

const FILE_NAME = 'printer-configs.json';
const VERSION = 1;
const MAX_PRINTERS = 20;

// 取得に成功した設定だけを残す（失敗した時の A4 の初期値〔ok: false〕は残さない）。
function isStorable(config) {
  return config !== null && typeof config === 'object' && config.ok === true
    && Number.isFinite(config.paper?.width) && Number.isFinite(config.paper?.height);
}

function readEntries(file, onError) {
  const entries = new Map();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT')
      onError(error);
    return entries;
  }
  try {
    const data = JSON.parse(text);
    if (data?.version !== VERSION || data.printers === null || typeof data.printers !== 'object')
      return entries;
    for (const [name, config] of Object.entries(data.printers)) {
      if (name !== '' && isStorable(config))
        entries.set(name, config);
    }
  } catch (error) {
    onError(error);
  }
  return entries;
}

// write は試験で差し替える（書けない時の扱いを見るため）。
function createPrinterConfigStore({ dir, onError = () => {}, write = writeFileAtomic }) {
  if (!dir)
    throw new Error('createPrinterConfigStore: dir が必要です');
  const file = path.join(dir, FILE_NAME);
  let entries = null;
  const load = () => (entries ??= readEntries(file, onError));

  // names のうち、残っているプリンターの設定を { 名前: 設定 } で返す。
  function get(names) {
    const map = load();
    const found = {};
    for (const name of names ?? []) {
      if (map.has(name))
        found[name] = map.get(name);
    }
    return found;
  }

  function put(name, config) {
    if (typeof name !== 'string' || name === '' || !isStorable(config))
      return;
    const map = load();
    if (JSON.stringify(map.get(name)) === JSON.stringify(config))
      return;
    map.delete(name);
    map.set(name, config);
    while (map.size > MAX_PRINTERS)
      map.delete(map.keys().next().value);
    try {
      write(file, `${JSON.stringify({ version: VERSION, printers: Object.fromEntries(map) })}\n`);
    } catch (error) {
      onError(error);
    }
  }

  return { get, put };
}

module.exports = { FILE_NAME, MAX_PRINTERS, createPrinterConfigStore };
