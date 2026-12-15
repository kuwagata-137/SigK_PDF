'use strict';

// 既定のプリンターの名前を reg.exe で読む（default-printer.js。docs/07 決定105 の追加）。
// 本物の reg.exe と PowerShell には触らない。プリンター名は試験用の架空の名前にする。

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEVICE_KEY, regCandidates, createDefaultPrinter } = require('../default-printer.js');

// 「試験用」の Shift_JIS のバイト列（UTF-8 で読むと置換文字になる）。
const SJIS_NAME = Buffer.from([0x8e, 0x8e, 0x8c, 0xb1, 0x97, 0x70]);
const regOutput = (value) => Buffer.concat([
  Buffer.from(`\r\n${DEVICE_KEY}\r\n    Device    REG_SZ    `, 'utf8'), value, Buffer.from(',winspool,Ne00:\r\n\r\n', 'utf8'),
]);

test('reg query の出力から名前を読む。UTF-8 でも Shift_JIS でも読め、置換文字の入った読み違いは外す', () => {
  assert.deepEqual(regCandidates(regOutput(Buffer.from('Office-Printer01', 'utf8'))), ['Office-Printer01']);
  assert.deepEqual(regCandidates(regOutput(SJIS_NAME)), ['試験用']);
  const utf8 = regCandidates(regOutput(Buffer.from('試験用プリンター', 'utf8')));
  assert.equal(utf8[0], '試験用プリンター', 'UTF-8 で読んだ名前が先');
  assert.deepEqual(regCandidates(Buffer.from('エラー: 指定されたレジストリ キーまたは値が見つかりませんでした。', 'utf8')), []);
});

function fakeExecFile(answer) {
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    const { error = null, stdout = Buffer.alloc(0) } = answer(calls.length);
    setImmediate(() => callback(error, stdout, Buffer.alloc(0)));
  };
  return { calls, execFile };
}

test('reg.exe で読んだ名前が一覧にあれば、PowerShell を起こさずに使う', async () => {
  const fake = fakeExecFile(() => ({ stdout: regOutput(SJIS_NAME) }));
  let powershell = 0;
  const defaultPrinter = createDefaultPrinter({ execFile: fake.execFile, reg: 'C:\\Windows\\System32\\reg.exe', readByPowerShell: async () => { powershell += 1; return null; } });
  assert.equal(await defaultPrinter(async (name) => name === '試験用'), '試験用');
  assert.equal(powershell, 0);
  assert.equal(fake.calls[0].file, 'C:\\Windows\\System32\\reg.exe');
  assert.deepEqual(fake.calls[0].args, ['query', DEVICE_KEY, '/v', 'Device']);
  assert.equal(fake.calls[0].options.windowsHide, true);
  assert.equal(fake.calls[0].options.encoding, 'buffer');
});

test('reg.exe で読んだ名前が一覧に無い時と、reg.exe が失敗した時は、PowerShell で読む', async () => {
  const readByPowerShell = async () => '試験用プリンター';
  const missing = createDefaultPrinter({ execFile: fakeExecFile(() => ({ stdout: regOutput(SJIS_NAME) })).execFile, reg: 'reg.exe', readByPowerShell });
  assert.equal(await missing(() => false), '試験用プリンター');
  const failed = createDefaultPrinter({ execFile: fakeExecFile(() => ({ error: new Error('denied') })).execFile, reg: 'reg.exe', readByPowerShell });
  assert.equal(await failed(), '試験用プリンター');
});
