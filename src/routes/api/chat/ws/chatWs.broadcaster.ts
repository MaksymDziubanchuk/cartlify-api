import WebSocket from 'ws';

import { customerMessageOf, customerThreadOf } from '../services/helpers/chatSupport.helper.js';
import { getSenderType } from '../services/helpers/messageSender.helper.js';
import { chatWsConnectionManager } from './chatWs.connectionManager.js';

import type {
    ChatMessageItemDto,
    ChatThreadItemDto,
    ChatWsServerEventType,
} from 'types/dto/chats.dto.js';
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

// what the socket of a customer hears of an event of the chat: who wrote, typed or read by the kind
// only (senderType), never the account of an admin or root, and the chat as the customer sees it
function customerEventOf(event: ChatWsServerEvent): ChatWsServerEvent {
    switch (event.type) {
        case 'message:new':
            return { ...event, payload: customerMessageOf(event.payload as ChatMessageItemDto) };
        case 'typing:start':
        case 'typing:stop': {
            const { threadId, actorRole } = event.payload as { threadId: string; actorRole: Role };
            return { ...event, payload: { threadId, senderType: getSenderType(actorRole) } };
        }
        case 'thread:read': {
            const { thread, readerRole } = event.payload as {
                thread: ChatThreadItemDto;
                readerRole: Role;
            };
            return {
                ...event,
                payload: { thread: customerThreadOf(thread), senderType: getSenderType(readerRole) },
            };
        }
        default:
            return event;
    }
}

// send event to all sockets joined to thread: the staff as it is, a customer in its own view
function broadcastToThread(threadId: string, event: ChatWsServerEvent): void {
    const audience = chatWsConnectionManager.getThreadAudience(threadId);
    let customerEvent: ChatWsServerEvent | null = null;

    for (const { socket, staff } of audience) {
        send(socket, staff ? event : (customerEvent ??= customerEventOf(event)));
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