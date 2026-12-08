import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import env from '@config/env.js';

import { startApp, stopApp } from '../../../helpers/app.js';
import { takeLogs } from '../../../helpers/logs.js';
import { callback, FRONTEND_CALLBACK, landing, startLogin } from '../../../helpers/oauth.js';

// a shop may offer a login with only some providers: the server of a provider without the id of its
// app (an empty *_CLIENT_ID, which env allows) answers its routes with a refusal of its own, not a
// server error
let app: FastifyInstance;

beforeAll(async () => {
  app = await startApp();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await stopApp();
});

const PROVIDERS = [
  ['github', 'GITHUB_CLIENT_ID'],
  ['google', 'GOOGLE_CLIENT_ID'],
  ['linkedin', 'LINKEDIN_CLIENT_ID'],
] as const;

describe.each(PROVIDERS)('a login with %s the server has no app of', (provider, key) => {
  it('refuses the start with OAUTH_PROVIDER_DISABLED and sends nobody to the provider', async () => {
    jest.replaceProperty(env, key, '');

    const res = await app.inject({ method: 'GET', url: `/api/auth/oauth/${provider}` });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'OAUTH_PROVIDER_DISABLED' });
    expect(res.headers.location).toBeUndefined();
  });

  it('sends a browser that comes back from the provider to the frontend with OAUTH_PROVIDER_DISABLED', async () => {
    // the login started while the app was there; the server lost it before the browser came back
    const { guestId, state } = await startLogin(app, provider);
    jest.replaceProperty(env, key, '');
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const res = await callback(app, provider, { code: 'test-code', state }, `guestId=${guestId}`);

    expect(landing(res)).toEqual({
      status: 302,
      page: FRONTEND_CALLBACK,
      error: 'OAUTH_PROVIDER_DISABLED',
    });
    // the code is not redeemed at the provider, and it is no failure of the server
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(takeLogs({ msg: 'oauth login failed' })).toHaveLength(0);
  });
});
