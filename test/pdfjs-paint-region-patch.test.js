'use strict';

// pdf.js の、模様で塗る処理の差し替え（scripts/pdfjs-paint-region-patch.js。docs/07 決定110）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { patchPaintRegion, REPLACEMENTS, NOTICE } = require('../scripts/pdfjs-paint-region-patch.js');

const ROOT = path.resolve(__dirname, '..');
const original = () => fs.readFileSync(path.join(ROOT, 'node_modules', 'pdfjs-dist', 'build', 'pdf.mjs'), 'utf8');

test('配布元の pdf.mjs に、差し替えが全部 1 か所ずつ入る', () => {
  const patched = patchPaintRegion(original());
  for (const { label, to } of REPLACEMENTS)
    assert.equal(patched.split(to).length - 1, 1, `${label} が入っていない`);
  // 変更した旨の告知（Apache-2.0 の条件）が、ライセンスの告知の後にある。
  assert.equal(patched.split(NOTICE).length - 1, 1);
  assert.ok(patched.indexOf('@licend') < patched.indexOf(NOTICE));
});

test('差し替える箇所が見つからない pdf.mjs では、エラーにする（版を上げた時に黙って外れない）', () => {
  assert.throws(() => patchPaintRegion('// 別の版の pdf.js'), /差し替える箇所が 0 か所/);
  // 2 回かけると、差し替える前の文字列が残っていないので、エラーになる。
  assert.throws(() => patchPaintRegion(patchPaintRegion(original())), /差し替える箇所が/);
});

test('同梱している vendor/pdf.mjs は、差し替えた後の中身と同じ', () => {
  const vendored = path.join(ROOT, 'vendor', 'pdf.mjs');
  assert.equal(fs.readFileSync(vendored, 'utf8'), patchPaintRegion(original()));
});
