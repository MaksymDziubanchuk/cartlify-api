// the answer of the webhook the mail provider posts the events of the mails to
const mailWebhookResponseSchema = {
  $id: 'mailWebhookResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    received: { type: 'boolean', const: true },
    applied: {
      type: 'integer',
      minimum: 0,
      description:
        'How many events were applied to a mail of the campaigns of this environment (a bounce, a drop or a complaint); an event that came before counts again, applying it twice changes nothing.',
    },
    skipped: {
      type: 'integer',
      minimum: 0,
      description:
        'How many events were left alone: a kind of event the shop does not keep (delivered, open, click, ...), a mail of the orders or of another environment, an item that is no event, a recipient this database does not have.',
    },
  },
  required: ['received', 'applied', 'skipped'],
} as const;

export const mailDtoSchemas = [mailWebhookResponseSchema];
