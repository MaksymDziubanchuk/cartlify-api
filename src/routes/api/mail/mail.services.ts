// the events of the mails are handled where most of them land: the subscriptions of the newsletters
// (the mails of the buyers whose bounce is watched go on to services/email/buyerMails.ts from there)
import { handleMailWebhook } from '@routes/api/newsletters/services/mailWebhook.service.js';

export const mailServices = {
  handleMailWebhook,
};
