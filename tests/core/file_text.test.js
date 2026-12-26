import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { extractFileText, kindOf, officeXmlText } from '../../core/file-text.js';

/** The smallest valid PDF with one line of text, with correct cross-reference offsets. */
function tinyPdf(line) {
  const content = `BT /F1 18 Tf 20 100 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('kindOf picks a reader from the name or content type', () => {
  assert.equal(kindOf('Lecture 5.PDF'), 'pdf');
  assert.equal(kindOf('notes', 'application/pdf'), 'pdf');
  assert.equal(kindOf('essay.docx'), 'docx');
  assert.equal(kindOf('slides.pptx'), 'pptx');
  assert.equal(kindOf('page.html'), 'html');
  assert.equal(kindOf('data.csv'), 'text');
  assert.equal(kindOf('code.py'), 'text');
  assert.equal(kindOf('old.doc'), null);
  assert.equal(kindOf('video.mp4', 'video/mp4'), null);
});

test('officeXmlText joins runs per paragraph and decodes entities', () => {
  const xml = '<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t xml:space="preserve">world &amp; more</w:t></w:r></w:p><w:p></w:p><w:p><w:t>Line 2</w:t></w:p>';
  assert.equal(officeXmlText(xml, 'w:t', 'w:p'), 'Hello world & more\nLine 2');
});

test('extractFileText reads Word documents', async () => {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Chapter 3: Photosynthesis</w:t></w:r></w:p><w:p><w:r><w:t>Plants make sugar.</w:t></w:r></w:p></w:body></w:document>');
  const r = await extractFileText(await zip.generateAsync({ type: 'nodebuffer' }), { name: 'ch3.docx' });
  assert.deepEqual(r, { kind: 'docx', text: 'Chapter 3: Photosynthesis\nPlants make sugar.' });
});

test('extractFileText reads PowerPoint slides in order, with speaker notes', async () => {
  const zip = new JSZip();
  const slide = (t) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  zip.file('ppt/slides/slide1.xml', slide('Intro'));
  zip.file('ppt/slides/slide2.xml', slide('Cell structure'));
  zip.file('ppt/slides/slide10.xml', slide('Summary'));
  zip.file('ppt/slides/_rels/slide2.xml.rels', '<Relationships><Relationship Target="../notesSlides/notesSlide7.xml"/></Relationships>');
  zip.file('ppt/notesSlides/notesSlide7.xml', '<p:notes><a:p><a:r><a:t>Mention the mitochondria</a:t></a:r></a:p><a:p><a:r><a:t>2</a:t></a:r></a:p></p:notes>');
  const r = await extractFileText(await zip.generateAsync({ type: 'nodebuffer' }), { name: 'week5.pptx' });
  assert.equal(r.kind, 'pptx');
  assert.equal(r.text, '--- Slide 1 ---\nIntro\n\n--- Slide 2 ---\nCell structure\nSpeaker notes: Mention the mitochondria\n\n--- Slide 3 ---\nSummary');
});

test('extractFileText reads PDFs page by page', async () => {
  const r = await extractFileText(tinyPdf('Hello Canvas'), { name: 'notes.pdf' });
  assert.equal(r.kind, 'pdf');
  assert.match(r.text, /^--- Page 1 ---\nHello Canvas/);
});

test('extractFileText handles text and HTML, and explains unsupported files', async () => {
  assert.deepEqual(await extractFileText(Buffer.from('a,b\n1,2'), { name: 'data.csv' }), { kind: 'text', text: 'a,b\n1,2' });
  const html = await extractFileText(Buffer.from('<p>Hi</p>'), { name: 'page.html', html2text: (s) => s.replace(/<[^>]+>/g, '') });
  assert.deepEqual(html, { kind: 'html', text: 'Hi' });
  await assert.rejects(extractFileText(Buffer.from('x'), { name: 'old.ppt' }), /Older \.doc, \.ppt and \.xls files aren't supported/);
});

const office = async (files, name) => { const zip = new JSZip(); for (const [k, v] of Object.entries(files)) zip.file(k, v); return (await extractFileText(await zip.generateAsync({ type: 'nodebuffer' }), { name })).text; };

test('Word: tabs, line breaks, equations, tables, footnotes and headers survive', async () => {
  const p = (inner) => `<w:p>${inner}</w:p>`;
  const cell = (t) => `<w:tc>${p(`<w:r><w:t>${t}</w:t></w:r>`)}</w:tc>`;
  const text = await office({
    'word/document.xml': `<w:document><w:body>${[
      p('<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Name:</w:t><w:tab/><w:t>Date:</w:t></w:r>'),
      p('<w:r><w:t>Line one</w:t><w:br/><w:t>Line two</w:t></w:r>'),
      p('<w:r><w:t xml:space="preserve">Solve </w:t></w:r><m:oMath><m:r><m:t>x^2+1=0</m:t></m:r></m:oMath><w:r><w:t xml:space="preserve"> for x.</w:t></w:r>'),
      p('<w:r><w:t>Read this</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r>'),
    ].join('')}<w:tbl><w:tr>${cell('Essay')}${cell('Oct 3')}</w:tr><w:tr>${cell('Lab')}${cell('')}</w:tr></w:tbl></w:body></w:document>`,
    'word/footnotes.xml': `<w:footnotes><w:footnote w:type="separator" w:id="0">${p('<w:r><w:separator/></w:r>')}</w:footnote><w:footnote w:id="2">${p('<w:r><w:footnoteRef/><w:t>Only pages 3-9</w:t></w:r>')}</w:footnote></w:footnotes>`,
    'word/header1.xml': `<w:hdr>${p('<w:r><w:t>BIO 101, Fall</w:t></w:r>')}</w:hdr>`,
  }, 'a.docx');
  assert.equal(text, 'BIO 101, Fall\nName:\tDate:\nLine one\nLine two\nSolve x^2+1=0 for x.\nRead this[note 2]\nEssay | Oct 3\nLab |\n\nNotes:\n[note 2] Only pages 3-9');
});

test('PowerPoint: slides come in the order they are shown, and hidden ones say so', async () => {
  const slide = (t, attr = '') => `<p:sld${attr}><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  const text = await office({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId2" Type="x/slide" Target="slides/slide1.xml"/><Relationship Target="/ppt/slides/slide2.xml" Id="rId3"/></Relationships>',
    'ppt/slides/slide1.xml': slide('Shown second', ' show="0"'),
    'ppt/slides/slide2.xml': slide('Shown first'),
  }, 'a.pptx');
  assert.equal(text, '--- Slide 1 ---\nShown first\n\n--- Slide 2 (hidden) ---\nShown second');
});

test('text files in UTF-16 and Windows-1252 read as they were written', async () => {
  const read = async (buf, name = 'a.txt') => (await extractFileText(buf, { name })).text;
  assert.equal(await read(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello', 'utf16le')])), 'Hello');
  assert.equal(await read(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('Hello', 'utf16le').swap16()])), 'Hello');
  assert.equal(await read(Buffer.from([0x63, 0x61, 0x66, 0xe9])), 'café');
  assert.equal(await read(Buffer.from('\ufeffcafé 中文')), 'café 中文');
  assert.equal(officeXmlText('<a:p><a:t>caf&#xE9; &amp;#38;</a:t></a:p>', 'a:t', 'a:p'), 'café &#38;');
});

test('a crafted Office file cannot stall the reader', () => {
  const start = Date.now();
  for (const bit of ['<w:t ', '<w:tabs>', '<mc:Fallback>', '<w:footnoteReference ']) officeXmlText(bit.repeat(300000), 'w:t', 'w:p');
  assert.ok(Date.now() - start < 5000);
  assert.equal(officeXmlText('<w:p><w:t>a&#x999999;b</w:t></w:p>', 'w:t', 'w:p'), 'ab');
});
