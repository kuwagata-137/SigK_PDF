'use strict';

// 内容の流れが使う資源の名前を読む（resource-narrow.js が使う。spec-4b-6b 確定事項22。コードの点検で足した）。
//
// 流れをほどき、出てくる名前（/Xxx）を全部拾う。演算子を見分けないので、文字列の中の / も拾う（残しすぎることはあっても、使う名前を
// 落とすことは無い）。名前の # の書き方（#2D など）はほどいて、pdf-lib の PDFName の decodeText() と同じ形にそろえる。知らない圧縮で
// ほどけない流れは null を返す（呼ぶ側は絞らずに残す）。pdf-lib は require しない（tools で受け取る）。

// 名前の字（PDF の区切りの字と空白以外）。
const NAME = /\/([^\x00\s()<>[\]{}/%]*)/g;

function namesIn(bytes, into) {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  for (const match of text.matchAll(NAME))
    into.add(match[1].replace(/#([0-9A-Fa-f]{2})/g, (_all, hex) => String.fromCharCode(Number.parseInt(hex, 16))));
  return into;
}

// 差分符号をほどく。扱えない形は null。
function undoPredictor(bytes, { predictor, columns, colors, bits }) {
  const rowBytes = Math.ceil(columns * colors * bits / 8);
  const step = Math.max(1, Math.ceil(colors * bits / 8));
  // 1 行が中身より長いのは壊れた値。そのまま場所を取ると、メモリーを使い切る。
  if (!(rowBytes > 0) || rowBytes > bytes.length || (predictor === 2 && bits !== 8) || (predictor !== 2 && predictor < 10))
    return null;
  const head = predictor === 2 ? 0 : 1;
  const rows = Math.ceil(bytes.length / (rowBytes + head));
  const out = new Uint8Array(rows * rowBytes);
  for (let row = 0; row < rows; row += 1) {
    const from = row * (rowBytes + head);
    const to = row * rowBytes;
    // 2 は左との差（PNG の Sub と同じ）。10 以上は、行の先頭に PNG の種類がある。
    const kind = head === 0 ? 1 : bytes[from];
    if (kind > 4)
      return null;
    for (let index = 0; index < rowBytes; index += 1) {
      const left = index >= step ? out[to + index - step] : 0;
      const up = row > 0 ? out[to + index - rowBytes] : 0;
      const corner = row > 0 && index >= step ? out[to + index - rowBytes - step] : 0;
      let guess = 0;
      if (kind === 1)
        guess = left;
      else if (kind === 2)
        guess = up;
      else if (kind === 3)
        guess = (left + up) >> 1;
      else if (kind === 4)
        guess = paeth(left, up, corner);
      out[to + index] = (bytes[from + head + index] ?? 0) + guess;
    }
  }
  return out;
}

function paeth(left, up, corner) {
  const guess = left + up - corner;
  const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)];
  if (a <= b && a <= c)
    return left;
  return b <= c ? up : corner;
}

// ctx（doc.context）の中の持ち主の名前を読む口。tools は { PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, decodePDFRawStream }。
function createContentNames(ctx, tools) {
  const { PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, decodePDFRawStream } = tools;
  const key = (text) => PDFName.of(text);
  const resolve = (value) => (value instanceof PDFRef ? ctx.lookup(value) : value);

  // 差分符号（/DecodeParms の /Predictor）。pdf-lib はこれをほどかず、崩れたバイト列をそのまま返す（docs/07 決定115 ②。前は使っている
  // 名前を読み取れず、図や画像の資源を落としていた）。戻り値は、無ければ null、最後の段だけならその辞書、ほかの段にもあれば false。
  function predictorOf(stream) {
    const parms = resolve(stream.dict.get(key('DecodeParms')));
    const list = parms instanceof PDFArray ? parms.asArray().map(resolve) : [parms];
    const filters = resolve(stream.dict.get(key('Filter')));
    const last = filters instanceof PDFArray ? filters.size() - 1 : 0;
    const used = list.map((item, at) => ({ item, at })).filter(({ item }) => item instanceof PDFDict && numberOf(item, 'Predictor', 1) > 1);
    if (used.length === 0)
      return null;
    return used.length === 1 && used[0].at === last ? used[0].item : false;
  }

  function numberOf(dict, name, fallback) {
    const value = resolve(dict.get(key(name)));
    return typeof value?.asNumber === 'function' ? value.asNumber() : fallback;
  }

  function bytesOf(stream) {
    try {
      if (stream instanceof PDFRawStream) {
        const predictor = predictorOf(stream);
        if (predictor === false)
          return null;
        const bytes = decodePDFRawStream(stream).decode();
        return predictor === null ? bytes : undoPredictor(bytes, {
          predictor: numberOf(predictor, 'Predictor', 1), columns: numberOf(predictor, 'Columns', 1),
          colors: numberOf(predictor, 'Colors', 1), bits: numberOf(predictor, 'BitsPerComponent', 8),
        });
      }
      if (typeof stream.getUnencodedContents === 'function')
        return stream.getUnencodedContents();
    } catch {
      // 知らない圧縮は、ほどけないものとして扱う。
    }
    return null;
  }

  // 持ち主の内容の流れ（ページは /Contents、フォーム・模様・外観は流れ自身、Type3 は /CharProcs の流れ）。
  function streamsOf(owner) {
    if (owner instanceof PDFStream)
      return [owner];
    if (owner.get(key('Subtype')) === key('Type3')) {
      const procs = resolve(owner.get(key('CharProcs')));
      return procs instanceof PDFDict ? procs.values().map(resolve) : [];
    }
    const contents = resolve(owner.get(key('Contents')));
    if (contents instanceof PDFArray)
      return contents.asArray().map(resolve);
    return contents === undefined ? [] : [contents];
  }

  // 持ち主の流れの名前の集合。1 本でもほどけなければ null。
  function namesOf(owner) {
    const names = new Set();
    for (const stream of streamsOf(owner)) {
      const bytes = stream instanceof PDFStream ? bytesOf(stream) : null;
      if (bytes === null)
        return null;
      namesIn(bytes, names);
    }
    return names;
  }

  return { namesOf };
}

module.exports = { namesIn, createContentNames };
