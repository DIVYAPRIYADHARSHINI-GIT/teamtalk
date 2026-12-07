import { Router } from 'express';
import { z } from 'zod';
import type { MeetingResponse, MeetingsResponse } from '../api.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { cleanText, h, parse, zId } from '../http.ts';
import { limiter } from '../limits.ts';
import { cancelMeeting, createMeeting, listMeetings, meetingCalendar, updateMeeting, validMeetingTimeZone } from '../services/meetings.ts';

// Require UTC ISO instants, not locale-dependent strings or unqualified local dates.
const instant = z.string().datetime({ offset: false }).max(30).transform((value) => new Date(value));
const uuid = z.uuid().transform((value) => value.toLowerCase());
const title = z.string().max(400, 'Meeting title is too long')
  .transform((value) => cleanText(value).replace(/\s+/g, ' ').trim())
  // Count Unicode characters like PostgreSQL char_length, not UTF-16 code units (e.g. emoji).
  .refine((value) => [...value].length >= 2 && [...value].length <= 100, 'Meeting title must be 2 to 100 characters')
  .refine((value) => !/[<>]/.test(value), 'Use a plain-text title without HTML');
const fields = {
  title,
  kind: z.enum(['voice', 'video']),
  startsAt: instant,
  endsAt: instant,
  timeZone: z.string().trim().min(1).max(100).refine(validMeetingTimeZone, 'Choose a valid time zone'),
};
const createSchema = z.object({ channelId: zId, ...fields }).strict();
const patchSchema = z.object(fields).partial().strict().refine((value) => Object.keys(value).length > 0, 'Supply at least one change');
const listSchema = z.object({ channelId: zId.optional(), includePast: z.enum(['true', 'false']).optional() }).strict();

/** Mount with api.use(meetingRoutes()); paths already include /meetings. */
export function meetingRoutes(): Router {
  const r = Router();
  r.use(requireAuth);
  const writes = limiter({ by: 'user', windowMs: 60_000, max: 30, message: 'Please wait before changing more meeting invitations.' });

  r.get('/meetings', h(async (req, res) => {
    const input = parse(listSchema, req.query);
    const body: MeetingsResponse = { meetings: await listMeetings(me(req), input.channelId, input.includePast === 'true') };
    res.json(body);
  }));

  r.post('/meetings', writes, h(async (req, res) => {
    const { channelId, ...input } = parse(createSchema, req.body);
    const body: MeetingResponse = { meeting: await createMeeting(me(req), channelId, input) };
    res.status(201).json(body);
  }));

  r.patch('/meetings/:id', writes, h(async (req, res) => {
    const body: MeetingResponse = { meeting: await updateMeeting(me(req), parse(uuid, req.params.id), parse(patchSchema, req.body)) };
    res.json(body);
  }));

  r.post('/meetings/:id/cancel', writes, h(async (req, res) => {
    const body: MeetingResponse = { meeting: await cancelMeeting(me(req), parse(uuid, req.params.id)) };
    res.json(body);
  }));

  r.get('/meetings/:id/calendar', h(async (req, res) => {
    const id = parse(uuid, req.params.id);
    const text = await meetingCalendar(me(req), id);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'text/calendar; charset=utf-8');
    // Only a validated UUID is used in the ASCII filename, never the invitation title.
    res.set('Content-Disposition', `attachment; filename="teamtalk-meeting-${id}.ics"`);
    res.send(text);
  }));

  return r;
}
