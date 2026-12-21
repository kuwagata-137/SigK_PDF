'use strict';

// 見開き表示（spec-2-3）。配置の計算そのものは viewer-layout.test.js が持つ。
// ここは「ボタン → 状態 → DOM → 覚える」のつながりを jsdom で見る。

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShell, createPdfjsStub, makeSource, DEFAULT_VIEWPORT, A4 } = require('./harness.js');

const FIVE = [A4, A4, A4, A4, A4];

function click(document, id) {
  document.getElementById(id).dispatchEvent(new (document.defaultView.MouseEvent)('click', { bubbles: true }));
}

async function withOpenDocument(t, { sizes = [A4, A4, A4], ...options } = {}) {
  const shell = await createShell({ pdfjs: createPdfjsStub({ sizes }), ...options });
  t.after(() => shell.cleanup());
  await shell.flush();
  await shell.SigK.viewer.open(makeSource({ path: 'C:\\work\\facing.pdf' }));
  await shell.flush();
  return shell;
}

function expectedLayout(SigK, sizes, facing) {
  return SigK.viewerLayout.layoutPages({ sizes, zoom: SigK.viewer.getState().zoom, facing });
}

test('文書が無いと「見開き」は押せず、開くと押せる', async (t) => {
  const shell = await createShell();
  t.after(() => shell.cleanup());
  const { document, SigK } = shell;

  assert.ok(SigK.viewerControls.DOCUMENT_CONTROLS.includes('btn-facing'));
  assert.equal(document.getElementById('btn-facing').getAttribute('aria-disabled'), 'true');
  // 押せないボタンは効かない。
  click(document, 'btn-facing');
  assert.equal(SigK.viewer.getState().facing, false);

  await SigK.viewer.open(makeSource());
  await shell.flush();
  assert.equal(document.getElementById('btn-facing').hasAttribute('aria-disabled'), false);
});

test('「見開き」で切り替わり、押している間は active。もう一度押すと戻る（確定事項1・3）', async (t) => {
  const { document, SigK, uiCalls, savedUi } = await withOpenDocument(t);
  const button = document.getElementById('btn-facing');

  click(document, 'btn-facing');
  assert.equal(SigK.viewer.getState().facing, true);
  assert.equal(button.classList.contains('active'), true);
  assert.equal(document.documentElement.getAttribute('data-layout'), 'facing');
  assert.deepEqual(uiCalls, [{ pageLayout: 'facing' }]);
  assert.equal(savedUi().pageLayout, 'facing');

  click(document, 'btn-facing');
  assert.equal(SigK.viewer.getState().facing, false);
  assert.equal(button.classList.contains('active'), false);
  assert.equal(document.documentElement.getAttribute('data-layout'), 'single');
  assert.equal(savedUi().pageLayout, 'single');
});

test('見開きでは枠が 1-2 で同じ高さに並び、奇数の末尾は左に単独（確定事項7）', async (t) => {
  const { document, SigK } = await withOpenDocument(t);

  SigK.shell.setPageLayout(document, 'facing');
  const expected = expectedLayout(SigK, [A4, A4, A4], true);
  const nodes = [...document.querySelectorAll('.pdf-page')];

  for (const page of expected.pages) {
    assert.equal(nodes[page.index].style.top, `${page.top}px`);
    assert.equal(nodes[page.index].style.left, `${page.left}px`);
    assert.equal(nodes[page.index].style.width, `${page.width}px`);
  }
  assert.equal(nodes[0].style.top, nodes[1].style.top);
  assert.notEqual(nodes[0].style.left, nodes[1].style.left);
  assert.equal(nodes[2].style.left, '0px');
  assert.equal(document.getElementById('view-pages').style.width, `${expected.contentWidth}px`);
  assert.equal(SigK.viewer.getState().contentWidth, expected.contentWidth);
});

test('追従中に切り替えると「幅に合わせる」が2枚基準になり、戻すと1枚基準に戻る（確定事項4・18）', async (t) => {
  const { document, SigK } = await withOpenDocument(t);
  // 決定93 で開いた直後は 100% になったので、前の条件の［幅］にそろえる。
  SigK.viewer.applyFit('width');
  const layout = SigK.viewerLayout;
  const single = SigK.viewer.getState().zoom;

  SigK.shell.setPageLayout(document, 'facing');
  const state = SigK.viewer.getState();
  assert.equal(state.fit, 'width', '追従は続く');
  assert.equal(state.zoom, layout.fitWidthZoom({
    pageWidth: A4.width * 2, viewportWidth: DEFAULT_VIEWPORT.width, gap: layout.FACING_GAP,
  }));
  assert.ok(state.zoom < single);
  assert.equal(document.getElementById('btn-fit-width').classList.contains('active'), true);

  SigK.shell.setPageLayout(document, 'single');
  assert.equal(SigK.viewer.getState().zoom, single);
});

// 決定108 で改めた（前は「追従していなければ倍率は変えず、配置だけを変える」）。見開きにした時は、100% のままだと右のページが表示域の
// 右外に隠れるので、組の 2 ページの幅を表示域の幅に合わせる。単ページへ戻した時は、［幅］のまま 1 ページの幅に合わせる。
test('見開きにすると、追従していなくても、組の 2 ページの幅に合わせる［幅］になる（決定108）', async (t) => {
  const { document, SigK } = await withOpenDocument(t);
  const layout = SigK.viewerLayout;

  SigK.viewer.setZoom(1);
  SigK.shell.setPageLayout(document, 'facing');

  assert.equal(SigK.viewer.getState().fit, 'width');
  assert.equal(SigK.viewer.getState().zoom, layout.fitWidthZoom({
    pageWidth: A4.width * 2, viewportWidth: DEFAULT_VIEWPORT.width, gap: layout.FACING_GAP,
  }));
  assert.equal(document.getElementById('btn-fit-width').classList.contains('active'), true);
  const nodes = [...document.querySelectorAll('.pdf-page')];
  assert.equal(nodes[0].style.top, nodes[1].style.top);
});

test('見開きでは ◀ ▶ が2ページ動く。端では止まる（確定事項15）', async (t) => {
  const { document, SigK } = await withOpenDocument(t, { sizes: FIVE });
  SigK.shell.setPageLayout(document, 'facing');

  SigK.viewer.nextPage();
  assert.equal(SigK.viewer.getState().current, 2);
  SigK.viewer.nextPage();
  assert.equal(SigK.viewer.getState().current, 4);
  SigK.viewer.nextPage();
  assert.equal(SigK.viewer.getState().current, 4, '末尾より先へ行ってはいけない');
  SigK.viewer.prevPage();
  assert.equal(SigK.viewer.getState().current, 2);
  // 右ページにいても、組の先頭から数えて前の組へ動く。
  SigK.viewer.goToPage(3);
  SigK.viewer.prevPage();
  assert.equal(SigK.viewer.getState().current, 0);
  assert.equal(document.getElementById('page-current').value, '1');
});

test('右ページを指定すると組の先頭へスクロールし、描画更新のあとも番号を保つ（確定事項13・16）', async (t) => {
  const { document, SigK, flush } = await withOpenDocument(t, { sizes: FIVE });
  SigK.shell.setPageLayout(document, 'facing');
  const { pages } = expectedLayout(SigK, FIVE, true);

  const input = document.getElementById('page-current');
  input.value = '4';
  SigK.viewerControls.commitPageInput(document);

  assert.equal(SigK.viewer.getState().current, 3);
  assert.equal(document.getElementById('view').scrollTop, SigK.viewerLayout.scrollTopForPage({ pages, index: 2 }));
  // スクロール後の更新で左（3ページ目）へ戻らない。
  document.getElementById('view').dispatchEvent(new (document.defaultView.Event)('scroll'));
  await flush();
  assert.equal(SigK.viewer.getState().current, 3);
  assert.equal(input.value, '4');

  // 組が変わればふつうに追従する。
  document.getElementById('view').scrollTop = 0;
  document.getElementById('view').dispatchEvent(new (document.defaultView.Event)('scroll'));
  await flush();
  assert.equal(SigK.viewer.getState().current, 0);
});

test('見開きでは前後2ページまで先に描く（確定事項12）', async (t) => {
  const { document, SigK, flush } = await withOpenDocument(t, { sizes: Array.from({ length: 12 }, () => A4) });
  // 決定93 で開いた直後は 100% になったので、前の条件の［幅］にそろえる。
  SigK.viewer.applyFit('width');
  SigK.shell.setPageLayout(document, 'facing');
  SigK.viewer.goToPage(6);
  await flush();

  const { rendered } = SigK.viewer.getState();
  assert.ok(rendered.includes(4) && rendered.includes(5), `前の組が描かれていない: ${rendered}`);
  // 上限は見えている枚数（4〜9 の 6 枚）＋前後 2 枚ずつ（spec-4b-7a 確定事項H1。今までの 8 枚では先読みが落ちていた）。
  assert.deepEqual([...rendered], [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.ok(rendered.length <= SigK.viewerLayout.renderLimit({ first: 4, last: 9, ahead: SigK.viewerLayout.FACING_AHEAD }));
});

// 低い倍率では見えているページが 8 枚を超える（spec-4b-7a 事前調査 T）。上限を見えている枚数に合わせて上げる（確定事項H）。
// page は送り先。jsdom はスクロールを下の端で止めないので、見えている枚数を数えるときは文書の先頭（0）で数える。
async function facingAtTenPercent(t, viewport, page = 20) {
  const sizes = Array.from({ length: 40 }, () => A4);
  const shell = await withOpenDocument(t, { sizes, viewport });
  const { document, SigK, flush } = shell;
  SigK.shell.setPageLayout(document, 'facing');
  SigK.viewer.setZoom(0.1);
  SigK.viewer.goToPage(page);
  await flush();
  const { pages } = expectedLayout(SigK, sizes, true);
  const range = SigK.viewerLayout.visibleRange({ pages, scrollTop: document.getElementById('view').scrollTop, viewportHeight: viewport.height });
  return { SigK, range, rendered: SigK.viewer.getState().rendered };
}

test('10% の見開きでは、見えているページをすべて描く（spec-4b-7a 確定事項H）', async (t) => {
  const { SigK, range, rendered } = await facingAtTenPercent(t, DEFAULT_VIEWPORT);
  assert.ok(range.last - range.first + 1 > SigK.viewerLayout.MAX_RENDERED, `見えている枚数が 8 枚を超えていない: ${JSON.stringify(range)}`);
  for (let index = range.first; index <= range.last; index += 1)
    assert.ok(rendered.includes(index), `${index} が描かれていない: ${rendered}`);
  assert.ok(rendered.length <= SigK.viewerLayout.RENDER_CAP);
});

test('見えているページが 24 枚なら、現在ページが上の端でも全部描く（spec-4b-7a 点検の直し）', async (t) => {
  // 10% の見開きで 12 行（24 枚）がちょうど見える高さ（12 行目の下の端。13 行目の上の端より手前）。
  require('../renderer/viewer-layout.js');
  const { pages } = globalThis.SigK.viewerLayout.layoutPages({ sizes: Array.from({ length: 40 }, () => A4), zoom: 0.1, facing: true });
  const viewport = { width: 900, height: pages[22].top + pages[22].height };
  const { SigK, range, rendered } = await facingAtTenPercent(t, viewport, 0);
  assert.equal(range.last - range.first + 1, 24);
  for (let index = range.first; index <= range.last; index += 1)
    assert.ok(rendered.includes(index), `${index} が描かれていない: ${rendered}`);
  assert.ok(rendered.length <= SigK.viewerLayout.RENDER_CAP);
});

test('末尾の近くのページを指しても、視野に全部収まっていれば現在ページのまま保つ（spec-4b-7a 点検の直し）', async (t) => {
  const sizes = Array.from({ length: 40 }, () => A4);
  const { document, SigK, flush } = await withOpenDocument(t, { sizes });
  SigK.shell.setPageLayout(document, 'facing');
  SigK.viewer.setZoom(0.1);
  await flush();
  SigK.viewer.goToPage(36);
  // 実機ではスクロールが下の端で止まる（jsdom は止めないので、止まった位置を作る）。
  const view = document.getElementById('view');
  view.scrollTop = SigK.viewer.getState().totalHeight - DEFAULT_VIEWPORT.height;
  view.dispatchEvent(new document.defaultView.Event('scroll'));
  await flush();
  assert.equal(SigK.viewer.getState().current, 36);
  assert.equal(document.getElementById('page-current').value, '37');
});

test('見えているページが多すぎる窓では、24 枚で頭打ちにする（spec-4b-7a 確定事項H1）', async (t) => {
  const { SigK, range, rendered } = await facingAtTenPercent(t, { width: 900, height: 2400 }, 0);
  assert.ok(range.last - range.first + 1 > SigK.viewerLayout.RENDER_CAP);
  assert.equal(rendered.length, SigK.viewerLayout.RENDER_CAP);
  assert.ok(rendered.includes(0));
});

test('ページ編集のあとも見開きのまま並び直る（確定事項22）', async (t) => {
  const { document, SigK } = await withOpenDocument(t, { sizes: FIVE });
  SigK.shell.setPageLayout(document, 'facing');

  const plan = SigK.viewer.getPlan();
  SigK.viewer.applyPlan([...plan].reverse());

  const nodes = [...document.querySelectorAll('.pdf-page')];
  assert.equal(nodes.length, 5);
  assert.equal(nodes[0].style.top, nodes[1].style.top);
  assert.equal(nodes[2].style.top, nodes[3].style.top);
  assert.notEqual(nodes[0].style.left, nodes[1].style.left);
  assert.equal(SigK.viewer.getState().facing, true);
});

// 決定108 で、見開きで開いた直後の倍率を 100% から、組の 2 ページの幅に合わせる［幅］に改めた（下の試験名と確かめる値も改めた）。
// 決定93 で、開いた直後の倍率を［幅］から 100% に改めた（spec-7-6 確定事項ZV1）。見開きでも 100% で開き、［幅］を押すと 2 枚基準で幅に合わせる。
test('覚えた見開きで立ち上がり、開いた直後は2枚基準で幅に合わせる［幅］（確定事項5・6。決定108）', async (t) => {
  const shell = await createShell({ ui: { mode: 'view', pageLayout: 'facing', sidePanel: { open: true, width: 240 } } });
  t.after(() => shell.cleanup());
  const { document, SigK, uiCalls } = shell;
  await shell.flush();

  assert.equal(document.documentElement.getAttribute('data-layout'), 'facing');
  assert.equal(SigK.viewer.getState().facing, true);
  // 復元は覚え直さない。
  assert.deepEqual(uiCalls, []);

  await SigK.viewer.open(makeSource());
  await shell.flush();
  assert.equal(document.getElementById('btn-facing').classList.contains('active'), true);
  const layout = SigK.viewerLayout;
  assert.equal(SigK.viewer.getState().fit, 'width');
  assert.equal(SigK.viewer.getState().zoom, layout.fitWidthZoom({
    pageWidth: A4.width * 2, viewportWidth: DEFAULT_VIEWPORT.width, gap: layout.FACING_GAP,
  }));
  assert.equal(document.getElementById('btn-fit-width').classList.contains('active'), true);
});

test('見開きはアプリ全体の設定で、タブを移っても変わらない（確定事項25）', async (t) => {
  const files = {
    'C:\\work\\a.pdf': makeSource({ path: 'C:\\work\\a.pdf' }),
    'C:\\work\\b.pdf': makeSource({ path: 'C:\\work\\b.pdf' }),
  };
  const shell = await createShell({ files });
  t.after(() => shell.cleanup());
  const { document, SigK } = shell;
  await shell.flush();

  await SigK.tabs.openPath('C:\\work\\a.pdf');
  SigK.shell.setPageLayout(document, 'facing');
  await SigK.tabs.openPath('C:\\work\\b.pdf');
  await shell.flush();
  assert.equal(SigK.viewer.getState().facing, true);

  SigK.tabs.activate(SigK.tabs.list()[0].id);
  await shell.flush();
  assert.equal(SigK.viewer.getState().facing, true);
  const nodes = [...document.querySelectorAll('.pdf-page')];
  assert.equal(nodes[0].style.top, nodes[1].style.top);
});

// 2026-12-21 の不具合「6 ページ目をサムネイルから選択しても 5 ページ目が表示される」（docs/07 決定108）。見開きで、組の幅が表示域より
// 広い時（A3 横の文書を 100% で開いた時など）は、右のページが表示域の右外にあり、縦のスクロール位置だけを動かしても表示されなかった。
test('見開きで組の幅が表示域より広い時、右のページへ移動すると、そのページを表示域に入れる（決定108）', async (t) => {
  const A3_LANDSCAPE = { width: 1191.12, height: 841.92 };
  const sizes = Array.from({ length: 7 }, () => A3_LANDSCAPE);
  const { document, SigK, flush } = await withOpenDocument(t, { sizes });
  SigK.shell.setPageLayout(document, 'facing');
  // 見開きにした直後は［幅］（組が表示域に収まる）。100% にして、組の幅を表示域より広くする。
  SigK.viewer.setZoom(1);
  await flush();
  const view = document.getElementById('view');
  const pages = expectedLayout(SigK, sizes, true).pages;
  const margin = SigK.viewerLayout.SIDE_MARGIN;

  SigK.viewer.goToPage(5);
  assert.equal(SigK.viewer.getState().current, 5);
  assert.equal(view.scrollLeft, pages[5].left - margin);

  // 左のページへ移動すると、左端へ戻る。
  SigK.viewer.goToPage(4);
  assert.equal(view.scrollLeft, 0);
});

test('単ページでは、ページを移動しても横のスクロール位置を変えない（決定108）', async (t) => {
  const A3_LANDSCAPE = { width: 1191.12, height: 841.92 };
  const { document, SigK } = await withOpenDocument(t, { sizes: [A3_LANDSCAPE, A3_LANDSCAPE, A3_LANDSCAPE] });
  const view = document.getElementById('view');
  view.scrollLeft = 300;
  SigK.viewer.goToPage(2);
  assert.equal(view.scrollLeft, 300);
});
