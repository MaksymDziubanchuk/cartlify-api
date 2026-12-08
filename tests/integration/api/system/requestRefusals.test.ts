import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { startApp, stopApp } from '../../../helpers/app.js';

// the refusals of a request every route shares before its own work: a NUL sign in the query or in
// a path parameter (postgres keeps none in a text), a path parameter the router cannot read. Each
// comes in the shape of every other api error, which the contract check holds against the document

let app: FastifyInstance;

beforeAll(async () => {
  app = await startApp();
});

afterAll(async () => {
  await stopApp();
});

describe('the refusals of a request before its route', () => {
  it.each([
    ['the query of the suggestions', '/api/products/suggestions?q=a%00b'],
    ['the search of the catalog', '/api/products?search=a%00b'],
    ['a path parameter', '/api/newsletters/unsubscribe/ab%00cd'],
  ])('refuses a NUL sign in %s with 400 TEXT_NUL_FORBIDDEN', async (_where, url) => {
    const res = await app.inject({ method: 'GET', url });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 400, errorCode: 'TEXT_NUL_FORBIDDEN' });
  });

  it('refuses a path parameter that is no valid url component with 400 BAD_URL', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/products/%ff%fe' });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 400, errorCode: 'BAD_URL', message: 'Bad Request' });
  });

  it('refuses a path parameter over 100 signs with 414 URI_TOO_LONG', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/newsletters/unsubscribe/${'0'.repeat(101)}`,
    });

    expect(res.statusCode).toBe(414);
    expect(res.json()).toMatchObject({
      code: 414,
      errorCode: 'URI_TOO_LONG',
      message: 'URI Too Long',
    });
  });
});
