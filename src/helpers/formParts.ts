import type { Multipart } from '@fastify/multipart';
import type { FastifyRequest } from 'fastify';

import { BadRequestError } from '@utils/errors.js';

// The parts of a multipart form, one by one, the way req.parts() gives them. A form that is cut off
// or broken (no boundary, no closing boundary, a broken header of a part) fails in the parser with
// a bare error and was a server failure: it is refused here with 400 FORM_INVALID. The refusals of
// the plugin itself keep their status (too many parts or files, a file over the size, a forbidden name)
const formRefusal = (err: unknown): unknown =>
  typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number'
    ? err
    : new BadRequestError('FORM_INVALID', undefined, err);

export async function* formParts(
  req: FastifyRequest,
  options?: Parameters<FastifyRequest['parts']>[0],
): AsyncGenerator<Multipart, void, undefined> {
  let parts: AsyncIterableIterator<Multipart>;
  try {
    parts = req.parts(options);
  } catch (err) {
    throw formRefusal(err);
  }

  try {
    while (true) {
      let next: IteratorResult<Multipart>;
      try {
        next = await parts.next();
      } catch (err) {
        throw formRefusal(err);
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // the route stopped reading (a refusal of its own): the parser lets the request go
    await parts.return?.();
  }
}
