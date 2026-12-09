import { Router } from 'express';
import { z } from 'zod';
import type { CallHistoryResponse, CallResponse, CurrentCallResponse } from '../api.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { h, parse, zId } from '../http.ts';
import { limiter } from '../limits.ts';
import { listCallHistory } from '../services/call-history.ts';
import { acceptCall, callConfig, connectedCall, createCall, currentCall, declineCall, endCall, getCall, heartbeatCall, signalCall } from '../services/calls.ts';
import { zClientId } from './shared.ts';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const historySchema = z.object({
  before: z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/, 'Invalid call history cursor').optional(),
  limit: z.string().max(3).regex(/^[1-9][0-9]*$/, 'Use a positive whole number')
    .transform(Number).pipe(z.number().int().min(1).max(100)).default(25),
}).strict();
const clientSchema = z.object({ clientId: zClientId }).strict();
const createSchema = z.object({ channelId: zId, kind: z.enum(['voice', 'video']), clientId: zClientId, meetingId: uuid.optional() }).strict();
const endSchema = z.object({ clientId: zClientId, reason: z.enum(['hangup', 'media_failed', 'page_closed']).optional() }).strict();
const noControls = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);
const sdp = z.string().min(1).max(64 * 1024)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 64 * 1024 && !value.includes('\0'), 'The session description is too large or invalid');
const signalSchema = z.object({
  clientId: zClientId,
  signalId: uuid,
  payload: z.discriminatedUnion('type', [
    z.object({ type: z.literal('offer'), sdp }).strict(),
    z.object({ type: z.literal('answer'), sdp }).strict(),
    z.object({
      type: z.literal('candidate'),
      candidate: z.object({
        // An empty candidate is the end-of-candidates marker and is valid.
        candidate: z.string().max(2048).refine((value) => Buffer.byteLength(value, 'utf8') <= 2048 && noControls(value), 'The ICE candidate is too large or invalid'),
        sdpMid: z.string().max(128).refine(noControls, 'Invalid media id').nullable(),
        sdpMLineIndex: z.number().int().min(0).max(65535).nullable(),
        usernameFragment: z.string().max(256).refine(noControls, 'Invalid ICE username fragment').nullable().optional(),
      }).strict(),
    }).strict(),
  ]),
}).strict();

/** Mount with api.use(callRoutes()); paths already include /calls. */
export function callRoutes(): Router {
  const r = Router();
  r.use(requireAuth);
  r.use('/calls', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const starts = limiter({ by: 'user', windowMs: 60_000, max: 12, message: 'Please wait before placing another call.' });
  const controls = limiter({ by: 'user', windowMs: 60_000, max: 120, message: 'Too many call updates. Please wait a moment.' });
  const signals = limiter({ by: 'user', windowMs: 10_000, max: 180, message: 'Too many signaling requests. Please wait a moment.' });

  // Fixed paths precede the UUID route.
  r.get('/calls/config', h(async (req, res) => { res.json(await callConfig(me(req))); }));
  r.get('/calls/current', h(async (req, res) => {
    const body: CurrentCallResponse = { call: await currentCall(me(req)) };
    res.json(body);
  }));
  r.get('/calls/history', h(async (req, res) => {
    const body: CallHistoryResponse = await listCallHistory(me(req), parse(historySchema, req.query));
    res.json(body);
  }));
  r.get('/calls/:id', h(async (req, res) => {
    const body: CallResponse = { call: await getCall(me(req), parse(uuid, req.params.id)) };
    res.json(body);
  }));

  r.post('/calls', starts, h(async (req, res) => {
    const body: CallResponse = { call: await createCall(me(req), parse(createSchema, req.body)) };
    res.status(201).json(body);
  }));
  r.post('/calls/:id/accept', controls, h(async (req, res) => {
    const { clientId } = parse(clientSchema, req.body);
    const body: CallResponse = { call: await acceptCall(me(req), parse(uuid, req.params.id), clientId) };
    res.json(body);
  }));
  r.post('/calls/:id/decline', controls, h(async (req, res) => {
    const { clientId } = parse(clientSchema, req.body);
    const body: CallResponse = { call: await declineCall(me(req), parse(uuid, req.params.id), clientId) };
    res.json(body);
  }));
  r.post('/calls/:id/end', controls, h(async (req, res) => {
    const { clientId, reason } = parse(endSchema, req.body);
    const body: CallResponse = { call: await endCall(me(req), parse(uuid, req.params.id), clientId, reason) };
    res.json(body);
  }));
  r.post('/calls/:id/connected', controls, h(async (req, res) => {
    const { clientId } = parse(clientSchema, req.body);
    const body: CallResponse = { call: await connectedCall(me(req), parse(uuid, req.params.id), clientId) };
    res.json(body);
  }));
  r.post('/calls/:id/heartbeat', controls, h(async (req, res) => {
    const { clientId } = parse(clientSchema, req.body);
    await heartbeatCall(me(req), parse(uuid, req.params.id), clientId);
    res.status(204).end();
  }));
  r.post('/calls/:id/signal', signals, h(async (req, res) => {
    const { clientId, signalId, payload } = parse(signalSchema, req.body);
    await signalCall(me(req), parse(uuid, req.params.id), clientId, signalId, payload);
    res.status(204).end();
  }));

  return r;
}
