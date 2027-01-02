const THREAD_NEAR_BOTTOM_PX = 60;
const THREAD_AT_BOTTOM_PX = 4;
const STREAMING_UNSTICK_DISTANCE_PX = 8;

interface ThreadScrollMetrics {
  scrollTop: number;
  prevScrollTop: number;
  scrollHeight: number;
  prevScrollHeight?: number;
  clientHeight: number;
  currentFollow: boolean;
  running: boolean;
  userInitiated?: boolean;
  nearBottomThreshold?: number;
}

interface ThreadScrollUpdate {
  nextFollow: boolean;
  shouldCancelPendingFollow: boolean;
  scrolledPastTop: boolean;
}

export interface ThreadContentSnapshot {
  conversationId: string | null;
  messageId?: string;
  messageCount: number;
  running: boolean;
  liveSteps: readonly unknown[];
  liveContentLength: number;
}

type ThreadEffectAction = 'none' | 'force-bottom' | 'follow-bottom' | 'mark-unread';

/**
 * Pure scroll-follow state transition for the AI chat transcript.
 *
 * Manual scrolling may re-arm `followLatest` when the user approaches the bottom,
 * but re-arming must never itself snap `scrollTop` — it only controls whether
 * future messages/tokens auto-follow and whether the "jump to bottom" button shows.
 */
export function resolveThreadScrollFollowOnScroll({
  scrollTop,
  prevScrollTop,
  scrollHeight,
  prevScrollHeight,
  clientHeight,
  currentFollow,
  running,
  userInitiated,
  nearBottomThreshold = THREAD_NEAR_BOTTOM_PX,
}: ThreadScrollMetrics): ThreadScrollUpdate {
  const distanceFromBottom = scrollHeight - clientHeight - scrollTop;
  const scrolledUp = scrollTop < prevScrollTop - 1;
  const heightShrunk = prevScrollHeight !== undefined && scrollHeight < prevScrollHeight - 1;
  const nearBottom = distanceFromBottom <= nearBottomThreshold;
  const atBottom = distanceFromBottom <= THREAD_AT_BOTTOM_PX;

  // When already following the bottom, only an explicit upward scroll away from
  // the bottom should unstick auto-follow. Content growth, composer/banner
  // resizing, layout shrink (e.g. execution timeline collapsing), or async
  // diagram/image expansion can fire `scroll` while clamping `scrollTop` without
  // user intent — never let those unstick bottom follow.
  if (currentFollow) {
    if (userInitiated === false || heightShrunk) {
      return {
        nextFollow: true,
        shouldCancelPendingFollow: false,
        scrolledPastTop: scrollTop > 4,
      };
    }
    const shouldUnstick =
      scrolledUp &&
      !atBottom &&
      (running ? distanceFromBottom > STREAMING_UNSTICK_DISTANCE_PX : !nearBottom);
    if (shouldUnstick) {
      return {
        nextFollow: false,
        shouldCancelPendingFollow: true,
        scrolledPastTop: scrollTop > 4,
      };
    }
    return {
      nextFollow: true,
      shouldCancelPendingFollow: false,
      scrolledPastTop: scrollTop > 4,
    };
  }

  const nextFollow = nearBottom && (!scrolledUp || atBottom);
  return {
    nextFollow,
    shouldCancelPendingFollow: !nextFollow,
    scrolledPastTop: scrollTop > 4,
  };
}

/**
 * Decide how the thread scroll container should react when conversation state
 * updates while the chat panel is visible.
 */
export function resolveThreadEffectAction(
  previous: ThreadContentSnapshot | null,
  next: ThreadContentSnapshot,
  following: boolean,
): ThreadEffectAction {
  if (previous === null || previous.conversationId !== next.conversationId) {
    return 'force-bottom';
  }

  const contentChanged =
    previous.messageId !== next.messageId ||
    previous.messageCount !== next.messageCount ||
    previous.running !== next.running ||
    previous.liveSteps !== next.liveSteps ||
    previous.liveContentLength !== next.liveContentLength;

  if (!contentChanged) {
    return 'none';
  }

  if (following) {
    return 'follow-bottom';
  }

  if (next.messageId && next.messageId !== previous.messageId) {
    return 'mark-unread';
  }

  return 'none';
}
