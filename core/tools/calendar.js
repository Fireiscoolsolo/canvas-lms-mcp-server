// Calendar. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';

export default function register(ctx) {
  const { tool, get, canvas, ok, pick, omitEmpty, localize, friendly, addLocalDates, dayKey, addDays, calendarEvents, me, CanvasError, ID, COURSE, LIMIT } = ctx;

  const I = 'calendar';
  const today = () => dayKey(Date.now());

  const EVENT_FIELDS = ['id', 'title', 'start_at', 'end_at', 'location_name', 'context_code', 'context_name', 'html_url', 'all_day', 'all_day_date', 'assignment'];
  tool({
    name: 'list_calendar_events', group: I,
    description: 'Calendar events or assignment due dates in a date range. Set type=assignment to get due dates as calendar items.',
    schema: { start_date: z.string().optional().describe('YYYY-MM-DD. Default today.'), end_date: z.string().optional().describe('YYYY-MM-DD. Default 14 days after the start.'), type: z.enum(['event', 'assignment']).optional(), course_ids: z.array(z.string()).optional().describe('Only these courses. Leave out for your own calendar and every active course.'), limit: LIMIT },
    handler: async (a) => {
      const from = a.start_date || today();
      const rows = await calendarEvents({ from, to: a.end_date || addDays(from.slice(0, 10), 14), type: a.type, courseIds: a.course_ids, max: 300 });
      const shown = pick(rows.slice(0, a.limit || 100), EVENT_FIELDS);
      return ok(addLocalDates(shown, friendly), rows.length > shown.length ? `Showing the first ${shown.length} of ${rows.length}. Use a shorter date range or a larger limit for the rest.` : null);
    },
  });
  get({ name: 'get_calendar_event', group: I, description: 'Detail for one calendar event.', path: (a) => `/calendar_events/${a.event_id}`, schema: { event_id: ID }, fenceFields: ['description'] });
  tool({ name: 'create_personal_event', group: I, write: true, description: 'Create a personal calendar event on your own Canvas calendar.', schema: { title: z.string(), start_at: z.string().describe('ISO 8601'), end_at: z.string().optional(), description: z.string().optional(), location_name: z.string().optional(), all_day: z.boolean().optional().describe('true for an event without a time.'), repeat: z.string().optional().describe('To repeat it, a calendar rule with an end, e.g. "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270501T000000Z" or "FREQ=DAILY;COUNT=5".') },
    handler: async (a) => {
      if (a.repeat && !/;?(UNTIL|COUNT)=/i.test(a.repeat)) throw new CanvasError('Canvas needs an end for a repeating event: add UNTIL=... or COUNT=... to the rule. Nothing was created.');
      return ok(await canvas.post('/calendar_events', { calendar_event: omitEmpty({ context_code: `user_${(await me()).id}`, title: a.title, start_at: a.start_at, end_at: a.end_at, description: a.description, location_name: a.location_name, all_day: a.all_day, rrule: a.repeat?.replace(/^RRULE:/i, '') }) }), 'Event created.');
    } });
  const eventPreview = (action) => async (a) => { const e = await canvas.get(`/calendar_events/${a.event_id}`); return { action, title: e.title, start_at: e.start_at, start_local: localize(e.start_at), end_at: e.end_at, updated_at: e.updated_at }; };
  tool({ name: 'update_calendar_event', group: I, write: true, confirm: true, preview: async (a) => { const { action, title, ...now } = await eventPreview('CHANGE this calendar event')(a); const { event_id: _id, ...changes } = a; return { action, event: title, now, change_to: omitEmpty(changes) }; }, description: 'Update a calendar event you own.', schema: { event_id: ID, title: z.string().optional(), start_at: z.string().optional(), end_at: z.string().optional(), description: z.string().optional() }, handler: async (a) => ok(await canvas.put(`/calendar_events/${a.event_id}`, { calendar_event: omitEmpty({ title: a.title, start_at: a.start_at, end_at: a.end_at, description: a.description }) })) });
  tool({ name: 'delete_calendar_event', group: I, write: true, confirm: true, preview: eventPreview('DELETE this calendar event'), description: 'Delete a calendar event you own.', schema: { event_id: ID }, handler: async (a) => ok(await canvas.del(`/calendar_events/${a.event_id}`), 'Deleted.') });
  get({ name: 'list_appointment_groups', group: I, description: 'Appointment groups you can sign up for. This is how office hours and advising slots are published.', path: '/appointment_groups', schema: { scope: z.enum(['reservable', 'manageable']).optional(), include_past: z.boolean().optional() }, params: (a) => ({ scope: a.scope || 'reservable', include_past_appointments: a.include_past, include: ['appointments', 'child_events'] }), paginate: true });
  get({ name: 'get_appointment_group', group: I, description: 'Detail for one appointment group, including individual time slots and remaining capacity.', path: (a) => `/appointment_groups/${a.group_id}`, schema: { group_id: ID }, params: () => ({ include: ['appointments', 'child_events'] }) });
  const reserveSlot = async (a) => ok(await canvas.post(`/calendar_events/${a.appointment_id}/reservations`, { comments: a.comments }), 'Reserved.');
  reserveSlot.preview = async (a) => { const e = await canvas.get(`/calendar_events/${a.appointment_id}`); return { action: 'RESERVE an appointment slot', title: e.title, start_at: e.start_at, start_local: localize(e.start_at), end_at: e.end_at, location: e.location_name, available_slots: e.available_slots, comments: a.comments || null }; };
  tool({ name: 'reserve_appointment_slot', group: I, write: true, confirm: true, description: 'Book an office hours or advising slot. Visible to the instructor.', schema: { appointment_id: ID.describe('Time slot ID from get_appointment_group'), comments: z.string().optional() }, handler: reserveSlot });
  const isReservation = (e) => Boolean(e.own_reservation || e.appointment_group_id);
  /** Canvas deletes whatever event it is given, so an ordinary event must never pass for a reservation. */
  const reservation = async (id) => {
    const e = await canvas.get(`/calendar_events/${id}`, null, { ttl: 0 });
    if (!isReservation(e)) throw new CanvasError(`"${e.title}" is a calendar event, not an appointment you booked, so it wasn't cancelled. list_my_reservations shows your appointments.`, { code: 'BLOCKED' });
    return e;
  };
  tool({ name: 'cancel_reservation', group: I, write: true, confirm: true, preview: async (a) => { await reservation(a.event_id); return eventPreview('CANCEL this reservation')(a); }, description: 'Cancel an appointment reservation you made.', schema: { event_id: ID, cancel_reason: z.string().optional() }, handler: async (a) => { await reservation(a.event_id); return ok(await canvas.del(`/calendar_events/${a.event_id}`, { cancel_reason: a.cancel_reason }), 'Cancelled.'); } });
  tool({ name: 'list_my_reservations', group: I, description: 'Appointment slots you have currently reserved.', handler: async () => {
    const rows = (await calendarEvents({ from: addDays(today(), -7), to: addDays(today(), 60) })).filter(isReservation);
    return ok(addLocalDates(pick(rows, [...EVENT_FIELDS, 'appointment_group_id', 'comments']), friendly), rows.length ? null : 'You have no appointments booked.');
  } });
  get({ name: 'get_course_pace', group: I, description: 'Course pacing plan for self-paced courses (per-module day allocations).', path: (a) => `/courses/${a.course_id}/course_pacing`, schema: { course_id: COURSE } });
}
