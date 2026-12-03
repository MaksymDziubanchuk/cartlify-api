import { createHash } from 'node:crypto';
import os from 'node:os';

// What a test file builds of the app that the next file of the same worker would build the same: the
// swagger document, the validators of the answers, the serializers. Every test file gets a module
// registry of its own, so a module-level cache ends with the file; the core modules of node are one
// object for all of them, so the cache hangs on one and lives as long as the worker. A key is made
// of the content the thing is built from: a file whose routes or schemas differ builds its own

const HOLDER = Symbol.for('cartlify.tests.workerCache');

type Store = Map<string, unknown>;

const store = (): Store => {
  const holder = os as unknown as Record<symbol, Store | undefined>;
  holder[HOLDER] ??= new Map();
  return holder[HOLDER];
};

// the value of the key, built by make the first time in the worker
export function workerCached<T>(key: string, make: () => T): T {
  const cache = store();
  if (!cache.has(key)) cache.set(key, make());
  return cache.get(key) as T;
}

// a short key of a text or of a json value
export const keyOf = (value: unknown): string =>
  createHash('sha1')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
