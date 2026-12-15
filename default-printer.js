'use strict';

// Windows の既定のプリンターの名前を読む（docs/spec-7-7-print-dialog.md 確定事項C3。docs/07 決定105 の追加）。
//
// 既定のプリンターは、レジストリの Device の値（「プリンター名,winspool,ポート名」）にある。今までは PowerShell で読んでいたが、
// PowerShell の起動に約 1 秒かかるので、reg.exe で読む（このパソコンで約 0.05〜0.1 秒）。
// reg.exe の出力の文字コードは、Windows の設定（コンソールのコードページ）によって UTF-8 か Shift_JIS になる。そこで両方で読み、
// プリンターの一覧にある名前だけを使う。一覧に無い・読めなかった時は、今までの読み方（PowerShell）で読む。

const DEVICE_KEY = 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows';
const REG_TIMEOUT = 5000;
const ENCODINGS = ['utf-8', 'shift_jis'];

// Device の値は「プリンター名,winspool,ポート名」の形。名前の後ろの 2 つを外す。
function parseDeviceValue(text) {
  const value = String(text ?? '').replace(/^﻿/, '').trim();
  if (value === '')
    return null;
  const parts = value.split(',');
  const name = (parts.length >= 3 ? parts.slice(0, -2).join(',') : parts[0]).trim();
  return name === '' ? null : name;
}

// reg query の出力から、読める名前の候補を返す（UTF-8 で読んだ名前、Shift_JIS で読んだ名前の順。同じ名前は 1 つ）。
// 文字コードが合わずに置換文字（U+FFFD）が入った名前は外す。
function regCandidates(stdout) {
  const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8');
  const names = [];
  for (const encoding of ENCODINGS) {
    const match = /^\s*Device\s+REG_SZ\s+(.*?)\s*$/m.exec(new TextDecoder(encoding).decode(bytes));
    const name = match === null ? null : parseDeviceValue(match[1]);
    if (name !== null && !name.includes('�') && !names.includes(name))
      names.push(name);
  }
  return names;
}

// reg: reg.exe のパス。readByPowerShell: 今までの読み方（失敗した時は null を返す）。
function createDefaultPrinter({ execFile, reg, readByPowerShell }) {
  function readByReg() {
    return new Promise((resolve) => {
      const options = { windowsHide: true, timeout: REG_TIMEOUT, encoding: 'buffer' };
      execFile(reg, ['query', DEVICE_KEY, '/v', 'Device'], options, (error, stdout) => resolve(error ? [] : regCandidates(stdout)));
    });
  }

  // isListed(name): 名前がプリンターの一覧にあるか（Promise を返してよい）。渡さない時は、最初の候補を使う。
  return async function defaultPrinter(isListed = () => true) {
    for (const name of await readByReg()) {
      if (await isListed(name))
        return name;
    }
    return readByPowerShell();
  };
}

module.exports = { DEVICE_KEY, parseDeviceValue, regCandidates, createDefaultPrinter };
