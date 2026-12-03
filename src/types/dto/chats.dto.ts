import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

export type ChatStatus = 'open' | 'closed';
export type ChatType = 'bot' | 'admin';
export type ChatSenderType = 'user' | 'admin' | 'bot' | 'guest' | 'system';
// waiting: no admin took it; active: an admin took it; unread: both, with a message unread;
// closed: the closed chats of the support
export type AdminChatQueue = 'waiting' | 'active' | 'unread' | 'closed';
export type ChatCloseOutcome = 'resolved' | 'handed_over' | 'no_reply' | 'spam';

// common

export interface ChatThreadIdParamsDto {
    threadId: string;
}

export interface ChatThreadItemDto {
    id: string;
    userId: UserId | null;
    guestId: string | null;
    type: ChatType;
    status: ChatStatus;
    lastMessageAt: Date;
    unreadCount: number;
    adminRequestedAt: Date | null;
    adminUnreadSince: Date | null;
    lastMessagePreview: string | null;
    createdAt: Date;
    updatedAt: Date;
}

// a chat as the staff sees it, with how a chat of the support ended
export interface AdminChatThreadItemDto extends ChatThreadItemDto {
    adminJoinedAt: Date | null;
    autoCloseWarnedAt: Date | null;
    closeOutcome: ChatCloseOutcome | null;
    closeNote: string | null;
    closeOrderId: number | null;
    closeReturnId: number | null;
    closedAt: Date | null;
    closedById: number | null;
}

export interface ChatMessageItemDto {
    id: number;
    threadId: string;
    senderId: number | null;
    senderType: ChatSenderType;
    content: string;
    isRead: boolean;
    createdAt: Date;
}

// GET /thread/current, POST /thread/current

export interface CurrentChatDto {
    actorId: UserId;
    actorRole: Role;
    // the language of the request (Accept-Language): the welcome of a guest or of an account with no
    // language of its own, and the socket of the chat
    requestLocale?: string;
}

export interface CurrentChatWsDto {
    url: string;
    threadId: string;
}

export interface CurrentChatResponseDto {
    thread: ChatThreadItemDto;
    // the chat with the bot may be given to the admins by the button: the bot could not answer
    // lately and the customer is a user with a confirmed email
    adminCallAvailable: boolean;
    // the newest messages, oldest first; the cursor leads to the ones before, null at the start
    messages: ChatMessageItemDto[];
    nextCursor: string | null;
    ws: CurrentChatWsDto;
}

// POST /threads/:threadId/call-admin

export interface CallAdminChatDto {
    actorId: UserId;
    actorRole: Role;
    threadId: string;
}

export interface CallAdminChatResponseDto {
    thread: ChatThreadItemDto;
    // what the bot wrote when it gave the chat to the admins
    message: ChatMessageItemDto;
}

// GET /threads/:threadId/messages

export interface ChatThreadMessagesQueryDto {
    cursor?: string;
}

export interface GetChatThreadMessagesDto extends ChatThreadIdParamsDto {
    actorId: UserId;
    actorRole: Role;
    cursor?: string;
}

export interface ChatThreadMessagesResponseDto {
    messages: ChatMessageItemDto[];
    nextCursor: string | null;
}

// GET /threads/:threadId/transcript

export interface GetChatTranscriptDto extends ChatThreadIdParamsDto {
    actorId: UserId;
    actorRole: Role;
}

// GET /admin/threads

export interface AdminChatThreadsQueryDto {
    page?: number;
    limit?: number;
    queue?: AdminChatQueue;
    outcome?: ChatCloseOutcome;
}

export interface FindAdminChatThreadsDto {
    actorId: UserId;
    actorRole: Role;
    page: number;
    limit: number;
    queue: AdminChatQueue;
    outcome?: ChatCloseOutcome;
}
export interface AdminChatThreadsResponseDto {
    items: AdminChatThreadItemDto[];
    page: number;
    limit: number;
    total: number;
}

// GET /admin/threads/:threadId

export interface FindAdminChatThreadDto extends ChatThreadIdParamsDto {
    actorId: UserId;
    actorRole: Role;
}

export interface AdminChatThreadResponseDto {
    thread: AdminChatThreadItemDto;
    messages: ChatMessageItemDto[];
    nextCursor: string | null;
    previousThreads: AdminChatThreadItemDto[];
}

// POST /admin/threads/:threadId/read, the event thread:read of the socket

// the last message the reader was shown: what came after it stays unread
export interface MarkChatThreadReadBodyDto {
    // null: the page showed the chat with no message
    upToMessageId: number | null;
}

export interface MarkChatThreadReadDto extends ChatThreadIdParamsDto, MarkChatThreadReadBodyDto {
    actorId: UserId;
    actorRole: Role;
}

export interface MarkChatThreadReadResponseDto {
    thread: ChatThreadItemDto;
}

// PATCH /admin/threads/:threadId/close

export interface CloseChatThreadBodyDto {
    outcome: ChatCloseOutcome;
    note?: string;
    orderId?: number;
    returnId?: number;
}

export interface CloseChatThreadDto extends ChatThreadIdParamsDto, CloseChatThreadBodyDto {
    actorId: UserId;
    actorRole: Role;
}

export interface CloseChatThreadResponseDto {
    thread: AdminChatThreadItemDto;
    // what the server wrote in the chat: it is closed, with its number
    message: ChatMessageItemDto;
}

// WS /ws

export type ChatWsServerEventType =
    | 'connection:ready'
    | 'thread:joined'
    | 'message:new'
    | 'admin:requested'
    // the button "call an admin" appeared or went away: { threadId, available }
    | 'thread:admin-call'
    | 'thread:closed'
    | 'thread:read'
    | 'typing:start'
    | 'typing:stop'
    | 'error';

export interface ThreadJoinWsDto {
    type: 'thread:join';
    payload: {
        threadId: string;
    };
}

export interface MessageSendWsDto {
    type: 'message:send';
    payload: {
        threadId: string;
        content: string;
    };
}

export interface TypingStartWsDto {
    type: 'typing:start';
    payload: {
        threadId: string;
    };
}

export interface TypingStopWsDto {
    type: 'typing:stop';
    payload: {
        threadId: string;
    };
}

export type ChatWsClientEventDto =
    | ThreadJoinWsDto
    | MessageSendWsDto
    | ThreadReadWsDto
    | TypingStartWsDto
    | TypingStopWsDto;


export interface ThreadReadWsDto {
    type: 'thread:read';
    payload: {
        threadId: string;
        upToMessageId: number | null;
    };
}
