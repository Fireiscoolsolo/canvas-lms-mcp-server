// Pure grade math used by the grade tools in core/tools/grades.js. No Canvas calls here, so it can be unit tested.
// The rules (weights, dropped scores, excused and closed work) follow Canvas's own grade calculator.

const isGraded = (s) => Boolean(s) && s.score !== null && s.score !== undefined && s.workflow_state === 'graded';
const round = (n) => (n === null || n === undefined ? null : Number(n.toFixed(2)));
const total = (items, key) => items.reduce((t, i) => t + i[key], 0);

/** Whether a course weights its groups. The course decides: Canvas keeps old weights after weighting is switched off. */
export const isWeighted = (groups, course) => course?.apply_assignment_group_weights ?? groups.some((g) => Number(g.group_weight) > 0);

const outsideCanvas = (asg) => (asg.submission_types || []).some((t) => ['on_paper', 'none'].includes(t));

/**
 * Where one assignment stands: 'uncounted' (left out of the grade), 'excused', 'graded', 'closed' (never handed in and
 * no longer possible, so it counts as zero) or 'open' (points can still be earned).
 */
export function standing(asg, sub = asg.submission, now = Date.now()) {
  if (asg.omit_from_final_grade || asg.published === false) return 'uncounted';
  if (sub?.excused) return 'excused';
  if (isGraded(sub)) return 'graded';
  if (asg.lock_at && Date.parse(asg.lock_at) < now && !sub?.submitted_at && !outsideCanvas(asg)) return 'closed';
  return 'open';
}

/** The `count` items that together give the best (or worst) percentage, next to the ones that always count. */
function keepBy(items, always, count, best) {
  if (count >= items.length) return items;
  const ratio = (kept) => { const all = [...kept, ...always]; const p = total(all, 'points'); return p > 0 ? total(all, 'score') / p : 0; };
  let kept = items.slice(0, count);
  // Each round ranks by how far an item is above the current percentage, which settles on the best set within a few rounds.
  for (let i = 0, q = ratio(kept); i < 50; i++) {
    kept = [...items].sort((a, b) => ((b.score - q * b.points) - (a.score - q * a.points)) * (best ? 1 : -1)).slice(0, count);
    const next = ratio(kept);
    if (Math.abs(next - q) < 1e-12) break;
    q = next;
  }
  return kept;
}

/** Apply a group's drop rules to scored items [{ id, score, points }]. At least one score always stays. */
export function applyDrops(items, rules) {
  const never = new Set((rules?.never_drop || []).map(String));
  const always = items.filter((i) => never.has(String(i.id)));
  const pool = items.filter((i) => !never.has(String(i.id)));
  let lowest = Number(rules?.drop_lowest || 0);
  let highest = Number(rules?.drop_highest || 0);
  if (!pool.length || (!lowest && !highest)) return items;
  if (lowest >= pool.length) lowest = pool.length - 1;
  if (lowest + highest >= pool.length) highest = 0;
  const kept = keepBy(keepBy(pool, always, pool.length - lowest, true), always, pool.length - lowest - highest, false);
  return items.filter((i) => always.includes(i) || kept.includes(i));
}

/** The course percentage from [{ weight, items }]. Weights below 100 are scaled up; above 100 they are extra credit. */
function coursePercent(groups, weighted) {
  if (!weighted) {
    const all = groups.flatMap((g) => g.items);
    const p = total(all, 'points');
    return p > 0 ? (total(all, 'score') / p) * 100 : null;
  }
  const counting = groups.map((g) => ({ weight: g.weight, score: total(g.items, 'score'), points: total(g.items, 'points') })).filter((g) => g.points > 0 && g.weight > 0);
  const w = total(counting, 'weight');
  if (!w) return null;
  return counting.reduce((t, g) => t + (g.score / g.points) * g.weight, 0) * (w < 100 ? 100 / w : 1);
}

/** About how much of the course grade each assignment is worth, in percent: Map(assignment id -> percent). */
export function gradeShares(groups, course) {
  const weighted = isWeighted(groups, course);
  const counts = (a) => !a.omit_from_final_grade && a.published !== false && Number(a.points_possible) > 0;
  const pts = (xs) => xs.reduce((t, a) => t + Number(a.points_possible), 0);
  const all = pts(groups.flatMap((g) => (g.assignments || []).filter(counts)));
  const shares = new Map();
  for (const g of groups) {
    const own = (g.assignments || []).filter(counts);
    for (const a of own) {
      const share = weighted ? (Number(g.group_weight || 0) * a.points_possible) / pts(own) : (a.points_possible / all) * 100;
      if (share > 0) shares.set(String(a.id), share);
    }
  }
  return shares;
}

/** Per-group breakdown of a course grade, from assignment groups, your submissions and the course record. */
export function calculateGradeBreakdown(groups, subs, course, { now = Date.now(), period } = {}) {
  const byAssignment = new Map(subs.map((s) => [String(s.assignment_id), s]));
  const weighted = isWeighted(groups, course);
  const rows = groups.map((g) => {
    const all = (g.assignments || []).map((asg) => {
      const s = byAssignment.get(String(asg.id)) ?? asg.submission;
      return { asg, s, where: standing(asg, s, now) };
    });
    const scored = all.filter((x) => x.where === 'graded').map((x) => ({ id: x.asg.id, score: Number(x.s.score), points: Number(x.asg.points_possible || 0) }));
    const kept = applyDrops(scored, g.rules);
    const status = ({ asg, s, where }) => {
      if (where === 'excused') return 'excused';
      if (isGraded(s)) return where === 'uncounted' ? 'graded, not counted' : kept.some((k) => k.id === asg.id) ? 'graded' : 'graded, dropped';
      if (s?.submitted_at) return 'submitted, ungraded';
      if (s?.missing) return 'missing';
      if (outsideCanvas(asg)) return asg.due_at && Date.parse(asg.due_at) < now ? 'done on paper or in class, not graded yet' : 'on paper or in class';
      return where === 'closed' ? 'closed, not submitted' : 'not submitted';
    };
    return { g, items: kept, weight: Number(g.group_weight || 0), all, status };
  });
  const current = coursePercent(rows, weighted);
  const counting = rows.filter((r) => total(r.items, 'points') > 0 && r.weight > 0);
  const w = total(counting, 'weight');
  const e = (course.enrollments || []).find((x) => x.type === 'student') || (course.enrollments || [])[0] || {};
  const inPeriod = period && String(e.current_grading_period_id) === String(period);
  const reported = period
    ? { score: inPeriod ? e.current_period_computed_current_score : undefined, grade: inPeriod ? e.current_period_computed_current_grade : undefined, final: inPeriod ? e.current_period_computed_final_score : undefined, finalGrade: inPeriod ? e.current_period_computed_final_grade : undefined }
    : { score: e.computed_current_score, grade: e.computed_current_grade, final: e.computed_final_score, finalGrade: e.computed_final_grade };
  const gap = current !== null && typeof reported.score === 'number' && Math.abs(current - reported.score) > 1;
  return {
    course: course.name, weighting: weighted ? 'weighted by assignment group' : 'total points',
    canvas_reported_current: { score: reported.score, grade: reported.grade },
    canvas_reported_final: { score: reported.final, grade: reported.finalGrade },
    current_percent_from_groups: round(current),
    ...(gap ? { check: `Canvas says ${reported.score}, and these groups add up to ${round(current)}. Trust Canvas: a grade may be hidden or changed by the teacher.` } : {}),
    groups: rows.map(({ g, items, weight, all, status }) => {
      const earned = total(items, 'score'), possible = total(items, 'points');
      const pct = possible > 0 ? (earned / possible) * 100 : null;
      const share = weighted && pct !== null ? (pct / 100) * weight : null;
      return {
        group: g.name, group_id: g.id, weight_percent: weighted ? g.group_weight : null, drop_rules: g.rules,
        graded_points_earned: earned, graded_points_possible: possible, group_percent: round(pct),
        weighted_contribution: round(share), adds_to_current_grade: share === null ? null : round(w < 100 && w > 0 ? (share * 100) / w : share),
        assignments: all.map((x) => ({ assignment_id: x.asg.id, name: x.asg.name, points_possible: x.asg.points_possible, score: x.s?.score ?? null, status: status(x), due_at: x.asg.due_at })),
      };
    }),
    note: 'current = graded work only. final = counts everything not graded yet as zero, so it looks low until the end. Dropped scores are left out of the group percentages. While a group has no grades yet, Canvas spreads its weight over the others; adds_to_current_grade shows that.',
  };
}

/** Average needed on the remaining work to reach targetPercent, by the same math as calculateScenarios. */
export function calculateNeededScore(groups, targetPercent, courseId, { now = Date.now(), weighted = isWeighted(groups) } = {}) {
  const r = calculateScenarios(groups, { cutoffs: [[`${targetPercent}%`, targetPercent]], levels: [], now, weighted });
  const { required_average_percent: average, verdict } = r.to_get_each_letter[0];
  const all = groups.flatMap((g) => g.assignments || []).map((asg) => ({ asg, where: standing(asg, asg.submission, now) }));
  const graded = all.filter((x) => x.where === 'graded');
  const remaining = all.filter((x) => x.where === 'open' && Number(x.asg.points_possible || 0) > 0);
  const points = (xs) => xs.reduce((t, x) => t + Number(x.asg.points_possible || 0), 0);
  return {
    course_id: courseId, weighting: r.weighting,
    points_earned: graded.reduce((t, x) => t + Number(x.asg.submission.score), 0), points_graded_so_far: points(graded), points_remaining: points(remaining),
    total_points_in_course: points(all.filter((x) => ['graded', 'open', 'closed'].includes(x.where))),
    current_percent: r.current_percent,
    target_percent: targetPercent,
    required_average_on_remaining_percent: average,
    verdict: verdict.startsWith('Out of reach: no work left') ? 'Not reachable: no work left that can change the grade.'
      : verdict.startsWith('Out of reach') ? 'Not reachable even with perfect scores on everything remaining.' : verdict,
    remaining_items: remaining.map((x) => ({ name: x.asg.name, points: Number(x.asg.points_possible), due_at: x.asg.due_at })),
    closed_counted_as_zero: r.closed_counted_as_zero,
    caveat: r.caveat,
  };
}

/**
 * The course as if these scores were in. scores: { assignment name or ID: points, or a percentage like "85%" }.
 * Returns { groups, used, unknown }; the groups passed in stay as they are.
 */
export function withScores(groups, scores) {
  const left = new Set(Object.keys(scores));
  const used = [];
  const pretend = groups.map((g) => ({ ...g, assignments: (g.assignments || []).map((asg) => {
    const key = Object.keys(scores).find((k) => k === String(asg.id)) ?? Object.keys(scores).find((k) => k.trim().toLowerCase() === String(asg.name).trim().toLowerCase());
    if (key === undefined) return asg;
    const value = String(scores[key]).trim();
    const score = value.endsWith('%') ? (parseFloat(value) / 100) * Number(asg.points_possible || 0) : Number(value);
    if (!Number.isFinite(score)) return asg;
    left.delete(key);
    used.push(`${asg.name}: ${round(score)} of ${asg.points_possible}`);
    return { ...asg, submission: { score, workflow_state: 'graded' } };
  }) }));
  return { groups: pretend, used, unknown: [...left] };
}

/** Shapes Canvas's what-if response. Accepts `grades` as either an array or a single object. */
export function formatWhatIfGrade(response, score) {
  const g = Array.isArray(response?.grades) ? response.grades[0] : response?.grades;
  return {
    tested_score: score,
    resulting_current: g?.current, resulting_final: g?.final,
    current_by_group: g?.current_groups, final_by_group: g?.final_groups,
    submission: response?.submission,
    note: 'This is a what-if only. Call reset_what_if_grades to clear it.',
  };
}

// Standard US 4.0 scale. Letters Canvas shows (from a course's grading scheme) win over the percent cutoffs.
const LETTER_POINTS = { 'A+': 4.0, A: 4.0, 'A-': 3.7, 'B+': 3.3, B: 3.0, 'B-': 2.7, 'C+': 2.3, C: 2.0, 'C-': 1.7, 'D+': 1.3, D: 1.0, 'D-': 0.7, F: 0 };
const PERCENT_CUTOFFS = [[93, 'A'], [90, 'A-'], [87, 'B+'], [83, 'B'], [80, 'B-'], [77, 'C+'], [73, 'C'], [70, 'C-'], [67, 'D+'], [63, 'D'], [60, 'D-'], [0, 'F']];

export function letterFromPercent(pct) {
  const shown = Math.max(0, Number(Number(pct).toFixed(2))); // the number Canvas shows is the number that counts
  return PERCENT_CUTOFFS.find(([min]) => shown >= min)[1];
}

/** The key in a per-course setting that names this course by ID, name or code, ignoring case. */
function keyFor(map, row) {
  const names = [row.course_id, row.course, row.code].filter(Boolean).map((k) => String(k).trim().toLowerCase());
  return Object.keys(map || {}).find((k) => names.includes(k.trim().toLowerCase()));
}

/**
 * GPA across courses on a 4.0 scale, weighted by credit hours.
 * rows: [{ course_id, course, code, score (percent), grade (letter or null) }]
 * credits / what_if / extra_points: maps keyed by course ID, name or code. what_if values are a letter or a percent.
 */
export function calculateGpa(rows, { credits, defaultCredits = 3, whatIf, extraPoints, leaveOut = [], scale, earlierGpa, earlierCredits } = {}) {
  const points = { ...LETTER_POINTS, ...Object.fromEntries(Object.entries(scale || {}).map(([l, p]) => [l.trim().toUpperCase(), Number(p)])) };
  const out = Object.fromEntries(leaveOut.map((k) => [k, true]));
  const counted = [];
  const excluded = [];
  const guessedCredits = [];
  const matched = new Set();
  const lookup = (map, row) => { const k = keyFor(map, row); if (k === undefined) return undefined; matched.add(k); return map[k]; };
  for (const r of rows) {
    if (lookup(out, r)) { excluded.push({ course: r.course, reason: 'You asked to leave it out' }); continue; }
    const override = lookup(whatIf, r);
    const creditHours = lookup(credits, r);
    const extra = Number(lookup(extraPoints, r) || 0);
    let letter;
    let source = 'canvas';
    if (override !== undefined) {
      source = 'what-if';
      letter = typeof override === 'number' || /^\d+(\.\d+)?%?$/.test(String(override).trim())
        ? letterFromPercent(parseFloat(override))
        : String(override).trim().toUpperCase();
    } else if (r.grade) {
      letter = String(r.grade).trim().toUpperCase(); // P, Pass or Complete isn't on the scale and is left out below
    } else if (typeof r.score === 'number') {
      letter = letterFromPercent(r.score);
      source = 'estimated from the percentage';
    }
    if (!letter || points[letter] === undefined) {
      excluded.push({ course: r.course, reason: letter ? `"${letter}" isn't a letter grade on the ${scale ? 'scale' : '4.0 scale'}` : 'No grade shown yet' });
      continue;
    }
    if (creditHours === undefined) guessedCredits.push(r.course);
    const bonus = letter === 'F' ? 0 : extra; // extra points for an honors or AP course need a passing grade
    counted.push({ course: r.course, score: r.score ?? null, letter, points: points[letter] + bonus, credits: Number(creditHours ?? defaultCredits), source });
  }
  const totalCredits = total(counted, 'credits');
  const gpa = totalCredits ? counted.reduce((s, c) => s + c.points * c.credits, 0) / totalCredits : null;
  const notMatched = [...new Set([credits, whatIf, extraPoints, out].flatMap((m) => Object.keys(m || {})))].filter((k) => !matched.has(k));
  const notes = [
    guessedCredits.length ? `${guessedCredits.length === counted.length ? 'Every course counts' : `These count`} as ${defaultCredits} credits${guessedCredits.length === counted.length ? '' : `, because no credits were given: ${guessedCredits.join(', ')}`}. Pass credits per course for an exact GPA.` : null,
    counted.some((c) => c.source.startsWith('estimated')) ? 'Letters marked "estimated" use the common 93/90/87 scale. A school with another scale gives another GPA.' : null,
  ].filter(Boolean).join(' ');
  return {
    gpa: round(gpa),
    gpa_with_earlier_terms: gpa !== null && earlierGpa !== undefined && earlierCredits ? round((gpa * totalCredits + earlierGpa * earlierCredits) / (totalCredits + earlierCredits)) : undefined,
    scale: scale ? '4.0 scale with your school\'s points' : extraPoints && Object.keys(extraPoints).length ? '4.0 scale with extra points (weighted)' : '4.0 scale (unweighted)',
    total_credits: totalCredits,
    courses: counted,
    excluded,
    not_matched: notMatched.length ? notMatched : undefined,
    note: notes || undefined,
  };
}

const DEFAULT_CUTOFFS = [['A', 90], ['B', 80], ['C', 70], ['D', 60]];

/** Letter cutoffs from a Canvas grading standard ({ grading_scheme: [{ name, value }] }), highest first. */
export function cutoffsFromStandard(standard) {
  const scheme = standard?.grading_scheme || standard?.data;
  if (!Array.isArray(scheme) || !scheme.length) return DEFAULT_CUTOFFS;
  return scheme
    .map((s) => (Array.isArray(s) ? [s[0], Number(s[1]) * 100] : [s.name, Number(s.value) * 100]))
    .filter(([name, min]) => name && Number.isFinite(min) && min > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([name, min]) => [name, Number(min.toFixed(2))]);
}

/**
 * What-if scenarios for a whole course, by Canvas's rules: group weights, dropped scores, excused work left out, and
 * closed work that was never handed in counted as zero.
 *   - projected final grade if you average 100/90/80/70/60% on everything not graded yet
 *   - the average you need on the remaining work for each letter grade
 */
export function calculateScenarios(groups, { cutoffs = DEFAULT_CUTOFFS, levels = [100, 90, 80, 70, 60], now = Date.now(), weighted = isWeighted(groups) } = {}) {
  const closed = [];
  const gs = groups.map((g) => {
    const graded = [], open = [], zero = [];
    for (const asg of g.assignments || []) {
      const points = Number(asg.points_possible || 0);
      const where = standing(asg, asg.submission, now);
      if (where === 'graded') graded.push({ id: asg.id, score: Number(asg.submission.score), points });
      else if (where === 'open' && points > 0) open.push({ id: asg.id, points });
      else if (where === 'closed' && points > 0) { zero.push({ id: asg.id, score: 0, points }); closed.push(asg.name); }
    }
    return { name: g.name, weight: Number(g.group_weight || 0), rules: g.rules, graded, open, zero };
  });

  // final(s) = projected percent if every remaining point is scored at fraction s. It never falls as s grows.
  const final = (s) => coursePercent(gs.map((g) => ({ weight: g.weight, items: applyDrops([...g.graded, ...g.zero, ...g.open.map((o) => ({ ...o, score: s * o.points }))], g.rules) })), weighted);
  const current = coursePercent(gs.map((g) => ({ weight: g.weight, items: applyDrops(g.graded, g.rules) })), weighted);
  const remainingPoints = gs.reduce((t, g) => t + total(g.open, 'points'), 0);
  const at0 = final(0), at1 = final(1);
  /** The average that just reaches `min`, up to 1000%, as a percentage. */
  const averageFor = (min) => {
    if (at0 >= min) return 0;
    if (final(10) < min) return null;
    let lo = 0, hi = 10;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (final(mid) < min) lo = mid; else hi = mid; }
    return hi * 100;
  };
  const needed = cutoffs.map(([letter, min]) => {
    if (at0 === null) return { letter, min_percent: min, required_average_percent: null, verdict: 'No graded or remaining work to project from.' };
    if (remainingPoints <= 0 || at1 === at0) return { letter, min_percent: min, required_average_percent: null, verdict: round(at0) >= min ? 'Already locked in.' : 'Out of reach: no work left that can change the grade.' };
    const need = averageFor(min);
    return {
      letter, min_percent: min, required_average_percent: round(need),
      verdict: need === 0 ? 'Already secured, even with zeros on the rest.' : need === null || round(need) > 100 ? 'Out of reach, even with perfect scores.' : need > 95 ? 'Possible, but needs near-perfect work.' : 'Reachable.',
    };
  });

  return {
    weighting: weighted ? 'weighted by assignment group' : 'total points',
    current_percent: round(current),
    remaining_points: remainingPoints,
    remaining_items: gs.reduce((t, g) => t + g.open.length, 0),
    if_you_average: levels.map((l) => ({ average_on_remaining_percent: l, projected_final_percent: round(final(l / 100)), projected_letter: letterFor(final(l / 100), cutoffs) })),
    to_get_each_letter: needed,
    groups: gs.map((g) => ({ group: g.name, weight: weighted ? g.weight : undefined, earned: total(g.graded, 'score'), graded_points: total(g.graded, 'points'), remaining_points: total(g.open, 'points') })),
    closed_counted_as_zero: closed.length ? closed : undefined,
    caveat: 'Assumes everything not graded yet will count. For Canvas\'s own math on one score, use what_if_grade.',
  };
}

function letterFor(pct, cutoffs) {
  if (pct === null) return null;
  const hit = cutoffs.find(([, min]) => round(pct) >= min);
  return hit ? hit[0] : `below ${cutoffs[cutoffs.length - 1]?.[0] || 'D'}`;
}

/** Whether recent grades are higher or lower than the ones just before them. rows: [{ score, points, date }] */
export function gradeTrend(rows) {
  const sorted = [...rows].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
  if (sorted.length < 2) return { trend: 'not enough graded work yet', sorted };
  const n = Math.max(1, Math.floor(sorted.length / 3));
  const percent = (xs) => (total(xs, 'score') / total(xs, 'points')) * 100;
  const recent = round(percent(sorted.slice(-n)));
  const before = round(percent(sorted.slice(-2 * n, -n)));
  const change = recent - before;
  return { trend: Math.abs(change) < 2 ? 'steady' : change > 0 ? 'improving' : 'declining', recent_percent: recent, before_percent: before, compared: `the last ${n} with the ${n} before`, sorted };
}
