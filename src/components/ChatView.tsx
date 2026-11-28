import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import {
  collection,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  ArrowDown,
  ArrowLeft,
  Ban,
  Flag,
  Loader2,
  MoreVertical,
  Send,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import { ConfirmModal } from './ConfirmModal.tsx';
import type { ReportTargetDraft } from './ReportModal.tsx';
import { normalizeChatMessage } from '../lib/eligibility.ts';
import { db } from '../lib/firebase.ts';
import type { ChatMessage, ChatThread } from '../types.ts';

interface ChatViewProps {
  user: User;
  myUsername: string;
  chats: ChatThread[];
  chatsLoading: boolean;
  selectedChatId: string | null;
  onSelectChat: (chatId: string | null) => void;
  onReport?: (target: ReportTargetDraft) => void;
  accountBlocked?: boolean;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 80;

export function ChatView({
  user,
  myUsername,
  chats,
  chatsLoading,
  selectedChatId,
  onSelectChat,
  onReport,
  accountBlocked = false,
  onNotify,
}: ChatViewProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [blockingBusy, setBlockingBusy] = useState(false);
  const [confirmBlockOpen, setConfirmBlockOpen] = useState(false);
  const [openMessageMenuId, setOpenMessageMenuId] = useState<string | null>(null);
  const [pendingDeleteMsg, setPendingDeleteMsg] = useState<ChatMessage | null>(null);
  const [deletingMessage, setDeletingMessage] = useState(false);
  const [showNewMessageBtn, setShowNewMessageBtn] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const loadedChatIdRef = useRef<string | null>(null);
  const prevLastMsgIdRef = useRef<string | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);

  const sortedChats = useMemo(
    () => [...chats].sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    [chats],
  );

  const activeChat = useMemo(
    () => sortedChats.find((c) => c.id === selectedChatId) || null,
    [sortedChats, selectedChatId],
  );

  // Keep mobile active chat sized to the live visualViewport when the software keyboard opens/closes
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const syncViewportVars = () => {
      const root = document.documentElement;
      const vv = window.visualViewport;
      if (vv) {
        root.style.setProperty('--chat-vp-top', `${Math.max(0, Math.round(vv.offsetTop))}px`);
        root.style.setProperty('--chat-vp-height', `${Math.max(240, Math.round(vv.height))}px`);
      } else {
        root.style.setProperty('--chat-vp-top', '0px');
        root.style.setProperty('--chat-vp-height', `${window.innerHeight}px`);
      }

      if (window.innerWidth < 768 && isNearBottomRef.current && scrollContainerRef.current) {
        window.requestAnimationFrame(() => {
          const el = scrollContainerRef.current;
          if (el) {
            el.scrollTop = el.scrollHeight;
          }
        });
      }
    };

    syncViewportVars();
    window.addEventListener('resize', syncViewportVars);
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', syncViewportVars);
      vv.addEventListener('scroll', syncViewportVars);
    }

    return () => {
      window.removeEventListener('resize', syncViewportVars);
      if (vv) {
        vv.removeEventListener('resize', syncViewportVars);
        vv.removeEventListener('scroll', syncViewportVars);
      }
      document.documentElement.style.removeProperty('--chat-vp-top');
      document.documentElement.style.removeProperty('--chat-vp-height');
    };
  }, [activeChat?.id]);

  // Close open message action menu on outside pointer click
  useEffect(() => {
    if (!openMessageMenuId) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-message-menu-root="true"]')) return;
      setOpenMessageMenuId(null);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [openMessageMenuId]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  // Reset per-thread scroll & menu state when switching conversations
  useEffect(() => {
    loadedChatIdRef.current = null;
    prevLastMsgIdRef.current = null;
    isNearBottomRef.current = true;
    setShowNewMessageBtn(false);
    setOpenMessageMenuId(null);
    setPendingDeleteMsg(null);
  }, [activeChat?.id]);

  // Listen to messages in the active conversation
  useEffect(() => {
    if (!activeChat) {
      setMessages([]);
      setMessagesLoading(false);
      return;
    }

    setMessagesLoading(true);
    const qMsgs = query(
      collection(db, 'chats', activeChat.id, 'messages'),
      where('participantIds', 'array-contains', user.uid),
    );
    const unsub = onSnapshot(
      qMsgs,
      (snap) => {
        const list = snap.docs
          .map((d) => normalizeChatMessage(d.data() as Record<string, unknown>, d.id))
          .sort((a, b) => a.createdAtMs - b.createdAtMs);
        setMessages(list);
        setMessagesLoading(false);
      },
      (err) => {
        console.error('Failed to load chat messages:', err);
        setMessagesLoading(false);
        onNotify('error', 'Could not load messages for this chat.');
      },
    );

    return () => unsub();
  }, [activeChat?.id, user.uid, onNotify]);

  // Auto-mark unread messages as read while viewing the active thread
  useEffect(() => {
    if (!activeChat) return;
    const isP1 = activeChat.p1Uid === user.uid;
    const myUnread = isP1 ? activeChat.p1Unread : activeChat.p2Unread;
    if (myUnread <= 0) return;

    const field = isP1 ? 'p1Unread' : 'p2Unread';
    updateDoc(doc(db, 'chats', activeChat.id), { [field]: 0 }).catch((err) => {
      console.warn('Could not clear unread count:', err);
    });
  }, [activeChat, user.uid]);

  // Smart auto-scroll: initial thread open jumps to bottom; new incoming messages scroll only if near bottom
  useEffect(() => {
    if (!activeChat || messagesLoading) return;

    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const lastMsgId = lastMsg ? lastMsg.id : null;

    if (loadedChatIdRef.current !== activeChat.id) {
      loadedChatIdRef.current = activeChat.id;
      prevLastMsgIdRef.current = lastMsgId;
      isNearBottomRef.current = true;
      setShowNewMessageBtn(false);

      window.requestAnimationFrame(() => {
        const el = scrollContainerRef.current;
        if (el) {
          el.scrollTop = el.scrollHeight;
        }
      });
      return;
    }

    if (lastMsgId && lastMsgId !== prevLastMsgIdRef.current) {
      prevLastMsgIdRef.current = lastMsgId;
      const sentByMe = lastMsg?.senderId === user.uid;
      if (sentByMe || isNearBottomRef.current) {
        window.requestAnimationFrame(() => {
          const el = scrollContainerRef.current;
          if (el) {
            el.scrollTop = el.scrollHeight;
            isNearBottomRef.current = true;
          }
        });
        setShowNewMessageBtn(false);
      } else {
        setShowNewMessageBtn(true);
      }
    } else {
      prevLastMsgIdRef.current = lastMsgId;
    }
  }, [activeChat?.id, messagesLoading, messages, user.uid]);

  const handleMessagesScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    if (nearBottom && showNewMessageBtn) {
      setShowNewMessageBtn(false);
    }
  };

  const scrollToBottomSmooth = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    isNearBottomRef.current = true;
    setShowNewMessageBtn(false);
  };

  const getChatMeta = (chat: ChatThread) => {
    const isP1 = chat.p1Uid === user.uid;
    const otherUid = isP1 ? chat.p2Uid : chat.p1Uid;
    const otherDeleted = isP1
      ? Boolean(chat.p2Deleted || chat.p2Username === 'deleted_user')
      : Boolean(chat.p1Deleted || chat.p1Username === 'deleted_user');
    const rawOtherUsername = isP1 ? chat.p2Username : chat.p1Username;
    const otherUsername = otherDeleted ? 'Deleted user' : rawOtherUsername;
    const otherDisplayHandle = otherDeleted ? 'Deleted user' : `@${rawOtherUsername}`;
    const myUnread = isP1 ? chat.p1Unread : chat.p2Unread;
    const blockedByMe = isP1 ? chat.blockedByP1 : chat.blockedByP2;
    const blockedByOther = isP1 ? chat.blockedByP2 : chat.blockedByP1;
    return {
      isP1,
      otherUid,
      otherDeleted,
      otherUsername,
      otherDisplayHandle,
      myUnread,
      blockedByMe,
      blockedByOther,
    };
  };

  const handleSend = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeChat) return;
    if (accountBlocked) {
      onNotify('error', 'Your account is currently under review or suspended and cannot send messages.');
      return;
    }
    const text = draft.trim();
    if (!text) return;

    const meta = getChatMeta(activeChat);
    if (meta.otherDeleted) {
      onNotify('error', 'This user deleted their account. New messages cannot be sent.');
      return;
    }
    if (meta.blockedByMe || meta.blockedByOther) {
      onNotify('error', 'Messages cannot be sent while a block is active.');
      return;
    }

    setSending(true);
    try {
      const msgRef = doc(collection(db, 'chats', activeChat.id, 'messages'));
      const chatRef = doc(db, 'chats', activeChat.id);
      const batch = writeBatch(db);

      batch.set(msgRef, {
        chatId: activeChat.id,
        participantIds: activeChat.participantIds,
        senderId: user.uid,
        senderUsername: myUsername,
        text: text.slice(0, 1000),
        createdAt: serverTimestamp(),
      });

      const unreadUpdates = meta.isP1
        ? { p1Unread: 0, p2Unread: activeChat.p2Unread + 1 }
        : { p2Unread: 0, p1Unread: activeChat.p1Unread + 1 };

      batch.update(chatRef, {
        lastMessageText: text.slice(0, 1000),
        lastMessageSenderId: user.uid,
        lastMessageAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        ...unreadUpdates,
      });

      await batch.commit();
      setDraft('');
      isNearBottomRef.current = true;
      setShowNewMessageBtn(false);
    } catch (err) {
      console.error('Failed to send message:', err);
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      if (code === 'permission-denied') {
        onNotify(
          'error',
          'Message blocked: you may be blocked in this chat or your account is under review.',
        );
      } else {
        onNotify('error', 'Could not send message. Please try again.');
      }
    } finally {
      setSending(false);
    }
  };

  const handleConfirmDeleteMessage = async () => {
    if (!activeChat || !pendingDeleteMsg) return;
    if (pendingDeleteMsg.senderId !== user.uid || pendingDeleteMsg.deleted) {
      setPendingDeleteMsg(null);
      return;
    }

    setDeletingMessage(true);
    try {
      const msgRef = doc(db, 'chats', activeChat.id, 'messages', pendingDeleteMsg.id);
      const batch = writeBatch(db);

      batch.update(msgRef, {
        deleted: true,
        deletedAt: serverTimestamp(),
        text: '',
      });

      const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
      const isLatestInThread =
        (lastMsg !== null && lastMsg.id === pendingDeleteMsg.id) ||
        (activeChat.lastMessageSenderId === user.uid &&
          activeChat.lastMessageText === pendingDeleteMsg.text &&
          (!lastMsg || pendingDeleteMsg.createdAtMs >= lastMsg.createdAtMs));

      if (isLatestInThread && activeChat.lastMessageSenderId === user.uid) {
        batch.update(doc(db, 'chats', activeChat.id), {
          lastMessageText: 'Message deleted',
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();
      setPendingDeleteMsg(null);
      onNotify('success', 'Message deleted for everyone');
    } catch (err) {
      console.error('Failed to delete message:', err);
      onNotify('error', 'Could not delete message right now. Please try again.');
    } finally {
      setDeletingMessage(false);
    }
  };

  const handleToggleBlock = async (blockValue: boolean) => {
    if (!activeChat) return;
    const meta = getChatMeta(activeChat);
    const blockField = meta.isP1 ? 'blockedByP1' : 'blockedByP2';

    setBlockingBusy(true);
    try {
      await updateDoc(doc(db, 'chats', activeChat.id), {
        [blockField]: blockValue,
        updatedAt: serverTimestamp(),
      });
      setConfirmBlockOpen(false);
      onNotify(
        'success',
        blockValue
          ? `${meta.otherDisplayHandle} blocked`
          : `${meta.otherDisplayHandle} unblocked`,
      );
    } catch (err) {
      console.error('Failed to update block status:', err);
      onNotify('error', 'Could not update block setting right now.');
    } finally {
      setBlockingBusy(false);
    }
  };

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchStartPosRef.current = null;
  };

  const activeMeta = activeChat ? getChatMeta(activeChat) : null;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Messages
        </h1>
        <p className="text-sm text-slate-600 mt-1">
          Private one-to-one chat. Only usernames are shown—never real names, phone numbers, or emails.
        </p>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden grid grid-cols-1 md:grid-cols-12 h-[calc(100dvh-14.5rem)] min-h-[380px] md:h-[calc(100dvh-13.5rem)] md:min-h-[460px] md:max-h-[720px]">
        {/* Inbox Sidebar */}
        <aside
          className={`md:col-span-4 border-b md:border-b-0 md:border-r border-slate-200 flex flex-col min-h-0 h-full overflow-hidden ${
            activeChat ? 'hidden md:flex' : 'flex'
          }`}
        >
          <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 shrink-0">
            <h2 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">
              Inbox ({sortedChats.length})
            </h2>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto chat-scrollbar divide-y divide-slate-100">
            {chatsLoading ? (
              <div className="p-4 space-y-3">
                <div className="h-12 bg-slate-100 rounded-lg" />
                <div className="h-12 bg-slate-100 rounded-lg" />
              </div>
            ) : sortedChats.length === 0 ? (
              <div className="p-6 text-center space-y-2">
                <p className="text-sm font-medium text-slate-900">No conversations yet</p>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Find a donor in Search or on the Map and tap Message to start a private chat.
                </p>
              </div>
            ) : (
              sortedChats.map((chat) => {
                const meta = getChatMeta(chat);
                const isSelected = activeChat?.id === chat.id;
                const timeText = chat.lastMessageAtMs
                  ? new Date(chat.lastMessageAtMs).toLocaleTimeString(undefined, {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : '';
                const isDeletedPreview = chat.lastMessageText === 'Message deleted';

                return (
                  <button
                    key={chat.id}
                    type="button"
                    onClick={() => onSelectChat(chat.id)}
                    className={`w-full text-left px-4 py-3.5 transition-colors flex items-start justify-between gap-3 ${
                      isSelected ? 'bg-red-50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular text-sm font-semibold text-slate-900 truncate">
                          {meta.otherDisplayHandle}
                        </span>
                        {(meta.blockedByMe || meta.blockedByOther) && (
                          <span className="text-[11px] font-medium text-red-700">
                            Blocked
                          </span>
                        )}
                      </div>
                      <p
                        className={`text-xs truncate mt-0.5 ${
                          isDeletedPreview ? 'italic text-slate-500' : 'text-slate-600'
                        }`}
                      >
                        {chat.lastMessageText || 'No messages yet'}
                      </p>
                    </div>

                    <div className="flex flex-col items-end gap-1 shrink-0">
                      {timeText && (
                        <span className="text-[11px] text-slate-400 font-mono-tabular">
                          {timeText}
                        </span>
                      )}
                      {meta.myUnread > 0 && (
                        <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-red-600 text-white font-mono-tabular text-[11px] font-bold flex items-center justify-center">
                          {meta.myUnread > 99 ? '99+' : meta.myUnread}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Active Conversation (on mobile fills live visualViewport so keyboard never obscures input/header) */}
        <section
          className={`${
            activeChat
              ? 'fixed left-0 right-0 top-[var(--chat-vp-top,0px)] h-[var(--chat-vp-height,100dvh)] z-[45] flex flex-col overflow-hidden bg-slate-50 md:static md:inset-auto md:h-full md:z-auto md:col-span-8'
              : 'hidden md:flex md:col-span-8 md:h-full md:min-h-0 flex-col overflow-hidden bg-slate-50'
          }`}
        >
          {!activeChat || !activeMeta ? (
            <div className="flex-1 flex items-center justify-center p-6 text-center">
              <div className="max-w-xs space-y-1.5">
                <p className="text-sm font-semibold text-slate-900">Select a conversation</p>
                <p className="text-xs text-slate-600">
                  Pick a thread from your inbox or message a donor from Search or Map.
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Fixed Conversation Header */}
              <div className="shrink-0 px-3 sm:px-4 py-3 bg-white border-b border-slate-200 flex items-center justify-between gap-2 sm:gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => onSelectChat(null)}
                    aria-label="Back to inbox"
                    className="md:hidden min-h-[36px] min-w-[36px] flex items-center justify-center -ml-1 text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-lg shrink-0"
                  >
                    <ArrowLeft className="w-5 h-5" />
                  </button>
                  <div className="min-w-0">
                    <p className="font-mono-tabular text-sm font-semibold text-slate-900 truncate">
                      {activeMeta.otherDisplayHandle}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {activeMeta.otherDeleted ? 'Account deleted' : 'In-app donor chat'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {onReport && !accountBlocked && !activeMeta.otherDeleted && (
                    <button
                      type="button"
                      onClick={() =>
                        onReport({
                          targetType: 'user',
                          targetId: activeMeta.otherUid,
                          targetUid: activeMeta.otherUid,
                          targetUsername: activeMeta.otherUsername,
                          contextId: activeChat.id,
                          targetPreview: `Chat user @${activeMeta.otherUsername}`,
                        })
                      }
                      aria-label="Report user"
                      className="min-h-[36px] px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg flex items-center gap-1.5 shrink-0"
                    >
                      <Flag className="w-3.5 h-3.5 text-slate-500" />
                      <span className="hidden sm:inline">Report</span>
                    </button>
                  )}

                  {activeMeta.blockedByMe ? (
                    <button
                      type="button"
                      disabled={blockingBusy}
                      onClick={() => void handleToggleBlock(false)}
                      className="min-h-[36px] px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-900 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-lg flex items-center gap-1.5 shrink-0"
                    >
                      <ShieldOff className="w-3.5 h-3.5" />
                      <span>Unblock</span>
                    </button>
                  ) : (
                    !activeMeta.otherDeleted && (
                      <button
                        type="button"
                        disabled={blockingBusy}
                        onClick={() => setConfirmBlockOpen(true)}
                        className="min-h-[36px] px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 disabled:opacity-50 rounded-lg flex items-center gap-1.5 shrink-0"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>Block</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              {/* Scrollable Message Area with Visible Scrollbar */}
              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                <div
                  ref={scrollContainerRef}
                  onScroll={handleMessagesScroll}
                  className="flex-1 min-h-0 overflow-y-auto chat-scrollbar overscroll-contain p-4 space-y-3"
                >
                  {messagesLoading ? (
                    <div className="py-8 text-center text-xs text-slate-500">
                      Loading messages...
                    </div>
                  ) : messages.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-500">
                      {activeMeta.otherDeleted
                        ? 'This user deleted their account and their messages were removed.'
                        : `Say hello to ${activeMeta.otherDisplayHandle}. Share only what you feel comfortable sharing.`}
                    </div>
                  ) : (
                    messages.map((msg) => {
                      const isMine = msg.senderId === user.uid;
                      const isDeleted = Boolean(msg.deleted);
                      const canDelete = isMine && !isDeleted;
                      const menuOpen = canDelete && openMessageMenuId === msg.id;
                      const timeStr = msg.createdAtMs
                        ? new Date(msg.createdAtMs).toLocaleTimeString(undefined, {
                            hour: '2-digit',
                            minute: '2-digit',
                          })
                        : '';

                      return (
                        <div
                          key={msg.id}
                          className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                        >
                          <div
                            className={`flex items-start gap-1.5 max-w-[88%] sm:max-w-[82%] ${
                              isMine ? 'flex-row-reverse' : 'flex-row'
                            }`}
                          >
                            <div
                              data-message-menu-root={canDelete ? 'true' : undefined}
                              onContextMenu={
                                canDelete
                                  ? (e) => {
                                      e.preventDefault();
                                      setOpenMessageMenuId(msg.id);
                                    }
                                  : undefined
                              }
                              onTouchStart={
                                canDelete
                                  ? (e) => {
                                      clearLongPressTimer();
                                      const touch = e.touches[0];
                                      if (touch) {
                                        touchStartPosRef.current = {
                                          x: touch.clientX,
                                          y: touch.clientY,
                                        };
                                      }
                                      longPressTimerRef.current = window.setTimeout(() => {
                                        setOpenMessageMenuId(msg.id);
                                      }, 480);
                                    }
                                  : undefined
                              }
                              onTouchMove={
                                canDelete
                                  ? (e) => {
                                      const start = touchStartPosRef.current;
                                      const touch = e.touches[0];
                                      if (!start || !touch) return;
                                      if (
                                        Math.abs(touch.clientX - start.x) > 10 ||
                                        Math.abs(touch.clientY - start.y) > 10
                                      ) {
                                        clearLongPressTimer();
                                      }
                                    }
                                  : undefined
                              }
                              onTouchEnd={canDelete ? clearLongPressTimer : undefined}
                              onTouchCancel={canDelete ? clearLongPressTimer : undefined}
                              className={`relative rounded-xl px-3.5 py-2.5 text-sm leading-relaxed break-words select-text ${
                                isDeleted
                                  ? isMine
                                    ? 'bg-red-50 border border-red-200 text-red-800/80 italic'
                                    : 'bg-slate-100 border border-slate-200 text-slate-500 italic'
                                  : isMine
                                    ? 'bg-red-600 text-white'
                                    : 'bg-white border border-slate-200 text-slate-900'
                              }`}
                            >
                              {isDeleted ? (
                                <p className="inline-flex items-center gap-1.5">
                                  <Ban className="w-3.5 h-3.5 shrink-0" />
                                  <span>Message deleted</span>
                                </p>
                              ) : (
                                <p>{msg.text}</p>
                              )}

                              {menuOpen && (
                                <div
                                  role="menu"
                                  className="absolute right-0 top-full mt-1 z-20 min-w-[172px] bg-white border border-slate-200 rounded-lg shadow-lg py-1"
                                >
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenMessageMenuId(null);
                                      setPendingDeleteMsg(msg);
                                    }}
                                    className="w-full px-3 py-2 text-left text-xs font-semibold text-red-700 hover:bg-red-50 flex items-center gap-2"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                    <span>Delete for everyone</span>
                                  </button>
                                </div>
                              )}
                            </div>

                            {canDelete && (
                              <div data-message-menu-root="true" className="relative shrink-0 pt-1">
                                <button
                                  type="button"
                                  aria-label="Message options"
                                  aria-expanded={menuOpen}
                                  onClick={() =>
                                    setOpenMessageMenuId((prev) =>
                                      prev === msg.id ? null : msg.id,
                                    )
                                  }
                                  className="min-w-[28px] min-h-[28px] p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 flex items-center justify-center transition-colors"
                                >
                                  <MoreVertical className="w-4 h-4" />
                                </button>
                              </div>
                            )}
                          </div>

                          <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500 font-mono-tabular">
                            <span>
                              @{msg.senderUsername}
                              {timeStr ? ` · ${timeStr}` : ''}
                            </span>
                            {!isMine && !isDeleted && onReport && !accountBlocked && (
                              <button
                                type="button"
                                onClick={() =>
                                  onReport({
                                    targetType: 'message',
                                    targetId: msg.id,
                                    targetUid: msg.senderId,
                                    targetUsername: msg.senderUsername,
                                    contextId: activeChat.id,
                                    targetPreview: msg.text,
                                  })
                                }
                                className="inline-flex items-center gap-1 text-slate-500 hover:text-red-700 font-sans font-medium"
                              >
                                <Flag className="w-3 h-3" />
                                Report
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                {showNewMessageBtn && (
                  <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10">
                    <button
                      type="button"
                      onClick={scrollToBottomSmooth}
                      className="min-h-[36px] px-3.5 py-1.5 rounded-full bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold shadow-md flex items-center gap-1.5 transition-colors"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                      <span>New message</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Fixed Input Footer */}
              {accountBlocked ? (
                <div className="shrink-0 p-3 bg-white border-t border-slate-200 text-center text-xs text-red-700">
                  Your account is currently under review or suspended. Sending messages is disabled.
                </div>
              ) : activeMeta.otherDeleted ? (
                <div className="shrink-0 p-3 bg-white border-t border-slate-200 text-center text-xs text-slate-600">
                  This user deleted their account. New messages cannot be sent in this conversation.
                </div>
              ) : activeMeta.blockedByMe ? (
                <div className="shrink-0 p-3 bg-white border-t border-slate-200 text-center text-xs text-slate-600">
                  You blocked {activeMeta.otherDisplayHandle}. Unblock to send messages again.
                </div>
              ) : activeMeta.blockedByOther ? (
                <div className="shrink-0 p-3 bg-white border-t border-slate-200 text-center text-xs text-red-700">
                  You cannot send messages in this conversation.
                </div>
              ) : (
                <form
                  onSubmit={handleSend}
                  className="shrink-0 p-3 bg-white border-t border-slate-200 flex items-center gap-2"
                >
                  <input
                    type="text"
                    enterKeyHint="send"
                    autoComplete="off"
                    maxLength={1000}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onFocus={() => {
                      window.setTimeout(() => {
                        const el = scrollContainerRef.current;
                        if (el && isNearBottomRef.current) {
                          el.scrollTop = el.scrollHeight;
                        }
                      }, 180);
                    }}
                    placeholder={`Message ${activeMeta.otherDisplayHandle}...`}
                    className="flex-1 min-h-[44px] px-3 py-2 text-base sm:text-sm bg-white border border-slate-200 rounded-lg focus:border-red-500 focus:ring-2 focus:ring-red-500/15 outline-none text-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={sending || !draft.trim()}
                    className="min-h-[44px] px-4 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-sm font-semibold rounded-lg flex items-center gap-1.5 shrink-0 transition-colors"
                  >
                    {sending ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Send className="w-4 h-4" />
                    )}
                    <span>Send</span>
                  </button>
                </form>
              )}
            </>
          )}
        </section>
      </div>

      <ConfirmModal
        open={confirmBlockOpen}
        title={activeMeta ? `Block ${activeMeta.otherDisplayHandle}?` : 'Block user?'}
        message="They will no longer be able to send you messages in this chat until you unblock them."
        confirmLabel="Block user"
        cancelLabel="Cancel"
        loading={blockingBusy}
        onConfirm={() => void handleToggleBlock(true)}
        onCancel={() => {
          if (!blockingBusy) setConfirmBlockOpen(false);
        }}
      />

      <ConfirmModal
        open={Boolean(pendingDeleteMsg)}
        title="Delete message for everyone?"
        message='This will permanently remove the original message from the database and show "Message deleted" for both participants.'
        confirmLabel="Delete for everyone"
        cancelLabel="Cancel"
        loading={deletingMessage}
        onConfirm={() => void handleConfirmDeleteMessage()}
        onCancel={() => {
          if (!deletingMessage) setPendingDeleteMsg(null);
        }}
      />
    </div>
  );
}
