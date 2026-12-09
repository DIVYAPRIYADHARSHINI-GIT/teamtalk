import { Router } from 'express';
import { z } from 'zod';
import { normalizeTaskText } from '../../../shared/task-text.ts';
import { me, requireAdmin, requireAuth } from '../auth/middleware.ts';
import { h, paramId, parse } from '../http.ts';
import { limiter } from '../limits.ts';
import {
  createTask, evaluateTask, getTask, listTasks, taskAccessHistory, taskContext, taskDirectory,
  taskPerformance, updateTask, updateTaskHierarchy, updateTaskProgress,
} from '../services/tasks.ts';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const queryInteger = z.string().max(16).regex(/^[1-9][0-9]*$/, 'Use a positive whole number').transform(Number).pipe(id);
const page = {
  before: queryInteger.optional(),
  limit: queryInteger.pipe(z.number().max(100, 'Use a limit between 1 and 100')).default(25),
};
const status = z.enum(['todo', 'in_progress', 'blocked', 'done']);
const priority = z.enum(['low', 'normal', 'high']);
const scope = z.enum(['mine', 'team', 'all']).default('mine');
const plainText = (min: number, max: number, multiline = false) => z.string().max(max * 4)
  .transform((value) => normalizeTaskText(value, multiline))
  .refine((value) => [...value].length >= min && [...value].length <= max, `Use ${min} to ${max} characters`)
  .refine((value) => !/[<>]/.test(value), 'Use plain text without HTML or angle brackets');
// POST/PATCH deadline contract: canonical UTC ISO milliseconds, truncating extra fractional digits
// without rounding. null clears a deadline; omitting dueAt on PATCH preserves its stored value.
const dueAt = z.string().max(40).datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).getUTCFullYear() >= 1, 'Use a valid ISO date and time with a timezone')
  .transform((value) => new Date(value).toISOString())
  .nullable();
const metadata = { title: plainText(2, 150), description: plainText(0, 4000, true), priority, dueAt };
const createSchema = z.object({ assigneeId: id, title: metadata.title, description: metadata.description.optional(), priority: priority.optional(), dueAt: dueAt.optional() }).strict();
const updateSchema = z.object({ expectedRevision: revision, ...z.object(metadata).partial().shape }).strict()
  .refine((value) => Object.keys(value).length > 1, 'Supply at least one task detail to change');
const progressSchema = z.object({ expectedRevision: revision, status, progress: z.number().int().min(0).max(100) }).strict()
  .refine((value) => value.status === 'todo' ? value.progress === 0 : value.status === 'done' ? value.progress === 100 : value.progress <= 99,
    { message: 'Todo requires 0%, done requires 100%, and other states must be below 100%', path: ['progress'] });
const evaluationSchema = z.object({ expectedRevision: revision, rating: z.number().int().min(1).max(5), comment: plainText(1, 2000, true) }).strict();
const hierarchySchema = z.object({ expectedRevision: revision, teamLeadId: id.nullable(), managerId: id.nullable(), higherManagerId: id.nullable(), hrAccess: z.boolean() }).strict();
const listSchema = z.object({ ...page, scope, status: status.optional(), assigneeId: queryInteger.optional(),
  q: z.string().trim().max(200).refine((value) => !value.includes('\u0000'), 'Search cannot contain NUL characters').optional(),
}).strict();
const performanceSchema = z.object({ ...page, scope }).strict();
const historySchema = z.object(page).strict();

/** Parent mounts this router at /api/tasks. Static paths MUST precede /:id. */
export function taskRoutes(): Router {
  const r = Router();
  r.use(requireAuth);
  r.use('/admin', requireAdmin); // Early gate only; the service also revalidates the locked current role.
  const writes = limiter({ by: 'user', windowMs: 60_000, max: 60, message: 'Please wait before making more task changes.' });

  r.get('/context', h(async (req, res) => {
    res.json(await taskContext(me(req)));
  }));
  r.get('/performance', h(async (req, res) => {
    res.json(await taskPerformance(me(req), parse(performanceSchema, req.query)));
  }));
  r.get('/admin/people', h(async (req, res) => {
    res.json(await taskDirectory(me(req)));
  }));
  r.put('/admin/people/:id/hierarchy', writes, h(async (req, res) => {
    res.json(await updateTaskHierarchy(me(req), paramId(req, 'id'), parse(hierarchySchema, req.body)));
  }));
  r.get('/admin/history', h(async (req, res) => {
    res.json(await taskAccessHistory(me(req), parse(historySchema, req.query)));
  }));
  r.get('/', h(async (req, res) => {
    res.json(await listTasks(me(req), parse(listSchema, req.query)));
  }));
  r.post('/', writes, h(async (req, res) => {
    res.status(201).json(await createTask(me(req), parse(createSchema, req.body)));
  }));
  r.get('/:id', h(async (req, res) => {
    res.json(await getTask(me(req), paramId(req, 'id')));
  }));
  r.patch('/:id', writes, h(async (req, res) => {
    res.json(await updateTask(me(req), paramId(req, 'id'), parse(updateSchema, req.body)));
  }));
  r.put('/:id/progress', writes, h(async (req, res) => {
    res.json(await updateTaskProgress(me(req), paramId(req, 'id'), parse(progressSchema, req.body)));
  }));
  r.post('/:id/evaluation', writes, h(async (req, res) => {
    res.json(await evaluateTask(me(req), paramId(req, 'id'), parse(evaluationSchema, req.body)));
  }));
  return r;
}
