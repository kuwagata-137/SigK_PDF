'use strict';

// 処理の途中・画面が応答しないときに、ウインドウを閉じてよいかを聞く（spec-1-6 確定事項9。docs/07 決定113 ⑤⑥）。main.js が使う。
//
// 保存していない変更の確認は、画面の中の確認画面（renderer/confirm-discard.js）が先に聞く。ここが聞くのは次の 2 つで、どちらも
// Windows の画面（dialog.showMessageBox）で表示する。
//   - ファイルを書き出している途中（保存・結合・分割・PDF→画像など）。閉じると処理が打ち切られるため
//   - 画面が応答せず、保存していない変更の確認を頼めないとき。頼んだまま待つと、いつまでも閉じられないため
// 最初の選択と、画面の × と Esc は、どちらも閉じない側にする。Electron の dialog は外から渡す（テストでは偽物）。

const STAY = 0;
const LEAVE = 1;

const base = { type: 'warning', title: 'SigK PDF', defaultId: STAY, cancelId: STAY, noLink: true };

const RUNNING_DIALOG = Object.freeze({
  ...base,
  message: 'ファイルを書き出している途中です',
  detail: '終了すると、処理を中止します。元のファイルは変更しません。',
  buttons: Object.freeze(['処理を続ける', '中止して終了']),
});

const FROZEN_DIALOG = Object.freeze({
  ...base,
  message: '画面が応答していません',
  detail: '保存していない変更があります。しばらく待つと、応答が戻ることがあります。\n終了すると、保存していない変更は失われます。',
  buttons: Object.freeze(['応答を待つ', '終了']),
});

function createCloseGuard({ dialog, logError = () => {} }) {
  let asking = false;

  // 閉じてよければ true。聞いている間に重ねて呼ばれたら、画面を増やさずに false。
  async function ask(win, options) {
    if (asking)
      return false;
    asking = true;
    try {
      const { response } = await dialog.showMessageBox(win, { ...options, buttons: [...options.buttons] });
      return response === LEAVE;
    } catch (error) {
      logError({ message: '閉じる前の確認の画面を表示できませんでした', stack: error?.stack });
      return false;
    } finally {
      asking = false;
    }
  }

  return {
    askRunning: (win) => ask(win, RUNNING_DIALOG),
    askFrozen: (win) => ask(win, FROZEN_DIALOG),
  };
}

module.exports = { RUNNING_DIALOG, FROZEN_DIALOG, createCloseGuard };
