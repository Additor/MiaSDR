import { getReplyPanel } from "@/contexts/conversations/application/reply-management";
import { replyDeps } from "@/contexts/conversations/ai/infrastructure/ai-composition";
import type { Actor } from "@/shared/errors";
import { loadNextInQueue } from "../_lib/next-queue";
import { draftState } from "../_lib/type-line";
import { ReplyPanelClient } from "./reply-panel-client";
import { conversationDetail } from "./thread-data";
import { toJson } from "@/shared/json";

/**
 * Server side of the draft slot: loads the AI state for the thread. Renders nothing for non-email threads. A thread opened from
 * Actions also gets the next item of that queue, so a sent reply can offer the step after it.
 */
export async function ReplyPanel({ threadId, actor, queue }: { threadId: string; actor: Actor; queue?: { conversationId: string; view: Record<string, string> } }) {
  const panel = await getReplyPanel(replyDeps(), actor, threadId);
  if (!panel) return null;
  const [next, detail] = await Promise.all([queue ? loadNextInQueue(actor, queue.conversationId, queue.view) : undefined, conversationDetail(actor, panel.conversationId)]);
  const state = draftState(detail, panel.channel);
  return (
    <ReplyPanelClient
      panel={toJson(panel)}
      next={next ?? null}
      fromQueue={Boolean(queue) && next !== undefined}
      noDraft={state.noDraft}
      drafting={state.drafting}
      decisionWaiting={state.decisionWaiting}
    />
  );
}
