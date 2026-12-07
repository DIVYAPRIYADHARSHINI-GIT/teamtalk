// Chosen availability is persisted independently of live WebSocket presence and scheduled DND hours.
import { Router } from 'express';
import { z } from 'zod';
import type { MeResponse } from '../api.ts';
import { me, requireAuth } from '../auth/middleware.ts';
import { hub } from '../context.ts';
import { db } from '../db.ts';
import { h, parse, unauthorized } from '../http.ts';
import { meDto, USER_COLUMNS, userDto, type PublicUserRow } from '../services/dto.ts';

const availabilitySchema = z.object({
  availability: z.enum(['available', 'away', 'dnd', 'in_meeting'], {
    error: 'Choose Available, Away, Do not disturb, or In a meeting',
  }),
}).strict();

export function presenceRoutes(): Router {
  const r = Router();
  r.put('/me/availability', requireAuth, h(async (req, res) => {
    const actor = me(req);
    const input = parse(availabilitySchema, req.body);
    // Shared demo users may change this choice, but this endpoint cannot change their profile,
    // password, notification hours, or anyone's connectivity. No client-supplied user id is accepted.
    const row = await db.one<PublicUserRow>(
      `update users set availability = $2 where id = $1 returning ${USER_COLUMNS}`,
      [actor.id, input.availability],
    );
    if (!row) throw unauthorized();
    // broadcast() sends to authenticated sockets only; the public DTO excludes email/settings.
    hub().broadcast({ t: 'user.updated', user: userDto(row) });
    const body: MeResponse = { user: meDto(row) };
    res.json(body);
  }));
  return r;
}