import { describe, expect, it } from '@jest/globals';

import { assertMayWrite } from '@routes/api/chat/services/helpers/messageSender.helper.js';

import { thrownBy } from '../../../../../../helpers/errors.js';

// who may write a message in a chat: only its customer and the admins, the admins once the chat is
// theirs, a guest only while it is with the bot, nobody in a closed one

type Thread = Parameters<typeof assertMayWrite>[0];

const GUEST_ID = '0e6f5b2c-5d0e-4b0f-9d0a-3c1c7f1a2b3c';

const thread = (over: Partial<Thread>): Thread => ({
  id: 'b2c7e1de-6c0f-4f3e-8a53-8a7f0e8a1d11',
  userId: 7,
  guestId: null,
  type: 'bot',
  status: 'open',
  adminRequestedAt: null,
  adminUnreadSince: null,
  adminJoinedAt: null,
  ...over,
});
const ofGuest = { userId: null, guestId: GUEST_ID };

describe('assertMayWrite', () => {
  it('gives the sender type of the customer of the chat and of an admin', () => {
    expect(assertMayWrite(thread(ofGuest), GUEST_ID as never, 'GUEST')).toBe('guest');
    expect(assertMayWrite(thread({}), 7 as never, 'USER')).toBe('user');
    expect(assertMayWrite(thread({ type: 'admin' }), 7 as never, 'USER')).toBe('user');
    expect(assertMayWrite(thread({ type: 'admin' }), 1 as never, 'ADMIN')).toBe('admin');
    expect(assertMayWrite(thread({ type: 'admin' }), 2 as never, 'ROOT')).toBe('admin');
  });

  it.each([
    ['a closed chat', thread({ status: 'closed' }), 7, 'USER', 409, 'CHAT_THREAD_CLOSED'],
    ['the chat of another guest', thread(ofGuest), 'other', 'GUEST', 403, 'CHAT_THREAD_FORBIDDEN'],
    ['the chat of another user', thread({}), 8, 'USER', 403, 'CHAT_THREAD_FORBIDDEN'],
    ['a role of no chat', thread({}), 7, 'OTHER', 403, 'CHAT_THREAD_FORBIDDEN'],
    ['an admin with the bot', thread({}), 1, 'ADMIN', 409, 'CHAT_THREAD_NOT_ESCALATED'],
    [
      'a guest with the admins',
      thread({ ...ofGuest, type: 'admin' }),
      GUEST_ID,
      'GUEST',
      403,
      'CHAT_GUEST_ADMIN_FORBIDDEN',
    ],
  ])('refuses %s', (_name, chat, actorId, role, statusCode, errorCode) => {
    expect(thrownBy(() => assertMayWrite(chat, actorId as never, role as never))).toMatchObject({
      statusCode,
      errorCode,
    });
  });
});
