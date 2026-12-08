import stripe from './stripeClient.js';
import { InternalError, ServiceUnavailableError } from '@utils/errors.js';

import { isStripeResourceMissing, isStripeUnavailable } from './stripeCheckout.helper.js';

import type Stripe from 'stripe';
import type { PaymentReview } from '../types.js';

// a review of radar in the words of the app
function reviewOf(review: Stripe.Review): PaymentReview {
  const payment = review.payment_intent;
  return {
    id: review.id,
    paymentId: typeof payment === 'string' ? payment : (payment?.id ?? null),
    open: review.open,
  };
}

// stripe out of reach is PAYMENT_PROVIDER_UNAVAILABLE (ask again later), an object it has no
// record of a server error; anything else goes on as it is
function reviewFailure(err: unknown, what: Record<string, unknown>): unknown {
  if (isStripeUnavailable(err)) {
    return new ServiceUnavailableError('PAYMENT_PROVIDER_UNAVAILABLE', undefined, err);
  }
  if (isStripeResourceMissing(err)) return new InternalError(what, err);
  return err;
}

// a review as it stands at stripe now, whatever event told of it: review.opened and review.closed
// may come in any order, or again
export async function getStripeReview(reviewId: string): Promise<PaymentReview> {
  try {
    return reviewOf(await stripe.reviews.retrieve(reviewId));
  } catch (err) {
    throw reviewFailure(err, { reason: 'STRIPE_REVIEW_NOT_FOUND', reviewId });
  }
}

// the latest review of the charge of a payment, while it is open (a charge names its latest one)
export async function openStripeReviewOf(paymentIntentId: string): Promise<PaymentReview | null> {
  let payment: Stripe.PaymentIntent;
  try {
    payment = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge.review'],
    });
  } catch (err) {
    throw reviewFailure(err, { reason: 'STRIPE_PAYMENT_NOT_FOUND', paymentId: paymentIntentId });
  }

  const charge = payment.latest_charge;
  const review = charge && typeof charge !== 'string' ? charge.review : null;
  if (!review || typeof review === 'string' || !review.open) return null;
  return reviewOf(review);
}
