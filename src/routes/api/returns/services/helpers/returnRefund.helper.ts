import type { MoneyActor } from '@routes/api/payments/services/helpers/settleMoneyRefund.helper.js';

// what begin_return_refund (db/05) says to ask the provider for: the key of the request (none when
// money already sent another way covered all of it: nothing is asked, the rows are refunded at once,
// settled is true), the sum and the rows (none for a way back left alone, a transfer of its own)
export type StartedRefund = {
  key: string | null;
  returnId: number;
  orderId: number;
  provider: string;
  paymentId: string;
  amount: string;
  itemIds: number[];
  settled: boolean;
};

// who gives money back: an admin or root, or the system for a buyer's own withdrawal
export type RefundActor = MoneyActor;
