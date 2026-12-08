import { afterAll, describe, expect, it } from '@jest/globals';

import env from '@config/env.js';
import { parseDatabaseUrl, prisma, tx, undoneTx } from '@db/client.js';
import { ResourceBusyError } from '@utils/errors.js';

import { rejectedBy } from '../../helpers/errors.js';
import { deferred } from '../../helpers/interleave.js';

// every connection of the pool of this process held by a transaction that waits for the gate
async function holdThePool() {
  const size = parseDatabaseUrl(env.DATABASE_URL).pool.max ?? 10;
  const gate = deferred();
  let started = 0;
  const allStarted = deferred();
  const holders = Array.from({ length: size }, () =>
    prisma.$transaction(
      async () => {
        started += 1;
        if (started === size) allStarted.resolve();
        await gate.promise;
      },
      { maxWait: 10_000, timeout: 30_000 },
    ),
  );
  await allStarted.promise;
  return {
    release: async () => {
      gate.resolve();
      await Promise.all(holders);
    },
  };
}

afterAll(async () => {
  await prisma.$disconnect();
});

// a read undone by its transaction whose queries ended in time: the answer is the answer, not a busy
// database, whenever the code of the app around them ends
describe('a read the transaction undoes', () => {
  it('gives its answer when it took longer than the time of the transaction', async () => {
    const answer = await undoneTx(
      async (db) => {
        await db.$queryRaw`select 1`;
        await new Promise((resolve) => setTimeout(resolve, 300));
        return 'the cart';
      },
      { timeout: 200 },
    );

    expect(answer).toBe('the cart');
  });
});

describe('a transaction that could not start', () => {
  it('is told apart from one whose time ran out: nothing of it ran', async () => {
    const pool = await holdThePool();
    let ran = false;
    try {
      const err = await rejectedBy(() =>
        prisma.$transaction(
          async () => {
            ran = true;
          },
          { maxWait: 200 },
        ),
      );
      expect(err).toBeInstanceOf(ResourceBusyError);
      expect((err as ResourceBusyError).details).toMatchObject({
        reason: 'TRANSACTION_NOT_STARTED',
      });
      expect(ran).toBe(false);
    } finally {
      await pool.release();
    }
  });

  it('is run again by tx() once a connection is free, and runs once', async () => {
    const pool = await holdThePool();
    let runs = 0;
    const done = tx(
      async () => {
        runs += 1;
        return 'done';
      },
      { maxWait: 300 },
    );
    // the first attempt has given up by now; the next one finds the pool free
    setTimeout(() => void pool.release(), 400);

    await expect(done).resolves.toBe('done');
    expect(runs).toBe(1);
  });
});
