import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';

import { MAIL_DELIVERY } from '@services/email/mailKinds.js';

// The mails the shop owes a person (by law, about their money, the safety of an account) never get
// lost without a line mail.failed (fable-recheck4, the full pass of the mails): each kind the worker
// tries again stands in the queue from before its first try (whileOwed), its sender queues it again
// on a failed try (queueDutyMail), and the pass of the queue tries again a sender that threw

const RETRIES = 'src/routes/api/payments/services/helpers/moneyMailRetries.helper.ts';

function filesOf(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesOf(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

const sources = filesOf('src')
  .filter((file) => !file.endsWith('moneyMailRetries.helper.ts'))
  .map((file) => ({ file, text: readFileSync(file, 'utf8') }));

// the kinds the pass of the queue knows, each with what it says of itself: the mails it sends, and
// how it knows the mail is still for the person
const entries = [
  ...readFileSync(RETRIES, 'utf8').matchAll(/^ {2}'([a-z_]+\.[a-z_]+)': \{\n([\s\S]*?)^ {2}\},$/gm),
].map((match) => ({ kind: match[1]!, body: match[2]! }));
const kinds = entries.map((entry) => entry.kind);

// the mails a pass tries again (mailKinds.ts: retried, tracked), but those tried again another way:
// the mail of the payment has its mark on the order (paidMailAt), the reminder of a pickup is tried
// again by the pass of the pickups
const OWN_WAY = ['orderNotice.pickup_reminder', 'orderPaid'];

describe('the mails the shop owes a person', () => {
  it('are known to the pass of the queue', () => {
    expect(kinds.length).toBeGreaterThan(15);
  });

  it.each(kinds)('%s: queued again by its sender and held in the queue while it goes', (kind) => {
    // the words of the source without their spaces, as the formatter may break a call
    const queued = sources
      .map(({ text }) => text.replace(/\s+/g, ''))
      .filter((text) => text.includes(`kind:'${kind}'`));

    expect(queued.length).toBeGreaterThan(0);
    expect(queued.some((text) => text.includes('queueDutyMail('))).toBe(true);
    expect(queued.some((text) => text.includes(`whileOwed({kind:'${kind}'`))).toBe(true);
  });

  // a mail tried again days later may tell what is no longer so (item 16 of the last round of the
  // logic): each kind looks at the state it tells of before it goes again, or says why it always holds
  it.each(kinds)(
    '%s: looks whether the mail is still for the person, or says why it always is',
    (kind) => {
      const { body } = entries.find((entry) => entry.kind === kind)!;

      expect(body).toMatch(
        /due: (?:async )?\(|due: \{\s*(?:always|sender):\s*(?:'[^']{20,}|[A-Z_]+\b)/,
      );
    },
  );

  it('try again every mail the shop owes, but those tried again their own way', () => {
    const owed = Object.entries(MAIL_DELIVERY)
      .filter(([, how]) => how === 'retried' || how === 'tracked')
      .map(([mail]) => mail);
    const named = entries.flatMap(({ body }) =>
      [...(/mails: \[([^\]]*)\]/.exec(body)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!),
    );

    expect(owed.filter((mail) => !named.includes(mail)).sort()).toEqual(OWN_WAY);
    expect(named.filter((mail) => !owed.includes(mail))).toEqual([]);
  });

  it('are tried again when a sender threw, never forgotten', () => {
    const pass = readFileSync(RETRIES, 'utf8');

    expect(pass).toMatch(/\} else if \(threw\) \{\s+await queueDutyMail\(/);
  });
});
