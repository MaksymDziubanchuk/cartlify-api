// POST /api/mail/<mail provider>/webhook: the events of the mails of the newsletters and of the
// buyers
export interface HandleMailWebhookDto {
  // the headers of the request, the signature of the provider among them
  headers: Readonly<Record<string, string | string[] | undefined>>;
  // the exact bytes of the body, which the signature is made over
  rawBody: Buffer;
}

export interface MailWebhookResponseDto {
  received: true;
  // events the database applied to a mail of this environment
  applied: number;
  // events left alone: a kind the app does not keep, a mail of another environment or of no
  // campaign, a recipient this database does not have
  skipped: number;
}
