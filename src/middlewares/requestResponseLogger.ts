import { FastifyRequest, FastifyReply, HookHandlerDoneFunction, FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import env from '@config/env.js';
import { maskUrlSecrets } from '@helpers/maskUrlSecrets.js';

async function requestResponseLogger(app: FastifyInstance) {
  // track request start time
  app.addHook(
    'onRequest',
    (req: FastifyRequest, _reply: FastifyReply, done: HookHandlerDoneFunction) => {
      // store timestamp on request
      req.startTime = Date.now();

      done();
    },
  );
  // log request after response
  app.addHook(
    'onResponse',
    (req: FastifyRequest, reply: FastifyReply, done: HookHandlerDoneFunction) => {
      // compute response duration
      const responseTime = Date.now() - (req.startTime as number);
      const timestamp = new Date().toISOString();
      // include current auth identity
      const role = req.user?.role ?? 'ANON';
      const userId = req.user?.id ?? 'unknown';
      // the query may carry tokens, their values are hidden
      const url = maskUrlSecrets(req.url);

      // dev: human readable log
      if (env.NODE_ENV === 'development') {
        req.log.info(
          `[${timestamp}] ${req.method} ${url} ${reply.statusCode} ${role}(id=${userId}) - ${responseTime}ms`,
        );
        // prod: structured json log
      } else {
        req.log.info({
          reqId: req.id,
          timestamp,
          method: req.method,
          url,
          statusCode: reply.statusCode,
          // attach user fields for search
          userId: req.user?.id,
          role: req.user?.role,
          responseTime,
        });
      }
      done();
    },
  );
}

export default fp(requestResponseLogger);
