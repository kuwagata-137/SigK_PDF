'use strict';

// ページの内容に流れを足す前に、/Contents の並びをそのページだけのものにする（docs/07 決定113 ⑭）。透かし（op-watermark.js）と
// 焼き込み（op-flatten.js）が使う。
//
// 2 つのページが同じ並び（間接参照の配列）を指す PDF では、片方に足すと、対象にしていないページにも同じ内容が入っていた。
// 並びだけを写し、中の流れは共有したままにする。

function ownContents(page, { PDFName }) {
  const key = PDFName.of('Contents');
  const value = page.node.get(key);
  const list = page.doc.context.lookup(value);
  if (Number.isInteger(value?.objectNumber) && typeof list?.asArray === 'function')
    page.node.set(key, page.doc.context.obj([...list.asArray()]));
}

module.exports = { ownContents };
