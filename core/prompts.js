// Ready-made prompts that appear in the AI app's prompt menu. Each one tells the assistant which tools to use,
// so students get a good result without knowing the tool names. Prompts add no tools.
import { completable } from '@modelcontextprotocol/sdk/server/completable.js';
import { z } from 'zod';

/** One message to the AI. Lines that are false are left out, and the steps numbered again. */
const say = (lines) => {
  let n = 0;
  const text = [...lines, 'Answer in the language I write in.'].filter(Boolean).map((l) => l.replace(/^\d+\. /, () => `${n += 1}. `)).join('\n');
  return { messages: [{ role: 'user', content: { type: 'text', text } }] };
};

/**
 * listCourseNames: async () => string[] of active course names, used to autocomplete course arguments.
 * isOn: (toolName) => whether that tool is registered. A prompt only shows up when every tool it needs is on. Steps
 * with the tools it merely uses are left out when those are off, so a smaller profile keeps its prompts and never sends
 * the AI looking for a tool it doesn't have. Returns [{ name, needs, uses, on }] for every prompt.
 */
export function registerPrompts(server, { listCourseNames, isOn = () => true }) {
  const list = [];
  const prompt = (name, needs, uses, config, cb) => {
    const on = needs.every(isOn);
    list.push({ name, needs, uses, on });
    if (on) server.registerPrompt(name, config, cb);
  };
  const suggestCourses = async (value) => {
    const names = await listCourseNames().catch(() => []);
    const v = String(value || '').toLowerCase();
    return names.filter((n) => n.toLowerCase().includes(v)).slice(0, 20);
  };
  const course = (description) => completable(z.string().describe(description), suggestCourses);
  const optionalCourse = (description) => completable(z.string().optional().describe(description), suggestCourses);

  /** How to read course material: a module at once where that tool is on, otherwise item by item. */
  const READ = isOn('read_module') ? 'whole modules with read_module, single files with read_course_file and pages with get_page_content' : 'files with read_course_file and pages with get_page_content';

  prompt('plan_my_week', ['get_week_ahead', 'list_missing_submissions'], ['deadline_conflict_check'], {
    title: 'Plan my week',
    description: 'A day-by-day plan for the next 7 days from your due dates, missing work and busy days.',
  }, () => say([
    'Plan my next 7 days of schoolwork.',
    '1. Use get_week_ahead for everything due, and list_missing_submissions for anything overdue.',
    isOn('deadline_conflict_check') && '2. Use deadline_conflict_check to find days where several things are due at once.',
    '3. Give me a short day-by-day plan (today first). Put overdue work first, spread big assignments over several days, and give a rough time estimate for each item.',
    '4. End with the 3 most important things to do today.',
  ]));

  prompt('what_did_i_miss', ['get_all_unread'], ['diff_since_last_check', 'recent_feedback', 'daily_briefing'], {
    title: 'What did I miss?',
    description: 'New grades, announcements, messages and replies since a few days ago, grouped by course.',
    argsSchema: { days: z.string().optional().describe('How many days back to look. Default 3.') },
  }, ({ days }) => say([
    `Catch me up on the last ${Number(days) > 0 ? Number(days) : 3} days of Canvas.`,
    isOn('diff_since_last_check') ? '1. Work out the date that many days ago and use diff_since_last_check with it.'
      : isOn('recent_feedback') ? '1. Use recent_feedback with that many days for new grades and comments.'
        : isOn('daily_briefing') && '1. Use daily_briefing for new grades and what is due.',
    '2. Use get_all_unread for unread messages, announcements and discussion replies.',
    '3. Summarize by course: new grades (with the score), announcements (only the key information), messages I should reply to, and anything due in the next 3 days.',
    'Keep it brief and skip courses with nothing new.',
  ]));

  prompt('exam_prep', ['list_courses', 'list_modules', 'list_upcoming_assignments', 'read_course_file', 'get_page_content'], ['find_exams', 'syllabus_digest', 'get_syllabus', 'read_module'], {
    title: 'Prep me for an exam',
    description: 'Works out what an exam covers, reads the course material and gives you a summary, practice questions and a study schedule.',
    argsSchema: {
      course: course('The course the exam is in'),
      exam: z.string().optional().describe('Which exam or topic, e.g. "Midterm 2". Leave empty for the next exam.'),
    },
  }, ({ course: c, exam }) => say([
    `Help me prepare for ${exam ? `"${exam}"` : 'my next exam'} in ${c}.`,
    '1. Find the course with list_courses.',
    `2. Use ${['find_exams', 'syllabus_digest'].find(isOn) || 'get_syllabus'}, list_modules and list_upcoming_assignments to find the exam date and which modules or chapters it covers.`,
    `3. Read the most relevant material: ${READ}.`,
    '4. Give me: a one-page summary of the key ideas, the terms to know with a one-line meaning each, 10 practice questions with the answers at the very end, and a study schedule from today until the exam.',
    'Only use what is in the course material. Name the file or page after each part, so I can check it, and list what you couldn\'t read.',
  ]));

  prompt('grade_check', ['list_courses', 'get_course_grade_breakdown', 'compute_needed_score', 'get_all_grades'], ['grade_impact_ranking', 'calculate_gpa'], {
    title: 'How are my grades?',
    description: 'Your grades, GPA, what is pulling them down and what you need on upcoming work.',
    argsSchema: { course: optionalCourse('Focus on one course. Leave empty for all courses.') },
  }, ({ course: c }) => say(c ? [
    `How am I doing in ${c}?`,
    '1. Find the course with list_courses, then use get_course_grade_breakdown.',
    isOn('grade_impact_ranking') && '2. Use grade_impact_ranking to show which missing or low assignments hurt the most.',
    '3. Use compute_needed_score to tell me what I need on the remaining work to get an A and a B.',
    'Keep it short and end with the single most useful thing I can do to raise this grade.',
  ] : [
    'How are my grades overall?',
    `1. Use get_all_grades for every course${isOn('calculate_gpa') ? ', and calculate_gpa for my current GPA' : ''}.`,
    `2. ${isOn('grade_impact_ranking') ? 'Use grade_impact_ranking on the two lowest courses to find the assignments' : 'Use get_course_grade_breakdown on the two lowest courses to find the work'} hurting my grades the most.`,
    '3. Show a short table (course, grade, trend if you can tell) and list the top 3 things that would raise my grades fastest.',
  ]));

  prompt('catch_up_on_course', ['list_courses', 'list_announcements', 'list_upcoming_assignments', 'list_missing_submissions', 'list_modules'], ['get_course_activity_stream'], {
    title: 'Catch me up on a course',
    description: 'Recent announcements, activity, upcoming and missing work for one course, and what to do next.',
    argsSchema: { course: course('The course to catch up on') },
  }, ({ course: c }) => say([
    `Catch me up on ${c}.`,
    '1. Find the course with list_courses.',
    `2. Use list_announcements${isOn('get_course_activity_stream') ? ' and get_course_activity_stream' : ''} for what happened recently.`,
    '3. Use list_upcoming_assignments and list_missing_submissions for what is due and what I missed.',
    '4. Use list_modules to see where the class is in the material.',
    'Summarize what is going on in a few lines, then give me a short to-do list in order of urgency.',
  ]));

  prompt('daily_briefing', ['daily_briefing'], [], {
    title: 'Daily briefing',
    description: 'Today at a glance: classes, what is due today and tomorrow, new grades and anything you should read.',
  }, () => say([
    'Give me my Canvas briefing for today.',
    '1. Use daily_briefing.',
    '2. Lead with anything due today, then tomorrow, with the time each is due.',
    '3. Mention new grades (with the score), unread announcements worth reading, and how many unread messages I have.',
    '4. If there is missing work, list it and say which piece to do first.',
    'Keep it short enough to read in 30 seconds.',
  ]));

  prompt('plan_study_blocks', ['study_plan'], ['schedule_study_plan'], {
    title: 'Plan my study blocks',
    description: 'Study time blocks for the next two weeks, fitted around your calendar, that you can add to Canvas.',
    argsSchema: {
      hours: z.string().optional().describe('Study hours each day, e.g. "16:00-21:00". Default 4 pm to 9 pm.'),
      days: z.string().optional().describe('How many days ahead to plan. Default 14.'),
    },
  }, ({ hours, days }) => {
    const [start, end] = String(hours || '').split('-').map((s) => s.trim());
    return say([
      `Plan study blocks for the next ${Number(days) > 0 ? Number(days) : 14} days.`,
      `1. Use study_plan${start && end ? ` with day_start "${start}" and day_end "${end}"` : ''}.`,
      '2. Show the plan day by day with times, and point out anything that did not fit.',
      '3. Ask me whether to adjust anything (hours, days off, estimates).',
      isOn('schedule_study_plan') && '4. Once I agree, use schedule_study_plan to add the blocks to my Canvas calendar.',
    ]);
  });

  const findAssignment = isOn('list_assignments') ? 'list_assignments (search_term helps)' : isOn('list_upcoming_assignments') ? 'list_upcoming_assignments' : 'the ID in its link';
  prompt('start_assignment', ['list_courses', 'assignment_brief'], ['list_assignments', 'list_upcoming_assignments', 'read_course_file'], {
    title: 'Start this assignment',
    description: 'Everything about one assignment in plain words: what to do, how it is graded, what to submit and a plan to finish on time.',
    argsSchema: {
      course: course('The course the assignment is in'),
      assignment: z.string().describe('The assignment name, or part of it'),
    },
  }, ({ course: c, assignment }) => say([
    `Help me start "${assignment}" in ${c}.`,
    `1. Find the course with list_courses and the assignment with ${findAssignment}.`,
    `2. Use assignment_brief for the instructions, rubric, due date, late policy and linked files.${isOn('read_course_file') ? ' Read linked files with read_course_file if they matter.' : ''}`,
    '3. Explain in plain words what I have to produce and how it will be graded, criterion by criterion.',
    '4. Give me a checklist of steps with a rough time for each, finishing before the due date.',
    'Do not write the assignment for me; help me understand and plan it.',
  ]));

  prompt('on_track_to_pass', ['get_all_grades', 'list_missing_submissions'], ['final_grade_scenarios', 'compute_needed_score'], {
    title: 'Am I on track to pass?',
    description: 'Checks every course for risk: current grades, missing work and what you need on the rest to pass.',
    argsSchema: { passing: z.string().optional().describe('The lowest passing percentage. Default 60.') },
  }, ({ passing }) => {
    const pass = Number(passing) > 0 ? Number(passing) : 60;
    return say([
    `Am I on track to pass all my courses (passing is ${pass}%)?`,
    '1. Use get_all_grades and list_missing_submissions.',
    `2. For any course near or below passing, use ${isOn('final_grade_scenarios') ? `final_grade_scenarios with targets: [${pass}]` : `compute_needed_score with target_percent: ${pass}`} to see the average I need on the remaining work.`,
    '3. Give me a table: course, current grade, missing items, needed average, and a verdict (safe, watch, at risk).',
    '4. For each at-risk course, list the two most useful things to do this week.',
    ]);
  });

  prompt('email_professor', ['list_courses', 'course_contacts', 'send_message'], ['assignment_brief', 'get_my_submission'], {
    title: 'Draft an email to my professor',
    description: 'A short, polite Canvas message to a teacher about an extension, a grade question or anything else. You review it before anything is sent.',
    argsSchema: {
      course: course('The course'),
      about: z.string().describe('What the message is about, e.g. "asking for a 2-day extension on Lab 4 because I was sick"'),
    },
  }, ({ course: c, about }) => say([
    `Help me write a Canvas message to my teacher in ${c} about: ${about}`,
    '1. Find the course with list_courses and the teacher with course_contacts.',
    `2. If it is about an assignment or grade, look it up${isOn('assignment_brief') ? ' (assignment_brief)' : isOn('get_my_submission') ? ' (get_my_submission)' : ''} so the message has the right names and dates.`,
    '3. Draft a short, polite message: a clear subject, the request in the first two sentences, any context, and thanks.',
    '4. Show me the draft and wait. Only send it with send_message after I say it is good.',
  ]));

  prompt('semester_wrap_up', ['semester_wrap_up'], ['export_all_courses', 'download_all_course_files'], {
    title: 'Semester wrap-up',
    description: 'End-of-term checklist: final grades, anything still missing, and saving your course files before access ends.',
  }, () => say([
    'Help me wrap up the semester.',
    '1. Use semester_wrap_up for every course: grades, missing work, what is still due and when each course ends.',
    '2. List what I still need to finish, soonest course end first.',
    '3. Point out any grade that looks worth asking the teacher about.',
    isOn('export_all_courses') && isOn('download_all_course_files') && '4. Offer to save copies of my courses with export_all_courses (or download_all_course_files for one course), and do it only if I say yes.',
  ]));

  prompt('quiz_me', ['list_courses', 'list_modules', 'read_course_file', 'get_page_content'], ['read_module'], {
    title: 'Quiz me',
    description: 'Practice questions from your course\'s own files and pages, one at a time, with the answer after you try.',
    argsSchema: {
      course: course('The course to be quizzed on'),
      topic: z.string().optional().describe('What to be quizzed on, e.g. "cell membranes". Leave empty for the most recent module.'),
    },
  }, ({ course: c, topic }) => say([
    `Quiz me on ${topic ? `"${topic}"` : 'the most recent module'} in ${c}.`,
    `1. Find the course with list_courses, then use list_modules to find ${topic ? 'the material about that topic' : 'the most recent module'}.`,
    `2. Read it: ${READ}.`,
    '3. Ask me one question at a time, mixing short answer and multiple choice. Then wait for my answer before going on.',
    '4. After each answer, say whether I was right, explain it briefly, and name the file or page it came from.',
    '5. After 10 questions, or when I say stop, give me my score and the two topics to review.',
    'Only use what is in the course material.',
  ]));

  prompt('check_my_draft', ['list_courses', 'assignment_brief'], ['list_assignments', 'list_upcoming_assignments'], {
    title: 'Check my draft',
    description: 'Paste your draft and see what it already does and what is missing, against the instructions and rubric. It won\'t rewrite it for you.',
    argsSchema: {
      course: course('The course'),
      assignment: z.string().describe('The assignment name, or part of it'),
    },
  }, ({ course: c, assignment }) => say([
    `I want to check my draft of "${assignment}" in ${c} before I turn it in. I'll paste it after this message.`,
    `1. Find the course with list_courses and the assignment with ${findAssignment}.`,
    '2. Use assignment_brief for the instructions and rubric.',
    '3. Wait until I paste my draft.',
    '4. Go through each instruction and rubric criterion: say what my draft already does, what is missing or weak, and quote the line you mean.',
    '5. End with the three changes that would help most.',
    'Do not rewrite my draft or write new parts of it for me. Point out what to fix and let me do the writing.',
  ]));

  prompt('weekly_review', ['get_week_ahead', 'list_missing_submissions'], ['recent_feedback', 'get_all_grades'], {
    title: 'Weekly review',
    description: 'Last week\'s grades and feedback, next week\'s work, and the one thing to do first.',
  }, () => say([
    'Give me my weekly review.',
    isOn('recent_feedback') ? '1. Use recent_feedback with days 7 for last week\'s grades and teacher comments.' : isOn('get_all_grades') && '1. Use get_all_grades for where my grades stand.',
    '2. Use get_week_ahead for what is due in the next 7 days, and list_missing_submissions for anything I missed.',
    '3. Sum up last week in a few lines: new grades, and any feedback worth acting on.',
    '4. List next week day by day, with missing work first.',
    '5. End with the one thing I should do first, and why.',
  ]));

  prompt('feedback_review', ['list_courses', 'recent_feedback'], ['get_rubric_assessment'], {
    title: 'What does my feedback say?',
    description: 'Reads your recent teacher comments and rubric scores in one course and finds what keeps coming up.',
    argsSchema: { course: course('The course') },
  }, ({ course: c }) => say([
    `Look at my recent feedback in ${c} and tell me what keeps coming up.`,
    '1. Find the course with list_courses, then use recent_feedback for that course with days 60.',
    isOn('get_rubric_assessment') && '2. For assignments with rubric scores, use get_rubric_assessment to see each criterion.',
    '3. Group the comments into themes, such as citing sources, structure or showing your work, and say which ones keep coming up.',
    '4. For the top two themes, give one concrete thing to do differently on the next assignment.',
    'Quote the teacher\'s words where it helps, and keep it encouraging.',
  ]));

  prompt('when_are_my_exams', ['find_exams'], ['get_syllabus', 'create_personal_event'], {
    title: 'When are my exams?',
    description: 'Every exam, midterm, final and quiz coming up in all your courses, in order, with what is still unknown.',
  }, () => say([
    'When are my exams?',
    '1. Use find_exams for all my courses.',
    isOn('get_syllabus') && '2. For a course with no exam date, look in get_syllabus.',
    '3. List them by date, with the course, the time, the place if it is known and how many days are left. Mark any that fall within two days of each other.',
    '4. Say plainly which courses have no exam date in Canvas, so I can ask.',
    isOn('create_personal_event') && '5. Offer to add them to my Canvas calendar with create_personal_event, and do it only if I say yes.',
  ]));

  prompt('make_flashcards', ['list_courses', 'list_modules', 'read_course_file', 'get_page_content'], ['read_module'], {
    title: 'Make flashcards',
    description: 'Question and answer cards from one module\'s own files and pages, ready to paste into Anki or Quizlet.',
    argsSchema: {
      course: course('The course'),
      topic: z.string().optional().describe('The module or topic. Leave empty for the most recent module.'),
    },
  }, ({ course: c, topic }) => say([
    `Make flashcards for ${topic ? `"${topic}"` : 'the most recent module'} in ${c}.`,
    '1. Find the course with list_courses and the material with list_modules.',
    `2. Read it: ${READ}.`,
    '3. Make 20 to 30 cards: one fact or idea each, a short question in front and a short answer behind.',
    '4. Give them in a code block, one card per line, with a tab between question and answer, so I can paste them into Anki or Quizlet.',
    'Only use what is in the course material, and list the files and pages you used below the cards.',
  ]));

  prompt('summarize_lecture', ['list_courses', 'list_modules', 'read_course_file'], ['list_media_objects', 'get_media_captions', 'get_page_content'], {
    title: 'Summarize a lecture',
    description: 'Key ideas, terms and likely exam points from a lecture\'s recording, slides or notes.',
    argsSchema: {
      course: course('The course'),
      lecture: z.string().optional().describe('Which lecture, e.g. "Tuesday" or "Week 5". Leave empty for the latest one.'),
    },
  }, ({ course: c, lecture }) => say([
    `Summarize ${lecture ? `the lecture "${lecture}"` : 'the latest lecture'} in ${c}.`,
    '1. Find the course with list_courses and the lecture with list_modules.',
    isOn('list_media_objects') && isOn('get_media_captions') && '2. If it was recorded, find it with list_media_objects and read the transcript with get_media_captions, all parts of it.',
    `3. Read its slides or notes with read_course_file${isOn('get_page_content') ? ' or get_page_content' : ''}.`,
    '4. Give me: the main ideas in the order they came, the key terms with a one-line meaning each, and what the teacher stressed or called important for the exam.',
    'Say which parts came from the recording (with the time) and which from the slides. If you found neither, say so instead of guessing.',
  ]));

  prompt('help_me_reply', ['list_courses', 'list_topics', 'get_full_topic_view'], [], {
    title: 'Help me reply in a discussion',
    description: 'Reads the thread, says what is still asked of you, and suggests who to answer and what to add. You write the reply.',
    argsSchema: {
      course: course('The course'),
      topic: z.string().describe('The discussion, or part of its title'),
    },
  }, ({ course: c, topic }) => say([
    `Help me take part in the discussion "${topic}" in ${c}.`,
    '1. Find the course with list_courses and the discussion with list_topics, then read it with get_full_topic_view.',
    '2. Tell me what the teacher asks for (how many posts and replies, by when), and how many I have already written.',
    '3. Suggest three classmates\' posts worth answering. For each, say in a line what they argue and give me two points I could add, or a question I could ask.',
    '4. Then let me write the reply, and only help me improve my own words.',
    'Do not post anything.',
  ]));

  prompt('where_do_i_start', ['list_missing_submissions', 'get_week_ahead'], ['list_open_work', 'grade_impact_ranking', 'send_message', 'study_plan'], {
    title: 'I\'m behind. Where do I start?',
    description: 'Sorts missing and upcoming work by what still counts, and gives you a realistic order to do it in.',
  }, () => say([
    'I am behind and don\'t know where to start.',
    `1. Use ${isOn('list_open_work') ? 'list_open_work for everything I still owe' : 'list_missing_submissions for what I missed'} and get_week_ahead for what comes next.`,
    isOn('grade_impact_ranking') && '2. For the courses with the most missing work, use grade_impact_ranking to see what moves my grade most.',
    '3. Leave out what can no longer be handed in. Sort the rest by how much it counts, how soon it is due and how long it takes, and explain the order in one line each.',
    '4. Give me the first thing to do today, small enough to finish in an hour.',
    isOn('study_plan') && '5. Offer to spread the rest over the next two weeks with study_plan.',
    isOn('send_message') && '6. If late work needs a teacher\'s OK, draft a short message for me. Send it with send_message only after I say it is good.',
    'Be kind about it and keep it short.',
  ]));

  prompt('start_of_term', ['list_courses', 'get_syllabus'], ['find_exams', 'course_contacts', 'create_personal_event', 'set_course_nickname'], {
    title: 'Start of term',
    description: 'Reads every syllabus and gives you exams, grading and late rules per course, and what to set up.',
  }, () => say([
    'Help me get ready for the new term.',
    '1. Use list_courses, then get_syllabus for each course.',
    '2. For each course give me: how the grade is made up, the late policy, the big projects and what to buy or install.',
    isOn('find_exams') && '3. Use find_exams and list all exam dates together, in order.',
    isOn('course_contacts') && '4. Use course_contacts for each teacher\'s name and office hours.',
    '5. Point out weeks where several big things fall together, and any course whose syllabus is missing.',
    isOn('create_personal_event') && '6. Offer to add the exams to my calendar with create_personal_event, and do it only if I say yes.',
    isOn('set_course_nickname') && '7. If course names are long codes, offer short nicknames with set_course_nickname.',
  ]));

  prompt('group_project', ['list_my_groups', 'list_group_members'], ['list_group_files', 'list_group_discussions', 'get_full_topic_view', 'assignment_brief', 'list_assignments', 'list_upcoming_assignments'], {
    title: 'Plan our group project',
    description: 'Who is in your group, what is there already and what is due, with a fair split of the work.',
    argsSchema: { project: z.string().optional().describe('The project or group name. Leave empty if you have only one.') },
  }, ({ project }) => say([
    `Help me plan ${project ? `the group project "${project}"` : 'my group project'}.`,
    '1. Find the group with list_my_groups and its members with list_group_members.',
    isOn('list_group_files') && '2. See what is there already with list_group_files.',
    isOn('list_group_discussions') && isOn('get_full_topic_view') && '3. Read what was agreed with list_group_discussions and get_full_topic_view.',
    isOn('assignment_brief') && `4. Find the assignment with ${findAssignment} and use assignment_brief for the due date, instructions and rubric.`,
    '5. Split the work into parts of about the same size, one per member, with a date for each and time at the end to put it together.',
    '6. Write a short message I can send to the group with the plan. Do not send it.',
  ]));

  prompt('peer_review', ['list_my_peer_reviews', 'assignment_brief'], ['read_course_file', 'submit_peer_review'], {
    title: 'Do a peer review',
    description: 'Opens the classmate\'s work you have to review and takes you through the rubric. You write the comments.',
  }, () => say([
    'Help me do my peer review.',
    '1. Use list_my_peer_reviews for the reviews I owe, and ask me which one if there are several.',
    `2. Use assignment_brief for the instructions and the rubric.${isOn('read_course_file') ? ' Read attached files with read_course_file if you can.' : ''}`,
    '3. Take me through the rubric one criterion at a time: point me to the parts of the work that matter for it and ask what I think.',
    '4. Put my answers together as a review that is kind and specific: what works, what to improve, one question. Use my words.',
    isOn('submit_peer_review') && '5. Show it to me, and only after I say it is good send it with submit_peer_review.',
    'The judgement is mine. Do not write opinions I did not give you.',
  ]));

  prompt('summary_for_parent', ['get_all_grades', 'get_week_ahead', 'list_missing_submissions'], ['recent_feedback'], {
    title: 'Weekly summary for a parent',
    description: 'A short, factual update on grades and work that you can read first and then send to a parent.',
  }, () => say([
    'Write a short weekly summary of my schoolwork that I can send to a parent.',
    `1. Use get_all_grades for where I stand${isOn('recent_feedback') ? ' and recent_feedback with days 7 for new grades' : ''}.`,
    '2. Use get_week_ahead for what is coming and list_missing_submissions for what is missing.',
    '3. Write at most ten lines: grades by course, what went well, what is missing and what is due next week. Facts only, no excuses and no alarm.',
    '4. Show it to me first. Leave out anything I ask you to.',
  ]));

  prompt('dashboard', ['get_all_grades', 'get_week_ahead', 'list_missing_submissions'], ['recent_feedback', 'find_exams'], {
    title: 'Draw my dashboard',
    description: 'One page with your grades, what is due, what is missing and your next exams, drawn by your AI app.',
  }, () => say([
    'Make me a dashboard of my schoolwork on one page.',
    `1. Use get_all_grades, get_week_ahead and list_missing_submissions${isOn('find_exams') ? ', and find_exams for the next exams' : ''}.`,
    isOn('recent_feedback') && '2. Use recent_feedback with days 7 for new grades.',
    '3. Draw it as one page (an artifact, canvas or HTML page if you can make one, otherwise tables): grades by course at the top, then today and tomorrow, then the rest of the week by day, then missing work, then exams.',
    '4. Use color only for what needs attention, say when the data was read, and leave out empty parts.',
    'Put the numbers from Canvas in the page as they are. Do not make any up.',
  ]));

  prompt('remember_it', ['list_courses', 'list_modules', 'read_course_file', 'get_page_content', 'create_planner_note'], ['read_module'], {
    title: 'Remember it for good',
    description: 'Quizzes you on a topic now, then sets review days that get further apart, so it stays in your head.',
    argsSchema: { course: course('The course'), topic: z.string().optional().describe('The module or topic. Leave empty for the most recent module.') },
  }, ({ course: c, topic }) => say([
    `Help me remember ${topic ? `"${topic}"` : 'the most recent module'} in ${c} for good.`,
    '1. Find the course with list_courses and the material with list_modules.',
    `2. Read it: ${READ}.`,
    '3. Quiz me with 8 short questions, one at a time, and wait for my answer each time.',
    '4. Tell me which ideas I knew and which I missed.',
    '5. Offer to add review notes to my planner with create_planner_note, 1, 3, 7, 14, 30 and 60 days from today, each naming the topic and the ideas I missed. Add them only if I say yes, and leave out days after my exam.',
    'Only ask about what is in the course material.',
  ]));

  prompt('grade_recovery', ['list_courses', 'get_course_grade_breakdown', 'list_missing_submissions'], ['list_open_work', 'grade_impact_ranking', 'final_grade_scenarios', 'assignment_brief', 'send_message'], {
    title: 'Bring my grade back up',
    description: 'For one course: what can still be handed in, what it is worth, and the best order to do it in.',
    argsSchema: { course: course('The course you want to rescue') },
  }, ({ course: c }) => say([
    `Help me bring my grade in ${c} back up.`,
    '1. Find the course with list_courses and use get_course_grade_breakdown for where I stand.',
    `2. Use ${isOn('list_open_work') ? 'list_open_work for that course' : 'list_missing_submissions'} for what can still be handed in, and leave out what is closed.`,
    isOn('assignment_brief') && '3. Use assignment_brief on the biggest of these for the late policy and what is asked.',
    isOn('grade_impact_ranking') && '4. Use grade_impact_ranking to see how much each piece can move my grade.',
    isOn('final_grade_scenarios') && '5. Use final_grade_scenarios to see which final grade is still possible.',
    '6. Give me a table: what to do, what it is worth, the late penalty, roughly how long it takes, in the best order. Then say honestly what grade is realistic.',
    isOn('send_message') && '7. If late work needs the teacher\'s OK, draft a short message. Send it with send_message only after I say it is good.',
  ]));

  return list;
}
