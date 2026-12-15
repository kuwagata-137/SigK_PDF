'use strict';

// 起動確認の矢印キー移動とドラッグ中の自動スクロールの操作と結果の欄（smoke-annotate-nudge.js。docs/07 決定103 の起動確認）。
// スクリプトは実機でしか回せないので、ここは「操作を入れた式が文法として正しいこと」と、埋め込みの決まりを見る。

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { annotateScript } = require('../smoke-annotate.js');
const { NUDGE_STEPS, NUDGE_REPORT } = require('../smoke-annotate-nudge.js');

test('矢印キー移動の操作を入れた操作列も式として読め、分岐と結果の欄は 1 度だけ埋まる', () => {
  const script = annotateScript('x.pdf', 'shape:square:0:100x700-250x600,bar:select,click:0:120x700,nudge:ArrowRight:5,nudge:ArrowDown:3:shift,undo,edge-drag:down');
  assert.doesNotThrow(() => new vm.Script(script));
  assert.equal(script.split(NUDGE_STEPS).length, 2);
  assert.equal(script.split(NUDGE_REPORT).length, 2);
  assert.ok(script.includes('nudge: nudgeReport'), '結果に nudge の欄がある');
});

test('埋め込む文字列にバッククォートと ${ を書かず、分岐は else if で始まる', () => {
  for (const text of [NUDGE_STEPS, NUDGE_REPORT]) {
    assert.equal(text.includes('`'), false);
    assert.equal(text.includes('${'), false);
  }
  assert.match(NUDGE_STEPS.trimStart(), /^else if \(name === 'nudge'\)/);
});
