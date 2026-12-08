import type { ControllerRouter } from 'types/controller.js';
import type { MailWebhookResponseDto } from 'types/dto/mail.dto.js';

import { mailServices } from './mail.services.js';

// The webhook of the mail provider. The body of the route is its raw bytes (the parser of the module
// keeps them, mail.routes.ts): the signature is made over exactly those
const postMailWebhook: ControllerRouter<{}, {}, {}, MailWebhookResponseDto> = async (
  req,
  reply,
) => {
  // a request with no body at all has no bytes: the signature then covers the rest alone
  const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0);

  const result = await mailServices.handleMailWebhook({ headers: req.headers, rawBody }, req.log);

  return reply.code(200).send(result);
};

export const mailController = {
  postMailWebhook,
};
