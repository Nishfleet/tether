import { createModels, createProvider, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ModelRef } from "@earendil-works/pi-durable";
import { DEFAULT_MODEL_GROUP } from "./config.ts";

const PROVIDER_ID = "router";

export function routerBaseUrl(base: string): string {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path.endsWith("/v1") ? path : `${path}/v1`}`;
}

export const DEFAULT_CONTEXT_WINDOW = 128000;
export const MAX_OUTPUT_TOKENS = 16384;

export const CHECK_MODEL_SUFFIX = "-check";

function modelFor(group: string, baseUrl: string, contextWindow: number): Model<"openai-completions"> {
  return {
    id: group,
    name: `LiteLLM ${group} group`,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: MAX_OUTPUT_TOKENS,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  };
}

export function createModelAccess(options: { baseUrl: string; apiKey: string; group?: string; checkGroup?: string; contextWindow?: number }): { models: Models; ref: ModelRef; checkRef: ModelRef } {
  const baseUrl = routerBaseUrl(options.baseUrl);
  const group = options.group ?? DEFAULT_MODEL_GROUP;
  const checkGroup = options.checkGroup ?? `${group}${CHECK_MODEL_SUFFIX}`;
  const contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const model = modelFor(group, baseUrl, contextWindow);
  const checkModel = checkGroup === group ? model : modelFor(checkGroup, baseUrl, contextWindow);
  const provider = createProvider({
    id: PROVIDER_ID,
    name: "LiteLLM router",
    baseUrl,
    auth: {
      apiKey: {
        name: "Tether router key",
        resolve: async () => ({ auth: { apiKey: options.apiKey }, source: "TETHER_LLM_API_KEY" }),
      },
    },
    models: [model, ...(checkModel === model ? [] : [checkModel])],
    api: openAICompletionsApi(),
  });
  const models = createModels();
  models.setProvider(provider);
  return {
    models,
    ref: { provider: PROVIDER_ID, modelId: group },
    checkRef: { provider: PROVIDER_ID, modelId: checkGroup },
  };
}
