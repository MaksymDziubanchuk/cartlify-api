import type { FastifyInstance } from 'fastify';

import { getCsrf, withCsrf, type Csrf } from './csrf.js';

// the customer opens the chat, the way the widget does: the open one, a new one with the bot when
// there is none (POST /api/chat/thread/current); a test that has a csrf token gives it
export async function openCurrentChat(
  app: FastifyInstance,
  cookie: string,
  opts: { headers?: Record<string, string>; csrf?: Csrf } = {},
) {
  return app.inject({
    method: 'POST',
    url: '/api/chat/thread/current',
    headers: { ...withCsrf(opts.csrf ?? (await getCsrf(app)), cookie), ...opts.headers },
  });
}
