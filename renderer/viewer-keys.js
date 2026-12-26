(function (root) {
  'use strict';

  // キーボードの操作（タブ・検索と印刷・ページ編集・注釈・倍率・ページ送り。spec-1-2 確定事項15・19、spec-1-4 確定事項25・38、
  // spec-1-5 確定事項54・55、spec-4-1 確定事項7、spec-4-2 確定事項5・8、spec-4-4 確定事項4、spec-4b-1b 確定事項6・7）。
  //
  // 300 行に近づいた viewer-controls.js から移した（spec-4b-3a。中身は変えていない）。結線は viewer-controls.js の init が持つ。

  function viewer() {
    return root.SigK.viewer;
  }

  function isTextField(node) {
    const name = node?.tagName;
    return name === 'INPUT' || name === 'TEXTAREA';
  }

  // 文字を打つ欄（検索の欄・ページ番号の欄・ツールの画面の欄など）。ラジオ・チェック・スライダーは文字を打たず、
  // 欄の素の取り消しも無いので含めない。input の type は小文字に揃った値（無ければ 'text'）が返る。
  const TYPING_TYPES = new Set(['text', 'search', 'password', 'number', 'email', 'url', 'tel']);

  function isTypingField(node) {
    if (node?.tagName === 'TEXTAREA' || node?.isContentEditable === true)
      return true;
    return node?.tagName === 'INPUT' && TYPING_TYPES.has(node.type);
  }

  // 右パネルの文字を打たない欄（線の太さ・不透明度のスライダー、文字の大きさの一覧）。欄に素の取り消しは無いので、元に戻す・
  // やり直し・削除のキーは文書へ通す（spec-4b-7b 点検の直し。マウスで動かしたあとフォーカスが残り、Ctrl+Z・Delete が効かなかった）。
  // 矢印・PageUp・Home などは欄の値を動かすキーなので、今までどおり欄のもの。
  function isPanelChoice(node) {
    return node?.matches?.('.props-field') === true && !isTypingField(node);
  }

  function passesPanelChoice(event) {
    return isPanelChoice(event.target) && (historyStep(event) !== null || event.key === 'Delete' || event.key === 'Backspace');
  }

  // 紙の外の文字を打つ欄（検索の欄・ページ番号の欄）からフォーカスを外す。編集モードで紙を左で押したときに annotate-pointer.js が呼ぶ
  // （spec-4b-7b 点検の直し。紙の上の押下は preventDefault するのでフォーカスが欄に残り、そのあとの Ctrl+Z が、計画外の直し④で欄に
  // 任せた欄の文字の取り消しになっていた）。右パネルの欄と紙の上の入力欄は残す（spec-4b-7a 確定事項E4）。
  function leaveTypingField(doc) {
    const active = doc.activeElement;
    if (!isTypingField(active) || (active.closest?.('#props, .free-text-editor') ?? null) !== null)
      return false;
    active.blur();
    return true;
  }

  const ZOOM_KEYS = {
    '+': () => viewer().zoomIn(),
    '=': () => viewer().zoomIn(),
    '-': () => viewer().zoomOut(),
    0: () => viewer().actualSize(),
  };

  const PAGE_KEYS = {
    Home: () => viewer().firstPage(),
    End: () => viewer().lastPage(),
    PageDown: () => viewer().nextPage(),
    PageUp: () => viewer().prevPage(),
  };

  // タブの操作は文書が開いているかによらず受ける。開けなかったタブも
  // Ctrl+W で閉じられる必要がある（spec-1-2 確定事項15・19）。
  function handleTabKey(event) {
    const tabs = root.SigK.tabs;
    if (tabs === undefined || !event.ctrlKey)
      return false;

    if (event.key === 'Tab') {
      event.preventDefault();
      tabs.cycle(event.shiftKey ? -1 : 1);
      return true;
    }
    if (event.key === 'w' || event.key === 'W') {
      event.preventDefault();
      tabs.closeActive();
      return true;
    }
    return false;
  }

  // 検索と印刷（spec-1-4 確定事項25・38）。入力欄の中でも効かせるため、
  // 下の isTextField による打ち切りより前で捌く。F3 は検索バー自身の
  // 入力欄から押されるので、奪わないと届かない。Esc は escape-order.js が持つ。
  function handleFindPrintKey(event) {
    const findBar = root.SigK.findBar;

    if (event.ctrlKey && !event.altKey && (event.key === 'f' || event.key === 'F')) {
      event.preventDefault();
      findBar?.open();
      return true;
    }
    if (event.ctrlKey && !event.altKey && (event.key === 'p' || event.key === 'P')) {
      event.preventDefault();
      root.SigK.print?.open();
      return true;
    }
    // F3 / Shift+F3 は検索バーが閉じていても効く。開いてから移動する。
    if (event.key === 'F3') {
      event.preventDefault();
      findBar?.step(event.shiftKey ? -1 : 1);
      return true;
    }
    return false;
  }

  // 元に戻す・やり直しのキー。Ctrl+Z は元に戻す、Ctrl+Y と Ctrl+Shift+Z はやり直し（CheckListMaker の画像エディタと同じ）。
  // Shift を見ずに Ctrl+Shift+Z を元に戻すにしていた（計画外の直し⑤）。ほかのキーは null。
  function historyStep(event) {
    if (!event.ctrlKey || event.altKey)
      return null;
    const key = String(event.key ?? '').toLowerCase();
    if (key === 'y')
      return 'redo';
    if (key === 'z')
      return event.shiftKey ? 'redo' : 'undo';
    return null;
  }

  // ページ編集のキー（spec-1-5 確定事項54・55）。handleKey の下のほうは
  // event.ctrlKey で早期 return するため、塊③-b の handleFindPrintKey と同じく
  // その手前で捌く。
  function handlePageEditKey(event, doc) {
    const edit = root.SigK.pageEdit;
    const grid = root.SigK.pageGrid;
    if (edit === undefined)
      return false;

    // 元に戻す・やり直しはどのモードでも効かせる（確定事項55）。編集したまま
    // 閲覧モードへ戻っていることがある。ただし文字を打つ欄の中では奪わず、欄の素の取り消し・やり直しに任せる
    // （計画外の直し④。検索の欄で Ctrl+Z を押すと、欄の文字ではなく文書の編集が戻っていた）。
    const step = historyStep(event);
    if (step !== null) {
      if (isTypingField(event.target))
        return true;
      event.preventDefault();
      edit[step]();
      return true;
    }

    const inPagesMode = doc.documentElement.getAttribute('data-mode') === 'pages';

    // Ctrl+A はページモードで、かつサイドパネルにフォーカスがあるときだけ
    // 奪う（確定事項18）。奪いすぎると閲覧モードで文字を選べなくなる。
    if (event.ctrlKey && !event.altKey && (event.key === 'a' || event.key === 'A')) {
      if (!inPagesMode || doc.getElementById('side')?.contains(doc.activeElement) !== true)
        return false;
      event.preventDefault();
      grid?.selectAll();
      return true;
    }

    if (isTextField(event.target) && !isPanelChoice(event.target))
      return false;

    // ページの Delete は、handleKey が先に呼ぶ page-list-keys.js が受け、削除確認画面を通して削除する（spec-7-5 確定事項K1・D1）。
    // ページ編集モードの Delete は、フォーカスがどこにあっても page-list-keys.js が受ける（spec-1-5 確定事項55 のまま）。
    return handleAnnotKey(event, doc);
  }

  // 注釈モードの Delete（spec-4-1 確定事項7）。Delete は選んだ注釈を消す。Backspace も Delete と同じく選んだ全部を消す
  // （spec-4b-3a 確定事項H1）。Esc は escape-order.js が持つ。
  // 70 行になった handlePageEditKey から分けた（spec-4b-6a の点検 8。中身は変えていない）。
  function handleAnnotKey(event, doc) {
    const annotate = root.SigK.annotate;
    if (annotate === undefined || doc.documentElement.getAttribute('data-mode') !== 'annot')
      return false;
    // テキストの入力欄を開いている間は、フォーカスが外れていても（倍率の変更・スクロールで欄を作り直したあと。spec-4-2 確定事項9）、
    // 書き込みの削除と移動をしない。直している途中の書き込みが、打った文字ごと消えていた（docs/07 決定113 ②）。
    if (root.SigK.freeTextEditor?.isEditing() === true) {
      const editing = event.key === 'Delete' || event.key === 'Backspace';
      if (editing)
        event.preventDefault();
      return editing;
    }
    // 選択中の書き込みを矢印キーで動かす（docs/07 決定103 ①）。何も選択していない時は、今までどおり表示のスクロールに任せる。
    if (root.SigK.annotateNudge?.handleKey(event) === true)
      return true;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      annotate.remove();
      return true;
    }
    // トリミングの枠があれば、Enter で切る（spec-4b-6a 確定事項14・26）。選んでいるテキストを直すより先に見る。
    // ボタン（右パネルの［取消］など）にフォーカスがあるときは、そのボタンを押す Enter なので奪わない（点検 2）。
    const onButton = (event.target?.closest?.('button') ?? null) !== null;
    if (event.key === 'Enter' && !onButton && root.SigK.annotateTrim?.hasFrame() === true) {
      event.preventDefault();
      return root.SigK.trimTool.apply();
    }
    // 選んでいるテキストは Enter で直せる（spec-4-2 確定事項5）。
    if (event.key === 'Enter' && annotate.editSelected()) {
      event.preventDefault();
      return true;
    }
    return false;
  }

  function handleKey(event, doc) {
    // 窓（確認・パスワード・文書情報・印刷）が開いている間は、どのキーも下の画面に届けない。Esc は窓が自分で取りやめる
    // （spec-4b-7a 確定事項B）。
    if (doc.querySelector('dialog[open]') !== null)
      return;
    // F1 は使い方の窓（spec-4b-7b 確定事項A2）。文書が無くても、文字を打つ欄の中でも開くので、ほかのキーより先に渡す。
    if (root.SigK.helpDialog?.handleKey(event, doc) === true)
      return;
    // Esc の順は escape-order.js（spec-4b-7a 確定事項A）。文書が開いていなくても、欄の Esc と道具を外すのは効かせる（点検の直し）。
    if (event.key === 'Escape') {
      root.SigK.escapeOrder.handle(event, doc);
      return;
    }
    if (handleTabKey(event))
      return;
    // ツールモードの元に戻す・やり直し（した順の記録。spec-2-5 確定事項I6）と Ctrl+A（I9）。文書が無くても効かせ、文書の Ctrl+Z より先に取る。
    if (root.SigK.stripKeys?.handleKey(event, doc) === true)
      return;
    // ツールモードの Ctrl＋＋/－/0 は帯の紙の倍率（docs/07 決定83）。「変換する画像」の帯だけで文書が無くても効かせる。
    if (root.SigK.toolsZoom?.handleKey(event, doc) === true)
      return;
    // 空のタブの Ctrl+V は、クリップボードの画像を貼り付ける（spec-7-8 確定事項NT6・NT7）。空のタブには文書が無いので、文書の有無を見る前に渡す。
    if (root.SigK.newTab?.handleKey(event, doc) === true)
      return;
    // F11 はフルスクリーンモードの切り替え（版 1.5.0 の①）。戻る時は文書が無くても効かせるので、文書の有無を見る前に受ける
    // （入れるかどうかは fullscreen-mode.js が見る）。
    if (event.key === 'F11') {
      event.preventDefault();
      root.SigK.fullscreenMode?.toggle();
      return;
    }
    if (viewer().getState().open !== true)
      return;
    if (handleFindPrintKey(event))
      return;
    // テキストの入力欄と右パネルの欄（「本文」「作成者」・太さと不透明度のスライダーと数値欄）、色のパレットの窓の中のキーは
    // 欄のもの（spec-4-2 確定事項8、spec-4-4 確定事項4、spec-4b-1b 確定事項6・7）。Ctrl+Z は素の取り消し、Delete・
    // PageUp 等も奪わない。Ctrl+Enter は欄自身が確定に使う。
    if (event.target?.closest?.('.free-text-editor, .props-field, .color-pop') && !passesPanelChoice(event))
      return;
    // ページ一覧（左パネルのサムネイル・ツールモードの帯）にフォーカスがあるときの Delete・Ctrl+C/X/V・Backspace（spec-7-5 確定事項K1・K2）。
    // 編集モードの書き込みの削除（handleAnnotKey）より先に受ける。
    if (root.SigK.pageListKeys?.handleKey(event, doc) === true)
      return;
    if (handlePageEditKey(event, doc))
      return;
    // ツールモードではページの表示が隠れているので、隠れた表示の倍率とページ送りのキーを渡さない（Ctrl+Z・Ctrl+Y と、帯の紙の倍率の
    // Ctrl＋＋/－/0 は上で効かせる。spec-2-5 PR-2 の起草者の判断・docs/07 決定83）。
    if (doc.documentElement.getAttribute('data-mode') === 'tools')
      return;

    if (event.ctrlKey && ZOOM_KEYS[event.key] !== undefined) {
      event.preventDefault();
      ZOOM_KEYS[event.key]();
      return;
    }
    // 入力欄で End を押したら文末へ動くのが当たり前である。奪わない。
    if (isTextField(event.target) || event.ctrlKey || event.altKey)
      return;
    if (PAGE_KEYS[event.key] !== undefined) {
      event.preventDefault();
      PAGE_KEYS[event.key]();
    }
  }

  const SigK = (root.SigK = root.SigK || {});
  SigK.viewerKeys = { handleKey, leaveTypingField, historyStep, isTypingField };
})(typeof window !== 'undefined' ? window : globalThis);
