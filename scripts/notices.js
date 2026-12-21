'use strict';

// THIRD-PARTY-NOTICES.md を node_modules の実物から組み立てる。
// 手で転記すると版が上がったときに現物とずれる。依存を足したら BUNDLED か
// DEV_ONLY に1行足して `npm run notices` を回す。

const fs = require('node:fs');
const path = require('node:path');
const fontkitBundle = require('./notices-fontkit.js');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT = path.join(ROOT, 'THIRD-PARTY-NOTICES.md');

// 配布物に入るもの。全文を収録する。
const BUNDLED = [
  {
    pkg: 'electron',
    license: 'node_modules/electron/LICENSE',
    note: 'アプリケーションの実行基盤。Electron が内包する Chromium と Node.js の告知は、'
      + '配布物に同梱される `LICENSES.chromium.html` に収録されている。',
  },
  {
    pkg: 'pdfjs-dist',
    license: 'node_modules/pdfjs-dist/LICENSE',
    note: 'PDF の描画に用いる。`vendor/pdf.mjs`・`vendor/pdf.worker.mjs`・`vendor/cmaps/`・'
      + '`vendor/standard_fonts/`・`vendor/wasm/`・`vendor/iccs/` として同梱する。'
      + 'このうち `vendor/wasm/`・`vendor/iccs/`・`vendor/cmaps/`・`vendor/standard_fonts/` は出自の異なるものを含むため、次節に個別に掲げる。'
      + '`vendor/pdf.mjs` は、配布元のファイルを変更している（模様で塗る処理を、塗る範囲だけを描くようにした。変更の内容は `scripts/pdfjs-paint-region-patch.js`、変更した旨はファイルの先頭に書いてある）。',
  },
  {
    pkg: 'pdf-lib',
    license: 'node_modules/pdf-lib/LICENSE.md',
    note: 'PDF の生成と編集に用いる。`vendor/pdf-lib.min.js` として同梱する。',
  },
  {
    pkg: '@pdf-lib/fontkit',
    license: null,
    note: 'フォントの埋め込みに用いる。`vendor/fontkit.umd.min.js` として同梱する。'
      + 'パッケージにライセンスファイルが含まれていないため、`package.json` の `license` 欄'
      + '（MIT）に基づき、下に MIT ライセンスの本文を掲げる。作者は Andrew Dillon（`package.json` の author）で、'
      + '元の fontkit の作者は Devon Govett（同 contributors）。作ったときに取り込まれた部品は「fontkit に取り込まれている部品」の節に掲げる。',
    fallbackLicense: 'MIT',
    fallbackCopyright: 'Copyright (c) 2020 Andrew Dillon',
  },
  {
    pkg: 'pako',
    license: 'node_modules/pako/LICENSE',
    note: '`vendor/pdf-lib.min.js` と `vendor/fontkit.umd.min.js` に取り込まれている。',
  },
  {
    pkg: '@pdf-lib/standard-fonts',
    license: 'node_modules/@pdf-lib/standard-fonts/LICENSE.md',
    note: '`vendor/pdf-lib.min.js` に取り込まれている。中の標準の 14 書体の寸法の資料は Adobe の書体の寸法の資料（AFM）から作られていて、'
      + '資料の中に Adobe の著作権表示（例「Copyright (c) 1985, 1987, 1989, 1990, 1997 Adobe Systems Incorporated.  All Rights Reserved.」）が'
      + 'そのまま残っている（PR-6b の点検で確かめた）。',
  },
  {
    pkg: '@pdf-lib/upng',
    license: 'node_modules/@pdf-lib/upng/LICENSE',
    note: '`vendor/pdf-lib.min.js` に取り込まれている。',
  },
  // tslib は、ここには載せない。pdf-lib.min.js に入っているのは node_modules の tslib（今の版は 0BSD）ではなく、pdf-lib を作ったときの
  // TypeScript の補助のコード（tslib の古い版。Apache-2.0 だった頃の見出しが付いている）。次節の構成部品に掲げる（PR-6b の G1 で見つけた）。
  {
    pkg: 'utif',
    license: 'node_modules/utif/LICENSE',
    note: 'TIFF の伸長（CCITT G3／G4・LZW・PackBits・JPEG・Deflate）に用いる。`vendor/utif.js` として同梱する。'
      + 'utif が依存する pako は同梱せず、ワーカーが Node の zlib を差し替えて渡す（spec-3-2 確定事項13）。'
      + '内蔵の JPEG デコーダーは出自が異なるため、次節に個別に掲げる。',
  },
  {
    pkg: 'omggif',
    license: 'node_modules/omggif/README',
    note: 'GIF の伸長に用いる。`vendor/omggif.js` として同梱する。パッケージは LICENSE という名のファイルを'
      + '持たず、`README` に著作権表示と許諾条項（MIT）が書かれているので、それを掲げる。',
  },
];

// パッケージの中に同居している、出自の違うコードである。package.json を持たないため
// 版を引けない。名称・ライセンス・用途で示し、全文は付属のライセンスファイルから読む。
// vendor/wasm/ と vendor/iccs/ を同梱すると決めたのは spec-1-1 確定事項3・4 である。
const BUNDLED_COMPONENTS = [
  {
    name: 'JBIG2 デコーダ',
    license: 'BSD-3-Clause（PDFium）/ Apache-2.0（pdf.js の組み込み部分）',
    note: 'JBIG2 で圧縮された白黒画像の展開に用いる。`vendor/wasm/jbig2.wasm` として同梱する。',
    files: ['node_modules/pdfjs-dist/wasm/LICENSE_JBIG2', 'node_modules/pdfjs-dist/wasm/LICENSE_PDFJS_JBIG2'],
  },
  {
    name: 'JPEG2000 デコーダ（OpenJPEG）',
    license: 'BSD-2-Clause',
    note: 'JPEG2000 で圧縮された画像の展開に用いる。`vendor/wasm/openjpeg.wasm` として同梱する。',
    files: ['node_modules/pdfjs-dist/wasm/LICENSE_OPENJPEG', 'node_modules/pdfjs-dist/wasm/LICENSE_PDFJS_OPENJPEG'],
  },
  {
    name: '色管理（qcms）',
    license: 'MIT',
    note: 'ICC プロファイルに基づく色変換に用いる。`vendor/wasm/qcms_bg.wasm` として同梱する。',
    files: ['node_modules/pdfjs-dist/wasm/LICENSE_QCMS', 'node_modules/pdfjs-dist/wasm/LICENSE_PDFJS_QCMS'],
  },
  {
    name: 'CGATS001Compat-v2-micro（ICC プロファイル）',
    license: 'CC0-1.0',
    note: 'CMYK の色を画面の色へ移すときの既定のプロファイルである。`vendor/iccs/` として同梱する。',
    files: ['node_modules/pdfjs-dist/iccs/LICENSE'],
  },
  {
    name: 'CMap（文字の対応表）',
    license: 'BSD-3-Clause',
    note: '日本語などの PDF の文字コードを文字に移すときに用いる。`vendor/cmaps/` として同梱する（PR-6b の点検で載せ漏れに気づいた）。',
    files: ['node_modules/pdfjs-dist/cmaps/LICENSE'],
  },
  {
    name: 'Foxit の標準の書体（PDFium）',
    license: 'BSD-3-Clause',
    note: 'PDF に埋め込まれていない標準の書体（Times・Courier・Symbol・Dingbats など）の文字を描くときに用いる。'
      + '`vendor/standard_fonts/Foxit*.pfb` として同梱する（PR-6b の点検で載せ漏れに気づいた）。',
    files: ['node_modules/pdfjs-dist/standard_fonts/LICENSE_FOXIT'],
  },
  {
    name: 'Liberation Sans 1.07.4（pdf.js の標準の書体）',
    license: 'GPL-2.0（書体の例外つき）',
    note: 'PDF に埋め込まれていない Helvetica などの英字を描くときに用いる。`vendor/standard_fonts/LiberationSans-*.ttf`（4 本）として、'
      + '手を入れずに同梱する。書体の例外により、この書体で描いた・埋め込んだ文書は GPL にならない。SigK PDF が書き出す PDF には'
      + 'この書体を埋め込まない（画面の表示・印刷・PDF→画像・モザイクの画像で描くのに使うだけ）。同梱はユーザーが確認した（docs/07 決定82）。'
      + '書体のファイルそのものと、下の許諾文（Red Hat の許諾文と GNU GPL v2 の全文）を同梱する。',
    files: ['node_modules/pdfjs-dist/standard_fonts/LICENSE_LIBERATION'],
  },
  {
    name: 'JPEG デコーダー（utif 内蔵・pdf.js 由来）',
    license: 'Apache-2.0',
    note: '`vendor/utif.js` の冒頭に取り込まれている JPEG デコーダーは pdf.js のものを圧縮した'
      + 'コードで、JPEG 圧縮の TIFF を伸長するときに用いる。utif のファイルに出自の表記が無いため、'
      + 'ここに pdf.js のライセンス全文を掲げる（spec-3-2 事前調査 A・G）。',
    files: ['node_modules/pdfjs-dist/LICENSE'],
  },
  {
    name: 'TypeScript の補助のコード（tslib。pdf-lib に取り込まれている）',
    license: 'Apache-2.0',
    note: '`vendor/pdf-lib.min.js`（pdf-lib の `dist/pdf-lib.min.js`）の先頭に、Microsoft の著作権表示と Apache-2.0 の見出しが付いた'
      + ' TypeScript の補助のコード（`__extends`・`__awaiter` など。tslib の古い版で、Apache-2.0 だった頃のもの）が取り込まれている。今の `tslib`（0BSD）とはライセンスが違うので、'
      + '同梱しているファイルの見出しをそのまま掲げ、続けて Apache-2.0 の全文を掲げる。',
    notices: ['node_modules/pdf-lib/dist/pdf-lib.min.js'],
    files: ['node_modules/pdfjs-dist/LICENSE'],
  },
];

// ファイルの先頭（4KB まで）の「/*! … */」の見出し（縮めても残すと決められた著作権表示）を取り出す。見出しが無ければ止める（黙って落とさない）。
const NOTICE_HEAD_BYTES = 4096;
function leadingNotice(file) {
  const found = /\/\*![\s\S]*?\*\//.exec(fs.readFileSync(path.join(ROOT, file), 'utf8').slice(0, NOTICE_HEAD_BYTES));
  if (found === null)
    throw new Error(`${file} の先頭に /*! … */ の見出しがありません`);
  return found[0];
}

// パッケージではなく資産として同梱するもの。ライセンス全文はリポジトリに置いた実物から読む。
// Noto Sans JP を同梱すると決めたのは spec-4-2 確定事項31・32（docs/07 決定35）、Bold を足したのは spec-4b-4a（docs/07 決定57 ①）である。
const BUNDLED_ASSETS = [
  {
    name: 'Noto Sans JP（Regular・Bold・静的 TTF）',
    license: 'SIL Open Font License 1.1',
    note: 'テキスト注釈の日本語を PDF へ埋め込むフォントである。`assets/fonts/NotoSansJP-Regular.ttf` と、太字のテキストに使う'
      + '`assets/fonts/NotoSansJP-Bold.ttf`（spec-4b-4a）として同梱し、保存のたびに使った文字だけのサブセットを埋め込む'
      + '（spec-4-2 確定事項22〜24）。画面の入力欄も同じフォントで描く。'
      + 'フォント単体では再配布・販売せず、予約名を派生の名前に使わない（OFL 第1条・第3条。`docs/06`）。',
    files: ['assets/fonts/OFL.txt'],
  },
];

// ほかのソフトウェアから写した値（コードではなく値と式）。許諾条項は MIT の雛形に著作権表示を入れて掲げる。
// 書き込みの色のパレットを CheckListMaker の画像エディタと同じ値にすると決めたのは spec-4b-1b 確定事項10〜12（docs/07 決定47 ②）である。
const ADOPTED_VALUES = [
  {
    name: 'CheckListMaker（色のパレットの値）',
    license: 'MIT',
    note: '書き込みの色のパレット（テーマの色 10・標準の色 10 と、濃淡 5 段を作る割合と式）は、CheckListMaker の画像エディタ'
      + '（`index.html`、コミット `eef4a35`）と同じ値である。`renderer/annotation-palette.js` に写した。コードとコメントは写していない。',
    copyright: 'Copyright (c) 2026 CheckListMaker contributors',
  },
];

// 開発時だけ使い、配布物には入らないもの。名称と種別のみ挙げる。
const DEV_ONLY = ['electron-builder', 'jsdom'];

const MIT_TEMPLATE = (copyright) => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

// 1つの節に複数のライセンス全文を並べるときの区切り。
const SEPARATOR = '\n\n----------------------------------------\n\n';

function readManifest(pkg) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8'));
}

function licenseText(entry) {
  if (entry.license === null)
    return MIT_TEMPLATE(entry.fallbackCopyright);
  return fs.readFileSync(path.join(ROOT, entry.license), 'utf8').trimEnd();
}

// GPL 系が紛れ込んでいないかを機械的に確かめる。同梱前に判断が要るため。
function findCopyleft() {
  const modules = path.join(ROOT, 'node_modules');
  const hits = [];
  const visit = (dir, scope) => {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.'))
        continue;
      if (name.startsWith('@') && scope === null) {
        visit(path.join(dir, name), name);
        continue;
      }
      const pkgName = scope === null ? name : `${scope}/${name}`;
      let license;
      try {
        license = readManifest(pkgName).license;
      } catch {
        continue;
      }
      if (typeof license === 'string' && /(^|[^L])GPL|AGPL/i.test(license))
        hits.push(`${pkgName}: ${license}`);
    }
  };
  visit(modules, null);
  return hits;
}

function build() {
  const copyleft = findCopyleft();

  const sections = BUNDLED.map((entry) => {
    const manifest = readManifest(entry.pkg);
    const license = manifest.license ?? entry.fallbackLicense;
    return [
      `### ${entry.pkg} ${manifest.version}`,
      '',
      `- ライセンス: ${typeof license === 'string' ? license : JSON.stringify(license)}`,
      manifest.homepage ? `- 配布元: ${manifest.homepage}` : null,
      '',
      entry.note,
      '',
      '```',
      licenseText(entry),
      '```',
    ].filter((line) => line !== null).join('\n');
  });

  const componentSections = BUNDLED_COMPONENTS.map((entry) => [
    `### ${entry.name}`,
    '',
    `- ライセンス: ${entry.license}`,
    '',
    entry.note,
    '',
    '```',
    [
      ...(entry.notices ?? []).map(leadingNotice),
      ...entry.files.map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8').trimEnd()),
    ].join(SEPARATOR),
    '```',
  ].join('\n'));

  // fontkit の縮めたファイルに取り込まれている部品（材料は notices-fontkit.js。PR-6b の点検）。
  const fontkitSection = [
    '| 部品 | 版 | 著作権の行（MIT の部品） |',
    '|---|---|---|',
    ...fontkitBundle.MIT_PACKAGES.map((entry) => `| ${entry.name} | ${entry.version} | ${entry.copyright} |`),
    '',
    '上の MIT の部品の許諾文（共通）:',
    '',
    '```',
    fontkitBundle.MIT_TEXT,
    '```',
    ...fontkitBundle.OTHER_PARTS.flatMap((entry) => ['', `### ${entry.name}`, '', `- ライセンス: ${entry.license}`, '', '```', entry.text, '```']),
  ].join('\n');

  const assetSections = BUNDLED_ASSETS.map((entry) => [
    `### ${entry.name}`,
    '',
    `- ライセンス: ${entry.license}`,
    '',
    entry.note,
    '',
    '```',
    entry.files.map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8').trimEnd()).join(SEPARATOR),
    '```',
  ].join('\n'));

  const adoptedSections = ADOPTED_VALUES.map((entry) => [
    `### ${entry.name}`,
    '',
    `- ライセンス: ${entry.license}`,
    '',
    entry.note,
    '',
    '```',
    MIT_TEMPLATE(entry.copyright),
    '```',
  ].join('\n'));

  const devList = DEV_ONLY.map((pkg) => {
    const manifest = readManifest(pkg);
    return `| ${pkg} | ${manifest.version} | ${manifest.license} |`;
  });

  const body = `# 第三者ソフトウェアの告知

SigK PDF は以下の第三者ソフトウェアを利用している。それぞれのライセンス条項に従い、
著作権表示と許諾条項の全文をここに掲げる。

このファイルは \`scripts/notices.js\` が \`node_modules\` の実物から組み立てている。
依存を足したときは同スクリプトの一覧に加えて \`npm run notices\` を実行すること。

## 同梱するもの

配布物（インストーラー）に含まれるソフトウェアである。

${sections.join('\n\n')}

## 同梱するもの（パッケージの一部として入るもの）

上のパッケージの中に同居しており、著作権者と条項が異なるものである。

${componentSections.join('\n\n')}

## 同梱するもの（fontkit に取り込まれている部品）

\`vendor/fontkit.umd.min.js\`（@pdf-lib/fontkit 1.1.1 の配布用のファイル）には、作ったときに次の部品が取り込まれている。縮めたファイルでは
著作権の表示が消えているので、作ったときの設定と部品の控え（https://github.com/Hopding/fontkit の rollup.config.js と yarn.lock）と、
各部品の公開の置き場所（https://unpkg.com/）の package.json・LICENSE から書き写した（2026-10-21）。控えから辿れる部品を全部載せているので、
縮めたファイルに入っていないものを含むことがある。

${fontkitSection}

## 同梱するもの（フォント）

パッケージではなく資産として配布物に入るものである。

${assetSections.join('\n\n')}

## 取り込んだ値

コードではなく、ほかのソフトウェアと同じ値や式を使っているものである。

${adoptedSections.join('\n\n')}

## 開発時にのみ用いるもの

配布物には含まれないため、全文は掲げず名称と種別のみを挙げる。

| 名称 | 版 | ライセンス |
|---|---|---|
${devList.join('\n')}

## コピーレフト系ライセンスの確認

${copyleft.length === 0
    ? '`node_modules` を走査し、`package.json` の `license` が GPL・AGPL のパッケージは含まれていないことを確認している。'
    : `**確認が必要である。**次のパッケージが該当した。\n\n${copyleft.map((line) => `- ${line}`).join('\n')}`}

パッケージの中に入っている資料は、パッケージの \`license\` とは別に許諾を持つことがある。pdfjs-dist の中の
Liberation Sans は GNU GPL v2（書体の例外つき）で、ユーザーの確認を得て同梱している（上の構成部品の節。\`docs/07\` 決定82）。

## SigK PDF 自体のライセンス

MIT License。全文は \`LICENSE\`（インストールしたフォルダでは \`LICENSE.txt\`）を参照のこと。
`;

  fs.writeFileSync(OUTPUT, body, 'utf8');
  return { path: OUTPUT, bundled: BUNDLED.length, components: BUNDLED_COMPONENTS.length, assets: BUNDLED_ASSETS.length, adopted: ADOPTED_VALUES.length, copyleft };
}

module.exports = { BUNDLED, BUNDLED_COMPONENTS, BUNDLED_ASSETS, ADOPTED_VALUES, DEV_ONLY, findCopyleft, build };

if (require.main === module) {
  const result = build();
  console.log(`同梱 ${result.bundled} 件＋構成部品 ${result.components} 件＋資産 ${result.assets} 件＋取り込んだ値 ${result.adopted} 件の告知を書き出しました: ${path.relative(ROOT, result.path)}`);
  if (result.copyleft.length > 0) {
    console.error('GPL / AGPL のパッケージが見つかりました。同梱の可否を確認してください。');
    console.error(result.copyleft.join('\n'));
    process.exitCode = 1;
  }
}
