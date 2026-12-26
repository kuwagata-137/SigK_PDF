(function (root) {
  'use strict';

  // ツールを実行する前の、保存していない帯の確かめ（spec-2-5 確定事項F1〜F4。決定80 ⑥㉜）。各ツールの run() が、実行中の印を
  // 立てた直後（保存ダイアログより前）に呼ぶ。
  //
  // 対象の帯に保存していない変更が無ければ、そのまま進む。あれば確認の窓を出し、
  //   ［キャンセル］            → 実行しない
  //   ［保存せずに実行］        → そのまま進む（保存してある中身で作る）
  //   ［上書き保存してから実行］ → 対象の帯を帯の順に 1 本ずつ前に出して上書き保存し、全部済んだら元の帯へ戻して進む。
  //                               1 本でも失敗・取りやめなら、その帯を選んだままにして実行しない（どの帯かが見えるように）。
  // 進むときは、帯のファイルがタブで開いたあとでほかのアプリに書き換えられていないかも照らし、書き換えられていたら止める（決定81 ⑫。
  // spec-6-1 確定事項C-9。分割と同じ。ツールは保存してある中身を読み直すので、帯の絵と違う中身に古いページの番号を当てないため）。

  const NOTE_ENCRYPTED = 'パスワード付き PDF は上書き保存できないので、［上書き保存してから実行］は使用できません。';

  const NOTE_BEHIND = '保存後の内容をまだ読み直していないので、［保存せずに実行］は使用できません。';

  const tabs = () => root.SigK.tabs;

  // 映している中身が、保存したファイルより古いか。
  function isBehind(id) {
    return tabs().peek(id)?.file?.writtenSignature !== undefined;
  }

  // 止めたときの文。verb は各ツールの「〜を中止しました」と同じ言い方（結合・分割・透かしの追加・フラット化・画像にするの）。
  function changedText(name, verb) {
    return `「${name}」がほかのアプリで書き換えられていたので、${verb}を中止しました。タブを閉じ、ファイルをもう一度開いてから、再度実行してください。`;
  }

  // 帯のタブで開いたときのファイルの印（大きさと更新時刻）。ワーカーにも渡して、読む前に照らさせる。
  function expectOf(tabId) {
    return root.SigK.save.signatureOf(tabs().peek(tabId)?.file);
  }

  // 書き換えられた帯の名前。どれも書き換えられていなければ null。印を読めない（ファイルが無くなった）ものも書き換えられたとみなす（分割と同じ）。
  async function changedName(tabIds) {
    for (const tab of tabs().list().filter((entry) => tabIds.includes(entry.id))) {
      const expect = expectOf(tab.id);
      if (expect === null || typeof tab.path !== 'string')
        continue;
      const now = await root.pdfAPI?.stat?.(tab.path);
      // 読めなかった理由（無い・権限が無い・ネットワークのドライブが切れた など）は、止める文とは別に記録に残す（点検の直し M-4）。
      if (now?.ok !== true)
        root.SigK.log?.warn('run-guard', '帯のファイルの大きさと更新時刻を読めませんでした', undefined, { path: tab.path, problem: now?.error ?? null });
      if (now?.ok !== true || now.size !== expect.size || now.mtimeMs !== expect.mtimeMs)
        return tab.name;
    }
    return null;
  }

  // ワーカーが読む前に書き換えに気づいた（{ sourceChanged }）結果を、止めたときの文に替えて通知バーに出す。それ以外は null。
  function changedResult(result, name, verb) {
    if (result?.sourceChanged !== true)
      return null;
    const error = changedText(name, verb);
    root.SigK.viewBanner.show(error);
    return { ...result, error };
  }

  // 進む前の書き換えの照らし。verb が無ければ照らさない。書き換えられていたら通知バーに出して { go: false, saved, error }。
  async function goUnlessChanged(tabIds, verb, saved) {
    const name = typeof verb === 'string' ? await changedName(tabIds ?? []) : null;
    if (name === null)
      return { go: true, saved };
    const error = changedText(name, verb);
    root.SigK.viewBanner.show(error);
    return { go: false, saved, error };
  }

  // 対象のタブを帯の順に 1 本ずつ上書き保存する。全部保存できたら元の帯へ戻して true。
  async function saveTabs(ids) {
    const previous = tabs().activeId();
    const order = tabs().list().map((tab) => tab.id).filter((id) => ids.includes(id));
    for (const id of order) {
      // 読み込みの途中はタブを映せない。映せないまま保存すると、別のタブを保存する。
      while (tabs().isOpening())
        await tabs().whenIdle();
      if (tabs().activeId() !== id && tabs().activate(id) !== true)
        return false;
      const result = await root.SigK.save.saveActive();
      // 保存中に編集したら、まだ未保存の変更がある（docs/07 決定112 ③）。
      if (result?.ok !== true || result.edited === true)
        return false;
    }
    if (previous !== null && tabs().list().some((tab) => tab.id === previous))
      tabs().activate(previous);
    return true;
  }

  // tabIds は実行の対象の帯。{ go, saved } を返す（go が false なら実行しない。書き換えで止めたときは error も）。
  // canRunUnsaved(tabId) が false の帯が 1 本でもあれば［保存せずに実行］を押せなくし、runNote でその理由を添える
  // （分割で、ページの並べ替え・削除・差し込みを保存していないとき。spec-2-5 確定事項F3・G7）。verb は書き換えで止めたときの文に使う。
  async function confirmUnsaved(tabIds, { canRunUnsaved = () => true, runNote = null, verb = null } = {}) {
    const dirty = (tabIds ?? []).filter((id) => tabs().isDirty(id));
    // 保存中に編集した帯は、映している中身が保存前のもので、ファイルと違う（viewer.keepEditing）。変更が残っていなければ開き直して
    // そろえ、残っていれば保存してからだけ実行する（docs/07 決定114 ⑤）。
    const behind = (tabIds ?? []).filter(isBehind);
    const stale = behind.filter((id) => !dirty.includes(id));
    if (stale.length > 0 && !(await saveTabs(stale)))
      return { go: false, saved: false };
    const unread = stale.find(isBehind);
    if (unread !== undefined) {
      const error = `「${tabs().list().find((tab) => tab.id === unread)?.name ?? ''}」を読み直せなかったので、実行を中止しました。ほかのアプリで使用していないか確認してください。`;
      root.SigK.viewBanner.show(error);
      return { go: false, saved: false, error };
    }
    if (dirty.length === 0)
      return goUnlessChanged(tabIds, verb, false);
    const named = new Map(tabs().list().map((tab) => [tab.id, tab]));
    const entries = dirty.map((id) => ({ name: named.get(id)?.name ?? '', counts: root.SigK.unsavedChanges.count(tabs().peek(id)) }));
    const encrypted = dirty.some((id) => tabs().peek(id)?.file?.encrypted === true);
    const canRun = dirty.every((id) => canRunUnsaved(id) && !isBehind(id));
    const notes = [encrypted ? NOTE_ENCRYPTED : null, dirty.every((id) => canRunUnsaved(id)) ? null : runNote, dirty.some(isBehind) ? NOTE_BEHIND : null].filter((note) => note !== null);
    const dialog = root.SigK.confirmUnsavedRun;
    const answer = await dialog.ask({ entries, canSave: !encrypted, canRun, note: notes.length === 0 ? null : notes.join('') });
    if (answer === dialog.RUN)
      return goUnlessChanged(tabIds, verb, false);
    if (answer !== dialog.SAVE)
      return { go: false, saved: false };
    // 上書き保存すると開き直すので、印は保存したファイルのものになる（保存はほかのアプリの書き換えを聞いてから書く。spec-6-1 確定事項C-4）。
    const saved = await saveTabs(dirty);
    return saved ? goUnlessChanged(tabIds, verb, true) : { go: false, saved };
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.runGuard = { NOTE_ENCRYPTED, changedResult, changedText, confirmUnsaved, expectOf, saveTabs };
})(typeof window !== 'undefined' ? window : globalThis);
