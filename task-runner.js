'use strict';

// 重い処理をワーカー（utilityProcess）へ出し、進捗を中継し、中止できるようにする層
// （spec-1-6 確定事項1〜10）。メインプロセス側に置く。
//
// Electron を require しないのは security-policy.js・file-io.js と同じ作法である。
// utilityProcess は引数で受け取るので、node --test から偽物を渡して試せる。
//
// タスク1本につきプロセスを1つ立て、終わったら落とす（確定事項1）。使い回さないのは、
// 1,000ページで rss 82MB を抱えたプロセスが居座るのを避けるためである。
//
// 中止は child.kill() で行う。実測では即座に効き、元ファイルは無傷のまま
// **書きかけの一時ファイルだけが残る**。子は死んでいて後始末できないので、
// ここで消す（確定事項8・16）。

const fs = require('node:fs');
const { signatureOf, signaturesMatch, tempPathFor, backupPathFor, backupTempPathFor, readSignature } = require('./pdf-write.js');

// 進捗の段。save() に進捗の口が無いため、段の切り替わりでしか報告できない
// （確定事項5）。段の中では進まない。
const PHASES = ['read', 'load', 'apply', 'save', 'write'];

const PHASE_LABELS = {
  read: '読み込んでいます',
  load: '解析しています',
  apply: 'ページを組み立てています',
  save: '書き出しています',
  write: '保存しています',
};

// 段の中で進むものは、done / total を添えて刻む（spec-2-1 確定事項22）。
// 結合は入力が複数あるので、read と apply をファイル単位で進める。
// 保存や抽出のように段の中で進まないものは、両方とも付けない。
// 単位が「ファイル」でないもの（変換はページ単位。spec-3-2 確定事項21）は unit を添える。
function phaseStep(phase, { done, total, unit } = {}) {
  const index = PHASES.indexOf(phase);
  if (index < 0)
    return null;
  const step = { phase, label: PHASE_LABELS[phase], step: index + 1, total: PHASES.length };
  if (Number.isInteger(done) && Number.isInteger(total) && total > 0)
    Object.assign(step, { done, of: total }, typeof unit === 'string' && unit !== '' ? { unit } : {});
  return step;
}

// 処理の名前。失敗の文に使う（docs/07 決定113 ⑨。前は、画像を開く処理が失敗しても「保存中に」と表示していた）。
const KIND_LABELS = {
  save: '保存', extract: '抽出', merge: '結合', split: '分割', convert: '変換', watermark: '透かしの追加', flatten: 'フラット化',
  'insert-preview': '差し込みの準備', 'image-open': '画像の読み込み', 'copy-pages': 'ページのコピー',
};

function labelOf(spec) {
  return Object.hasOwn(KIND_LABELS, spec?.kind ?? '') ? KIND_LABELS[spec.kind] : '処理';
}

// ファイルを書き出す処理か（出力先を持つか）。読むだけの処理は、閉じるときに聞かずに止める。
function isWritingSpec(spec) {
  return typeof spec?.target === 'string' || (Array.isArray(spec?.targets) && spec.targets.length > 0);
}

function createTaskRunner({ utilityProcess, workerPath, fsLike = fs, onError = () => {} }) {
  const running = new Map();
  // 結果を返し終えていない処理（書きかけの後始末の途中も含む）。
  const unsettled = new Set();

  // copies は、控えの写しも消すか。
  async function removeLeftovers(target, copies) {
    if (typeof target !== 'string')
      return;
    try {
      await fsLike.promises.rm(tempPathFor(target), { force: true });
      if (copies)
        await fsLike.promises.rm(backupTempPathFor(target), { force: true });
    } catch {
      // 消せなくても、タスクの結果は変えない。
    }
  }

  async function exists(filePath) {
    return (await readSignature(filePath, { fsLike })) !== null;
  }

  // 保存のワーカーが、本体を置き換えたあとで止まったか。止まっていたら、写してあった控えを .bak にして、保存できた結果を返す
  // （docs/07 決定114 ⑦。前は控えの写しも消していたので、元の内容がどこにも残らなかった）。置き換える前なら null。
  // 知らせ（replaced）が届く前に止まることもあるので、保存先が始めたときと変わったかも見る。控えの写しの有無では決めない（決定115 ①）。前に強制終了した
  // ときの写しが残っていると、置き換えていないのに保存できたことになり、画面の変更が失われる。
  async function finishReplaced({ spec, writing, replaced, before }) {
    if (spec?.kind !== 'save' || !writing || await exists(tempPathFor(spec.target)))
      return null;
    const now = await readSignature(spec.target, { fsLike });
    if (!replaced && (now === null || (before !== null && signaturesMatch(before, now))))
      return null;
    // 控えを作る保存のときだけ、残っている写しを今回のものとみなす。
    const copied = spec.makeBackup === true && spec.dropBackup !== true && before !== null && await exists(backupTempPathFor(spec.target));
    let backup = null;
    if (copied) {
      try {
        await fsLike.promises.rename(backupTempPathFor(spec.target), backupPathFor(spec.target));
        backup = backupPathFor(spec.target);
      } catch {
        // 替えられなければ、保存できたことと一緒に知らせる（backupMissed）。
      }
    }
    const signature = now;
    return {
      ok: true, path: spec.target, backup, bytes: signature?.size ?? null, pages: spec.pages?.length ?? null, signature, pruned: { outlines: 0, names: 0 },
      backupLeft: spec.dropBackup === true && await exists(backupPathFor(spec.target)), backupMissed: copied && backup === null,
    };
  }

  // 出力が複数あるタスク（分割。spec-2-2 確定事項25）は spec.targets に並ぶ。
  // 消すのは**書きかけの一時ファイルだけ**で、書き終えた出力は残す。
  // 控えの写しは、書いている途中で止まったときだけ消す。書く前なら、前に強制終了したときの残りで、元の内容の唯一の写しのことがある。
  async function removeAllLeftovers(spec, copies) {
    const targets = Array.isArray(spec?.targets) ? spec.targets : [];
    for (const target of [spec?.target, ...targets])
      await removeLeftovers(target, copies);
  }

  function signatureNow(target) {
    try {
      return typeof target === 'string' ? signatureOf(fsLike.statSync(target)) : null;
    } catch {
      return null;
    }
  }

  function isRunning(taskId) {
    return running.has(taskId);
  }

  // 実行して、終わるまで待つ。進捗は onProgress へ流す。
  // 戻り値は docs/02 第5章の形に揃える。
  //   成功       { ok: true, ... }
  //   中止       { canceled: true }
  //   外部で変更 { changed: true, current }
  //   失敗       { error: '人が読める文言' }
  //   時間切れ   { canceled: true, timedOut: true }（timeoutMs を渡したときだけ）
  function run(taskId, spec, options) {
    const job = runOnce(taskId, spec, options);
    unsettled.add(job);
    job.then(() => unsettled.delete(job));
    return job;
  }

  function runOnce(taskId, spec, { onProgress = () => {}, timeoutMs = null } = {}) {
    if (running.has(taskId))
      return Promise.resolve({ error: 'この文書はすでに保存中です。' });

    return new Promise((resolve) => {
      const before = signatureNow(spec?.target);
      let child = null;
      try {
        child = utilityProcess.fork(workerPath);
      } catch (error) {
        onError({ message: 'ワーカーを起動できませんでした', stack: error?.stack, context: { workerPath } });
        resolve({ error: `${labelOf(spec)}を開始できませんでした。` });
        return;
      }

      const entry = { child, spec, before, canceled: false, settled: false, writing: false, replaced: false, timedOut: false, timer: null };
      running.set(taskId, entry);

      // 時間の上限（spec-4b-1a 確定事項21。注釈の辞書の読み戻しは 10 秒で打ち切る）。中止と同じ手で落とす。
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          entry.timedOut = true;
          cancel(taskId);
        }, timeoutMs);
      }

      // ワーカーが握った例外の中身（worker/task-failure.js の detail）は記録に書き、画面へ返す結果からは外す（spec-6-1 タスク B）。
      function withoutDetail(result) {
        if (result?.detail === undefined)
          return result;
        const { detail, ...rest } = result;
        onError({
          level: detail.unexpected === true ? 'error' : 'warn',
          proc: 'worker',
          message: `ワーカーの処理が失敗しました: ${rest.error ?? rest.reason}`,
          stack: detail.stack,
          context: { taskId, kind: spec?.kind, source: spec?.source, name: detail.name, error: detail.message },
        });
        return rest;
      }

      // reported は、ワーカーが自分で返した結果か。その場合は後始末もワーカーが済ませている。
      async function settle(result, { reported = false } = {}) {
        if (entry.settled)
          return;
        entry.settled = true;
        if (entry.timer !== null)
          clearTimeout(entry.timer);
        running.delete(taskId);
        try { child.kill(); } catch { /* すでに死んでいることがある */ }
        // 成功以外は書きかけが残り得る。中止でも失敗でも消す。
        // ただし、本体の置き換えまで済んでいれば、保存できたことにする。
        const finished = result.ok === true || reported ? null : await finishReplaced(entry);
        if (result.ok !== true)
          await removeAllLeftovers(spec, entry.writing && !reported);
        resolve(finished ?? result);
      }

      child.on('spawn', () => {
        try { child.postMessage({ type: 'run', taskId, spec }); }
        catch (error) { settle({ error: `${labelOf(spec)}を開始できませんでした。` }); }
      });

      child.on('message', (message) => {
        if (message?.type === 'replaced') {
          entry.replaced = true;
          return;
        }
        if (message?.type === 'progress') {
          entry.writing ||= message.phase === 'write';
          const step = phaseStep(message.phase, { done: message.done, total: message.total, unit: message.unit });
          if (step !== null)
            onProgress({ taskId, ...step });
          return;
        }
        if (message?.type === 'done')
          settle(withoutDetail(message.result ?? { error: `${labelOf(spec)}の結果を受け取れませんでした。` }), { reported: true });
      });

      // 子が落ちたとき。settle の中で kill() を呼ぶので、正常に終わった直後にも
      // ここへ来る。settled を先に見ないと、済んだタスクのぶんまでログに残る。
      child.on('exit', (exitCode) => {
        if (entry.settled)
          return;
        if (entry.canceled) {
          settle(entry.timedOut ? { canceled: true, timedOut: true } : { canceled: true });
          return;
        }
        onError({ proc: 'worker', message: 'ワーカーが異常終了しました', context: { taskId, kind: spec?.kind, source: spec?.source, exitCode } });
        settle({ error: isWritingSpec(spec)
          ? `${labelOf(spec)}中に問題が起きたため中止しましたが、元のファイルは変更していません。`
          : `${labelOf(spec)}中に問題が起きたため中止しました。` });
      });
    });
  }

  function cancel(taskId) {
    const entry = running.get(taskId);
    if (entry === undefined)
      return { ok: false };
    entry.canceled = true;
    try { entry.child.kill(); } catch { /* すでに死んでいる */ }
    return { ok: true };
  }

  function cancelAll() {
    for (const taskId of [...running.keys()])
      cancel(taskId);
  }

  function isWriting() {
    return [...running.values()].some((entry) => isWritingSpec(entry.spec));
  }

  function hasWork() {
    return unsettled.size > 0;
  }

  // すべて止め、書きかけの一時ファイルを消し終えるまで待つ。止まらないワーカーを待ち続けないよう、timeoutMs で打ち切る。
  async function stopAll({ timeoutMs = 3000 } = {}) {
    cancelAll();
    let timer = null;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.allSettled([...unsettled]), late]);
    clearTimeout(timer);
  }

  return { run, cancel, cancelAll, stopAll, isRunning, isWriting, hasWork, PHASES };
}

module.exports = { KIND_LABELS, PHASES, PHASE_LABELS, phaseStep, createTaskRunner };
