import env from '@config/env.js';

// domain of the tests when SITE_DOMAIN is not set: reserved for examples, mail to it is never
// delivered to anyone
const DEV_SITE_DOMAIN = 'example.com';

// a bare domain name: dot-separated labels of letters, digits and dashes, at least two of them
const DOMAIN_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function resolveSiteDomain(): string {
  const raw = env.SITE_DOMAIN.trim().toLowerCase();

  // SITE_DOMAIN is required in development as in production (src/config/env.ts stops the start
  // without it); only the tests fall back to example.com
  if (!raw) return DEV_SITE_DOMAIN;

  if (!DOMAIN_NAME.test(raw)) {
    throw new Error(
      'Invalid env variable: SITE_DOMAIN must be a domain name such as shop.example.com, ' +
        'without a scheme, a port or a path',
    );
  }

  return raw;
}

// the domain the site lives on
export const siteDomain: string = resolveSiteDomain();

// the domain for addresses the app makes up itself (a deleted account): ours, so a mail that
// still goes to such an address never reaches a domain of someone else
export function requireSiteDomain(): string {
  return siteDomain;
}
