// Things students asked for that older tools now do: group pages and threads, the course home page, lecture
// transcripts, more kinds of files, what-if scores for a whole course, a GPA over several terms, and replacing a study
// plan. Fake Canvas only.
import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { calculateGpa, calculateScenarios, withScores } from '../../core/grade-calculators.js';
import { captionText, extractFileText } from '../../core/file-text.js';
import { confirmed, connect } from './fake-canvas.js';

const textOf = (r) => r.content.map((c) => c.text || '').join('\n');
const on = (table) => (m, p) => { const hit = table[`${m} ${p}`]; return hit === undefined ? undefined : { body: hit }; };
const read = async (name, body) => (await extractFileText(Buffer.from(body), { name, html2text: (s) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() })).text;
const zip = async (files) => { const z = new JSZip(); for (const [n, b] of Object.entries(files)) z.file(n, b); return z.generateAsync({ type: 'nodebuffer' }); };

test('hints that only repeat the MCP defaults are left out, because every chat pays for them', async () => {
  const { client, close } = await connect();
  try {
    for (const { name, annotations: a } of (await client.listTools()).tools) {
      assert.equal(typeof a.readOnlyHint, 'boolean', name);
      assert.ok(a.openWorldHint !== true && a.idempotentHint !== false, `${name} repeats a default`);
    }
  } finally { await close(); }
});

test('a group\'s discussion and pages can be read like a course\'s', async () => {
  const { client, close } = await connect({ override: on({
    'GET /groups/7/discussion_topics/3': { id: 3, title: 'Who does what' },
    'GET /groups/7/discussion_topics/3/view': { view: [{ id: 1, user_id: 5, message: '<p>I take part two</p>', created_at: '2026-10-01T10:00:00Z' }], participants: [{ id: 5, display_name: 'Alex Example' }] },
    'GET /groups/7/pages/notes': { title: 'Notes', body: '<p>Meet on Friday</p>' },
  }) });
  try {
    assert.match(textOf(await client.callTool({ name: 'get_full_topic_view', arguments: { group_id: '7', topic_id: '3' } })), /I take part two/);
    assert.match(textOf(await client.callTool({ name: 'get_page_content', arguments: { group_id: '7', page_url: 'notes' } })), /Meet on Friday/);
    const neither = await client.callTool({ name: 'get_page_content', arguments: { page_url: 'notes' } });
    assert.ok(neither.isError);
    assert.match(textOf(neither), /course_id or group_id/);
  } finally { await close(); }
});

test('without a page name, the course\'s home page is read', async () => {
  const { client, close } = await connect({ override: on({ 'GET /courses/1/front_page': { title: 'Welcome', body: '<p>Week 6: read chapter 9</p>' } }) });
  try { assert.match(textOf(await client.callTool({ name: 'get_page_content', arguments: { course_id: '1' } })), /read chapter 9/); } finally { await close(); }
});

test('the groups of a course you could join are listed with their size and whether they are open', async () => {
  const { client, close } = await connect({ override: on({ 'GET /courses/1/groups': [{ id: 7, name: 'Lab group B', members_count: 3, max_membership: 4, join_level: 'parent_context_auto_join' }] }) });
  try {
    const text = textOf(await client.callTool({ name: 'list_my_groups', arguments: { course_id: '1' } }));
    for (const part of ['Lab group B', '"members_count":3', '"max_membership":4', 'parent_context_auto_join']) assert.ok(text.replace(/": /g, '":').includes(part), part);
  } finally { await close(); }
});

const VTT = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n<v Prof>Welcome back.\n\n2\n00:00:04.000 --> 00:00:08.000\nToday: osmosis.\n\n3\n01:02:10.000 --> 01:02:12.000\nSee you Friday.\n';

test('captions become a transcript with a time every few minutes', async () => {
  assert.equal(captionText(VTT), '[0:00:01] Welcome back. Today: osmosis.\n[1:02:10] See you Friday.');
  assert.equal(captionText('1\r\n00:00:01,000 --> 00:00:02,000\r\nHola\r\n'), '[0:00:01] Hola');
  assert.equal(await read('lecture.vtt', VTT), captionText(VTT));
  const { client, close } = await connect({ override: on({ 'GET /media_objects/m-1/media_tracks': [{ id: 1, locale: 'es', content: 'x' }, { id: 2, locale: 'en', content: VTT }] }) });
  try {
    const text = textOf(await client.callTool({ name: 'get_media_captions', arguments: { media_id: 'm-1', max_chars: 40 } }));
    assert.match(text, /Welcome back/);
    assert.doesNotMatch(text, /-->/);
    assert.match(text, /"next_offset": ?40/);
    assert.match(text, /"es"/, 'says which other languages there are');
  } finally { await close(); }
});

test('notebooks, spreadsheets, RTF, OpenDocument and e-books are read', async () => {
  assert.equal(await read('lab.ipynb', JSON.stringify({ cells: [{ cell_type: 'markdown', source: ['# Lab 1\n', 'Fit a line'] }, { cell_type: 'code', source: 'print(2)', outputs: [{ text: ['2\n'] }, { data: { 'text/plain': '<Figure>' } }] }] })),
    '# Lab 1\nFit a line\n\n[code]\nprint(2)\n[result]\n2\n<Figure>');
  assert.equal(await read('essay.rtf', String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}{\*\generator Word;}\f0 Caf\'e9 \b bold\b0\par Second \u8211? line \{ok\}}`), 'Café bold\nSecond – line {ok}');
  const xlsx = await zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Grades &amp; dates" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><r><t>Due </t></r><r><t>date</t></r></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="170" formatCode="d mmm yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Lab</t></is></c><c r="B2"/><c r="C2" s="1"><v>46357</v></c></row></sheetData></worksheet>',
  });
  assert.equal(await read('plan.xlsx', xlsx), '--- Sheet: Grades & dates ---\nName |  | Due date\nLab |  | 2026-12-01');
  const odt = await zip({ 'content.xml': '<office:document-content><office:body><office:text><text:h>Title</text:h><text:p>One<text:tab/>two &amp; <text:span>three</text:span></text:p></office:text></office:body></office:document-content>' });
  assert.equal(await read('notes.odt', odt), 'Title\nOne\ttwo & three');
  const ods = await zip({ 'content.xml': '<table:table table:name="S1"><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1000"/><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row></table:table>' });
  assert.equal(await read('sheet.ods', ods), 'a |  | b');
  const epub = await zip({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>',
    'OEBPS/book.opf': '<package><manifest><item id="b" href="two.xhtml"/><item id="a" href="one%201.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
    'OEBPS/one 1.xhtml': '<p>First</p>', 'OEBPS/two.xhtml': '<p>Second</p>',
  });
  assert.equal(await read('book.epub', epub), 'First\n\nSecond');
});

test('a crafted spreadsheet full of unfinished cells is read in moments', async () => {
  const bad = await zip({ 'xl/workbook.xml': '<sheets><sheet name="a" r:id="r"/></sheets>', 'xl/_rels/workbook.xml.rels': '<Relationship Id="r" Target="worksheets/s.xml"/>', 'xl/worksheets/s.xml': `<row>${'<c r="A1">'.repeat(400000)}</row>` });
  const start = Date.now();
  await read('bad.xlsx', bad).catch(() => {});
  assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
});

const groups = () => [{ name: 'Labs', group_weight: 40, assignments: [{ id: 1, name: 'Lab 1', points_possible: 10, submission: { score: 5, workflow_state: 'graded' } }, { id: 2, name: 'Lab 2', points_possible: 10 }] },
  { name: 'Exams', group_weight: 60, assignments: [{ id: 3, name: 'Final', points_possible: 200 }] }];

test('several pretend scores at once, by name or ID, in points or percent, without writing to Canvas', async () => {
  const { groups: pretend, used, unknown } = withScores(groups(), { 'lab 2': 10, 3: '85%', Quiz: 5 });
  assert.equal(calculateScenarios(pretend, { weighted: true }).current_percent, 81); // labs 15/20 = 75% of 40, final 85% of 60
  assert.deepEqual(used, ['Lab 2: 10 of 10', 'Final: 170 of 200']);
  assert.deepEqual(unknown, ['Quiz']);
  assert.equal(calculateScenarios(groups(), { weighted: true }).current_percent, 50, 'the real scores are untouched');
  const calls = [];
  const { client, close } = await connect({ calls });
  try {
    const text = textOf(await client.callTool({ name: 'final_grade_scenarios', arguments: { course_id: '1', scores: { Exam: 90 } } }));
    assert.match(text, /Exam: 90 of 100/);
    assert.ok(calls.every((c) => c.method === 'GET'));
  } finally { await close(); }
});

test('GPA: earlier terms, a course left out, and a school\'s own points', () => {
  const rows = [{ course_id: 1, course: 'Biology', grade: 'A+' }, { course_id: 2, course: 'Choir', grade: 'C' }];
  const r = calculateGpa(rows, { leaveOut: ['choir'], scale: { 'A+': 4.33 }, earlierGpa: 3, earlierCredits: 30 });
  assert.equal(r.gpa, 4.33);
  assert.equal(r.gpa_with_earlier_terms, 3.12); // (4.33 * 3 + 3 * 30) / 33
  assert.deepEqual(r.excluded, [{ course: 'Choir', reason: 'You asked to leave it out' }]);
  assert.match(r.scale, /your school's points/);
});

test('planning again replaces the study blocks made before, and nothing else', async () => {
  const calls = [];
  const mark = 'Study block planned with your AI assistant.';
  const { client, close } = await connect({ calls, override: on({ 'GET /calendar_events': [{ id: 11, title: 'Study: HW', description: `<p>${mark}</p>`, start_at: '2030-01-01T10:00:00Z' }, { id: 12, title: 'Dentist', description: 'my own', start_at: '2030-01-02T10:00:00Z' }] }) });
  try {
    const args = { blocks: [], replace: true };
    const first = await client.callTool({ name: 'schedule_study_plan', arguments: args });
    assert.match(textOf(first), /Study: HW/);
    assert.doesNotMatch(textOf(first), /Dentist/);
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
    await confirmed(client, 'schedule_study_plan', args);
    assert.deepEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.path), ['/calendar_events/11']);
    const nothing = await client.callTool({ name: 'schedule_study_plan', arguments: { blocks: [] } });
    assert.ok(nothing.isError);
  } finally { await close(); }
});

test('prompts for exams, flashcards, lectures, discussions, falling behind, a new term, group work, reviews and parents', async () => {
  const { client, close } = await connect();
  try {
    const { prompts } = await client.listPrompts();
    for (const name of ['when_are_my_exams', 'make_flashcards', 'summarize_lecture', 'help_me_reply', 'where_do_i_start', 'start_of_term', 'group_project', 'peer_review', 'summary_for_parent']) {
      const p = prompts.find((x) => x.name === name);
      assert.ok(p?.title && p?.description, name);
    }
    for (const p of prompts) {
      const args = Object.fromEntries((p.arguments || []).filter((a) => a.required).map((a) => [a.name, 'x']));
      const text = (await client.getPrompt({ name: p.name, arguments: args })).messages[0].content.text;
      assert.match(text, /language I write in/, `${p.name} answers in the student's language`);
    }
    const reply = (await client.getPrompt({ name: 'help_me_reply', arguments: { course: 'History', topic: 'Week 3' } })).messages[0].content.text;
    assert.match(reply, /let me write/i);
  } finally { await close(); }
});
