import { InternalError, ServiceUnavailableError } from '@utils/errors.js';
import { CURRENCIES_WITHOUT_CENTS } from '@config/currency.js';

import stripe from './stripeClient.js';
import { isStripeResourceMissing, isStripeUnavailable } from './stripeCheckout.helper.js';

import type Stripe from 'stripe';
import type { PaymentFee, PaymentFeeLine } from '../types.js';

// Stripe writes a fee in the smallest unit of the currency of the balance (cents, the units of a
// currency with no cents; the krona of Iceland and the shilling of Uganda still with two zero digits)
const wholeAtStripe = (currency: string) =>
  CURRENCIES_WITHOUT_CENTS.has(currency) && currency !== 'isk' && currency !== 'ugx';

const amountOf = (minor: number, currency: string): string => {
  if (!Number.isSafeInteger(minor))
    throw new InternalError({ reason: 'STRIPE_FEE_INVALID', minor });
  if (wholeAtStripe(currency)) return String(minor);
  const sign = minor < 0 ? '-' : '';
  const whole = Math.abs(minor);
  return `${sign}${Math.floor(whole / 100)}.${String(whole % 100).padStart(2, '0')}`;
};

// the move on the balance a line names: the charge of a payment, a refund, a move of a dispute; null
// while Stripe has not made it
async function transactionOf(line: PaymentFeeLine): Promise<Stripe.BalanceTransaction | null> {
  const read = (id: string) => stripe.balanceTransactions.retrieve(id);

  // a late payment is a charge like any payment (its money goes back, the fee stays)
  if ((line.event === 'money.payment' || line.event === 'money.late_payment') && line.paymentId) {
    const payment = await stripe.paymentIntents.retrieve(line.paymentId, {
      expand: ['latest_charge.balance_transaction'],
    });
    const charge = payment.latest_charge;
    if (!charge || typeof charge === 'string') return null;
    const moved = charge.balance_transaction;
    if (!moved) return null;
    return typeof moved === 'string' ? read(moved) : moved;
  }
  if (line.event === 'money.refund' && line.refundId) {
    const refund = await stripe.refunds.retrieve(line.refundId);
    const moved = refund.balance_transaction;
    if (!moved) return null;
    return typeof moved === 'string' ? read(moved) : moved;
  }
  if (
    (line.event === 'money.dispute_withdrawn' || line.event === 'money.dispute_reinstated') &&
    line.balanceTxId
  ) {
    return read(line.balanceTxId);
  }
  return null;
}

// the fee of a line (PaymentProvider.feeOf): Stripe gives the fee taken above 0 and the one given
// back with a dispute won below 0, as our sign
export async function stripeFeeOf(line: PaymentFeeLine): Promise<PaymentFee | null> {
  try {
    const moved = await transactionOf(line);
    if (!moved) return null;
    return { fee: amountOf(moved.fee, moved.currency), currency: moved.currency };
  } catch (err) {
    if (isStripeUnavailable(err)) {
      throw new ServiceUnavailableError('PAYMENT_PROVIDER_UNAVAILABLE', undefined, err);
    }
    if (isStripeResourceMissing(err)) {
      throw new InternalError({ reason: 'STRIPE_FEE_SOURCE_NOT_FOUND', event: line.event }, err);
    }
    throw err;
  }
}
