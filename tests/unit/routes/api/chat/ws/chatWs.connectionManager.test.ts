import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type WebSocket from 'ws';

type Manager =
  (typeof import('@routes/api/chat/ws/chatWs.connectionManager.js'))['chatWsConnectionManager'];

// only the identity of a socket matters to the manager
const socket = () => ({}) as WebSocket;

let manager: Manager;

// the manager is a module singleton, every test gets a fresh one
beforeEach(async () => {
  jest.resetModules();
  ({ chatWsConnectionManager: manager } =
    await import('@routes/api/chat/ws/chatWs.connectionManager.js'));
});

describe('chatWsConnectionManager', () => {
  it('registers a socket with the actor who opened it', () => {
    const ws = socket();
    const id = manager.add({ socket: ws, actorId: 3, actorRole: 'USER' });

    expect(manager.getSocket(id)).toBe(ws);
    expect(manager.getContext(id)).toEqual({
      socketId: id,
      actorId: 3,
      actorRole: 'USER',
      // the address the socket was opened from: none when the request has none
      ip: null,
      locale: null,
      // the session of the access token it was opened with: none for a guest
      sessionId: null,
      joinedThreads: new Set(),
      // the counts of what it sends, against the limits of a socket (chatWs.limits.ts)
      limits: expect.anything(),
    });
  });

  // the bot counts the turns of a guest by the address the socket came from
  it('keeps the address the socket was opened from', () => {
    const id = manager.add({
      socket: socket(),
      actorId: 3,
      actorRole: 'USER',
      ip: '203.0.113.7',
    });

    expect(manager.getContext(id)?.ip).toBe('203.0.113.7');
  });

  it('gives every connection its own id, also two tabs of the same user', () => {
    const first = manager.add({ socket: socket(), actorId: 3, actorRole: 'USER' });
    const second = manager.add({ socket: socket(), actorId: 3, actorRole: 'USER' });

    expect(first).not.toBe(second);
  });

  it('knows nothing about an id it never gave', () => {
    expect(manager.getSocket('missing')).toBeNull();
    expect(manager.getContext('missing')).toBeNull();
  });

  it('counts admin and root connections as admins, users and guests not', () => {
    const admin = socket();
    const root = socket();

    manager.add({ socket: admin, actorId: 1, actorRole: 'ADMIN' });
    manager.add({ socket: root, actorId: 2, actorRole: 'ROOT' });
    manager.add({ socket: socket(), actorId: 3, actorRole: 'USER' });
    manager.add({
      socket: socket(),
      actorId: 'a4b8f9e2-0c1d-4e5f-8a9b-0c1d2e3f4a5b',
      actorRole: 'GUEST',
    });

    expect(manager.getAdminSockets()).toEqual([admin, root]);
  });

  it('lists the sockets joined to a thread, once each', () => {
    const a = socket();
    const b = socket();
    const idA = manager.add({ socket: a, actorId: 3, actorRole: 'USER' });
    const idB = manager.add({ socket: b, actorId: 1, actorRole: 'ADMIN' });

    manager.joinThread(idA, 'thread-1');
    manager.joinThread(idA, 'thread-1');
    manager.joinThread(idB, 'thread-1');

    expect(manager.getThreadAudience('thread-1').map((one) => one.socket)).toEqual([a, b]);
    expect(manager.getContext(idA)?.joinedThreads).toEqual(new Set(['thread-1']));
  });

  it('has no sockets for a thread nobody joined', () => {
    expect(manager.getThreadAudience('thread-x').map((one) => one.socket)).toEqual([]);
  });

  it('ignores a join from a socket that is not registered', () => {
    manager.joinThread('missing', 'thread-1');

    expect(manager.getThreadAudience('thread-1').map((one) => one.socket)).toEqual([]);
  });

  it('removes a socket from one thread and keeps it in the others', () => {
    const ws = socket();
    const id = manager.add({ socket: ws, actorId: 3, actorRole: 'USER' });

    manager.joinThread(id, 'thread-1');
    manager.joinThread(id, 'thread-2');
    manager.leaveThread(id, 'thread-1');

    expect(manager.getThreadAudience('thread-1').map((one) => one.socket)).toEqual([]);
    expect(manager.getThreadAudience('thread-2').map((one) => one.socket)).toEqual([ws]);
    expect(manager.getContext(id)?.joinedThreads).toEqual(new Set(['thread-2']));
  });

  it('forgets a closed connection everywhere: threads, admins and lookups', () => {
    const ws = socket();
    const id = manager.add({ socket: ws, actorId: 1, actorRole: 'ADMIN' });

    manager.joinThread(id, 'thread-1');
    manager.remove(id);

    expect(manager.getSocket(id)).toBeNull();
    expect(manager.getContext(id)).toBeNull();
    expect(manager.getThreadAudience('thread-1').map((one) => one.socket)).toEqual([]);
    expect(manager.getAdminSockets()).toEqual([]);
  });

  it('lets a closed connection be removed twice, close and error both fire', () => {
    const id = manager.add({ socket: socket(), actorId: 3, actorRole: 'USER' });

    manager.remove(id);

    expect(() => manager.remove(id)).not.toThrow();
  });

  // root took the role away or the account was deleted: every socket of it, two tabs too, no other
  it('closes every socket of an account with the code of a session to renew, and no other', () => {
    const close = jest.fn();
    const other = jest.fn();
    const closing = (fn: typeof close) => ({ close: fn }) as unknown as WebSocket;
    manager.add({ socket: closing(close), actorId: 3, actorRole: 'ADMIN', sessionId: 's-1' });
    manager.add({ socket: closing(close), actorId: 3, actorRole: 'ADMIN', sessionId: 's-2' });
    manager.add({ socket: closing(other), actorId: 4, actorRole: 'ADMIN', sessionId: 's-3' });

    manager.closeActor(3, 'ROLE_CHANGED');

    expect(close).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledWith(4401, 'ROLE_CHANGED');
    expect(other).not.toHaveBeenCalled();
  });

  it('detaches every socket from a removed thread but keeps the connections', () => {
    const a = socket();
    const idA = manager.add({ socket: a, actorId: 3, actorRole: 'USER' });
    const idB = manager.add({ socket: socket(), actorId: 1, actorRole: 'ADMIN' });

    manager.joinThread(idA, 'thread-1');
    manager.joinThread(idA, 'thread-2');
    manager.joinThread(idB, 'thread-1');
    manager.removeThread('thread-1');

    expect(manager.getThreadAudience('thread-1').map((one) => one.socket)).toEqual([]);
    expect(manager.getContext(idA)?.joinedThreads).toEqual(new Set(['thread-2']));
    expect(manager.getContext(idB)?.joinedThreads).toEqual(new Set());
    expect(manager.getSocket(idA)).toBe(a);
  });
});
