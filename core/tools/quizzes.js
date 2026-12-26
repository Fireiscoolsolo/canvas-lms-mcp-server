// Quizzes, read only. Registered by core/index.js; ctx carries the shared client, helpers and config.
// Deliberately excluded: start_quiz_submission, answer_quiz_question and complete_quiz_submission. Those
// endpoints exist in the Canvas API; they are not exposed here by design.
import { z } from 'zod';

export default function register(ctx) {
  const { tool, get, canvas, ok, omitEmpty, addLocalDates, friendly, pick, ASSIGN_FIELDS, ID, COURSE, LIMIT } = ctx;

  const F = 'quizzes';

  get({ name: 'list_quizzes', group: F, description: 'Quizzes in a course with due dates, time limits, attempt allowances and point values.', path: (a) => `/courses/${a.course_id}/quizzes`, schema: { course_id: COURSE, search_term: z.string().optional(), limit: LIMIT }, params: (a) => ({ search_term: a.search_term }), paginate: true, fields: ['id', 'title', 'quiz_type', 'due_at', 'lock_at', 'unlock_at', 'time_limit', 'allowed_attempts', 'points_possible', 'question_count', 'published', 'html_url', 'shuffle_answers', 'hide_results', 'one_question_at_a_time', 'cant_go_back'] });
  get({ name: 'get_quiz', group: F, description: 'Full detail for one quiz including instructions, timing rules and result visibility settings.', path: (a) => `/courses/${a.course_id}/quizzes/${a.quiz_id}`, schema: { course_id: COURSE, quiz_id: ID }, fenceFields: ['description'] });
  get({ name: 'get_my_quiz_submission', group: F, description: 'Your submission record for a quiz: score, attempt number, state, and timing.', path: (a) => `/courses/${a.course_id}/quizzes/${a.quiz_id}/submission`, schema: { course_id: COURSE, quiz_id: ID }, params: () => ({ include: ['submission', 'quiz', 'user'] }) });
  get({ name: 'list_my_quiz_submissions', group: F, description: 'All of your attempts on a quiz, with scores per attempt.', path: (a) => `/courses/${a.course_id}/quizzes/${a.quiz_id}/submissions`, schema: { course_id: COURSE, quiz_id: ID }, params: () => ({ include: ['submission', 'quiz'] }) });
  get({ name: 'get_quiz_submission_time', group: F, description: 'Time remaining and end time on an in-progress timed quiz attempt.', path: (a) => `/courses/${a.course_id}/quizzes/${a.quiz_id}/submissions/${a.submission_id}/time`, schema: { course_id: COURSE, quiz_id: ID, submission_id: ID } });
  get({ name: 'list_quiz_questions', group: F, description: 'Questions on a quiz. Canvas hides these from students unless the quiz is completed and the instructor allows reviewing answers, so this commonly returns 401/empty. Intended for post-hoc review of a graded quiz.', path: (a) => `/courses/${a.course_id}/quizzes/${a.quiz_id}/questions`, schema: { course_id: COURSE, quiz_id: ID, quiz_submission_id: z.string().optional() }, params: (a) => ({ quiz_submission_id: a.quiz_submission_id }), paginate: true, fenceFields: ['question_text', 'correct_comments', 'incorrect_comments', 'neutral_comments'] });
  tool({
    name: 'get_quiz_extensions', group: F,
    description: 'The extra time or extra attempts your teacher gave you on one quiz, and what that makes your own limit.',
    schema: { course_id: COURSE, quiz_id: ID },
    handler: async (a) => {
      const at = `/courses/${a.course_id}/quizzes/${a.quiz_id}`;
      const quiz = await canvas.get(at);
      // Canvas keeps extensions on the student's own quiz record, which may not exist before the first attempt.
      const mine = await canvas.get(`${at}/submission`, null, { ttl: 0 }).then((r) => r.quiz_submissions?.[0]).catch((e) => { if (e.status === 404 || e.status === 403) return null; throw e; });
      const minutes = Number(mine?.extra_time || 0);
      const attempts = Number(mine?.extra_attempts || 0);
      return ok(omitEmpty({
        quiz: quiz.title, extra_minutes: minutes, extra_attempts: attempts,
        your_time_limit_minutes: quiz.time_limit ? quiz.time_limit + minutes : undefined,
        your_attempts: quiz.allowed_attempts > 0 ? quiz.allowed_attempts + attempts : quiz.allowed_attempts === -1 ? 'unlimited' : undefined,
        note: minutes || attempts ? undefined : 'Canvas shows no extra time or attempts for you here. If you should have some, ask your teacher before you start.',
      }));
    },
  });
  get({ name: 'get_quiz_ip_filters', group: F, description: 'Get the network rules on one quiz: the IP address ranges (such as a campus lab or testing center) it can be taken from, using the course ID and the quiz ID from list_quizzes. Read-only. Use it when a quiz will not open and may only work on campus; for the quiz\'s dates, time limit and attempts use get_quiz.', path: (a) => `/courses/${a.course_id}/quizzes/${a.quiz_id}/ip_filters`, schema: { course_id: COURSE, quiz_id: ID } });
  get({ name: 'get_quiz_assignment_overrides', group: F, description: 'Per-section or per-student due date overrides on quizzes in a course.', path: (a) => `/courses/${a.course_id}/quizzes/assignment_overrides`, schema: { course_id: COURSE, quiz_assignment_overrides: z.array(z.string()).optional() }, params: (a) => ({ 'quiz_assignment_overrides[][quiz_ids]': a.quiz_assignment_overrides }) });

  // New Quizzes live in a separate service that students can't read. To Canvas each one is an assignment.
  tool({
    name: 'list_new_quizzes', group: F,
    description: 'New Quizzes in a course with due dates and points. New Quizzes is Canvas\'s newer quiz tool; list_quizzes only has the classic ones.',
    schema: { course_id: COURSE },
    handler: async (a) => {
      const all = await canvas.paginate(`/courses/${a.course_id}/assignments`, { include: ['submission'] }, { max: 400 });
      return ok(addLocalDates(pick(all.filter((x) => x.is_quiz_lti_assignment), ASSIGN_FIELDS), friendly));
    },
  });
  get({ name: 'get_new_quiz', group: F, description: 'Details for one of the New Quizzes: instructions, dates, points and your score.', path: (a) => `/courses/${a.course_id}/assignments/${a.quiz_id}`, schema: { course_id: COURSE, quiz_id: ID }, params: () => ({ include: ['submission'] }), fields: [...ASSIGN_FIELDS, 'description', 'locked_for_user', 'lock_explanation'], fenceFields: ['description'] });
  tool({
    name: 'get_new_quiz_items', group: F,
    description: 'The questions in one of the New Quizzes. Canvas only shares these with teachers, so this explains where to find them instead.',
    schema: { course_id: COURSE, quiz_id: ID },
    handler: async (a) => ok(`Canvas doesn't share the questions of New Quizzes outside its own pages. After the quiz closes, your teacher may let you review them at ${ctx.BASE}/courses/${a.course_id}/assignments/${a.quiz_id}.`),
  });
}
