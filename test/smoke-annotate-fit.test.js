'use strict';

// 起動確認の幅自動調整とハンドでのダブルクリック編集の操作と結果の欄（smoke-annotate-fit.js。docs/07 決定104 の起動確認）。
// スクリプトは実機でしか回せないので、ここは「操作を入れた式が文法として正しいこと」と、埋め込みの決まりを見る。

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { annotateScript } = require('../smoke-annotate.js');
const { FIT_STEPS, FIT_REPORT } = require('../smoke-annotate-fit.js');

test('幅自動調整の操作を入れた操作列も式として読め、分岐と結果の欄は 1 度だけ埋まる', () => {
  const script = annotateScript('x.pdf', 'text:0:100x700:あいう,click:0:110x690,fit-width:off,fit-width:on,hand-dblclick');
  assert.doesNotThrow(() => new vm.Script(script));
  assert.equal(script.split(FIT_STEPS).length, 2);
  assert.equal(script.split(FIT_REPORT).length, 2);
  assert.ok(script.includes('fit: fitReport'), '結果に fit の欄がある');
});

test('埋め込む文字列にバッククォートと ${ を書かず、分岐は else if で始まる', () => {
  for (const text of [FIT_STEPS, FIT_REPORT]) {
    assert.equal(text.includes('`'), false);
    assert.equal(text.includes('${'), false);
  }
  assert.match(FIT_STEPS.trimStart(), /^else if \(name === 'fit-width'\)/);
});
