// Rubrics, outcomes, peer review. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';

export default function register(ctx) {
  const { tool, get, canvas, ok, omitEmpty, assertClean, localize, dayRange, addDays, dayKey, fence, html2text, CanvasError, ID, COURSE } = ctx;

  const L = 'rubrics';

  get({ name: 'list_rubrics', group: L, description: 'Rubrics defined in a course.', path: (a) => `/courses/${a.course_id}/rubrics`, schema: { course_id: COURSE }, paginate: true, fields: ['id', 'title', 'points_possible', 'free_form_criterion_comments'] });
  get({ name: 'get_rubric', group: L, description: 'Full rubric with every criterion, rating level and point value. Read this BEFORE writing an assignment to know how it will be scored.', path: (a) => `/courses/${a.course_id}/rubrics/${a.rubric_id}`, schema: { course_id: COURSE, rubric_id: ID }, params: () => ({ include: ['assessments', 'associations'], style: 'full' }) });
  get({ name: 'get_my_rubric_assessment', group: L, comments: true, description: 'How a rubric was applied to your submission, criterion by criterion.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, schema: { course_id: COURSE, assignment_id: ID }, params: () => ({ include: ['full_rubric_assessment'] }), fields: ['id', 'score', 'grade', 'full_rubric_assessment'] });

  tool({
    name: 'list_my_peer_reviews', group: L,
    description: 'Peer reviews assigned to YOU that still need completing. Checks both the direct assignment endpoint and the Planner feed, because the direct endpoint alone misses items.',
    schema: { course_id: z.string().optional().describe('Omit to check all active courses') },
    handler: async (a) => {
      // The planner is the only list of reviews a student owes. The assignment's own list shows a student the reviews of
      // their own work, which others write.
      const today = dayKey(Date.now());
      const items = await canvas.paginate('/planner/items', { ...dayRange(addDays(today, -60), addDays(today, 120)), context_codes: a.course_id ? [`course_${a.course_id}`] : undefined }, { max: 500 });
      const out = [];
      for (const p of items.filter((x) => x.plannable_type === 'assessment_request' && x.plannable?.workflow_state !== 'completed')) {
        const [, assignment, student] = /assignments\/(\d+)\/submissions\/(\d+)/.exec(p.html_url || '') || [];
        const work = student ? await canvas.get(`/courses/${p.course_id}/assignments/${assignment}/submissions/${student}`, { include: ['user'] }).catch(() => null) : null;
        const due = p.plannable?.todo_date || p.plannable?.due_at || p.plannable_date;
        out.push(omitEmpty({
          course: p.context_name, course_id: p.course_id, assignment: p.plannable?.title, assignment_id: assignment,
          student_id: student, student: work?.user?.display_name || work?.user?.name, due_at: due, due_local: localize(due), html_url: p.html_url,
          their_text: work?.body ? fence(html2text(work.body), 'classmate\'s work') : undefined, their_link: work?.url || undefined,
          their_files: (work?.attachments || []).map((f) => ({ file_id: f.id, name: f.display_name || f.filename })),
          note: !student ? 'This review is anonymous, so it can only be written on the Canvas page.' : work ? undefined : 'Canvas couldn\'t open their work here. Open it on the Canvas page.',
        }));
      }
      return ok({ count: out.length, peer_reviews: out, note: out.length ? null : 'You owe no peer reviews right now. They only show up once the teacher has assigned them.' });
    },
  });

  get({ name: 'get_peer_review_assignment', group: L, comments: true, description: 'Peer review records on a specific assignment.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/peer_reviews`, schema: { course_id: COURSE, assignment_id: ID }, params: () => ({ include: ['user', 'submission_comments'] }) });
  /**
   * Where the rubric scores of a peer review go. Canvas takes scores sent along with the comment from teachers only.
   * Throws before anything is sent when a student can't see that place, so a review never goes out by half.
   */
  async function rubricPlace(a) {
    if (!a.rubric_assessment) return null;
    const asg = await canvas.get(`/courses/${a.course_id}/assignments/${a.assignment_id}`, { include: ['submission'] });
    const rubric = asg.rubric_settings?.id ? await canvas.get(`/courses/${a.course_id}/rubrics/${asg.rubric_settings.id}`, { include: ['associations'] }).catch(() => null) : null;
    const link = (rubric?.associations || []).find((x) => x.association_type === 'Assignment' && String(x.association_id) === String(a.assignment_id));
    if (!link) throw new CanvasError('Your school\'s Canvas doesn\'t let this fill in the rubric, so nothing was sent. Fill in the scores on the Canvas page, or leave rubric_assessment out to send only the comment.', { code: 'BLOCKED' });
    return `/courses/${a.course_id}/rubric_associations/${link.id}/rubric_assessments`;
  }
  const submitPeer = async (a) => {
    assertClean(a.comment, 'peer review comment');
    const place = await rubricPlace(a);
    if (place) await canvas.post(place, { rubric_assessment: { user_id: a.student_id, assessment_type: 'peer_review', ...Object.fromEntries(Object.entries(a.rubric_assessment).map(([k, v]) => [`criterion_${k.replace(/^criterion_/, '')}`, v])) } });
    return ok(await canvas.put(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/${a.student_id}`, { comment: { text_comment: a.comment } }), 'Peer review submitted.');
  };
  submitPeer.preview = async (a) => {
    await rubricPlace(a);
    const at = `/courses/${a.course_id}/assignments/${a.assignment_id}`;
    const [asg, work] = [await canvas.get(at, { include: ['submission'] }), await canvas.get(`${at}/submissions/${a.student_id}`, { include: ['user'] })];
    return omitEmpty({ action: 'SEND a peer review to a classmate', student: work.user?.display_name || work.user?.name || `student ${a.student_id} (Canvas doesn't show the name)`, assignment: asg.name, comment: a.comment, rubric_scores: a.rubric_assessment, warning: 'The student you are reviewing will see this.' });
  };
  tool({ name: 'submit_peer_review', group: L, write: true, confirm: true, description: 'Submit a peer review of a classmate: a comment and optionally a rubric assessment.', schema: { course_id: COURSE, assignment_id: ID, student_id: ID.describe('The student whose work you are reviewing'), comment: z.string(), rubric_assessment: z.record(z.string(), z.any()).optional() }, handler: submitPeer });

  get({ name: 'list_outcomes', group: L, description: 'Learning outcomes linked to a course.', path: (a) => `/courses/${a.course_id}/outcome_group_links`, schema: { course_id: COURSE }, params: () => ({ outcome_style: 'full' }), paginate: true });
  get({ name: 'get_outcome', group: L, description: 'Detail for one learning outcome including its mastery scale.', path: (a) => `/outcomes/${a.outcome_id}`, schema: { outcome_id: ID } });
  get({ name: 'list_outcome_groups', group: L, description: 'Outcome group hierarchy in a course.', path: (a) => `/courses/${a.course_id}/outcome_groups`, schema: { course_id: COURSE }, paginate: true });
  get({ name: 'get_my_outcome_results', group: L, description: 'Your mastery results against course learning outcomes.', path: (a) => `/courses/${a.course_id}/outcome_results`, schema: { course_id: COURSE }, params: () => ({ user_ids: ['self'], include: ['outcomes', 'alignments'] }) });
  get({ name: 'get_outcome_rollup', group: L, description: 'Rolled-up mastery scores per outcome for you.', path: (a) => `/courses/${a.course_id}/outcome_rollups`, schema: { course_id: COURSE }, params: () => ({ user_ids: ['self'], include: ['outcomes'] }) });
}
