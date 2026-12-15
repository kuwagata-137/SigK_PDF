(function (root) {
  'use strict';

  // 印刷画面のプリンターの一覧・既定のプリンター・プリンターごとの設定の取得と、［プロパティ(P)］（docs/spec-7-7-print-dialog.md
  // 確定事項C3・質問 PR1 案A）。取得はメイン側（printer-config.js）。取得している間は［印刷］を押せない（print-dialog.js）。

  // printAPI.printerConfig が無い時（試験・古い preload）の初期値。メイン側の取得結果と同じ形（printer-xml.js の fallbackConfig）。
  const A4 = Object.freeze({ id: 'psk:ISOA4', name: 'A4', width: 210000, height: 297000 });
  const FALLBACK = Object.freeze({
    ok: false, source: 'fallback', paper: A4, imageable: { x: 4230, y: 4230, width: 201540, height: 288540 },
    duplex: { supported: true, mode: 'simplex' }, color: { supported: true, value: true }, collate: true, paperSizes: [A4],
  });

  // known: 取得できたプリンターごとの設定（決定105）。印刷画面を開き直した時・プリンターを選び直した時は、まずこの設定でプレビューを描き、
  // 取得し直した設定が違う時だけ描き直す（取得し直す間［印刷］は待つので、印刷には取得し直した設定を使う）。
  const ctx = { token: 0, ready: Promise.resolve(), hooks: {}, known: new Map() };

  const D = () => root.SigK.printDialog;
  const S = () => root.SigK.printSettings;
  const api = () => root.printAPI;

  const sameConfig = (a, b) => a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);

  function remember(name, config) {
    if (typeof name === 'string' && name !== '' && config?.paper && config.ok !== false)
      ctx.known.set(name, config);
  }

  // 取得する前の表示: 前に取得した設定があればそれで描き、無ければ「取得しています」を表示する。
  function showKnown(name) {
    const known = ctx.known.get(name) ?? null;
    if (sameConfig(D().getConfig(), known))
      return;
    D().setConfig(known);
    if (known === null)
      ctx.hooks.onLoading?.();
    else
      ctx.hooks.onLoaded?.(false);
  }

  async function loadConfig(name) {
    const mine = (ctx.token += 1);
    showKnown(name);
    const shown = D().getConfig();
    let config = null;
    if (name !== null && typeof api()?.printerConfig === 'function')
      config = await Promise.resolve(api().printerConfig(name)).catch(() => null);
    if (mine !== ctx.token)
      return;
    const next = config?.paper ? config : FALLBACK;
    remember(name, next);
    // 前に取得した設定で描いたプレビューと同じなら、描き直さない（見ている用紙の番号も保つ）。
    if (sameConfig(shown, next))
      return;
    D().setConfig(next);
    ctx.hooks.onLoaded?.(shown !== null);
  }

  // 一覧を取得し、覚えているプリンターか、無ければ Windows の既定のプリンターを選ぶ。
  async function loadAll() {
    const mine = (ctx.token += 1);
    if (typeof api()?.listPrinters !== 'function') {
      D().setPrinters([]);
      D().setConfig(FALLBACK);
      ctx.hooks.onLoaded?.();
      return;
    }
    // 開いた時は、前の表示を残さないように設定を一度外してから、前に取得した設定で描く。
    D().setConfig(null);
    showKnown(D().getState()?.printer ?? null);
    const listed = await Promise.resolve(api().listPrinters()).catch(() => null);
    if (mine !== ctx.token)
      return;
    const printers = listed?.printers ?? [];
    // 前に起動した時に取得してファイルに残した設定（決定105 の追加）。この起動で取得した設定があれば、そちらを使う。
    for (const [known, config] of Object.entries(listed?.known ?? {})) {
      if (!ctx.known.has(known))
        remember(known, config);
    }
    D().setPrinters(printers);
    const state = D().getState();
    const keep = printers.some((printer) => printer.name === state.printer);
    const name = keep ? state.printer : (printers.find((printer) => printer.name === listed?.defaultName) ?? printers[0])?.name ?? null;
    if (!keep)
      D().setState(S().forPrinter(state, name));
    await loadConfig(name);
  }

  function load() {
    ctx.ready = loadAll();
    return ctx.ready;
  }

  function select(name) {
    D().setState(S().forPrinter(D().getState(), name));
    ctx.ready = loadConfig(name);
    return ctx.ready;
  }

  // ［プロパティ(P)］: 印刷設定の画面を開き、閉じたら取得し直した既定の値に合わせる。
  // 取得し直しに失敗した時（config.ok が true でない。メイン側は A4 の初期値を返す）は、直前の設定のままにする（決定97 ④）。
  async function openProperties() {
    const name = D().getState()?.printer;
    if (!name || typeof api()?.openPreferences !== 'function')
      return;
    D().setBusy(true);
    const result = await Promise.resolve(api().openPreferences(name)).catch(() => null);
    D().setBusy(false);
    if (result?.ok !== true || result.config?.ok !== true || !result.config.paper || D().getState().printer !== name)
      return;
    D().setState(S().forPrinter(D().getState(), name));
    remember(name, result.config);
    D().setConfig(result.config);
    ctx.hooks.onLoaded?.();
  }

  function init(hooks) {
    ctx.hooks = hooks ?? {};
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.printPrinters = { FALLBACK, init, load, select, openProperties, whenReady: () => ctx.ready };
})(typeof window !== 'undefined' ? window : globalThis);
