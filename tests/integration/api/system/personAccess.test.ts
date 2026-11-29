import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { declaredRoutes } from '../../../../src/plugins/personAccess.plugin.js';

import { startApp, stopApp } from '../../../helpers/app.js';

// Every route an admin or root reads says what it shows of a person (config.personalData, the
// access log): a card, a list, or nothing of a person with why. A new route without it fails here,
// so no place where the staff see the data of a person stays out of the access log. The routes of
// the newsletters an admin runs have their guards on the plugin of the module, so they are named by
// their path

const NEWSLETTER_ADMIN = /^\/api\/newsletters\/(subscribers|blocklist|campaigns)/;

beforeAll(async () => {
  await startApp();
});

afterAll(async () => {
  await stopApp();
});

describe('the access log', () => {
  it('knows what each route an admin or root reads shows of a person', () => {
    const read = declaredRoutes().filter(
      (route) =>
        route.method === 'GET' &&
        // a route a guest reads too is public: the catalog, the reviews
        !route.roles?.includes('GUEST') &&
        (route.roles?.some((role) => role === 'ADMIN' || role === 'ROOT') ||
          NEWSLETTER_ADMIN.test(route.url)),
    );

    expect(read.length).toBeGreaterThan(40);
    expect(read.filter((route) => route.personalData === null).map((route) => route.url)).toEqual(
      [],
    );
  });

  it('names a place for a card and a list, and why for nothing of a person', () => {
    for (const route of declaredRoutes()) {
      const spec = route.personalData;
      if (!spec) continue;
      if (spec.kind === 'none') expect(spec.why.length).toBeGreaterThan(5);
      else expect(spec.place).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });
});
