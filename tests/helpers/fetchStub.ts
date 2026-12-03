import { jest } from '@jest/globals';

import { isSendGridMockInPlace } from './mail.js';

export type FetchCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  // the signal of the call, an answer that waits for it ends the way an aborted request ends
  signal?: AbortSignal;
  redirect?: RequestRedirect;
};

// replace the global fetch for one test; every call is recorded, the handler gives the answer
export function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  // the mails the step sends go on to the mail mock of the tests, when it is in place: a stub answers
  // its provider, not the mail provider of the shop. Never to the network: without the mock (a unit
  // test) the handler answers them too
  const mailMock = isSendGridMockInPlace();
  const before = globalThis.fetch.bind(globalThis);

  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (mailMock && url.startsWith('https://api.sendgrid.com/')) return before(input, init);
    const call: FetchCall = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body == null ? '' : String(init.body),
      ...(init?.signal ? { signal: init.signal } : {}),
      ...(init?.redirect ? { redirect: init.redirect } : {}),
    };

    calls.push(call);
    return handler(call);
  });

  return calls;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}
