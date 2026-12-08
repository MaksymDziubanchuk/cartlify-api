import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';

import { inSuperuserTx } from '../../helpers/ownerDb.js';

// The anonymization of a copy of prod before it goes to dev (db/tools/anonymize_prod_copy.sql, item
// 15 of the last round of the logic): it names every column of every table of the database the
// scripts build, so a new column without its line stops the copy (ANONYMIZE_UNKNOWN_DATA) here and
// not on the day the copy is made; and it runs whole, every statement of it, on that database. As
// the superuser of the test container, the way the tool runs it, in a transaction rolled back.
// Shopwide: the script changes every row of the people of the shop while it runs

const script = readFileSync(
  new URL('../../../db/tools/anonymize_prod_copy.sql', import.meta.url),
  'utf8',
);

// the script as psql runs it: no commands of psql (the hash of the password given empty), its own
// transaction left to the test
const whole = script
  .split('\n')
  .filter((line) => !line.startsWith('\\'))
  .join('\n')
  .replace(/^BEGIN;$/m, '')
  .replace(/^COMMIT;$/m, '')
  .replace(":'password_hash'", "''");

// the check of what the script knows: its first block
const knows = /DO \$\$[\s\S]*?\n\$\$;/.exec(script)![0];

describe('the anonymization of a copy of prod', () => {
  it('knows every column of every table and runs whole', async () => {
    const outcome = await inSuperuserTx((db) => db.attempt(whole));

    expect(outcome.ok ? 'ok' : outcome.message).toBe('ok');
  });

  it('stops at a column it does not know, naming it', async () => {
    const outcome = await inSuperuserTx(async (db) => {
      await db.rows('create table cartlify.anonymize_probe (id integer, note text)');
      return db.attempt(knows);
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: 'ANONYMIZE_UNKNOWN_DATA: anonymize_probe.id, anonymize_probe.note',
    });
  });
});
