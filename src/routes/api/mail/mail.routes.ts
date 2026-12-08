import type { FastifyInstance } from 'fastify';

import { mailProvider } from '@providers/mail/index.js';

import { mailController } from './mail.controllers.js';
import { mailSchema } from './mail.schemas.js';

// The route the mail provider posts the events of the mails to (the newsletters and the mails of the
// buyers whose bounce is watched), under /api/mail; its path is MAIL_WEBHOOK_PATH
// (src/providers/mail/index.ts), outside the request rate limit. The parser of the body is the
// module's own: the signature is made over the exact bytes the provider sent, so the body stays a
// buffer, and is read as JSON only after the signature held (an unsigned request is never parsed)
export default async function mailRouter(app: FastifyInstance) {
  // JSON only: the parser of plain text that fastify has by default would hand the handler a body
  // without the bytes the signature covers
  app.removeAllContentTypeParsers();

  app.addContentTypeParser(
    /^application\/json(?:\s*;.*)?$/i,
    { parseAs: 'buffer' },
    (req, body, done) => {
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
      req.rawBody = raw;
      done(null, raw);
    },
  );

  app.post(
    `/${mailProvider.name}/webhook`,
    {
      // a batch of events is bigger than the json bodies of the other routes
      bodyLimit: mailProvider.webhook.bodyLimit,
      // the provider calls it server to server and signs the body: no browser, no csrf token
      config: { rawBody: true, csrf: false },
      schema: mailSchema.postMailWebhookSchema,
    },
    mailController.postMailWebhook,
  );
}
