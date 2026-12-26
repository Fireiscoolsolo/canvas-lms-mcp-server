// Turns Canvas course files (PDF, Office, OpenDocument, e-books, notebooks, captions and plain text) into text the
// assistant can read.
// Pure functions over the downloaded bytes, so they can be unit tested without Canvas.
// The PDF and Office readers are large, so they load the first time a file needs them, not at server start.
import zlib from 'node:zlib';

const loadZip = async () => (await import('jszip')).default;
// unpdf stays on 1.8: from 2.0 it needs Node 24, and people run this on 18 and up. Raise both together.
const loadPdf = () => import('unpdf');

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
// How much text an Office file may expand to. A real deck or document is far smaller; a crafted 250 KB file can expand
// to gigabytes and take the server down with it.
export const MAX_UNZIPPED_BYTES = 64 * 1024 * 1024;

const tooBig = (max) => new Error(`This file expands to more than ${Math.round(max / 1048576)} MB of text inside, which is too big to read here. Use download_file to save it instead.`);

/**
 * One file inside an Office archive as text, counting what it expands to as it goes. The size the archive claims is
 * checked first, but a crafted archive can lie about it, so inflating stops as soon as the real bytes pass the budget.
 */
function readEntry(zip, name, budget) {
  const entry = zip.file(name);
  if (!entry) return Promise.resolve(null);
  if (Number(entry._data?.uncompressedSize) > budget.left) return Promise.reject(tooBig(budget.max));
  return new Promise((resolve, reject) => {
    const parts = [];
    let done = false;
    const stream = entry.internalStream('uint8array');
    stream
      .on('data', (chunk) => {
        if (done) return;
        budget.left -= chunk.length;
        if (budget.left < 0) { done = true; stream.pause(); reject(tooBig(budget.max)); return; }
        parts.push(chunk);
      })
      .on('error', (e) => { if (!done) { done = true; reject(e); } })
      .on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts).toString('utf8')); } })
      .resume();
  });
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'xml', 'tex', 'py', 'js', 'ts', 'java', 'c', 'cpp', 'h', 'cs', 'rb', 'go', 'r', 'sql', 'm']);

const letter = (n) => (n <= 0x10ffff ? String.fromCodePoint(n) : '');
const decodeXml = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => letter(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => letter(parseInt(n, 16)))
  .replace(/&amp;/g, '&');

/** Which reader a file needs, from its name and content type. Null when it can't be read. */
export function kindOf(name, contentType) {
  const ext = ((String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1] || '').toLowerCase();
  const ct = String(contentType || '').toLowerCase();
  if (ext === 'pdf' || ct.includes('application/pdf')) return 'pdf';
  if (ext === 'docx' || ct.includes('wordprocessingml')) return 'docx';
  if (ext === 'pptx' || ct.includes('presentationml')) return 'pptx';
  if (ext === 'xlsx' || ext === 'xlsm' || ct.includes('spreadsheetml')) return 'xlsx';
  if (['odt', 'odp', 'ods'].includes(ext) || ct.includes('opendocument')) return 'opendocument';
  if (ext === 'epub' || ct.includes('application/epub')) return 'epub';
  if (ext === 'ipynb') return 'notebook';
  if (ext === 'rtf' || /\/rtf\b/.test(ct)) return 'rtf';
  if (ext === 'vtt' || ext === 'srt' || ct.includes('text/vtt')) return 'captions';
  if (ext === 'html' || ext === 'htm' || ct.includes('text/html')) return 'html';
  if (TEXT_EXTENSIONS.has(ext) || ct.startsWith('text/')) return 'text';
  return null;
}

/**
 * Text from Office XML: runs (<w:t> or <a:t>) and equations (<m:t>) joined per paragraph (<w:p> or <a:p>), one
 * paragraph per line. A table row is one line, with " | " between its cells.
 */
export function officeXmlText(xml, runTag, paraTag) {
  const ns = runTag.split(':')[0];
  // Skipped: tab stops, which look like tabs, and the second copy of a text box, kept for old versions of Word.
  const token = new RegExp(`<(/?)(${ns}:tabs|mc:Fallback)>|<(?:${runTag}|m:t)(?:\\s[^<>]*)?>([^<]*)<|<${ns}:(tab|br|cr)[\\s/>]|<w:footnoteReference[^<>]*w:id="(\\d+)"|<(/?)(?:${paraTag}|${ns}:(tc|tr))[\\s>]`, 'g');
  const lines = [];
  let line = '';
  let cells = 0;
  let skip = false;
  const newLine = () => { if (line.trim()) lines.push(line.trimEnd()); line = ''; };
  for (const [, skipEnd, skipped, run, gap, note, close, table] of String(xml).matchAll(token)) {
    if (skipped) skip = !skipEnd;
    else if (skip) continue;
    else if (run !== undefined) line += decodeXml(run);
    else if (gap) { if (gap === 'tab') line += '\t'; else if (cells) line += ' '; else newLine(); }
    else if (note) line += `[note ${note}]`;
    else if (table === 'tc') { cells += close ? -1 : 1; if (close) line = `${line.trimEnd()} | `; }
    else if (close && table === 'tr') { line = line.replace(/ \| $/, ''); if (cells) line += ' '; else newLine(); }
    else if (close) { if (cells) line += ' '; else newLine(); }
  }
  newLine();
  return lines.join('\n');
}

async function docxText(buf, budget) {
  const zip = await (await loadZip()).loadAsync(buf);
  const xml = await readEntry(zip, 'word/document.xml', budget);
  if (!xml) throw new Error("This Word file doesn't contain a readable document.");
  const headers = new Set();
  for (const name of Object.keys(zip.files).filter((n) => /^word\/header\d+\.xml$/.test(n))) headers.add(officeXmlText(await readEntry(zip, name, budget), 'w:t', 'w:p'));
  const notes = await readEntry(zip, 'word/footnotes.xml', budget);
  const noteLines = String(notes || '').split('</w:footnote>')
    .map((x) => [/<w:footnote [^<>]*w:id="(\d+)"/.exec(x)?.[1], officeXmlText(x, 'w:t', 'w:p').replaceAll('\n', ' ')])
    .filter(([id, words]) => id && words).map(([id, words]) => `[note ${id}] ${words}`);
  return [[...headers].filter(Boolean).join('\n'), officeXmlText(xml, 'w:t', 'w:p'), noteLines.length && `\nNotes:\n${noteLines.join('\n')}`].filter(Boolean).join('\n');
}

const slideNumber = (name) => Number((name.match(/(\d+)\.xml$/) || [])[1] || 0);

/** Slides in the order they are shown. The file numbers are the order they were made in. */
async function slideOrder(zip, budget) {
  const files = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => slideNumber(a) - slideNumber(b));
  const show = await readEntry(zip, 'ppt/presentation.xml', budget);
  const rels = await readEntry(zip, 'ppt/_rels/presentation.xml.rels', budget);
  if (!show || !rels) return files;
  const target = new Map([...rels.matchAll(/<Relationship\s[^<>]*>/g)].map(([r]) => [/\sId="([^"]+)"/.exec(r)?.[1], `ppt/slides/${/slides\/(slide\d+\.xml)"/.exec(r)?.[1]}`]));
  const shown = [...show.matchAll(/<p:sldId\s[^<>]*r:id="([^"]+)"/g)].map((m) => target.get(m[1])).filter((n) => files.includes(n));
  return shown.length ? shown : files;
}

async function pptxText(buf, budget) {
  const zip = await (await loadZip()).loadAsync(buf);
  const slides = await slideOrder(zip, budget);
  const out = [];
  for (const [i, name] of slides.entries()) {
    const xml = await readEntry(zip, name, budget);
    const text = officeXmlText(xml, 'a:t', 'a:p');
    // Speaker notes are linked from the slide's relationships file, not numbered the same way.
    const rels = await readEntry(zip, name.replace('slides/', 'slides/_rels/') + '.rels', budget);
    const notesTarget = rels && (rels.match(/Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/) || [])[1];
    const notesXml = notesTarget && await readEntry(zip, `ppt/notesSlides/${notesTarget}`, budget);
    const notes = notesXml ? officeXmlText(notesXml, 'a:t', 'a:p').replace(/^\d+$/m, '').trim() : '';
    out.push(`--- Slide ${i + 1}${/<p:sld\s[^<>]*show="0"/.test(xml) ? ' (hidden)' : ''} ---\n${text || '(no text on this slide)'}${notes ? `\nSpeaker notes: ${notes}` : ''}`);
  }
  return out.join('\n\n');
}

/** Every <name …>…</name> in order, as [attributes, inside]. Walks once, so a crafted file can't make it slow. */
function* elements(xml, name) {
  const open = new RegExp(`<${name}(\\s[^<>]*|/)?>`, 'g');
  for (let m; (m = open.exec(xml));) {
    if (m[1]?.endsWith('/')) { yield [m[1], '']; continue; }
    const end = xml.indexOf(`</${name}>`, open.lastIndex);
    if (end < 0) return;
    yield [m[1] || '', xml.slice(open.lastIndex, end)];
    open.lastIndex = end;
  }
}
const attr = (attributes, name) => decodeXml(new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes || '')?.[1] ?? '');
const row = (cells) => cells.join(' | ').replace(/[ |]+$/, '');

/** A folder-relative link inside a zip file, as the name of the file it points to. */
const inside = (from, href) => decodeURIComponent(new URL(href, `http://x/${from}`).pathname.slice(1));

/** Excel keeps a date as days since 1900 and only its format says it is one. */
const excelDate = (n) => new Date(Date.UTC(1899, 11, 30) + Math.round(n * 1440) * 60000).toISOString().slice(0, 16).replace('T', ' ').replace(' 00:00', '');

async function xlsxText(buf, budget) {
  const zip = await (await loadZip()).loadAsync(buf);
  const part = async (name) => String(await readEntry(zip, name, budget) || '');
  const targets = new Map([...elements(await part('xl/_rels/workbook.xml.rels'), 'Relationship')].map(([a]) => [attr(a, 'Id'), inside('xl/workbook.xml', attr(a, 'Target'))]));
  const words = (xml) => [...elements(xml, 't')].map(([, t]) => decodeXml(t)).join('');
  const shared = [...elements(await part('xl/sharedStrings.xml'), 'si')].map(([, si]) => words(si));
  const styles = await part('xl/styles.xml');
  const custom = new Map([...elements(styles, 'numFmt')].map(([a]) => [attr(a, 'numFmtId'), attr(a, 'formatCode').replace(/"[^"]*"|\[[^\]]*\]/g, '')]));
  const dated = [...elements([...elements(styles, 'cellXfs')][0]?.[1] || '', 'xf')].map(([a]) => { const id = attr(a, 'numFmtId'); return /^(1[4-7]|22)$/.test(id) || /[dy]/i.test(custom.get(id) || ''); });
  const out = [];
  for (const [sheet] of elements(await part('xl/workbook.xml'), 'sheet')) {
    const rows = [];
    for (const [, cells] of elements(await part(targets.get(attr(sheet, 'r:id')) || ''), 'row')) {
      const line = [];
      for (const [a, c] of elements(cells, 'c')) {
        const column = [...attr(a, 'r').replace(/\d+$/, '')].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1;
        const v = decodeXml([...elements(c, 'v')][0]?.[1] || '');
        while (line.length < column && line.length < 200) line.push('');
        const type = attr(a, 't');
        line.push(type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? words(c) : type === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v && !type && dated[Number(attr(a, 's'))] ? excelDate(Number(v)) : v);
      }
      if (line.some(Boolean)) rows.push(row(line));
    }
    out.push(`--- Sheet: ${attr(sheet, 'name')} ---\n${rows.join('\n') || '(empty)'}`);
  }
  if (!out.length) throw new Error("This Excel file doesn't contain a readable sheet.");
  return out.join('\n\n');
}

/** LibreOffice and Google Docs exports: one line per paragraph, heading or table row. */
async function openDocumentText(buf, budget) {
  const xml = await readEntry(await (await loadZip()).loadAsync(buf), 'content.xml', budget);
  if (!xml) throw new Error("This OpenDocument file doesn't contain readable text.");
  const plain = (s) => decodeXml(s.replace(/<text:tab[^<>]*>/g, '\t').replace(/<text:(s|line-break)\b[^<>]*>/g, ' ').replace(/<[^<>]*>/g, ''));
  const lines = [];
  // Table rows first become one paragraph each, so what's left is a flat list of paragraphs and headings.
  let rest = '';
  let from = 0;
  for (const [, cells] of elements(xml, 'table:table-row')) {
    const at = xml.indexOf(cells, from);
    const line = [];
    for (const [a, c] of elements(cells, 'table:table-cell')) {
      const text = plain(c.replaceAll('</text:p>', ' ')).trim();
      line.push(...Array(text ? Math.min(Number(attr(a, 'table:number-columns-repeated')) || 1, 50) : 1).fill(text));
    }
    rest += `${xml.slice(from, at)}<text:p>${row(line).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text:p>`;
    from = at + cells.length;
  }
  for (const piece of (rest + xml.slice(from)).split(/<\/text:[ph]>/).slice(0, -1)) {
    const text = plain(piece.slice(Math.max(piece.lastIndexOf('<text:p>'), piece.lastIndexOf('<text:p '), piece.lastIndexOf('<text:h>'), piece.lastIndexOf('<text:h '))));
    if (text.trim()) lines.push(text.trimEnd());
  }
  return lines.join('\n');
}

async function epubText(buf, budget, html2text) {
  const zip = await (await loadZip()).loadAsync(buf);
  const part = async (name) => String(await readEntry(zip, name, budget) || '');
  const book = attr([...elements(await part('META-INF/container.xml'), 'rootfile')][0]?.[0], 'full-path');
  const opf = await part(book);
  const files = new Map([...elements(opf, 'item')].map(([a]) => [attr(a, 'id'), attr(a, 'href')]));
  const chapters = [];
  for (const [a] of elements(opf, 'itemref')) if (files.has(attr(a, 'idref'))) chapters.push(html2text(await part(inside(book, files.get(attr(a, 'idref'))))).trim());
  if (!chapters.length) throw new Error("This e-book doesn't contain readable chapters. It may be copy-protected.");
  return chapters.filter(Boolean).join('\n\n');
}

function notebookText(source) {
  const joined = (x) => (Array.isArray(x) ? x.join('') : String(x ?? '')).trimEnd();
  return (JSON.parse(source).cells || []).map((c) => {
    if (c.cell_type !== 'code') return joined(c.source);
    const results = (c.outputs || []).map((o) => joined(o.text ?? o.data?.['text/plain'] ?? (o.ename && `${o.ename}: ${o.evalue}`))).filter(Boolean);
    return [`[code]\n${joined(c.source)}`, results.length && `[result]\n${results.join('\n')}`].filter(Boolean).join('\n');
  }).filter(Boolean).join('\n\n');
}

const RTF_HIDDEN = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'listtable', 'listoverridetable']);
const RTF_CHARS = { par: '\n', line: '\n', row: '\n', page: '\n', cell: ' | ', tab: '\t', emdash: '—', endash: '–', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', bullet: '•' };

function rtfText(source) {
  const groups = [];
  let state = { hidden: false, fallback: 1 };
  let skip = 0; // characters that stand in for a \u letter, for programs that can't show it
  let out = '';
  const put = (s) => { const kept = s.slice(skip); skip = Math.max(0, skip - s.length); if (!state.hidden) out += kept; };
  for (const [, word, number, hex, symbol, brace, plain] of source.matchAll(/\\([a-z]+)(-?\d+)? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|([^\\{}\r\n]+)/gi)) {
    if (brace === '{') { groups.push(state); state = { ...state }; } else if (brace) { state = groups.pop() || state; skip = 0; }
    else if (plain) put(plain);
    else if (hex) put(new TextDecoder('windows-1252').decode(Uint8Array.of(parseInt(hex, 16))));
    else if (symbol) { if (symbol === '*') state.hidden = true; else if ('\\{}'.includes(symbol)) put(symbol); else if (symbol === '~') put(' '); }
    else if (word === 'u') { if (!state.hidden) out += String.fromCharCode((Number(number) + 65536) % 65536); skip = state.fallback; }
    else if (word === 'uc') state.fallback = Number(number) || 0;
    else if (RTF_HIDDEN.has(word)) state.hidden = true;
    else if (RTF_CHARS[word]) put(RTF_CHARS[word]);
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** Subtitles (WebVTT or SRT) as a transcript: running text, with the time at the start and then every two minutes. */
export function captionText(source) {
  const lines = [];
  let last = -Infinity;
  let previous = '';
  for (const cue of String(source).replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const rows = cue.split('\n');
    const at = rows.findIndex((r) => r.includes('-->'));
    if (at < 0) continue;
    const [s = 0, m = 0, h = 0] = rows[at].trim().split(/[\s.,]/)[0].split(':').map(Number).reverse();
    const seconds = h * 3600 + m * 60 + s;
    const text = decodeXml(rows.slice(at + 1).join(' ').replace(/<[^<>]*>/g, '')).replace(/\s+/g, ' ').trim();
    if (!text || text === previous) continue; // live captions repeat a line while it scrolls
    previous = text;
    if (seconds - last >= 120) { lines.push(`[${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}] ${text}`); last = seconds; } else lines[lines.length - 1] += ` ${text}`;
  }
  return lines.join('\n');
}

async function pdfText(buf) {
  const { extractText, getDocumentProxy } = await loadPdf();
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: false });
  return text.map((t, i) => `--- Page ${i + 1} ---\n${String(t).trim()}`).join('\n\n');
}

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function pngPart(type, body) {
  const data = Buffer.concat([Buffer.from(type), body]);
  let crc = 0xffffffff;
  for (const b of data) crc = CRC[(crc ^ b) & 255] ^ (crc >>> 8);
  const head = Buffer.alloc(4), tail = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([head, data, tail]);
}

const PAGE_WIDTH = 1250; // wide enough to read small print
const PAGE_BYTES = 250000; // apps refuse answers over about 1 MB, and three pages have to fit

/** A picture as a small PNG in 16 grays. Takes 1, 3 or 4 bytes a point, or 8 points a byte, which is how faxes are stored. */
export function grayPng({ width, height, data }) {
  const packed = Math.ceil(width / 8);
  const channels = data.length === packed * height ? 0 : data.length / (width * height);
  if (![0, 1, 3, 4].includes(channels)) return null;
  const light = (x, y) => {
    if (!channels) return data[y * packed + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0;
    const at = (y * width + x) * channels;
    return channels === 1 ? data[at] : data[at] * 0.299 + data[at + 1] * 0.587 + data[at + 2] * 0.114;
  };
  for (let w = Math.min(width, PAGE_WIDTH); ; w = Math.floor(w * 0.75)) {
    const h = Math.max(1, Math.round((height * w) / width));
    // Every point counts toward the one it lands on, so thin lines fade instead of vanishing.
    const sum = new Float64Array(w * h), seen = new Uint32Array(w * h);
    for (let y = 0; y < height; y++) {
      const row = Math.min(h - 1, Math.floor((y * h) / height)) * w;
      for (let x = 0; x < width; x++) { const to = row + Math.floor((x * w) / width); sum[to] += light(x, y); seen[to]++; }
    }
    const line = Math.ceil(w / 2) + 1;
    const raw = Buffer.alloc(line * h);
    for (let i = 0; i < sum.length; i++) { const x = i % w; raw[Math.floor(i / w) * line + 1 + (x >> 1)] |= Math.round(sum[i] / (seen[i] || 1) / 17) << (x % 2 ? 0 : 4); }
    const size = Buffer.alloc(13);
    size.writeUInt32BE(w, 0); size.writeUInt32BE(h, 4); size[8] = 4; // 4 bits a point, gray, no interlacing
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngPart('IHDR', size), pngPart('IDAT', zlib.deflateSync(raw)), pngPart('IEND', Buffer.alloc(0))]);
    if (png.length <= PAGE_BYTES || w < 400) return png;
  }
}

/**
 * The scanned pages of a PDF as pictures: the biggest picture on each page, from page `from` (counted from 0).
 * shortcut: a page cut into strips gives only its biggest strip, and rotated pages stay rotated. Drawing whole pages would need a graphics library.
 */
export async function pageImages(buf, { from = 0, count = 3 } = {}) {
  const { getDocumentProxy, getResolvedPDFJS, resolvePDFJSImport } = await loadPdf();
  await resolvePDFJSImport();
  const { OPS } = await getResolvedPDFJS();
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const images = [];
  for (let n = from + 1; n <= Math.min(pdf.numPages, from + count); n++) {
    const page = await pdf.getPage(n);
    const { fnArray, argsArray } = await page.getOperatorList();
    let best = null;
    for (const [i, op] of fnArray.entries()) {
      let img = op === OPS.paintInlineImageXObject || op === OPS.paintImageMaskXObject ? argsArray[i][0] : null;
      const key = op === OPS.paintImageXObject ? argsArray[i][0] : typeof img?.data === 'string' ? img.data : null;
      if (key) { const held = await new Promise((resolve) => { (key.startsWith('g_') ? page.commonObjs : page.objs).get(key, resolve); }); img = img ? { ...img, ...held } : held; }
      if (img?.data?.length && img.width * img.height > (best ? best.width * best.height : 200 * 200)) best = img;
    }
    const png = best && grayPng(best);
    if (png) images.push({ page: n, png });
    page.cleanup();
  }
  return { pages: pdf.numPages, images };
}

/** Text in whatever the file was saved as: UTF-8, Notepad's UTF-16, or the older Windows alphabet. */
function decodeText(buf) {
  const type = buf[0] === 0xff && buf[1] === 0xfe ? 'utf-16le' : buf[0] === 0xfe && buf[1] === 0xff ? 'utf-16be' : 'utf-8';
  try { return new TextDecoder(type, { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }
}

/**
 * Extract text from a file's bytes. `html2text` turns HTML files into readable text.
 * Returns { kind, text }; throws an Error with a student-friendly message for unsupported files.
 */
export async function extractFileText(buf, { name, contentType, html2text = (s) => s, maxUnzipped = MAX_UNZIPPED_BYTES }) {
  const kind = kindOf(name, contentType);
  if (!kind) {
    throw new Error(`Can't read "${name}". Supported: PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), OpenDocument, RTF, e-books (.epub), Jupyter notebooks, captions, web pages and plain-text files. Older .doc, .ppt and .xls files aren't supported; ask for a PDF version or open them in Office and save as .docx, .pptx or .xlsx.`);
  }
  const budget = { max: maxUnzipped, left: maxUnzipped };
  let text;
  if (kind === 'pdf') text = await pdfText(buf);
  else if (kind === 'docx') text = await docxText(buf, budget);
  else if (kind === 'pptx') text = await pptxText(buf, budget);
  else if (kind === 'xlsx') text = await xlsxText(buf, budget);
  else if (kind === 'opendocument') text = await openDocumentText(buf, budget);
  else if (kind === 'epub') text = await epubText(buf, budget, html2text);
  else if (kind === 'notebook') text = notebookText(decodeText(buf));
  else if (kind === 'rtf') text = rtfText(Buffer.from(buf).toString('latin1'));
  else if (kind === 'captions') text = captionText(decodeText(buf));
  else if (kind === 'html') text = html2text(decodeText(buf));
  else text = decodeText(buf);
  return { kind, text };
}
