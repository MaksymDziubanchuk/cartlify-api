import type { FastifySchema } from 'fastify';

import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurityFor } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';

const checkoutSessionParamsExample = {
  sessionId: 'cs_test_123456789',
};

const checkoutSessionResponseExample = {
  checkoutSession: {
    provider: 'stripe',
    sessionId: 'cs_test_123456789',
    url: 'https://checkout.stripe.com/c/pay/cs_test_123456789',
    mode: 'payment',
    status: 'open',
    paymentStatus: 'unpaid',
    expiresAt: '2026-01-01T10:30:00.000Z',
  },
  order: { id: 42, status: 'waiting', paymentRefunded: false },
};

const stripeWebhookHeadersExample = {
  'stripe-signature': 't=1700000000,v1=example_signature',
};

const stripeWebhookResponseExample = {
  received: true,
};

const stripeWebhookSkippedExample = {
  received: true,
  skipped: 'NOT_AN_ORDER',
};

// Schema for user checkout session lookup
const getCheckoutSessionByIdSchema = {
  operationId: 'getStripeCheckoutSessionById',
  summary: 'Get Stripe checkout session by id',
  description:
    'Returns a Stripe checkout session by session id for the authenticated user: the page the buyer comes back to from a Stripe payment page (`WEB_ORIGIN` + `WEB_PAGE_CHECKOUT_SUCCESS`, `?session_id=<id>`) asks how the payment stands. Stripe is asked directly, it knows about the payment before the webhook comes, so `paymentStatus: paid` may come while the order still waits for it. `order` tells the status of the order and whether the money of this payment went back (`paymentRefunded`): a payment after the end of the reservation that the order could not take is paid at Stripe and refunded at once.',

  params: {
    $ref: 'paymentsGetCheckoutSessionByIdParamsSchema#',
    examples: [checkoutSessionParamsExample],
  },

  response: {
    200: {
      description: 'Checkout session was returned successfully.',
      $ref: 'paymentsCheckoutSessionReadResponseSchema#',
      examples: [checkoutSessionResponseExample],
    },

    400: {
      description:
        '`VALIDATION_ERROR`: the id is not one of a Stripe checkout session (`cs_test_…` or `cs_live_…`), Stripe is not asked.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: '`LOGIN_REQUIRED`: the session cookies are no longer valid.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`INSUFFICIENT_ROLE`: only a signed-in buyer reads a checkout session, not a guest, an admin or root.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`CHECKOUT_SESSION_NOT_FOUND`: Stripe has no such session, or it is not one the app opened for an order. `ORDER_NOT_FOUND`: the order of the session is not one of this user.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading checkout session.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description:
        '`PAYMENT_PROVIDER_UNAVAILABLE`: Stripe cannot be reached, ask again a bit later.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for Stripe webhook delivery
const postStripeWebhookSchema = {
  operationId: 'handleStripeWebhook',
  summary: 'Handle Stripe webhook',
  description:
    'Handles the events of Stripe: the payment pages (`checkout.session.*`), the refunds (`refund.created`, `refund.updated`, `refund.failed`), the disputes (`charge.dispute.*`), the warnings of fraud (`radar.early_fraud_warning.*`) and the reviews (`review.*`); any other event is acknowledged and left alone. A paid page takes the step the reservation timer takes for a page whose event did not come: the order becomes paid and the buyer gets a mail (a mail that fails is only logged); a payment the order cannot take (paid by another payment, not payable, amount mismatch, the items changed since the page was opened, out of stock, the order is gone) is written into the money journal as a late payment with its refund in transit before Stripe is asked, and the refund of all of it is asked under one key; a refund Stripe does not answer stays in transit for the worker, a refusal is a failure of the refund in the journal. The same payment delivered again changes nothing, also after the order was shipped, delivered or cancelled. A refund of the app (the key of its request in `metadata.transfer`) settles its lines in the journal: its id, sent (the buyer is mailed), or failed (a line with the sum back; the buyer is mailed unless the money went back already or a dispute at the bank caused it). An expired checkout releases the order reservation only after the payment grace window. A refund made by hand in the dashboard (no key) is a line of its own with what it means for the payment: the refund of a late payment in transit takes it, an order not sent whose whole payment went back is cancelled by a statement of the system (the buyer is mailed), part of it holds the order for root, a statement that waits or an order sent is for root to tie or explain; a later event of a refund writes the number of the bank. A dispute (an inquiry of the bank too) is read from Stripe at each event and followed: the money it moves, the hold of an order not sent, a draft of the evidence once (never submitted), the money of the statements that waited when it ends, the cancel of an order not sent the bank decided for the buyer (the buyer is mailed then, never of a dispute opened or won). An early warning of fraud Stripe lets the shop act on holds an order not sent for root and marks one sent; a review, read from Stripe at each event, holds an order not sent while it is open; a review or a refund made by hand that came before the payment was recorded is read from Stripe with the payment; the buyer is told once that the payment is checked. The answers: an error only for what passes by itself (the signature, the database busy) and for a fault of the code (Stripe delivers it again); an event that can never pass is acknowledged with the reason in `skipped` and a warning in the log, so Stripe never delivers it again for days. The route is outside the request rate limit: Stripe delivers every event from a few addresses, the signature keeps anybody else out.',

  // inline, not a $ref: fastify lowercases header names only in an inline headers schema,
  // so `required` of a referenced one may not apply (FSTSEC002)
  headers: {
    type: 'object',
    additionalProperties: true,
    required: ['stripe-signature'],
    properties: {
      'stripe-signature': {
        type: 'string',
        minLength: 1,
        description: 'The signature Stripe puts on the event; the raw body is checked against it.',
      },
    },
    examples: [stripeWebhookHeadersExample],
  },

  response: {
    200: {
      description: 'Stripe webhook was received successfully.',
      $ref: 'paymentsStripeWebhookResponseSchema#',
      examples: [stripeWebhookResponseExample, stripeWebhookSkippedExample],
    },

    400: {
      description:
        'Invalid Stripe webhook payload or missing signature: no stripe-signature header ' +
        '(STRIPE_SIGNATURE_REQUIRED), the raw body did not reach the route (STRIPE_RAW_BODY_REQUIRED), ' +
        'a body that is not json (REQUEST_BODY_INVALID_JSON).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'Stripe webhook signature is invalid (STRIPE_SIGNATURE_INVALID): it does not match STRIPE_WEBHOOK_SECRET.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The database was too busy for the event (RESOURCE_BUSY): Stripe delivers the event again ' +
        'and what was not done is done then (a line written before stays one).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while handling Stripe webhook.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description:
        'Stripe could not be reached to read what the event names (PAYMENT_PROVIDER_UNAVAILABLE): a ' +
        'dispute, a review, a refund made in the dashboard, or what Stripe told of a payment before it ' +
        'was recorded (an open review, a refund made by hand); Stripe delivers the event again and ' +
        'what was not done is done then.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Group the Stripe routes under the payments Swagger tag
const taggedStripeSchema = withOpenApiTag(
  {
    getCheckoutSessionByIdSchema,
    postStripeWebhookSchema,
  },
  'payments',
);

// Add access token security only to the user route
export const stripeSchema = withOpenApiSecurityFor(
  taggedStripeSchema,
  openApiSecurity.accessTokenCookie,
  ['getCheckoutSessionByIdSchema'],
);
