(function (root) {
  'use strict';

  // ページの絵を描くワーカー（pdf-render-worker.mjs）を 3 つ持ち、依頼の送信と返事の受け渡しを担当する（docs/07 決定107）。
  // 0 番はサムネイル用、1・2 番はページの表示用（どのワーカーに頼むかは pdf-render-client.js が決める）。
  // ワーカーが止まったら、以後そのワーカーには頼まず、返事を待っている依頼を reject する（呼ぶ側は、ほかのワーカーか画面の処理で描き直す）。

  const WORKER_URL = 'renderer/pdf-render-worker.mjs';
  const SIZE = 3;

  const state = {
    available: null,
    // index → { worker, broken, load }。load は返事を待っている依頼の数。
    slots: [],
    // 返事を待っている依頼。`open:${index}:${id}`・`job:${job}` → { resolve, reject, index }
    waiters: new Map(),
  };

  function namedError(name, message) {
    const error = new Error(message);
    error.name = name;
    return error;
  }

  function usable() {
    if (state.available === null)
      state.available = typeof root.Worker === 'function' && typeof root.OffscreenCanvas === 'function' && root.location !== undefined;
    return state.available;
  }

  // 文書を開く依頼（open）は文書の番号、描く依頼（render）は依頼の番号で、返事と結び付ける。
  function keyOf(index, message) {
    return message.job === undefined ? `open:${index}:${message.id}` : `job:${message.job}`;
  }

  function breakSlot(index, reason) {
    const slot = state.slots[index];
    if (slot === undefined || slot.broken)
      return;
    slot.broken = true;
    const error = namedError('RenderWorkerLost', reason);
    for (const [key, waiter] of [...state.waiters]) {
      if (waiter.index !== index)
        continue;
      state.waiters.delete(key);
      waiter.reject(error);
    }
    try {
      slot.worker?.terminate();
    } catch {
      // 止まったワーカーは終了できなくてもよい。
    }
  }

  function onMessage(index, { data: message }) {
    const key = keyOf(index, message);
    const waiter = state.waiters.get(key);
    state.waiters.delete(key);
    // 取り消した後に届いた絵は捨てる。
    if (waiter === undefined) {
      message.bitmap?.close();
      return;
    }
    if (message.type === 'opened' || message.type === 'done')
      waiter.resolve(message.bitmap);
    else
      waiter.reject(namedError(message.name ?? 'Error', message.message));
  }

  function create(index) {
    const slot = { worker: null, broken: false, load: 0 };
    state.slots[index] = slot;
    try {
      slot.worker = new root.Worker(new URL(WORKER_URL, root.location.href), { type: 'module' });
      slot.worker.onmessage = (event) => onMessage(index, event);
      slot.worker.onerror = (event) => {
        event.preventDefault?.();
        breakSlot(index, `ページを描くワーカーが止まりました: ${event.message ?? ''}`);
      };
    } catch {
      slot.broken = true;
    }
    return slot;
  }

  // index 番のワーカー。初めて使う時に作る。作れない・止まった時は null。
  function slotAt(index) {
    if (!usable())
      return null;
    const slot = state.slots[index] ?? create(index);
    return slot.broken ? null : slot;
  }

  // 使えるワーカーの番号（0 番から順に作る）。
  function live() {
    return Array.from({ length: SIZE }, (_, index) => index).filter((index) => slotAt(index) !== null);
  }

  function loadOf(index) {
    return state.slots[index]?.load ?? 0;
  }

  // index 番のワーカーに依頼を送り、返事（文書を開いた・描いた絵）を待つ。
  function request(index, message, transfer = []) {
    const slot = slotAt(index);
    if (slot === null)
      return Promise.reject(namedError('RenderWorkerLost', 'ページを描くワーカーを使えません。'));
    slot.load += 1;
    const reply = new Promise((resolve, reject) => {
      state.waiters.set(keyOf(index, message), { resolve, reject, index });
      slot.worker.postMessage(message, transfer);
    });
    return reply.finally(() => {
      slot.load -= 1;
    });
  }

  // 返事の無い依頼（文書を閉じる）を送る。
  function send(index, message) {
    state.slots[index]?.worker?.postMessage(message);
  }

  // 描いている途中の依頼を取り消す。返事を待っていた時は、ワーカーへ取り消しを送り、待っている側を error で reject する。
  function cancel(index, job, error) {
    const key = `job:${job}`;
    const waiter = state.waiters.get(key);
    if (waiter === undefined)
      return;
    state.waiters.delete(key);
    send(index, { type: 'cancel', job });
    waiter.reject(error);
  }

  // アプリの起動時にワーカーを作っておく（ワーカーの中の pdf.js の読み込みを、最初の描画より前に済ませる）。
  if (usable())
    root.setTimeout(live, 0);

  const SigK = (root.SigK = root.SigK || {});
  SigK.pdfRenderPool = { usable, live, loadOf, request, send, cancel, namedError };
})(typeof window !== 'undefined' ? window : globalThis);
