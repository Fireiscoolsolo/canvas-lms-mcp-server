// The ready-made prompts in the AI app's prompt menu. profiles.test.js checks that every tool a prompt names is in
// its needs; these check what the study prompts ask the AI to do. Fake Canvas only.
import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { connect } from './fake-canvas.js';

const said = async (client, name, args) => (await client.getPrompt({ name, arguments: args })).messages.map((m) => m.content.text).join('\n');

test('the four study prompts are offered with a title and a description', async () => {
  const { client, close } = await connect();
  try {
    const list = (await client.listPrompts()).prompts;
    for (const name of ['quiz_me', 'check_my_draft', 'weekly_review', 'feedback_review']) {
      const p = list.find((x) => x.name === name);
      assert.ok(p?.title && p?.description, name);
    }
  } finally { await close(); }
});

test('quiz_me asks one question at a time from the course\'s own material and waits for an answer', async () => {
  const { client, close } = await connect();
  try {
    const text = await said(client, 'quiz_me', { course: 'Biology 101', topic: 'cell membranes' });
    assert.match(text, /cell membranes/);
    assert.match(text, /Biology 101/);
    assert.match(text, /one question at a time/i);
    assert.match(text, /wait for my answer/i);
    assert.match(text, /read_course_file/);
    assert.match(await said(client, 'quiz_me', { course: 'Biology 101' }), /most recent module/i, 'no topic means the latest material');
  } finally { await close(); }
});

test('check_my_draft compares a pasted draft with the instructions and rubric, and never rewrites it', async () => {
  const { client, close } = await connect();
  try {
    const text = await said(client, 'check_my_draft', { course: 'English 2', assignment: 'Essay 2' });
    assert.match(text, /Essay 2/);
    assert.match(text, /assignment_brief/);
    assert.match(text, /paste/i);
    assert.match(text, /do not rewrite/i);
  } finally { await close(); }
});

test('weekly_review and feedback_review start from recent feedback', async () => {
  const { client, close } = await connect();
  try {
    const week = await said(client, 'weekly_review', {});
    assert.match(week, /recent_feedback/);
    assert.match(week, /get_week_ahead/);
    assert.match(week, /one thing/i);
    const fb = await said(client, 'feedback_review', { course: 'Chemistry' });
    assert.match(fb, /Chemistry/);
    assert.match(fb, /recent_feedback/);
    assert.match(fb, /keeps coming up/i);
  } finally { await close(); }
});

test('on_track_to_pass hands over the passing mark, and grade_check ranks one course at a time', async () => {
  const { client, close } = await connect();
  try {
    assert.match(await said(client, 'on_track_to_pass', { passing: '70' }), /targets: \[70\]/);
    assert.match(await said(client, 'grade_check', {}), /two lowest courses/);
  } finally { await close(); }
});

test('the study prompts read a whole module at once where that tool is on', async () => {
  const { client, close } = await connect();
  try {
    for (const [name, args] of [['exam_prep', { course: 'Bio' }], ['quiz_me', { course: 'Bio' }], ['make_flashcards', { course: 'Bio' }]]) assert.match(await said(client, name, args), /read_module/, name);
    assert.match(await said(client, 'exam_prep', { course: 'Bio' }), /couldn't read/);
    assert.match(await said(client, 'where_do_i_start', {}), /list_open_work/);
  } finally { await close(); }
  const small = await connect({ env: { CANVAS_PROFILE: 'essentials' } });
  try { assert.doesNotMatch(await said(small.client, 'quiz_me', { course: 'Bio' }), /read_module/); } finally { await small.close(); }
});

test('a dashboard, a review schedule and a way back up for one course are offered', async () => {
  const { client, close } = await connect();
  try {
    const page = await said(client, 'dashboard', {});
    assert.match(page, /get_all_grades/);
    assert.match(page, /one page/i);
    const review = await said(client, 'remember_it', { course: 'Bio', topic: 'Week 6' });
    assert.match(review, /1, 3, 7, 14, 30 and 60 days/);
    assert.match(review, /create_planner_note.*only if I say yes/s);
    const up = await said(client, 'grade_recovery', { course: 'Bio' });
    assert.match(up, /can still be handed in/i);
    assert.match(up, /Bio/);
  } finally { await close(); }
});

test('the README names every prompt', async () => {
  const { client, close } = await connect();
  try {
    const { prompts } = await client.listPrompts();
    const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    assert.deepEqual(prompts.map((p) => p.title).filter((title) => !readme.includes(`*${title}*`)), []);
  } finally { await close(); }
});
