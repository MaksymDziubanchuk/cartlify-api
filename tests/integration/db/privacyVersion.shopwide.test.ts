import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { inRolledBackTx, type Actor } from '../../helpers/db.js';
import { closeSessions, createUser, type TestUser } from '../../helpers/factories.js';
import { inOwnerTx } from '../../helpers/ownerDb.js';

// the version of the privacy policy in force, next to a version of the terms published after it: a
// version of the terms takes the lock of its kind every confirmation of an order waits for, so the
// file runs alone (*.shopwide; tests/unit/tests/legalPublishShopwide.test.ts)

let root: TestUser;

beforeAll(async () => {
  root = await createUser({ role: 'ROOT' });
});

afterAll(async () => {
  await closeSessions([root.id]);
});

const ROOT = (): Actor => ({ role: 'ROOT', userId: root.id });

describe('the version of the privacy policy in force', () => {
  // a version of the privacy policy and one of the terms, published by root in the transaction
  const PRIVACY = `insert into cartlify.legal_documents
      (kind, title, content, "publishedById", "retentionLoginAddressesDays", "retentionGuestDataDays",
       "retentionDeletedChatsDays", "retentionReturnAddressesDays", "retentionReturnPersonalDays",
       "retentionRecipientDays", "retentionNewsletterConsentDays", "retentionNewsletterRecipientsDays", "retentionTaxDocumentsDays",
       "retentionUnverifiedAccountsDays", "retentionBlockedEmailsDays")
    values ('privacy', jsonb_build_object('en', 'The policy'::text), jsonb_build_object('en', 'The text.'::text), $1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1) returning version`;
  const TERMS = `insert into cartlify.legal_documents (kind, title, content, "publishedById")
    values ('terms', jsonb_build_object('en', 'The terms'::text), jsonb_build_object('en', 'The text.'::text), $1) returning version`;
  const CURRENT = 'select cartlify.current_privacy_version() as version';

  it('is the newest version of the policy, whatever was published after it of the other kinds', async () => {
    const answers = await inOwnerTx(async (db) => {
      await db.as(ROOT());
      const [first] = await db.rows<{ version: number }>(PRIVACY, root.id);
      const [afterFirst] = await db.rows<{ version: number }>(CURRENT);
      const [second] = await db.rows<{ version: number }>(PRIVACY, root.id);
      await db.rows(TERMS, root.id);
      const [afterTerms] = await db.rows<{ version: number }>(CURRENT);
      return {
        first: first!.version,
        afterFirst: afterFirst!.version,
        second: second!.version,
        afterTerms: afterTerms!.version,
      };
    });

    expect(answers.afterFirst).toBe(answers.first);
    expect(answers.second).toBe(answers.first + 1);
    expect(answers.afterTerms).toBe(answers.second);
  });

  it('is not a function the app role runs: the functions of the newsletters call it', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(ROOT());
      return db.attempt(CURRENT);
    });

    expect(outcome).toMatchObject({ ok: false, code: '42501' });
  });
});
