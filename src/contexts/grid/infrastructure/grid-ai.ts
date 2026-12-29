import { randomBytes } from "node:crypto";
import type { LanguageModel, LanguageModelResolver } from "@/contexts/ai/application/ports";
import { generateStructured } from "@/contexts/ai/application/structured";
import { usageRecord } from "@/contexts/ai/domain/generation";
import { aiFakeMode, languageModels } from "@/contexts/ai/infrastructure/composition";
import { answerJsonSchema, answerSchema, buildAnswerPrompt, type AnswerInput, type AnswerOutput } from "../domain/ai-answer";
import { FakeGridAi } from "./fake-grid-ai";
import { processGlobal } from "@/shared/process-global";

/** The grid's AI question on one model. AI columns ask it. */
export interface GridAnswerer {
  readonly provider: string;
  readonly model: string;
  answer(input: AnswerInput): Promise<{ output: AnswerOutput; usage?: Record<string, number> }>;
}

export function createGridAnswerer(model: LanguageModel): GridAnswerer {
  return {
    provider: model.provider,
    model: model.model,
    async answer(input) {
      const prompt = buildAnswerPrompt(input, randomBytes(6).toString("hex"));
      const { output, usage } = await generateStructured(model, {
        task: "grid.answer",
        system: [{ text: prompt.system }],
        messages: [{ role: "user", content: prompt.user }],
        schema: { name: "row_fields", json: answerJsonSchema(input.outputs), parse: answerSchema(input.outputs) },
        shapeError: "The model answered with fields that were not requested.",
      });
      return { output: output as AnswerOutput, usage: usageRecord(usage) };
    },
  };
}

const globalForGridAi = processGlobal<{ __miasdrFakeGridAi?: FakeGridAi }>();

/** AI_PROVIDER=fake answers with fixed samples; otherwise the organization's configured language model. */
export function createGridAnswererResolver(models: LanguageModelResolver = languageModels) {
  return {
    async forOrganization(organizationId: string): Promise<GridAnswerer | null> {
      if (aiFakeMode()) return (globalForGridAi.__miasdrFakeGridAi ??= new FakeGridAi());
      const model = await models.forOrganization(organizationId);
      return model ? createGridAnswerer(model) : null;
    },
    status: (organizationId: string) => models.status(organizationId),
  };
}
