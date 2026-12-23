/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import React, {
  useEffect,
  useRef,
  useCallback,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChatMessage } from '@/components/ChatMessage';
import {
  ConversationHistoryItem,
  ConversationHistoryRail,
} from '@/components/ConversationHistoryRail';
import { MessageBranch } from '@/components/MessageBranch';
import {
  ChatMessage as ChatMessageType,
  ChatToolApprovalRequest,
  ChatToolCall,
  ToolActivity,
} from '@/types';
import { ToolActivityIndicator } from '@/components/ToolActivityIndicator';
import {
  ChatToolApprovalCard,
  ChatToolCallList,
} from '@/components/ChatToolCalls';
import { cn } from '@/utils';
import { isCompactionSummaryContent } from '@/utils/contextUsage';
import { ArrowDown, CornerDownRight, Sparkles } from 'lucide-react';
import { createLogger } from '@/utils/logger';
import { useAppStore } from '@/store/appStore';

const logger = createLogger('components:chat-messages');

interface ChatMessagesProps {
  messages: ChatMessageType[];
  streamingMessage?: string;
  streamingThinking?: string;
  streamingMessageId?: string | null;
  isStreaming?: boolean;
  toolActivities?: ToolActivity[];
  activeToolCalls?: ChatToolCall[];
  pendingToolApproval?: ChatToolApprovalRequest | null;
  onDecideToolApproval?: (
    approvalId: string,
    approve: boolean,
    scope: 'once' | 'session' | 'always'
  ) => void;
  className?: string;
  onRegenerate?: () => void;
  onSelectBranch?: (messageId: string) => void;
  onEditResend?: (messageId: string, content: string) => void;
  onFork?: (messageId: string) => void;
  followUpSuggestions?: string[];
  onFollowUpSelect?: (suggestion: string) => void;
}

// Group messages by their position in the conversation, handling branches
interface MessageGroup {
  id: string; // The parent message ID or the message ID itself
  messages: ChatMessageType[]; // All variants at this position
  messageIndex: number; // Original position in conversation
}

const getActiveGroupMessage = (group: MessageGroup) =>
  group.messages.find(message => message.isActive === true) ||
  group.messages.find(message => message.isActive !== false) ||
  group.messages[0];

/**
 * A group whose every variant was deactivated has been compacted away: it
 * still reads, but it no longer reaches the model and offers no branch to
 * choose — selecting one would silently resurrect a message the summary
 * already covers.
 */
const isCompactedGroup = (group: MessageGroup) =>
  group.messages.every(message => message.isActive === false);

/** Compaction summaries keep their place in the conversation; only real
 * system prompts sort to the top. */
const sortsAsSystem = (message: Pick<ChatMessageType, 'role' | 'content'>) =>
  message.role === 'system' && !isCompactionSummaryContent(message.content);

const preferredScrollBehavior = (): ScrollBehavior =>
  typeof window !== 'undefined' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto'
    : 'smooth';

const getHistoryReadingOffset = (viewportHeight: number) =>
  Math.min(120, viewportHeight * 0.28);

export const ChatMessages: React.FC<ChatMessagesProps> = ({
  messages,
  streamingMessage,
  streamingThinking,
  streamingMessageId,
  isStreaming = false,
  toolActivities = [],
  activeToolCalls,
  pendingToolApproval,
  onDecideToolApproval,
  className,
  onRegenerate,
  onSelectBranch,
  onEditResend,
  onFork,
  followUpSuggestions,
  onFollowUpSelect,
}) => {
  const { t } = useTranslation();
  const showToolActivity = useAppStore(
    state => state.preferences.showToolActivity !== false
  );
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  );
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const messagesContentRef = useRef<HTMLDivElement>(null);
  // Stable map instance (not a ref, so ref callbacks may close over it).
  const [historyGroupElements] = useState(
    () => new Map<string, HTMLDivElement>()
  );
  const historyFrameRef = useRef<number | null>(null);
  const activeHistoryIndexRef = useRef(0);
  const isHistoryNavigatingRef = useRef(false);
  const isUserScrolledUpRef = useRef<boolean>(false);
  const [showScrollButton, setShowScrollButton] = useState(false);

  // Group messages by their branch parent for side-by-side display
  const messageGroups = useMemo(() => {
    const groups: MessageGroup[] = [];
    const processedIds = new Set<string>();

    // Debug: Log messages with branching info (verbose, disabled by default)
    if (import.meta.env.DEV && import.meta.env.VITE_DEBUG_VERBOSE) {
      logger.debug(
        '[ChatMessages] Grouping messages:',
        messages.map(m => ({
          id: m.id?.substring(0, 8),
          role: m.role,
          parentId: m.parentId?.substring(0, 8),
          branchIndex: m.branchIndex,
          isActive: m.isActive,
        }))
      );
    }

    // Sort messages by their original index, then by branch index
    const sortedMessages = [...messages].sort((a, b) => {
      // System messages always come first
      if (sortsAsSystem(a) && !sortsAsSystem(b)) return -1;
      if (sortsAsSystem(b) && !sortsAsSystem(a)) return 1;
      // Then sort by timestamp or branch index
      if (a.parentId === b.parentId) {
        return (a.branchIndex || 0) - (b.branchIndex || 0);
      }
      return a.timestamp - b.timestamp;
    });

    for (const message of sortedMessages) {
      if (processedIds.has(message.id)) continue;

      // Check if this message is a branch variant
      const parentId = message.parentId;

      if (parentId) {
        // This is a branch variant - find or create a group for its parent
        const existingGroupIndex = groups.findIndex(g => g.id === parentId);

        if (existingGroupIndex >= 0) {
          // Add to existing group
          groups[existingGroupIndex].messages.push(message);
        } else {
          // Find the parent message
          const parentMessage = messages.find(m => m.id === parentId);
          if (parentMessage && !processedIds.has(parentId)) {
            // Create a new group with parent and this variant
            groups.push({
              id: parentId,
              messages: [parentMessage, message],
              messageIndex: groups.length,
            });
            processedIds.add(parentId);
          } else {
            // Parent already processed or not found, add as single message
            groups.push({
              id: message.id,
              messages: [message],
              messageIndex: groups.length,
            });
          }
        }
        processedIds.add(message.id);
      } else {
        // Check if this message has any variants (children that point to it as parent)
        const variants = messages.filter(m => m.parentId === message.id);

        if (variants.length > 0) {
          // This message has variants - create a group with all variants
          groups.push({
            id: message.id,
            messages: [message, ...variants],
            messageIndex: groups.length,
          });
          processedIds.add(message.id);
          variants.forEach(v => processedIds.add(v.id));
        } else {
          // Regular message without branches
          groups.push({
            id: message.id,
            messages: [message],
            messageIndex: groups.length,
          });
          processedIds.add(message.id);
        }
      }
    }

    // Sort groups to ensure proper conversation order
    // System messages first, then by the timestamp of the first message in the group
    return groups.sort((a, b) => {
      const aFirstMsg = a.messages[0];
      const bFirstMsg = b.messages[0];

      if (sortsAsSystem(aFirstMsg) && !sortsAsSystem(bFirstMsg)) return -1;
      if (sortsAsSystem(bFirstMsg) && !sortsAsSystem(aFirstMsg)) return 1;

      return aFirstMsg.timestamp - bFirstMsg.timestamp;
    });
  }, [messages]);

  const historyItems = useMemo<ConversationHistoryItem[]>(() => {
    const items: ConversationHistoryItem[] = [];

    for (let index = 0; index < messageGroups.length; index++) {
      const group = messageGroups[index];
      const userMessage = getActiveGroupMessage(group);
      if (userMessage.role !== 'user') continue;

      let response: string | undefined;
      for (
        let nextIndex = index + 1;
        nextIndex < messageGroups.length;
        nextIndex++
      ) {
        const nextMessage = getActiveGroupMessage(messageGroups[nextIndex]);
        if (nextMessage.role === 'user') break;
        if (nextMessage.role !== 'assistant') continue;

        response = nextMessage.content;
        break;
      }

      items.push({
        id: group.id,
        prompt: userMessage.content,
        response,
      });
    }

    return items;
  }, [messageGroups]);

  const historyIdsKey = historyItems.map(item => item.id).join('\u001f');
  const historyIds = useMemo(
    () => (historyIdsKey ? historyIdsKey.split('\u001f') : []),
    [historyIdsKey]
  );
  const historyIdSet = useMemo(() => new Set(historyIds), [historyIds]);
  // One stable ref callback per history turn, rebuilt only when the set of
  // turns changes. An inline arrow would be a new function on every streamed
  // frame, and React re-runs every changed ref (detach + attach) across the
  // whole list each time.
  const historyRefs = useMemo(() => {
    const refs = new Map<string, (element: HTMLDivElement | null) => void>();
    for (const id of historyIds) {
      refs.set(id, element => {
        if (element) historyGroupElements.set(id, element);
        else historyGroupElements.delete(id);
      });
    }
    return refs;
  }, [historyGroupElements, historyIds]);
  const [activeHistoryId, setActiveHistoryId] = useState<string | null>(null);

  const updateActiveHistory = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || historyIds.length === 0) {
      setActiveHistoryId(null);
      return;
    }

    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    let activeIndex = Math.min(
      activeHistoryIndexRef.current,
      historyIds.length - 1
    );

    if (distanceFromBottom <= 2) {
      activeIndex = historyIds.length - 1;
    } else {
      const readingLine =
        container.scrollTop + getHistoryReadingOffset(container.clientHeight);

      while (activeIndex < historyIds.length - 1) {
        const nextAnchor = historyGroupElements.get(
          historyIds[activeIndex + 1]
        );
        if (!nextAnchor || nextAnchor.offsetTop > readingLine) break;
        activeIndex++;
      }

      while (activeIndex > 0) {
        const activeAnchor = historyGroupElements.get(historyIds[activeIndex]);
        if (!activeAnchor || activeAnchor.offsetTop <= readingLine) break;
        activeIndex--;
      }
    }

    activeHistoryIndexRef.current = activeIndex;
    const nextActiveId = historyIds[activeIndex];
    setActiveHistoryId(current =>
      current === nextActiveId ? current : nextActiveId
    );
  }, [historyGroupElements, historyIds]);

  const scheduleHistoryUpdate = useCallback(() => {
    if (historyFrameRef.current !== null) return;

    historyFrameRef.current = window.requestAnimationFrame(() => {
      historyFrameRef.current = null;
      updateActiveHistory();
    });
  }, [updateActiveHistory]);

  const finishHistoryNavigation = useCallback(() => {
    const container = scrollContainerRef.current;
    if (scrollTimeoutRef.current) {
      clearTimeout(scrollTimeoutRef.current);
    }
    isHistoryNavigatingRef.current = false;
    scrollTimeoutRef.current = undefined;
    if (!container) return;

    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    const isAtBottom = distanceFromBottom < 100;
    isUserScrolledUpRef.current = !isAtBottom;
    setShowScrollButton(!isAtBottom && messages.length > 0);
    scheduleHistoryUpdate();
  }, [messages.length, scheduleHistoryUpdate]);

  const queueHistoryNavigationFinish = useCallback(() => {
    if (scrollTimeoutRef.current) {
      clearTimeout(scrollTimeoutRef.current);
    }
    scrollTimeoutRef.current = setTimeout(finishHistoryNavigation, 180);
  }, [finishHistoryNavigation]);

  const scrollToBottom = useCallback((force: boolean = false) => {
    // Respect user scroll position unless forced
    if (isUserScrolledUpRef.current && !force) {
      return;
    }

    messagesEndRef.current?.scrollIntoView({
      behavior: preferredScrollBehavior(),
    });
  }, []);

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const { scrollTop, scrollHeight, clientHeight } = container;
    // Show button when scrolled up more than 100px from bottom
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    const isAtBottom = distanceFromBottom < 100;

    if (isHistoryNavigatingRef.current) {
      isUserScrolledUpRef.current = true;
      setShowScrollButton(!isAtBottom && messages.length > 0);
      scheduleHistoryUpdate();
      queueHistoryNavigationFinish();
      return;
    }

    isUserScrolledUpRef.current = !isAtBottom;
    setShowScrollButton(!isAtBottom && messages.length > 0);
    if (distanceFromBottom <= 2 && historyIds.length > 0) {
      activeHistoryIndexRef.current = historyIds.length - 1;
      setActiveHistoryId(historyIds[historyIds.length - 1]);
    } else {
      scheduleHistoryUpdate();
    }
  }, [
    historyIds,
    messages.length,
    queueHistoryNavigationFinish,
    scheduleHistoryUpdate,
  ]);

  const scrollToHistoryItem = useCallback(
    (id: string) => {
      const container = scrollContainerRef.current;
      const anchor = historyGroupElements.get(id);
      if (!container || !anchor) return;

      const behavior = preferredScrollBehavior();
      isHistoryNavigatingRef.current = true;
      isUserScrolledUpRef.current = true;
      container.scrollTo({
        top: Math.max(
          0,
          anchor.offsetTop - getHistoryReadingOffset(container.clientHeight)
        ),
        behavior,
      });
      scheduleHistoryUpdate();

      if (behavior === 'auto') {
        finishHistoryNavigation();
      } else {
        queueHistoryNavigationFinish();
      }
    },
    [
      finishHistoryNavigation,
      historyGroupElements,
      queueHistoryNavigationFinish,
      scheduleHistoryUpdate,
    ]
  );

  // Only scroll to bottom when a NEW message is added (not on every render)
  const prevMessagesLengthRef = useRef(messages.length);
  useEffect(() => {
    // Only auto-scroll if messages were added AND user is at bottom
    if (
      messages.length > prevMessagesLengthRef.current &&
      !isUserScrolledUpRef.current
    ) {
      scrollToBottom();
    }
    prevMessagesLengthRef.current = messages.length;
  }, [messages.length, scrollToBottom]);

  useEffect(() => {
    // Only auto-scroll during streaming if user hasn't scrolled up
    if (
      isStreaming &&
      (streamingMessage || streamingThinking) &&
      !isUserScrolledUpRef.current
    ) {
      requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
        }
      });
    }
  }, [isStreaming, streamingMessage, streamingThinking]);

  useEffect(() => {
    scheduleHistoryUpdate();

    const content = messagesContentRef.current;
    const container = scrollContainerRef.current;
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(scheduleHistoryUpdate);
    if (content) observer?.observe(content);
    if (container) observer?.observe(container);
    window.addEventListener('resize', scheduleHistoryUpdate);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', scheduleHistoryUpdate);
    };
  }, [historyIdsKey, scheduleHistoryUpdate]);

  useEffect(
    () => () => {
      if (historyFrameRef.current !== null) {
        window.cancelAnimationFrame(historyFrameRef.current);
        historyFrameRef.current = null;
      }
    },
    []
  );

  useEffect(() => {
    return () => {
      if (scrollTimeoutRef.current) {
        clearTimeout(scrollTimeoutRef.current);
      }
    };
  }, []);

  if (messages.length === 0 && !isStreaming) {
    return (
      <div
        className={cn(
          'flex-1 flex items-center justify-center p-6 sm:p-10',
          className
        )}
      >
        <div className='max-w-sm text-center text-ink-muted'>
          <div className='mx-auto mb-5 flex h-11 w-11 items-center justify-center rounded-2xl border border-black/6 bg-surface/70 text-gray-500 shadow-xs dark:border-white/[0.07] dark:bg-dark-200/70 dark:text-dark-600'>
            <Sparkles className='h-4 w-4' />
          </div>
          <h3 className='mb-2 text-lg font-medium tracking-[-0.02em] text-gray-900 dark:text-dark-900 sm:text-xl'>
            {t('chatMessage.startConversation')}
          </h3>
          <p className='px-4 text-sm leading-relaxed'>
            {t('chatMessage.startConversationDescription')}
          </p>
        </div>
      </div>
    );
  }

  // Find the last assistant message group for regenerate button
  let lastAssistantGroupIndex = -1;
  for (let i = messageGroups.length - 1; i >= 0; i--) {
    if (messageGroups[i].messages.some(m => m.role === 'assistant')) {
      lastAssistantGroupIndex = i;
      break;
    }
  }

  const handleScrollToBottom = () => {
    isHistoryNavigatingRef.current = false;
    if (scrollTimeoutRef.current) {
      clearTimeout(scrollTimeoutRef.current);
      scrollTimeoutRef.current = undefined;
    }
    isUserScrolledUpRef.current = false;
    messagesEndRef.current?.scrollIntoView({
      behavior: preferredScrollBehavior(),
    });
    setShowScrollButton(false);
  };

  return (
    <div
      className={cn('relative min-h-0 flex-1', className)}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <div
        ref={scrollContainerRef}
        data-testid='chat-scroll-viewport'
        aria-busy={isStreaming}
        data-scroll-fade-top='40'
        data-scroll-fade-bottom='72'
        onScroll={handleScroll}
        className={cn(
          'h-full overflow-y-auto scrollbar-thin scrollbar-thumb-gray-300 dark:scrollbar-thumb-gray-600',
          'scrollbar-track-transparent hover:scrollbar-thumb-gray-400 dark:hover:scrollbar-thumb-gray-500',
          'overscroll-behavior-y-contain',
          '[-webkit-overflow-scrolling:touch]'
        )}
        style={
          {
            WebkitOverflowScrolling: 'touch',
            overscrollBehaviorY: 'contain',
          } as React.CSSProperties
        }
      >
        {/* In wide mode the column reaches both edges, so md:px-12 clears the
            history rail at the start and keeps the column symmetric. */}
        <div
          ref={messagesContentRef}
          data-testid='chat-messages-column'
          className='mx-auto w-full min-w-0 max-w-3xl px-4 sm:px-6 md:px-8 wide:max-w-none wide:md:px-12'
        >
          {messageGroups.map((group, groupIndex) => {
            const isLastAssistantGroup = groupIndex === lastAssistantGroupIndex;
            const isHistoryItem = historyIdSet.has(group.id);
            // Check if any message in this group is being streamed
            const isStreamingThisGroup =
              isStreaming &&
              group.messages.some(m => m.id === streamingMessageId);

            let renderedMessage: React.ReactNode;
            const compacted = isCompactedGroup(group);

            // A compacted group stays readable but dimmed, and never offers
            // branch selection: its variants are all summarized away.
            if (compacted) {
              renderedMessage = (
                <div className='opacity-55'>
                  <ChatMessage
                    message={getActiveGroupMessage(group)}
                    isStreaming={false}
                    isLastAssistantMessage={false}
                    className={groupIndex === 0 ? 'mt-3 sm:mt-4' : ''}
                  />
                </div>
              );
            } else if (group.messages.length === 1) {
              const message = group.messages[0];
              const isThisMessageStreaming =
                isStreaming && message.id === streamingMessageId;
              const displayMessage = isThisMessageStreaming
                ? {
                    ...message,
                    content: streamingMessage ?? message.content,
                    thinking: streamingThinking || message.thinking,
                  }
                : message;

              renderedMessage = (
                <ChatMessage
                  message={displayMessage}
                  isStreaming={isThisMessageStreaming}
                  isLastAssistantMessage={isLastAssistantGroup}
                  onRegenerate={isLastAssistantGroup ? onRegenerate : undefined}
                  onEditResend={isStreaming ? undefined : onEditResend}
                  onFork={isStreaming ? undefined : onFork}
                  className={groupIndex === 0 ? 'mt-3 sm:mt-4' : ''}
                />
              );
            } else {
              // For branched messages, use MessageBranch component
              renderedMessage = (
                <MessageBranch
                  messages={group.messages}
                  isStreaming={isStreamingThisGroup}
                  streamingMessage={
                    isStreamingThisGroup ? streamingMessage : undefined
                  }
                  streamingThinking={
                    isStreamingThisGroup ? streamingThinking : undefined
                  }
                  streamingMessageId={
                    isStreamingThisGroup
                      ? streamingMessageId || undefined
                      : undefined
                  }
                  isLastAssistantMessage={isLastAssistantGroup}
                  onRegenerate={isLastAssistantGroup ? onRegenerate : undefined}
                  onSelectBranch={onSelectBranch}
                  className={groupIndex === 0 ? 'mt-3 sm:mt-4' : ''}
                />
              );
            }

            return (
              <div
                key={group.id}
                // Off-screen turns skip layout and paint until scrolled into
                // view; the intrinsic size keeps the scrollbar honest.
                className='[content-visibility:auto] [contain-intrinsic-size:auto_160px]'
                ref={historyRefs.get(group.id)}
                data-testid={
                  isHistoryItem ? 'conversation-turn-anchor' : undefined
                }
                data-history-id={isHistoryItem ? group.id : undefined}
              >
                {renderedMessage}
              </div>
            );
          })}
          {isStreaming && (activeToolCalls?.length ?? 0) > 0 && (
            <ChatToolCallList
              calls={activeToolCalls ?? []}
              quiet={!showToolActivity}
              className='pb-2'
            />
          )}
          {pendingToolApproval && onDecideToolApproval && (
            <ChatToolApprovalCard
              approval={pendingToolApproval}
              onDecide={onDecideToolApproval}
              className='mb-2'
            />
          )}
          {isStreaming && toolActivities.length > 0 && (
            <ToolActivityIndicator tools={toolActivities} className='px-0' />
          )}
          {!isStreaming &&
            followUpSuggestions &&
            followUpSuggestions.length > 0 &&
            onFollowUpSelect && (
              // Chips under the reply text: the start padding is the
              // assistant avatar (2rem) plus the gap beside it.
              <div
                role='group'
                aria-label={t('chat.followUp')}
                data-testid='follow-up-suggestions'
                className='mt-1 flex flex-wrap gap-1.5 pb-2 ps-[2.625rem] sm:ps-11 wide:max-w-[calc(90ch+2.75rem)]'
              >
                {followUpSuggestions.map(suggestion => (
                  <button
                    key={suggestion}
                    type='button'
                    onClick={() => onFollowUpSelect(suggestion)}
                    dir='auto'
                    className='flex max-w-full items-start gap-1.5 rounded-2xl border border-line px-3 py-1.5 text-start text-[13px] leading-snug text-ink-muted transition-colors hover:border-line-strong hover:bg-interactive-hover hover:text-ink focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary-500/40'
                  >
                    <CornerDownRight
                      aria-hidden='true'
                      className='mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-subtle rtl:-scale-x-100'
                    />
                    <span className='min-w-0'>{suggestion}</span>
                  </button>
                ))}
              </div>
            )}
          <div ref={messagesEndRef} className='h-4 sm:h-6' />
        </div>
      </div>

      <ConversationHistoryRail
        items={historyItems}
        activeId={activeHistoryId}
        onSelect={scrollToHistoryItem}
      />

      {/* Keep the jump control outside the fading message viewport. */}
      {showScrollButton && (
        <button
          type='button'
          data-testid='chat-new-messages'
          onClick={handleScrollToBottom}
          className={cn(
            'absolute bottom-4 left-1/2 -translate-x-1/2 z-10',
            'flex items-center justify-center gap-1.5',
            'px-3.5 py-2 rounded-full',
            'bg-surface/90 dark:bg-dark-200/90',
            'border border-black/[0.07] dark:border-white/8',
            'shadow-[0_8px_28px_rgba(15,23,42,0.12)] backdrop-blur-xl',
            'text-gray-600 dark:text-dark-600',
            'hover:bg-surface-raised dark:hover:bg-dark-200',
            'hover:text-gray-900 dark:hover:text-dark-800',
            'transition-colors duration-150'
          )}
          title={t('chatMessage.scrollToBottom')}
        >
          <ArrowDown className='h-4 w-4' />
          <span className='text-xs font-medium'>
            {t('chatMessage.newMessages')}
          </span>
        </button>
      )}
    </div>
  );
};
