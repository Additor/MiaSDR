import type { ReplyAiResolver } from "@/contexts/conversations/ai/application/ai-ports";

/** A resolver whose `status` asks `forOrganization`, for fakes where building the AI costs nothing. */
export const replyAiResolverOf = (forOrganization: ReplyAiResolver["forOrganization"]): ReplyAiResolver => ({
  forOrganization,
  async status(organizationId) {
    const ai = await forOrganization(organizationId);
    return ai ? { state: "on", provider: ai.name, model: ai.model } : { state: "no_key" };
  },
});
