'use strict';

// 起動確認 SIGK_SMOKE_SCROLL_VISUAL=<variant>（smoke-scroll.js が使う。決定106 の受入検査の不合格を受けた調査）。
// scroll イベント（画面のメインスレッドで発火する）では、合成スレッドが先に進めた見た目のスクロールを測れない。そこで、#view-pages の左端に、
// 行ごとに y 座標を色で符号化した幅 8px の帯（R = y >> 8、G = y & 255、B = 200）を置き、offscreen 描画のフレーム（main の paint イベント）で、
// 表示域の上端の帯の画素を読んで、その時点で画面に見えているスクロール位置を復元する。
// variant: none（今のまま）・will-change（#view に will-change: scroll-position を付ける）。受け口を passive にする・付けない比較は、
// renderer/viewer-wheel.js を一時的に変えて、none・will-change で流す。

const MARK = 200;

const stripScript = `(() => {
  const view = document.getElementById('view');
  const pages = document.getElementById('view-pages');
  const height = Math.round(parseFloat(pages.style.height));
  const strip = document.createElement('canvas');
  strip.width = 8;
  strip.height = height;
  strip.style.cssText = 'position:absolute; left:0; top:0; width:8px; height:' + height + 'px; z-index:10000; image-rendering:pixelated; pointer-events:none';
  const g = strip.getContext('2d');
  const image = g.createImageData(8, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const at = (y * 8 + x) * 4;
      image.data[at] = (y >> 8) & 255;
      image.data[at + 1] = y & 255;
      image.data[at + 2] = ${MARK};
      image.data[at + 3] = 255;
    }
  }
  g.putImageData(image, 0, 0);
  pages.appendChild(strip);
  const v = view.getBoundingClientRect();
  const s = strip.getBoundingClientRect();
  return { height, viewTop: v.top + view.clientTop, stripLeft: s.left, inner: [window.innerWidth, window.innerHeight],
    scrollTop: view.scrollTop, maxScroll: view.scrollHeight - view.clientHeight };
})()`;

// フレームの、表示域の上端から 2px 下の帯の画素を読む。帯の目印（B）が無ければ null。BGRA の並び。
function readFrame(image, geo) {
  const scale = image.getSize().width / geo.inner[0];
  const x = Math.round((geo.stripLeft + 4) * scale);
  const y = Math.round((geo.viewTop + 2) * scale);
  const px = image.crop({ x, y, width: 1, height: 1 }).toBitmap();
  if (Math.abs(px[0] - MARK) > 3)
    return null;
  return px[2] * 256 + px[1];
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? null : sorted[Math.floor(sorted.length / 2)];
}

// 送った時刻（sends）と、フレームごとの見た目の位置（frames: [ms, top]）から、遅れと飛びをまとめる。
function summarize({ sends, frames, start, maxScroll, step }) {
  const latency = sends.map((sent, i) => {
    const target = Math.min(maxScroll, start + step * (i + 1)) - step / 2;
    const reached = frames.find(([t, top]) => t >= sent && top >= target);
    return reached === undefined ? null : reached[0] - sent;
  });
  const moves = frames.slice(1).map(([t, top], i) => ({ t, d: top - frames[i][1], gap: t - frames[i][0] }));
  const moving = moves.filter((m) => m.d !== 0);
  const lastMove = moving.length === 0 ? null : moving[moving.length - 1].t;
  const known = latency.filter((v) => v !== null);
  return {
    latencyMax: known.length === 0 ? null : Math.max(...known), latencyMedian: median(known), unreached: latency.length - known.length,
    maxFrameJump: Math.max(0, ...moves.map((m) => Math.abs(m.d))),
    settledMs: lastMove === null ? null : lastMove - sends[0], sendsEndMs: sends[sends.length - 1] - sends[0],
    distance: frames.length === 0 ? 0 : frames[frames.length - 1][1] - start, frameCount: frames.length,
    latency,
  };
}

async function run(ctx, { variant = 'none', setup = 'zoom100', count = 24, interval = 80, step = 100 } = {}) {
  await ctx.prepare(setup);
  if (variant === 'will-change')
    await ctx.js("document.getElementById('view').style.willChange = 'scroll-position'");
  const frames = [];
  const t0 = Date.now();
  let geo = null;
  const onPaint = (_event, _dirty, image) => {
    if (geo === null)
      return;
    const top = readFrame(image, geo);
    if (top !== null)
      frames.push([Date.now() - t0, top]);
  };
  ctx.win.webContents.on('paint', onPaint);
  try {
    geo = await ctx.js(stripScript);
    // 1 ページ目と 2 ページ目を描き終える時間を待つ（修正前の BURST と同じ 4 秒）。
    await ctx.wait(4000);
    await ctx.js('window.__sigkLongTasks.length = 0');
    const calib = frames.length === 0 ? null : frames[frames.length - 1][1];
    const offset = calib === null ? 0 : calib - geo.scrollTop;
    const sends = [];
    const acks = [];
    for (let i = 0; i < count; i += 1) {
      const sent = Date.now() - t0;
      sends.push(sent);
      acks.push(ctx.wheel(step).then(() => Date.now() - t0 - sent));
      await ctx.wait(interval);
    }
    const ackMs = await Promise.all(acks);
    await ctx.wait(4000);
    const corrected = frames.filter(([t]) => t >= sends[0] - 200).map(([t, top]) => [t, top - offset]);
    const start = geo.scrollTop;
    const longTasks = await ctx.js('window.__sigkLongTasks.slice()');
    return {
      variant, offset, calibrated: calib !== null, ackMax: Math.max(...ackMs), ackMedian: median(ackMs),
      ...summarize({ sends, frames: corrected, start, maxScroll: geo.maxScroll, step }),
      finalScrollTop: await ctx.js("Math.round(document.getElementById('view').scrollTop)"),
      longTaskMax: Math.max(0, ...longTasks.map(([, ms]) => ms)), longTaskTotal: longTasks.reduce((sum, [, ms]) => sum + ms, 0),
      renders: await ctx.js('window.__sigkRenders.slice()'),
      timeline: corrected.filter((f, i) => i === 0 || f[1] !== corrected[i - 1][1]).map(([t, top]) => `${t - sends[0]}:${top}`).join(' '),
    };
  } finally {
    ctx.win.webContents.off('paint', onPaint);
  }
}

// 受け口を passive にした時に壊れそうな所を確かめる（variant: behavior）。2 ページ目の途中で、① Ctrl＋ホイール（modifiers 2）、
// ② 閲覧モードのハンドのツールでのホイールを、拡大の向き（deltaY -100）に 1 回ずつ送り、スクロール位置・倍率・main の zoomFactor・
// zoom-changed の回数を前後で控える。受け口の作りを変えた版どうしで数値を比べ、余計なスクロールが起きていないかを見る。
async function behaviorRun(ctx) {
  let zoomChanged = 0;
  const onZoom = () => { zoomChanged += 1; };
  ctx.win.webContents.on('zoom-changed', onZoom);
  const read = async () => ({
    ...(await ctx.js("({ top: Math.round(document.getElementById('view').scrollTop), zoom: Math.round(window.SigK.viewer.getState().zoom * 1000) / 1000, pointer: window.SigK.pointerMode.get() })")),
    factor: ctx.win.webContents.getZoomFactor(), zoomChanged,
  });
  const once = async (label, before, modifiers) => {
    await ctx.prepare('zoom100');
    await ctx.js(`(${before}, document.getElementById('view').scrollTop = 1500)`);
    await ctx.wait(1500);
    const was = await read();
    const [x, y, w, h] = ctx.view;
    await ctx.dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x + w / 2, y: y + h / 2, deltaX: 0, deltaY: -100, modifiers });
    await ctx.wait(1500);
    return { label, was, now: await read() };
  };
  try {
    return [
      await once('ctrl', "window.SigK.pointerMode.apply('select')", 2),
      await once('hand', "window.SigK.pointerMode.apply('hand')", 0),
      await once('plain', "window.SigK.pointerMode.apply('select')", 0),
    ];
  } finally {
    ctx.win.webContents.off('zoom-changed', onZoom);
    await ctx.js("window.SigK.pointerMode.apply('select')");
  }
}

module.exports = { run, behaviorRun, readFrame, summarize };
