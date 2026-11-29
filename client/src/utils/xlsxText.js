// Reads an Excel workbook (.xlsx) into plain text, in this browser, the way a
// CSV would arrive: one line per row, cells separated by tabs. The reading
// only ever uses the text, so nothing more than that is needed.
//
// An .xlsx file is a zip of XML files. The zip is opened here by hand rather
// than with a library: a statement needs a few hundred lines of it, the
// browser already has the one hard part (inflating, via DecompressionStream),
// and the file never has to leave the page. The XML is read with patterns
// rather than DOMParser so the same code runs under Node for the tests; the
// files Excel and the bank exporters write are regular enough for that.
//
// The old binary .xls format is a different thing entirely and is not read
// here; the scanner asks for it to be saved as .xlsx or CSV instead.

export class XlsxError extends Error {}

// What the first bytes say a file is. An .xlsx is a zip ("PK"); the old .xls
// and a password-protected .xlsx are both the older compound-file format, and
// neither can be read here.
export const looksLikeZip = (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
export const looksLikeOldOffice = (b) =>
  b.length > 8 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0 && b[4] === 0xa1 && b[5] === 0xb1;

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

// The zip's table of contents, read from its end: name → where the data is.
function zipEntries(bytes) {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i -= 1) {
    if (u32(bytes, i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new XlsxError('That does not look like an Excel file.');
  const count = u16(bytes, end + 10);
  let at = u32(bytes, end + 16);
  const entries = new Map();
  const names = new TextDecoder();
  for (let n = 0; n < count; n += 1) {
    if (u32(bytes, at) !== 0x02014b50) break;
    const method = u16(bytes, at + 10);
    const size = u32(bytes, at + 20);
    const nameLen = u16(bytes, at + 28);
    const extraLen = u16(bytes, at + 30);
    const commentLen = u16(bytes, at + 32);
    const local = u32(bytes, at + 42);
    const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    entries.set(name, { method, size, local });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflate(data) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function readEntry(bytes, entries, name) {
  const e = entries.get(name) ?? entries.get(name.replace(/^\//, ''));
  if (!e) return null;
  const start = e.local + 30 + u16(bytes, e.local + 26) + u16(bytes, e.local + 28);
  const data = bytes.subarray(start, start + e.size);
  if (e.method === 0) return new TextDecoder().decode(data);
  if (e.method === 8) return new TextDecoder().decode(await inflate(data));
  throw new XlsxError('This Excel file is packed in a way that cannot be opened here.');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1));
    return ENTITIES[e] ?? m;
  });

// Every element called `tag`, with or without a namespace prefix (some
// exporters write <x:c> rather than <c>).
const elements = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<(?:\\w+:)?${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:\\w+:)?${tag}>)`, 'g'))].map(
    (m) => ({ attrs: m[1], body: m[2] ?? '' }),
  );
const attr = (attrs, name) => {
  const m = attrs.match(new RegExp(`(?:^|\\s)(?:\\w+:)?${name}="([^"]*)"`));
  return m ? unescape(m[1]) : null;
};
// The visible text of a string item: its <t> runs, leaving out the phonetic
// guides (<rPh>) some Asian-language workbooks carry.
const textOf = (body) =>
  elements(body.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, ''), 't')
    .map((t) => unescape(t.body))
    .join('');

// Which cell styles are dates. Excel keeps a date as a day count, and only
// its number format says so: the built-in date formats, or a custom one with
// day, month or year letters outside quotes and brackets.
function dateStyles(stylesXml) {
  if (!stylesXml) return new Set();
  const custom = new Map(
    elements(stylesXml, 'numFmt').map((f) => [+attr(f.attrs, 'numFmtId'), attr(f.attrs, 'formatCode') || '']),
  );
  const isDateFormat = (id) => {
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return true;
    const code = custom.get(id);
    if (!code) return false;
    const bare = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    return /[dmy]/i.test(bare) && !/^[#0.,%\s]*$/.test(bare);
  };
  const xfs = stylesXml.match(/<(?:\w+:)?cellXfs\b[\s\S]*?<\/(?:\w+:)?cellXfs>/);
  const dates = new Set();
  if (xfs) elements(xfs[0], 'xf').forEach((xf, i) => isDateFormat(+(attr(xf.attrs, 'numFmtId') ?? 0)) && dates.add(i));
  return dates;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A day count as a date, written the way statements print them ("03 Aug
// 2026"), with the time only when there is one.
function serialDate(serial, date1904) {
  if (!Number.isFinite(serial)) return '';
  const whole = Math.floor(serial);
  const secs = Math.round((serial - whole) * 86400);
  const two = (n) => String(n).padStart(2, '0');
  const time = secs ? `${two(Math.floor(secs / 3600) % 24)}:${two(Math.floor(secs / 60) % 60)}` : '';
  // A time on its own is kept as a day count below 1.
  if (whole === 0) return time || '0';
  const d = new Date((whole + (date1904 ? 1462 : 0) - 25569) * 86400000);
  const day = `${two(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return time ? `${day} ${time}` : day;
}

// "AB12" → 27 (zero-based column).
const column = (ref) => {
  const letters = (ref || '').match(/^[A-Z]+/i)?.[0].toUpperCase() ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

// Figures as a person would read them: 41.5, not 41.500000000000001.
const tidyNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? String(Number(n.toPrecision(15))) : v;
};

function sheetText(xml, shared, dates, date1904) {
  const lines = [];
  for (const row of elements(xml.match(/<(?:\w+:)?sheetData\b[\s\S]*?<\/(?:\w+:)?sheetData>/)?.[0] ?? '', 'row')) {
    const cells = [];
    let next = 0;
    for (const c of elements(row.body, 'c')) {
      const ref = attr(c.attrs, 'r');
      const at = ref ? column(ref) : next;
      next = at + 1;
      const type = attr(c.attrs, 't');
      const v = elements(c.body, 'v')[0]?.body;
      let text = '';
      if (type === 's') text = shared[+v] ?? '';
      else if (type === 'inlineStr') text = textOf(elements(c.body, 'is')[0]?.body ?? '');
      else if (type === 'str' || type === 'e') text = unescape(v ?? '');
      else if (type === 'b') text = v === '1' ? 'TRUE' : 'FALSE';
      else if (v != null && v !== '') {
        text = dates.has(+(attr(c.attrs, 's') ?? -1)) ? serialDate(Number(v), date1904) : tidyNumber(v);
      }
      cells[at] = text.replace(/[\t\r\n]+/g, ' ').trim();
    }
    const line = Array.from(cells, (t) => t ?? '').join('\t').replace(/\t+$/, '');
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n');
}

// The whole workbook as text. A workbook of one sheet comes back as just its
// rows; with more than one, each is headed with its name, hidden sheets left
// out.
export async function readXlsx(bytes) {
  const entries = zipEntries(bytes);
  const workbook = await readEntry(bytes, entries, 'xl/workbook.xml');
  if (!workbook) throw new XlsxError('That does not look like an Excel file.');
  const rels = (await readEntry(bytes, entries, 'xl/_rels/workbook.xml.rels')) ?? '';
  const targets = new Map(elements(rels, 'Relationship').map((r) => [attr(r.attrs, 'Id'), attr(r.attrs, 'Target')]));
  const sharedXml = await readEntry(bytes, entries, 'xl/sharedStrings.xml');
  const shared = sharedXml ? elements(sharedXml, 'si').map((si) => textOf(si.body)) : [];
  const dates = dateStyles(await readEntry(bytes, entries, 'xl/styles.xml'));
  const pr = elements(workbook, 'workbookPr')[0];
  const date1904 = pr ? /^(1|true)$/.test(attr(pr.attrs, 'date1904') ?? '') : false;

  const sheets = elements(workbook, 'sheet').filter((s) => !/hidden/i.test(attr(s.attrs, 'state') ?? ''));
  const parts = [];
  for (const s of sheets) {
    const target = targets.get(attr(s.attrs, 'id')) ?? '';
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    const xml = await readEntry(bytes, entries, path);
    if (!xml) continue;
    const text = sheetText(xml, shared, dates, date1904);
    if (text) parts.push({ name: attr(s.attrs, 'name') || 'Sheet', text });
  }
  if (parts.length === 1) return parts[0].text;
  return parts.map((p) => `${p.name}\n${p.text}`).join('\n\n');
}
