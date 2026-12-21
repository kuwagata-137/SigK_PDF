'use strict';

// 起動確認 SIGK_SMOKE_SCROLL=<PDF のパス>（2026-12-21 の不具合「スクロールが 1 ページ飛ぶ」の調査と確認に作った。docs/07 決定106）。
// main.js の installSmokeCheck が使う。PDF を開き、本物のホイールを debugger の Input.dispatchMouseEvent で流す。
//   SIGK_SMOKE_SCROLL_BURST=<倍率の名前>（zoom100・fitWidth・fitPage）… 人の回し方に近づけ、ホイールを 80ms おきに 24 回、反応を待たずに送る。
//     画面の側で scroll イベントごとの時刻とスクロール位置を控え、1 回で動いた量の最大（maxJump）・回し終えてからスクロールが終わるまでの時間
//     （settledMs）・画面の処理が 50ms を超えて止まった区間（longTasks）を返す。
//   SIGK_SMOKE_SCROLL_SHOT=<PNG の出力先>・SIGK_SMOKE_SCROLL_PAGE=<1 から数えるページ番号> … 100% でそのページへ送り、描き終えるのを待って
//     画面を PNG に書く（修正の前後で、描いた絵が変わっていないかを比べるため）。
//   SIGK_SMOKE_SCROLL_PROBE=all|profile:<倍率の名前> … 細かい測定（smoke-scroll-probe.js）。
//   SIGK_SMOKE_SCROLL_VISUAL=none|will-change[:<倍率の名前>] … 画面のフレームから見た目のスクロール位置を読む測定（smoke-scroll-visual.js）。
//   SIGK_SMOKE_SCROLL_SIDE=closed … 左パネル（サムネイル）を閉じて流す。SIGK_SMOKE_DPR と合わせて、画面の拡大率ごとに比べられる。

const probe = require('./smoke-scroll-probe.js');
const visual = require('./smoke-scroll-visual.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 開く前に、longtask の記録と、pdf.js の page.render の包み（描いたページの番号・倍率・かかった時間）を仕掛ける。
const openScript = (file, side) => `(async () => {
  window.SigK.shell.setSidePanelOpen(document, ${JSON.stringify(side !== 'closed')});
  window.__sigkLongTasks = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      window.__sigkLongTasks.push([Math.round(entry.startTime), Math.round(entry.duration)]);
  }).observe({ type: 'longtask', buffered: true });
  const result = await window.pdfAPI.read(${JSON.stringify(file)});
  if (result.error !== undefined)
    return { error: result.error };
  const opened = await window.SigK.viewer.open(result);
  window.__sigkRenders = [];
  const proto = Object.getPrototypeOf(await window.SigK.viewer.getPage(1));
  if (proto.__sigkWrapped !== true) {
    const render = proto.render;
    proto.render = function (params) {
      const started = performance.now();
      const task = render.call(this, params);
      const note = (how) => () => window.__sigkRenders.push([this.pageNumber, Math.round(params.viewport.scale * 100) / 100, Math.round(performance.now() - started), how]);
      task.promise.then(note('done'), note('cancel'));
      return task;
    };
    proto.__sigkWrapped = true;
  }
  // ワーカーで描く依頼（pdf-render-client.js。決定107）も同じ形で控える。
  const client = window.SigK.pdfRenderClient;
  if (client !== undefined && client.__sigkWrapped !== true) {
    const viaWorker = client.render;
    client.render = function (page, params) {
      const started = performance.now();
      const task = viaWorker.call(this, page, params);
      const note = (how) => () => window.__sigkRenders.push([page.pageNumber, Math.round(params.viewport.scale * 100) / 100, Math.round(performance.now() - started), how + ':worker']);
      task.promise.then(note('done'), note('cancel'));
      return task;
    };
    client.__sigkWrapped = true;
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const rect = document.getElementById('view').getBoundingClientRect();
  return { opened, pageCount: window.SigK.viewer.getState().pageCount, view: [rect.x, rect.y, rect.width, rect.height].map(Math.round) };
})()`;

const SETUPS = {
  zoom100: 'window.SigK.viewer.setZoom(1)',
  fitWidth: "window.SigK.viewer.applyFit('width')",
  fitPage: "window.SigK.viewer.applyFit('page')",
};

function context(win, settle) {
  const ctx = { win, dbg: win.webContents.debugger, js: (code) => win.webContents.executeJavaScript(code), settle, wait };
  ctx.wheel = async (deltaY) => {
    const [x, y, w, h] = ctx.view;
    await ctx.dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x + w / 2, y: y + h / 2, deltaX: 0, deltaY });
  };
  ctx.prepare = async (setup) => {
    if (SETUPS[setup] === undefined)
      throw new Error(`倍率の名前が読めない: ${setup}`);
    await ctx.js(`(${SETUPS[setup]}, document.activeElement?.blur(), window.SigK.viewer.goToPage(0))`);
    await wait(900);
  };
  return ctx;
}

async function burstRun(ctx, setup, { count = 24, interval = 80 } = {}) {
  await ctx.prepare(setup);
  await wait(4000);
  await ctx.js(`(() => {
    const view = document.getElementById('view');
    window.__sigkScrollLog = [[performance.now(), view.scrollTop, window.SigK.viewer.getState().current + 1]];
    view.addEventListener('scroll', () => window.__sigkScrollLog.push([performance.now(), view.scrollTop, window.SigK.viewer.getState().current + 1]), { passive: true });
    window.__sigkLongTasks.length = 0;
  })()`);
  const sends = [];
  for (let step = 0; step < count; step += 1) {
    sends.push(ctx.wheel(100));
    await wait(interval);
  }
  await Promise.all(sends);
  await wait(3000);
  const logs = await ctx.js('({ scroll: window.__sigkScrollLog, longTasks: window.__sigkLongTasks.slice() })');
  const base = logs.scroll[0][0];
  const scroll = logs.scroll.map(([t, top, current]) => [Math.round(t - base), Math.round(top), current]);
  const jumps = scroll.slice(1).map(([t, top], i) => top - scroll[i][1]);
  return {
    sentMs: count * interval, settledMs: scroll[scroll.length - 1][0], distance: scroll[scroll.length - 1][1] - scroll[0][1],
    maxJump: Math.max(0, ...jumps), scroll,
    longTasks: logs.longTasks.filter(([start]) => start >= base).map(([start, ms]) => [Math.round(start - base), ms]),
  };
}

async function shotRun(ctx, { shot, page }) {
  await ctx.prepare('zoom100');
  await ctx.js(`window.SigK.viewer.goToPage(${page - 1})`);
  const started = Date.now();
  // そのページを 100% の倍率（サムネイルより大きい倍率）で描き終えてから 2 秒待つ（最長 120 秒）。透明のマスクの多いページは、描き終えるまで
  // 10 秒を超えることがある。
  const done = `window.__sigkRenders.some(([number, scale, , how]) => number === ${page} && scale >= 1 && how.startsWith('done'))`;
  while (Date.now() - started < 120000 && await ctx.js(done) !== true)
    await wait(250);
  await wait(2000);
  const image = await ctx.win.webContents.capturePage();
  require('fs').writeFileSync(shot, image.toPNG());
  return { shot, page, waitedMs: Date.now() - started, renders: await ctx.js('window.__sigkRenders.slice()'), size: image.getSize() };
}

// main.js が process.env から呼ぶ。
function optionsFromEnv(env, resolve) {
  return {
    file: resolve(env.SIGK_SMOKE_SCROLL), side: env.SIGK_SMOKE_SCROLL_SIDE ?? 'open', settle: Number(env.SIGK_SMOKE_SCROLL_SETTLE) || 350,
    burst: env.SIGK_SMOKE_SCROLL_BURST ?? null, visual: env.SIGK_SMOKE_SCROLL_VISUAL ?? null, probe: env.SIGK_SMOKE_SCROLL_PROBE ?? null,
    shot: env.SIGK_SMOKE_SCROLL_SHOT ? resolve(env.SIGK_SMOKE_SCROLL_SHOT) : null, page: Number(env.SIGK_SMOKE_SCROLL_PAGE) || 1,
  };
}

async function run({ win, file, side = 'open', settle = 350, burst = null, visual: visualSpec = null, probe: probeSpec = null, shot = null, page = 1 }) {
  const ctx = context(win, settle);
  const problems = [];
  let runs = {};
  let opened = null;
  try {
    opened = await ctx.js(openScript(file, side));
    if (opened.error !== undefined)
      return { opened, runs, problems: [`smoke-scroll: ${opened.error}`] };
    ctx.view = opened.view;
    ctx.pageCount = opened.pageCount;
    // canvas を GPU で描けているか（作業用の canvas を GPU で描く直しの効き目を見るため）。
    opened.gpu = require('electron').app.getGPUFeatureStatus();
    ctx.dbg.attach('1.3');
    if (shot !== null)
      runs.shot = await shotRun(ctx, { shot, page });
    if (burst !== null)
      runs[`${burst}.burst`] = await burstRun(ctx, burst);
    if (visualSpec !== null) {
      const [variant, setup = 'zoom100'] = visualSpec.split(':');
      runs[`${setup}.${variant}`] = variant === 'behavior' ? await visual.behaviorRun(ctx) : await visual.run(ctx, { variant, setup });
    }
    if (probeSpec !== null)
      runs = { ...runs, ...(await probe.run(ctx, probeSpec, Object.keys(SETUPS))) };
  } catch (err) {
    problems.push(`smoke-scroll: ${err.message}`);
  } finally {
    if (ctx.dbg.isAttached())
      ctx.dbg.detach();
  }
  return { opened, runs, problems };
}

module.exports = { run, optionsFromEnv };
