import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { closeSessions, createUser, type TestUser } from '../../../helpers/factories.js';
import { asAdmin } from '../../../helpers/db.js';
import { watchMail } from '../../../helpers/mail.js';

// PUT and DELETE /api/users/:userId/block: the refusals of the routes and what they keep; the way of
// a blocked buyer is in tests/integration/flows/accountBlock.test.ts

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
const users: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  users.push(root.id);
});

afterAll(async () => {
  try {
    await closeSessions(users);
  } finally {
    await stopApp();
  }
});

const block = (userId: number, payload: Record<string, unknown> = { reason: 'chat_abuse' }) =>
  app.inject({
    method: 'PUT',
    url: `/api/users/${userId}/block`,
    headers: withCsrf(csrf, accessCookie(root)),
    payload,
  });

const unblock = (userId: number) =>
  app.inject({
    method: 'DELETE',
    url: `/api/users/${userId}/block`,
    headers: withCsrf(csrf, accessCookie(root)),
  });

const codeOf = (res: { statusCode: number; json: () => { errorCode?: string } }) => [
  res.statusCode,
  res.json().errorCode,
];

describe('PUT /api/users/:userId/block', () => {
  it('keeps the reason and the note, and writes a line in the admin log', async () => {
    const buyer = await createUser();
    users.push(buyer.id);
    watchMail();

    expect(
      (await block(buyer.id, { reason: 'return_abuse', note: '  Ten returns.  ' })).statusCode,
    ).toBe(200);

    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: buyer.id },
        select: { blockedAt: true, blockReason: true, blockNote: true },
      }),
    );
    expect(row).toMatchObject({
      blockedAt: expect.any(Date),
      blockReason: 'return_abuse',
      blockNote: 'Ten returns.',
    });
    const line = await asAdmin((tx) =>
      tx.adminAuditLog.findFirst({
        where: { entityType: 'user', entityId: buyer.id, event: 'user.block' },
        select: { actorId: true },
      }),
    );
    expect(line?.actorId).toBe(root.id);
  });

  it('refuses a reason not of the list, an admin or root, an account blocked already, and one that is gone', async () => {
    const buyer = await createUser();
    const admin = await createUser({ role: 'ADMIN' });
    const gone = await createUser();
    users.push(buyer.id, admin.id, gone.id);
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/users/${gone.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: {},
    });
    expect(removed.statusCode).toBe(200);
    watchMail();

    expect(codeOf(await block(buyer.id, { reason: 'rude' }))).toEqual([400, 'VALIDATION_ERROR']);
    expect(codeOf(await block(admin.id))).toEqual([400, 'USER_NOT_BLOCKABLE']);
    expect(codeOf(await block(root.id))).toEqual([400, 'USER_NOT_BLOCKABLE']);
    expect(codeOf(await block(gone.id))).toEqual([404, 'USER_NOT_FOUND']);
    expect((await block(buyer.id)).statusCode).toBe(200);
    expect(codeOf(await block(buyer.id))).toEqual([409, 'USER_ALREADY_BLOCKED']);
  });
});

describe('DELETE /api/users/:userId/block', () => {
  it('clears the block, and refuses an account that is not blocked', async () => {
    const buyer = await createUser();
    users.push(buyer.id);
    watchMail();

    expect(codeOf(await unblock(buyer.id))).toEqual([409, 'USER_NOT_BLOCKED']);
    await block(buyer.id, { reason: 'terms_breach', note: 'Spam.' });
    expect((await unblock(buyer.id)).statusCode).toBe(200);

    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: buyer.id },
        select: { blockedAt: true, blockReason: true, blockNote: true },
      }),
    );
    expect(row).toEqual({ blockedAt: null, blockReason: null, blockNote: null });
  });
});
