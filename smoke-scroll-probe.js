'use strict';

// 起動確認 SIGK_SMOKE_SCROLL の細かい測定（smoke-scroll.js が使う。2026-12-21 の不具合「スクロールが 1 ページ飛ぶ」の調査に作った。docs/07 決定106）。
//   SIGK_SMOKE_SCROLL_PROBE=all … 倍率ごと（100%・幅・全体）に、ホイールを 1 段ずつ末尾まで回す・PageDown を押す・ホイールを途中まで回して
//     PageDown を押す、を流し、1 回ごとにスクロール位置・今のページ・ページ番号欄の値・見えているページと高さを控える。
//   SIGK_SMOKE_SCROLL_PROBE=profile:<倍率の名前> … その倍率でホイールを 1 段ずつ末尾まで回す間の CPU のプロファイルを、関数ごとの時間にまとめる。

// 見えているページは「番号:見えている高さ」。今のページ（current）とページ番号欄（input）は 1 から数える。
const sampleScript = `(() => {
  const view = document.getElementById('view');
  const top = view.getBoundingClientRect().top + view.clientTop;
  const bottom = top + view.clientHeight;
  const state = window.SigK.viewer.getState();
  const shown = [...document.querySelectorAll('#view-pages .pdf-page')].map((node, index) => {
    const rect = node.getBoundingClientRect();
    return [index + 1, Math.round(Math.min(rect.bottom, bottom) - Math.max(rect.top, top))];
  }).filter(([, height]) => height > 0).map(([number, height]) => number + ':' + height);
  return {
    scrollTop: Math.round(view.scrollTop), current: state.current + 1, input: document.getElementById('page-current').value,
    zoom: Math.round(state.zoom * 1000) / 1000, shown: shown.join(' '), canvases: document.querySelectorAll('#view-pages .pdf-page canvas').length,
  };
})()`;

async function sample(ctx, label) {
  return { label, ...(await ctx.js(sampleScript)) };
}

async function key(ctx, name, code) {
  const event = { key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: 0 };
  await ctx.dbg.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
  await ctx.dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

// スクロール位置が before から変わるまで待つ（最長 limit ms）。変わるまでの時間を返す（変わらなければ null）。
async function untilMoved(ctx, before, started, limit = 4000) {
  while (Date.now() - started < limit) {
    if (await ctx.js("Math.round(document.getElementById('view').scrollTop)") !== before)
      return Date.now() - started;
    await ctx.wait(16);
  }
  return null;
}

// ホイールを 1 段（deltaY 100）ずつ、末尾に届くまで回す。1 段ごとに、送ってからスクロール位置が動くまでの時間（movedMs）を控え、
// 最後に、この間の longtask と、描いたページ（番号・倍率・時間）を添える。
async function wheelRun(ctx, setup) {
  await ctx.prepare(setup);
  await ctx.js('window.__sigkLongTasks.length = 0; window.__sigkRenders.length = 0');
  const rows = [await sample(ctx, 'start')];
  for (let step = 1; step <= 120; step += 1) {
    const before = rows[rows.length - 1].scrollTop;
    const started = Date.now();
    await ctx.wheel(100);
    const movedMs = await untilMoved(ctx, before, started);
    await ctx.wait(ctx.settle);
    rows.push({ ...(await sample(ctx, `wheel${step}`)), movedMs });
    if (movedMs === null)
      break;
  }
  rows.push({ label: 'longtasks', longTasks: await ctx.js('window.__sigkLongTasks.slice()'), renders: await ctx.js('window.__sigkRenders.slice()') });
  return rows;
}

// PageDown を 1 回ずつ押す。
async function pageDownRun(ctx, setup) {
  await ctx.prepare(setup);
  const rows = [await sample(ctx, 'start')];
  for (let step = 1; step <= ctx.pageCount + 1; step += 1) {
    await key(ctx, 'PageDown', 34);
    await ctx.wait(ctx.settle);
    rows.push(await sample(ctx, `pagedown${step}`));
  }
  return rows;
}

// ホイールを途中まで回してから PageDown を押す（今のページの番号が先に進んだところで送ると飛ぶかを見る）。
async function mixedRun(ctx, setup, notches) {
  await ctx.prepare(setup);
  const rows = [await sample(ctx, 'start')];
  for (let step = 1; step <= notches; step += 1) {
    await ctx.wheel(100);
    await ctx.wait(ctx.settle);
  }
  rows.push(await sample(ctx, `wheel${notches}`));
  await key(ctx, 'PageDown', 34);
  await ctx.wait(ctx.settle);
  rows.push(await sample(ctx, 'pagedown'));
  return rows;
}

// CPU のプロファイルを、関数ごと（名前・ファイル・行）・ファイルごと・重い組み込みの処理を呼んだ関数ごとの自分の時間（ms）にまとめる。
function summarizeProfile(profile, top = 40) {
  const total = profile.endTime - profile.startTime;
  const hits = profile.nodes.reduce((sum, node) => sum + (node.hitCount ?? 0), 0);
  const perHit = hits === 0 ? 0 : total / 1000 / hits;
  const nameOf = (node) => (node === undefined ? '(root)' : `${node.callFrame.functionName || '(anonymous)'} ${node.callFrame.url.split('/').pop() || '(native)'}:${node.callFrame.lineNumber + 1}`);
  const parentOf = new Map();
  for (const node of profile.nodes) {
    for (const child of node.children ?? [])
      parentOf.set(child, node);
  }
  const add = (map, key, ms) => map.set(key, (map.get(key) ?? 0) + ms);
  const byFunction = new Map();
  const byFile = new Map();
  const byCaller = new Map();
  for (const node of profile.nodes) {
    const ms = (node.hitCount ?? 0) * perHit;
    add(byFunction, nameOf(node), ms);
    add(byFile, node.callFrame.url.split('/').pop() || '(native)', ms);
    if (['drawImage', 'putImageData', 'getImageData', 'drawTriangle'].includes(node.callFrame.functionName))
      add(byCaller, `${nameOf(node)} <- ${nameOf(parentOf.get(node.id))} <- ${nameOf(parentOf.get(parentOf.get(node.id)?.id))}`, ms);
  }
  const sorted = (map, count = top) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, count).map(([name, ms]) => `${Math.round(ms)}ms ${name}`);
  return { totalMs: Math.round(total / 1000), byFile: sorted(byFile), byFunction: sorted(byFunction), byCaller: sorted(byCaller, 20) };
}

async function profiled(ctx, setup) {
  await ctx.dbg.sendCommand('Profiler.enable');
  await ctx.dbg.sendCommand('Profiler.setSamplingInterval', { interval: 500 });
  await ctx.dbg.sendCommand('Profiler.start');
  const rows = await wheelRun(ctx, setup);
  const { profile } = await ctx.dbg.sendCommand('Profiler.stop');
  return { [`${setup}.wheel`]: rows, profile: summarizeProfile(profile) };
}

// probe は 'all' か 'profile:<倍率の名前>'。
async function run(ctx, probe, setups) {
  if (probe.startsWith('profile:'))
    return profiled(ctx, probe.slice('profile:'.length));
  const runs = {};
  for (const setup of setups) {
    runs[`${setup}.wheel`] = await wheelRun(ctx, setup);
    runs[`${setup}.pagedown`] = await pageDownRun(ctx, setup);
    for (const notches of [3, 6, 9])
      runs[`${setup}.mixed${notches}`] = await mixedRun(ctx, setup, notches);
  }
  return runs;
}

module.exports = { run, summarizeProfile };
