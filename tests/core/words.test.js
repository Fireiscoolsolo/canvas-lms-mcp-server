// Students don't know the tools' names. These are the words they use, and the tool that has to turn up among the first
// results, both in search_tools and in AI apps that search tool descriptions themselves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from './fake-canvas.js';

const SAID = {
  'what homework do I have': ['list_open_work', 'list_upcoming_assignments'],
  'turn in my essay': ['submit_assignment_file', 'submit_assignment_text'],
  'hand in paper': ['submit_assignment_file', 'submit_assignment_text'],
  'email my professor': ['send_message', 'course_contacts'],
  'office hours': ['course_contacts'],
  'zoom link': ['list_conferences'],
  'lecture slides': ['read_course_file'],
  'textbook chapter pdf': ['read_course_file'],
  'my schedule': ['list_calendar_events'],
  'final exam date': ['find_exams'],
  'midterm': ['find_exams'],
  'what grade do I need': ['compute_needed_score', 'final_grade_scenarios'],
  'gpa': ['calculate_gpa'],
  'am I failing': ['get_all_grades', 'course_health_check'],
  'late work': ['list_open_work', 'list_missing_submissions', 'list_overdue_assignments'],
  'teacher feedback': ['recent_feedback'],
  'classmates': ['list_course_users'],
  'group project': ['list_my_groups'],
  'plagiarism': ['get_originality_report'],
  'extra time on a quiz': ['get_quiz_extensions'],
  'summarize week 6': ['read_module'],
  'reminder': ['create_planner_note'],
  'lecture recording transcript': ['get_media_captions'],
};

test('the words students use find the right tool among the first five', async () => {
  const { client, close } = await connect();
  try {
    const wrong = [];
    for (const [query, wanted] of Object.entries(SAID)) {
      const r = JSON.parse((await client.callTool({ name: 'search_tools', arguments: { query } })).content[0].text);
      const first = (r.tools || []).slice(0, 5).map((t) => t.name);
      if (!wanted.some((w) => first.includes(w))) wrong.push(`${query}: ${first.join(', ') || 'nothing'}`);
    }
    assert.deepEqual(wrong, []);
  } finally { await close(); }
});

// An app's own search sees names and descriptions only, not the synonyms search_tools knows.
test('everyday words are in the descriptions themselves', async () => {
  const { client, close } = await connect();
  try {
    const about = (await client.listTools()).tools.map((t) => `${t.name} ${t.description}`.toLowerCase());
    for (const word of ['homework', 'essay', 'exam', 'midterm', 'professor', 'teacher', 'slides', 'textbook', 'schedule', 'office hours', 'zoom', 'classmates', 'reminder', 'transcript', 'plagiarism', 'hand in', 'feedback', 'lecture']) {
      assert.ok(about.some((d) => d.includes(word)), `no description says "${word}"`);
    }
  } finally { await close(); }
});
