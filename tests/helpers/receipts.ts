import { asAdmin } from './db.js';
import { realFiskaly } from './fiskaly.js';

// the looks at the receipts of the orders while none of them is settled, and the pause between two
// with the real service (the mock registers by the next look)
const LOOKS = 60;
const PAUSE_MS = 3_000;

// sweeps until no receipt of the orders waits. The tax authority of the test takes seconds to over
// a minute for a receipt, and a correction goes only once the receipt it corrects is registered: the
// looks are counted for each step of such a chain, from the last receipt settled, not for all of it.
// When none is settled for that long the test fails with the receipts that wait
export async function untilReceiptsDone(
  orderIds: number[],
  sweep: () => Promise<unknown>,
): Promise<void> {
  let least = Infinity;
  let looks = 0;
  for (;;) {
    const waiting = await asAdmin((tx) =>
      tx.taxDocument.findMany({
        where: { orderId: { in: orderIds }, receiptState: 'pending' },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          orderId: true,
          kind: true,
          correctsId: true,
          provider: true,
          receiptAttempts: true,
        },
      }),
    );
    if (!waiting.length) return;
    if (waiting.length < least) {
      least = waiting.length;
      looks = 0;
    }
    if (looks === LOOKS) {
      throw new Error(`the receipts are still waiting: ${JSON.stringify(waiting)}`);
    }
    looks += 1;
    await sweep();
    if (realFiskaly) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}
