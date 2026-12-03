import { describe, expect, it } from '@jest/globals';

import { deletedEmailOf, isDeletedEmail } from '@helpers/deletedEmail.js';
import { siteDomain } from '@helpers/siteDomain.js';

// the tests run with a domain of the site: SITE_DOMAIN, or example.com when it is not set
const domain = siteDomain!;

describe('deletedEmailOf', () => {
  it('gives the id on the domain of the site, with nothing of the old address', () => {
    expect(deletedEmailOf(57, 'shop.example.com')).toBe('deleted+57@shop.example.com');
  });
});

describe('isDeletedEmail', () => {
  it('knows the address a deleted account gets, in any case and with spaces around it', () => {
    for (const email of [
      `deleted+57@${domain}`,
      `DELETED+57@${domain.toUpperCase()}`,
      ` deleted+57@${domain} `,
    ]) {
      expect(isDeletedEmail(email)).toBe(true);
    }
  });

  it('takes any other address for an address of a person', () => {
    for (const email of [
      `deleted+57@other-${domain}`,
      `deleted+57@sub.${domain}`,
      `deleted+@${domain}`,
      `deleted+5a@${domain}`,
      `deleted+57+olena_k_at_gmail_com@${domain}`,
      `deleted57@${domain}`,
      `anna@${domain}`,
      'deleted+57@deleted.invalid',
      'not an address',
    ]) {
      expect(isDeletedEmail(email)).toBe(false);
    }
  });
});
