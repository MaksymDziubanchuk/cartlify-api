import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';

import { mailMoment, mailZoneOf } from '@services/email/templates/mailTime.js';

// a time a mail names is in the time zone of the shop, which it names, by one helper
// (src/services/email/templates/mailTime.ts; CLAUDE.md: local time only in what a person reads):
// no template writes a time of utc of its own (fable-recheck4, 27)

const TEMPLATES = 'src/services/email/templates';

function filesOf(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesOf(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

describe('the times of the mails', () => {
  it('are written by no template in utc of its own', () => {
    const own = filesOf(TEMPLATES)
      .filter((file) => !file.endsWith('mailTime.ts'))
      .filter((file) => /'UTC'|toISOString\(|toUTCString\(/.test(readFileSync(file, 'utf8')));

    expect(own).toEqual([]);
  });

  it('are in the time zone of the shop, which they name', () => {
    expect(mailZoneOf(undefined)).toBe(process.env.SHOP_TIME_ZONE || 'Europe/Madrid');
    expect(mailMoment(new Date('2026-07-01T10:05:00Z'), 'en', 'Europe/Kyiv')).toBe(
      '1 July 2026 at 13:05 (Europe/Kyiv)',
    );
  });
});
