import pino from 'pino';
import type { FastifyBaseLogger } from 'fastify';

import { hideSecrets } from './hideSecrets.js';

// what the app logs during the integration tests is kept here instead of the output. A test that
// expects a log line takes it with takeLogs and checks it; a warning or an error that no test took
// fails that test (tests/setup/integration.logs.ts), so an unexpected failure is never hidden
// and an expected one never clutters the output

export type LogEntry = {
  level: number;
  msg?: string;
  err?: { errorCode?: string; details?: { reason?: string } };
  [field: string]: unknown;
};

export type LogMatch = {
  msg?: string;
  // the errorCode of the logged error
  errorCode?: string;
  // the reason of a logged server error (its details.reason)
  reason?: string;
  // why the webhook of a payment provider took an event without anything done
  skipped?: string;
};

const WARN = 40;

let entries: LogEntry[] = [];

const matches = (entry: LogEntry, match: LogMatch) =>
  (match.msg === undefined || entry.msg === match.msg) &&
  (match.errorCode === undefined || entry.err?.errorCode === match.errorCode) &&
  (match.reason === undefined || entry.err?.details?.reason === match.reason) &&
  (match.skipped === undefined || entry.skipped === match.skipped);

// every logger of the app writes into the stream of the root logger, the request loggers too
export function captureLogs(log: FastifyBaseLogger): void {
  const stream = (log as unknown as Record<symbol, { write: (line: string) => boolean }>)[
    pino.symbols.streamSym
  ]!;

  stream.write = (line: string) => {
    try {
      entries.push(JSON.parse(line) as LogEntry);
    } catch {
      process.stdout.write(hideSecrets(line));
    }
    return true;
  };
}

// the log lines of the test that match, taken out so the check after the test does not report them
export function takeLogs(match: LogMatch): LogEntry[] {
  const taken = entries.filter((entry) => matches(entry, match));
  entries = entries.filter((entry) => !matches(entry, match));
  return taken;
}

// what is left after a test: the warnings and errors no test took, and the rest of the lines
// (TEST_LOG_LEVEL=info brings request logs back for a look at them)
export function drainLogs(): { unexpected: LogEntry[]; other: LogEntry[] } {
  const left = entries;
  entries = [];
  return {
    unexpected: left.filter((entry) => entry.level >= WARN),
    other: left.filter((entry) => entry.level < WARN),
  };
}
