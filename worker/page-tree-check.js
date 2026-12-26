'use strict';

// 画面（pdf.js）に出るページと、pdf-lib が数えるページの枚数が合うかを確かめる（docs/07 決定112 ⑤）。
//
// pdf.js は /Type の無いページも表示するが、pdf-lib は黙って飛ばす。そのまま進むと、画面で選んだページ番号がワーカーで別のページを指す。
// 差し込む元の見分け（insert-source.js の brokenPageReason）と違い、同じページを 2 か所から指す木は断らない（どちらも 2 枚と数え、
// 番号がずれないため）。

const MAX_DEPTH = 64;
// 参照が枝分かれして増え続ける、細工された木で止まらなくなるのを防ぐ。
const MAX_NODES = 1000000;

class BrokenPageTreeError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'BrokenPageTreeError';
  }
}

// 枚数が合わなければ理由の文、合えば null。
function pageCountMismatch(doc) {
  const context = doc.context;
  const isDict = (value) => typeof value?.entries === 'function' && typeof value?.asArray !== 'function';
  const kidsOf = (node) => context.lookup(node.entries().find(([key]) => key.asString() === '/Kids')?.[1]);
  const path = new Set();
  let leaves = 0;
  let nodes = 0;

  const walk = (node, depth) => {
    nodes += 1;
    if (path.has(node) || depth > MAX_DEPTH || nodes > MAX_NODES)
      return 'ページツリーが循環しているか、大きすぎます';
    const kids = kidsOf(node);
    if (typeof kids?.asArray !== 'function') {
      leaves += 1;
      return null;
    }
    path.add(node);
    for (const item of kids.asArray()) {
      const kid = context.lookup(item);
      const reason = isDict(kid) ? walk(kid, depth + 1) : 'ページツリーに、ページではない値があります';
      if (reason !== null)
        return reason;
    }
    path.delete(node);
    return null;
  };

  const reason = walk(doc.catalog.Pages(), 0);
  if (reason !== null)
    return reason;
  const count = doc.getPageCount();
  return count === leaves ? null : `ページツリーにあるページ ${leaves} 枚と、pdf-lib が数えたページ ${count} 枚が一致しません`;
}

module.exports = { BrokenPageTreeError, pageCountMismatch };
