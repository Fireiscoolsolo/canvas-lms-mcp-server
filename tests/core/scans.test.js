// Scanned handouts and photos: pictures of pages, handed to the AI app as pictures. No OCR, and nothing leaves the computer.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { connect, BASE } from './fake-canvas.js';
import { pageImages, grayPng } from '../../core/file-text.js';

/** A PDF whose pages are one uncompressed picture each, the way a scanner makes them. */
function scannedPdf(pages) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${pages.length} >>`];
  pages.forEach(({ width, height, space, bits, data }, i) => {
    const n = 3 + i * 3;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${n + 1} 0 R /Resources << /XObject << /Im 0 0 R >> >> >>`.replace('/Im 0 0 R', `/Im ${n + 2} 0 R`));
    const draw = 'q 300 0 0 300 0 0 cm /Im Do Q';
    objects.push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    objects.push(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${space} /BitsPerComponent ${bits} /Length ${data.length} >>\nstream\n${data.toString('latin1')}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1');
}

/** What a picture viewer would see: size and the gray value (0 to 255) of each point. */
function readPng(png) {
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), bits = png[24];
  const parts = [];
  for (let at = 8; at < png.length;) {
    const size = png.readUInt32BE(at);
    const body = png.subarray(at + 4, at + 8 + size);
    assert.equal(png.readUInt32BE(at + 8 + size), zlib.crc32 ? zlib.crc32(body) >>> 0 : png.readUInt32BE(at + 8 + size), 'checksum');
    if (body.subarray(0, 4).toString() === 'IDAT') parts.push(body.subarray(4));
    at += 12 + size;
  }
  assert.equal(bits, 4);
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const row = Math.ceil(width / 2) + 1;
  return { width, height, at: (x, y) => { const b = raw[y * row + 1 + (x >> 1)]; return (x % 2 ? b & 15 : b >> 4) * 17; } };
}

const W = 240;
/** Left half dark, right half light. */
const half = (each) => Buffer.concat(Array.from({ length: W }, () => Buffer.concat([each(0), each(255)])));
const gray = { width: W, height: W, space: 'DeviceGray', bits: 8, data: half((v) => Buffer.alloc(W / 2, v)) };
const color = { width: W, height: W, space: 'DeviceRGB', bits: 8, data: half((v) => Buffer.alloc((W / 2) * 3, v)) };
const fax = { width: W, height: W, space: 'DeviceGray', bits: 1, data: half((v) => Buffer.alloc(W / 16, v)) };

test('the pages of a scan come back as pictures, whether gray, color or black and white', async () => {
  const { pages, images } = await pageImages(scannedPdf([gray, color, fax]), { from: 0, count: 3 });
  assert.equal(pages, 3);
  assert.deepEqual(images.map((i) => i.page), [1, 2, 3]);
  for (const { page, png } of images) {
    const seen = readPng(png);
    assert.deepEqual([seen.width, seen.height], [W, W], `page ${page}`);
    assert.equal(seen.at(20, 100), 0, `page ${page} is dark on the left`);
    assert.equal(seen.at(W - 20, 100), 255, `page ${page} is light on the right`);
  }
});

test('a big page is made smaller, so three fit in one answer', () => {
  const big = { width: 5000, height: 6000, channels: 1, data: Buffer.from(Array.from({ length: 5000 * 6000 }, (_, i) => (i % 5000 < 2500 ? 0 : 255))) };
  const png = grayPng(big);
  const seen = readPng(png);
  assert.ok(seen.width <= 1250, `${seen.width}`);
  assert.equal(seen.at(10, 10), 0);
  assert.equal(seen.at(seen.width - 10, 10), 255);
  const noise = { width: 1200, height: 1600, channels: 1, data: Buffer.from(Array.from({ length: 1200 * 1600 }, () => Math.floor(Math.random() * 256))) };
  assert.ok(grayPng(noise).length < 260000, 'even a noisy one');
});

const canvasFile = (body, meta) => (m, p) => (/\/files\/\d+$/.test(p) ? { body: { id: '7', display_name: 'handout.pdf', 'content-type': 'application/pdf', size: body.length, updated_at: '2026-10-01T00:00:00Z', url: `${BASE}/files/7/download`, ...meta } } : null);
/** The fake Canvas only answers with text, so the bytes of a file are put in here. */
const serving = (bytes) => (f) => async (url, opts) => (/files\/7\/download/.test(String(url)) ? new Response(bytes, { status: 200 }) : f(url, opts));
const read = async (bytes, args, meta) => {
  const c = await connect({ override: canvasFile(bytes, meta), wrapFetch: serving(bytes) });
  try { return await c.client.callTool({ name: 'read_course_file', arguments: { file_id: '7', ...args } }); } finally { await c.close(); }
};

test('read_course_file shows a scan page by page', async () => {
  const pdf = scannedPdf([gray, gray, gray, color]);
  const first = await read(pdf, {});
  assert.equal(first.isError, undefined);
  assert.equal(first.content.filter((c) => c.type === 'image' && c.mimeType === 'image/png').length, 3);
  assert.match(first.content[0].text, /scan/i);
  assert.equal(JSON.parse(first.content[0].text).next_offset, 3);
  const last = await read(pdf, { offset: 3 });
  assert.equal(last.content.filter((c) => c.type === 'image').length, 1);
  assert.equal(JSON.parse(last.content[0].text).next_offset, undefined);
});

test('a photo is shown as it is, unless it is too big for an answer', async () => {
  const photo = { display_name: 'board.jpg', 'content-type': 'image/jpeg' };
  const r = await read(Buffer.from('jpeg bytes'), {}, photo);
  assert.deepEqual(r.content[1], { type: 'image', data: Buffer.from('jpeg bytes').toString('base64'), mimeType: 'image/jpeg' });
  const big = await read(Buffer.from('x'), {}, { ...photo, size: 4000000 });
  assert.equal(big.isError, true);
  assert.match(big.content[0].text, /4 MB.*download_file/s);
});

test('new pages, files and announcements can be attached to a chat', async () => {
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const file = { id: '7', display_name: 'handout.txt', 'content-type': 'text/plain', size: 20, updated_at: day(1), url: `${BASE}/files/7/download` };
  const c = await connect({
    override: (m, p) => {
      if (/\/courses\/1\/pages$/.test(p)) return { body: [{ url: 'été', title: 'Été', updated_at: day(3), published: true }, { url: 'week-6', title: 'Week 6', updated_at: day(2), published: true }, { url: 'old', title: 'Last year', updated_at: day(300), published: true }] };
      if (/\/courses\/1\/pages\/week-6$/.test(p)) return { body: { url: 'week-6', title: 'Week 6', body: '<p>Photosynthesis</p>' } };
      if (/\/courses\/1\/files$/.test(p)) return { body: [file, { ...file, id: '8', display_name: 'lecture.mp4', 'content-type': 'video/mp4' }] };
      if (decodeURIComponent(p).endsWith('/courses/1/pages/été')) return { body: { url: 'été', title: 'Été', body: '<p>Lecture</p>' } };
      if (/\/files\/7$/.test(p)) return { body: file };
      if (/^\/announcements$/.test(p)) return { body: [{ id: '30', title: 'Room change', context_code: 'course_1', posted_at: day(1) }] };
      if (/\/courses\/1\/discussion_topics\/30$/.test(p)) return { body: { id: '30', title: 'Room change', message: '<p>We meet in B12</p>', posted_at: day(1), user_name: 'Dr. Lee' } };
      if (/\/courses\/2\/files$/.test(p)) return { status: 403, body: {} };
      return null;
    },
    wrapFetch: serving(Buffer.from('Chlorophyll is green.')),
  });
  try {
    const { resources } = await c.client.listResources();
    const uris = resources.map((r) => r.uri);
    for (const uri of ['canvas://courses/1/pages/week-6', 'canvas://courses/1/files/7', 'canvas://courses/1/announcements/30', 'canvas://courses/1/syllabus']) assert.ok(uris.includes(uri), `${uri} in ${uris}`);
    assert.ok(!uris.includes('canvas://courses/1/pages/old'), 'only what changed lately');
    assert.ok(!uris.includes('canvas://courses/1/files/8'), 'only what can be read');
    const text = async (uri) => (await c.client.readResource({ uri })).contents[0].text;
    assert.match(await text('canvas://courses/1/pages/week-6'), /Week 6[^]*page[^]*Photosynthesis/);
    assert.match(await text('canvas://courses/1/pages/%C3%A9t%C3%A9'), /Lecture/, 'page names in other languages work');
    assert.match(await text('canvas://courses/1/files/7'), /handout\.txt[^]*Chlorophyll is green/);
    assert.match(await text('canvas://courses/1/announcements/30'), /Room change[^]*Dr\. Lee[^]*We meet in B12/);
    await assert.rejects(c.client.readResource({ uri: 'canvas://courses/1/pages/..%2F..%2Fusers' }), /isn't a Canvas ID/);
  } finally { await c.close(); }
});
