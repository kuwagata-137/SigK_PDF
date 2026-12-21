(function (root) {
  'use strict';

  // ページの絵をワーカー（pdf-render-worker.mjs）で描く入口（docs/07 決定107）。
  //
  // render(page, { doc, canvasContext, viewport, annotationMode, cpu }) は pdf.js の page.render と同じ形（{ promise, cancel }）を返す。
  // ワーカーで描いた絵（ImageBitmap）を、受け取った canvasContext に drawImage で描き込む。画面の処理が担当するのは、この描き込みだけになる。
  //
  // ワーカー（pdf-render-pool.js）は 3 つ。0 番はサムネイル用（cpu）、1・2 番はページの表示用で、返事を待っている依頼の少ないほうに頼む。
  // ページの表示とサムネイルを別々に、表示のページを 2 枚同時に描くためである。ワーカーごとに文書を開くので、SHARED_BYTES を超える
  // 文書は 0 番だけで描く（メモリーを使いすぎないため）。
  //
  // ワーカーが使えない環境（jsdom）、ワーカーで開けなかった文書（パスワード付きなど）、ワーカーで描けなかったページは、
  // 今までどおり画面の処理で page.render を呼ぶ。描く結果は同じで、画面の処理が止まるだけである。
  //
  // 文書は、文書を開いた時（prepare。viewer.js の showOpened）か、そのワーカーで初めて描く時に、doc.getData() で元のバイト列を
  // 取り出して送る（開く処理を変えないため）。画面の文書を手放す時は forget(doc) でワーカーの文書も閉じる（viewer.js の releaseDocument）。

  const pool = root.SigK.pdfRenderPool;
  // ワーカーで開く文書の設定（pdf-render-worker.mjs の open）。gpu: 大きい作業用の canvas を GPU で描く（決定106）。webgpu: グラデーション
  // （メッシュのシェーディング）を WebGPU で塗る（1 画素ずつ塗る処理が描画の時間の大半を占めていたため）。
  const options = { gpu: true, webgpu: true };
  const SHARED_BYTES = 64 * 1024 * 1024;

  const state = {
    nextDoc: 1,
    nextJob: 1,
    // 画面の pdf.js の文書 → { id, size, opened: Map(ワーカーの番号 → 開き終える Promise) }
    docs: new WeakMap(),
  };

  const cancelledError = () => pool.namedError('RenderingCancelledException', 'Rendering cancelled');

  function docEntry(doc) {
    let entry = state.docs.get(doc);
    if (entry === undefined) {
      entry = { id: state.nextDoc, size: null, opened: new Map() };
      state.nextDoc += 1;
      entry.size = Promise.resolve(doc.getDownloadInfo?.()).then((info) => info?.length ?? 0, () => 0);
      state.docs.set(doc, entry);
    }
    return entry;
  }

  // 頼むワーカーの番号。頼みたいワーカーが止まっていれば、ほかの使えるワーカーに頼む。使えるワーカーが無ければ null。
  async function pick(entry, cpu) {
    const size = await entry.size;
    const all = pool.live();
    const wanted = all.filter((index) => (cpu || size > SHARED_BYTES ? index === 0 : index > 0));
    const candidates = wanted.length > 0 ? wanted : all;
    if (candidates.length === 0)
      return null;
    return candidates.reduce((best, index) => (pool.loadOf(index) < pool.loadOf(best) ? index : best), candidates[0]);
  }

  // index 番のワーカーで文書を開く。開けなければ reject する（呼ぶ側は画面の処理で描く）。
  function openIn(entry, doc, index) {
    let ready = entry.opened.get(index);
    if (ready !== undefined)
      return ready;
    ready = doc.getData().then((data) => pool.request(index, { type: 'open', id: entry.id, data, options: { ...options } }, [data.buffer]));
    // 待つ側が無くても、失敗を未処理の reject にしない。
    ready.catch(() => {});
    entry.opened.set(index, ready);
    return ready;
  }

  // 画面の文書の注釈の保存領域（読み込んだ書き込みの noView の印。annotation-import.js）。ワーカーの文書に同じ印を付けるために送る。
  function storageOf(doc) {
    const serializable = doc.annotationStorage?.serializable;
    if (!(serializable?.map instanceof Map) || serializable.map.size === 0)
      return null;
    return { hash: serializable.hash, entries: [...serializable.map.entries()] };
  }

  function requestOf(job, entry, page, { doc, canvasContext, viewport, annotationMode, cpu }) {
    return {
      type: 'render', job, id: entry.id, page: page.pageNumber,
      viewBox: [...viewport.viewBox], userUnit: viewport.userUnit ?? 1, scale: viewport.scale, rotation: viewport.rotation,
      width: canvasContext.canvas.width, height: canvasContext.canvas.height, annotationMode, storage: storageOf(doc), cpu: cpu === true,
    };
  }

  // ワーカーで描いた絵を返す。ワーカーで描けない時は null（呼ぶ側は画面の処理で描く）。
  async function drawInWorker(page, params, run) {
    const entry = docEntry(params.doc);
    const index = await pick(entry, params.cpu === true);
    if (index === null)
      return null;
    try {
      await openIn(entry, params.doc, index);
    } catch {
      return null;
    }
    if (run.cancelled)
      throw cancelledError();
    run.index = index;
    run.job = state.nextJob;
    state.nextJob += 1;
    try {
      return await pool.request(index, requestOf(run.job, entry, page, params));
    } catch (error) {
      if (run.cancelled || error?.name === 'RenderingCancelledException')
        throw cancelledError();
      return null;
    }
  }

  function render(page, params) {
    const { doc, canvasContext, viewport, annotationMode } = params;
    const direct = () => page.render({ canvasContext, viewport, annotationMode });
    if (doc === null || doc === undefined || !pool.usable())
      return direct();

    const run = { cancelled: false, inner: null, index: null, job: null };
    const promise = drawInWorker(page, params, run).then((bitmap) => {
      if (run.cancelled) {
        bitmap?.close();
        throw cancelledError();
      }
      if (bitmap === null) {
        run.inner = direct();
        return run.inner.promise;
      }
      canvasContext.drawImage(bitmap, 0, 0);
      bitmap.close();
      return undefined;
    });

    return {
      promise,
      cancel() {
        if (run.cancelled)
          return;
        run.cancelled = true;
        run.inner?.cancel();
        if (run.job !== null)
          pool.cancel(run.index, run.job, cancelledError());
      },
    };
  }

  // 文書を開いた時点で、ワーカーでも開き始める（viewer.js の showOpened）。最初の描画が、ワーカーで文書を開く時間を待たないため。
  function prepare(doc) {
    if (doc === null || doc === undefined || !pool.usable())
      return;
    const entry = docEntry(doc);
    entry.size.then((size) => {
      for (const index of pool.live()) {
        if (index === 0 || size <= SHARED_BYTES)
          openIn(entry, doc, index);
      }
    });
  }

  // 画面の文書を手放す時に、ワーカーの文書も閉じる。
  function forget(doc) {
    const entry = doc === null || doc === undefined ? undefined : state.docs.get(doc);
    if (entry === undefined)
      return;
    state.docs.delete(doc);
    for (const [index, ready] of entry.opened)
      ready.then(() => pool.send(index, { type: 'close', id: entry.id }), () => {});
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.pdfRenderClient = { render, prepare, forget, options };
})(typeof window !== 'undefined' ? window : globalThis);
