// The grade answers must agree with Canvas: weights, dropped scores, closed and excused work, extra credit, periods.
import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateGpa, calculateGradeBreakdown, calculateNeededScore, calculateScenarios, gradeTrend } from '../../core/grade-calculators.js';
import { connect } from './fake-canvas.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const done = (score, points = 100, more = {}) => ({ id: String(Math.random()), name: 'Done', points_possible: points, submission: { score, workflow_state: 'graded' }, ...more });
const open = (points = 100, more = {}) => ({ id: String(Math.random()), name: 'Open', points_possible: points, submission: { score: null, workflow_state: 'unsubmitted' }, ...more });
const need = (groups, target, opts = {}) => calculateNeededScore(groups, target, '1', { now: NOW, ...opts });

test('the needed score follows group weights, not raw points', () => {
  const groups = [{ name: 'Homework', group_weight: 20, assignments: [done(900, 900)] }, { name: 'Final', group_weight: 80, assignments: [open(100)] }];
  const r = need(groups, 90);
  assert.equal(r.required_average_on_remaining_percent, 87.5);
  assert.equal(r.verdict, 'Reachable.');
  assert.equal(calculateScenarios(groups, { now: NOW, cutoffs: [['90%', 90]] }).to_get_each_letter[0].required_average_percent, 87.5);
});

test('old weights are ignored when the teacher switched weighting off', () => {
  const groups = [{ name: 'A', group_weight: 90, assignments: [done(100, 100)] }, { name: 'B', group_weight: 10, assignments: [done(10, 100)] }];
  assert.equal(calculateScenarios(groups, { now: NOW, weighted: false }).current_percent, 55);
  assert.equal(calculateScenarios(groups, { now: NOW, weighted: true }).current_percent, 91);
  assert.equal(calculateGradeBreakdown(groups, groups.flatMap((g) => g.assignments.map((a) => ({ assignment_id: a.id, ...a.submission }))), { name: 'C', apply_assignment_group_weights: false }).weighting, 'total points');
});

test('dropped scores are dropped, except the ones that may never be', () => {
  const quizzes = [done(100), done(100), done(0)];
  assert.equal(calculateScenarios([{ name: 'Quizzes', rules: { drop_lowest: 1 }, assignments: quizzes }], { now: NOW }).current_percent, 100);
  assert.equal(calculateScenarios([{ name: 'Quizzes', rules: { drop_highest: 1 }, assignments: quizzes }], { now: NOW }).current_percent, 50);
  assert.equal(calculateScenarios([{ name: 'Quizzes', rules: { drop_lowest: 1, never_drop: [quizzes[2].id] }, assignments: quizzes }], { now: NOW }).current_percent, 50);
  // Never drops the last score, and picks the one that helps most when points differ: 1/2 costs less than 40/100.
  assert.equal(calculateScenarios([{ name: 'Quizzes', rules: { drop_lowest: 5 }, assignments: [done(80)] }], { now: NOW }).current_percent, 80);
  assert.equal(calculateScenarios([{ name: 'Mixed', rules: { drop_lowest: 1 }, assignments: [done(1, 2), done(40, 100), done(90, 100)] }], { now: NOW }).current_percent, 89.22);
});

test('a zero that will be dropped does not raise the needed score', () => {
  const r = need([{ name: 'Quizzes', rules: { drop_lowest: 1 }, assignments: [done(100), done(0), open(100)] }], 90);
  assert.equal(r.required_average_on_remaining_percent, 80); // (100 + 80) / 2, with the 0 dropped
});

test('closed work that was never handed in counts as zero and is named', () => {
  const groups = [{ name: 'All', assignments: [done(50), open(100, { name: 'Closed essay', lock_at: '2026-09-10T00:00:00Z' })] }];
  const r = need(groups, 70);
  assert.equal(r.points_remaining, 0);
  assert.equal(r.verdict, 'Not reachable: no work left that can change the grade.');
  assert.deepEqual(r.closed_counted_as_zero, ['Closed essay']);
  // Handed in before it closed, or done on paper: still to be graded.
  assert.equal(need([{ assignments: [open(100, { lock_at: '2026-09-10T00:00:00Z', submission: { submitted_at: '2026-09-09T00:00:00Z' } })] }], 70).points_remaining, 100);
  assert.equal(need([{ assignments: [open(100, { lock_at: '2026-09-10T00:00:00Z', submission_types: ['on_paper'] })] }], 70).points_remaining, 100);
});

test('weights above 100 are extra credit, and below 100 are scaled up', () => {
  const extra = [{ name: 'Work', group_weight: 100, assignments: [done(90)] }, { name: 'Extra', group_weight: 10, assignments: [done(10, 10)] }];
  assert.equal(calculateScenarios(extra, { now: NOW }).current_percent, 100);
  const early = [{ name: 'Homework', group_weight: 50, assignments: [done(90)] }, { name: 'Final', group_weight: 50, assignments: [open(100)] }];
  assert.equal(calculateScenarios(early, { now: NOW }).current_percent, 90);
});

test('the breakdown names excused and paper work, applies drops, and adds up to the grade', () => {
  const groups = [
    { id: '1', name: 'Homework', group_weight: 50, rules: { drop_lowest: 1 }, assignments: [{ id: '1', name: 'HW1', points_possible: 100 }, { id: '2', name: 'HW2', points_possible: 100 }, { id: '3', name: 'HW3', points_possible: 100 }] },
    { id: '2', name: 'Tests', group_weight: 50, assignments: [{ id: '4', name: 'Paper test', points_possible: 100, submission_types: ['on_paper'], due_at: '2026-10-01T00:00:00Z' }] },
  ];
  const subs = [{ assignment_id: '1', score: 90, workflow_state: 'graded' }, { assignment_id: '2', score: 20, workflow_state: 'graded' }, { assignment_id: '3', excused: true }];
  const r = calculateGradeBreakdown(groups, subs, { name: 'Bio', enrollments: [{ computed_current_score: 90 }] }, { now: NOW });
  assert.deepEqual(r.groups[0].assignments.map((a) => a.status), ['graded', 'graded, dropped', 'excused']);
  assert.equal(r.groups[1].assignments[0].status, 'done on paper or in class, not graded yet');
  assert.equal(r.groups[0].group_percent, 90);
  assert.equal(r.groups[0].adds_to_current_grade, 90);
  assert.equal(r.current_percent_from_groups, 90);
  assert.equal(r.check, undefined);
  const off = calculateGradeBreakdown(groups, subs, { name: 'Bio', enrollments: [{ computed_current_score: 71 }] }, { now: NOW });
  assert.match(off.check, /Canvas says 71/);
});

test('GPA: pass/fail left out, estimates labelled, wrong names reported, no bonus on an F', () => {
  const rows = [{ course_id: '1', course: 'Maths', score: 75, grade: null }, { course_id: '2', course: 'PE', score: 100, grade: 'Pass' }, { course_id: '3', course: 'AP Art', score: 40, grade: 'F' }, { course_id: '4', course: 'Odd', score: -3 }];
  const r = calculateGpa(rows, { credits: { Biologie: 1, Maths: 4 }, extraPoints: { 'AP Art': 1 } });
  assert.deepEqual(r.courses.map((c) => [c.course, c.letter, c.points, c.source]), [['Maths', 'C', 2, 'estimated from the percentage'], ['AP Art', 'F', 0, 'canvas'], ['Odd', 'F', 0, 'estimated from the percentage']]);
  assert.match(r.excluded[0].reason, /"PASS" isn't a letter grade/);
  assert.deepEqual(r.not_matched, ['Biologie']);
  assert.match(r.note, /AP Art, Odd/);
  assert.equal(calculateGpa([{ course: 'X', score: 89.996 }]).courses[0].letter, 'A-');
});

test('the grade trend compares recent work with the work before it, by due date', () => {
  const rows = (scores) => scores.map((s, i) => ({ score: s, points: 100, date: `2026-10-${String(i + 1).padStart(2, '0')}` }));
  assert.equal(gradeTrend(rows([100, 70, 75, 80, 85, 90])).trend, 'improving');
  assert.equal(gradeTrend(rows([60, 90, 88, 85, 70, 65])).trend, 'declining');
  assert.equal(gradeTrend(rows([80, 80, 81])).trend, 'steady');
  assert.equal(gradeTrend(rows([80])).trend, 'not enough graded work yet');
});

test('grade tools: the course decides about weights, and the current grading period is shown', async () => {
  const groups = [{ id: '1', name: 'A', group_weight: 90, assignments: [done(100)] }, { id: '2', name: 'B', group_weight: 10, assignments: [done(10)] }];
  const seen = [];
  const { client, close } = await connect({ override: (m, p, u) => {
    if (/assignment_groups$/.test(p)) { seen.push(u.searchParams.get('grading_period_id')); return { body: groups }; }
    if (/^\/courses\/1$/.test(p)) return { body: { id: '1', name: 'Bio', apply_assignment_group_weights: false, grading_standard_id: '77' } };
    if (/grading_standards$/.test(p)) return { body: [] };
    if (p === '/courses') return { body: [{ id: '1', name: 'Bio', enrollments: [{ type: 'student', computed_current_score: 71, computed_final_score: 31, current_grading_period_title: 'Q2', current_period_computed_current_score: 93 }] }] };
    return undefined;
  } });
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return r.content[0].text; };
  const scenarios = await call('final_grade_scenarios', { course_id: '1', grading_period_id: '5' });
  assert.match(scenarios, /"current_percent":\s*55/);
  assert.match(scenarios, /has its own scale, and Canvas didn't share it/);
  assert.equal(seen[0], '5');
  assert.match(await call('compute_needed_score', { course_id: '1', target_percent: 50 }), /"current_percent":\s*55/);
  const grades = await call('get_all_grades');
  assert.match(grades, /"grading_period":\s*"Q2"/);
  assert.match(grades, /"grading_period_score":\s*93/);
  assert.match(grades, /counts everything not graded yet as zero/);
  await close();
});
