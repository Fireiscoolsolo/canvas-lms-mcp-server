// Turns Canvas course files (PDF, Word, PowerPoint and plain text) into text the assistant can read.
// Pure functions over the downloaded bytes, so they can be unit tested without Canvas.
// The PDF and Office readers are large, so they load the first time a file needs them, not at server start.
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

async function pdfText(buf) {
  const { extractText, getDocumentProxy } = await loadPdf();
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: false });
  return text.map((t, i) => `--- Page ${i + 1} ---\n${String(t).trim()}`).join('\n\n');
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
    throw new Error(`Can't read "${name}". Supported: PDF, Word (.docx), PowerPoint (.pptx), web pages and plain-text files. Older .doc and .ppt files aren't supported; ask for a PDF version or open them in Office and save as .docx/.pptx.`);
  }
  let text;
  if (kind === 'pdf') text = await pdfText(buf);
  else if (kind === 'docx') text = await docxText(buf, { max: maxUnzipped, left: maxUnzipped });
  else if (kind === 'pptx') text = await pptxText(buf, { max: maxUnzipped, left: maxUnzipped });
  else if (kind === 'html') text = html2text(decodeText(buf));
  else text = decodeText(buf);
  return { kind, text };
}
