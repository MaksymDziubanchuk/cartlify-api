import WebSocket from 'ws';

import { chatWsConnectionManager } from './chatWs.connectionManager.js';

import type { ChatThreadItemDto, ChatWsServerEventType } from 'types/dto/chats.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

interface ChatWsServerEvent {
    type: ChatWsServerEventType;
    payload?: unknown;
}

interface ChatWsErrorPayload {
    code: string;
    message?: string;
}

// send event to socket
function send(socket: WebSocket, event: ChatWsServerEvent): void {
    if (socket.readyState !== WebSocket.OPEN) return;

    socket.send(JSON.stringify(event));
}

// send event to exact socket
function sendToSocket(socketId: string, event: ChatWsServerEvent): void {
    const socket = chatWsConnectionManager.getSocket(socketId);

    if (!socket) return;

    send(socket, event);
}

// send event to all sockets joined to thread
function broadcastToThread(threadId: string, event: ChatWsServerEvent): void {
    const sockets = chatWsConnectionManager.getThreadSockets(threadId);

    for (const socket of sockets) {
        send(socket, event);
    }
}

// the chat hears who read it, whether by the socket or by the route
function broadcastThreadRead(
    thread: ChatThreadItemDto,
    reader: { actorId: UserId; actorRole: Role },
): void {
    broadcastToThread(thread.id, {
        type: 'thread:read',
        payload: {
            thread,
            readerId: reader.actorId,
            readerRole: reader.actorRole,
        },
    });
}

// send event to all active admins
function broadcastToAdmins(event: ChatWsServerEvent): void {
    const sockets = chatWsConnectionManager.getAdminSockets();

    for (const socket of sockets) {
        send(socket, event);
    }
}

// send ws error
function sendError(socketId: string, payload: ChatWsErrorPayload): void {
    sendToSocket(socketId, {
        type: 'error',
        payload,
    });
}

export const chatWsBroadcaster = {
    sendToSocket,
    broadcastToThread,
    broadcastThreadRead,
    broadcastToAdmins,
    sendError,
};