/**
 * The ONE shared LLM client module. Every LLM call in the server goes through here —
 * no other file may construct an Anthropic client or read ANTHROPIC_API_KEY.
 *
 * Per-node model routing:
 *   - "extraction"  → Haiku  (cheap: EDGAR extraction, headline classification, summarization)
 *   - "debate"      → Sonnet (bull/bear debate + rebuttals)
 *   - "synthesis"   → Sonnet (final cited research brief)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { ChatAnthropic } from "@langchain/anthropic";

// .env lives at the repo root (two levels up from packages/server).
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
dotenv.config({ path: path.join(repoRoot, ".env"), quiet: true });

export const MODELS = {
  extraction: "claude-haiku-4-5-20251001",
  debate: "claude-sonnet-4-6",
  synthesis: "claude-sonnet-4-6",
} as const;

export type LlmRole = keyof typeof MODELS;

function apiKey(): string {
  const key = process.env["ANTHROPIC_API_KEY"];
  if (!key) {
    throw new Error("ANTHROPIC_API_KEY missing — add it to .env");
  }
  return key;
}

const cache = new Map<LlmRole, ChatAnthropic>();

/**
 * Returns the ChatAnthropic model for a pipeline role. Throws a single clear
 * error if ANTHROPIC_API_KEY is not configured (checked lazily, so keyless
 * paths like the data loader and quote relay never require it).
 */
export function getModel(role: LlmRole): ChatAnthropic {
  let model = cache.get(role);
  if (!model) {
    model = new ChatAnthropic({
      apiKey: apiKey(),
      model: MODELS[role],
      temperature: role === "extraction" ? 0 : 0.3,
      maxTokens: 4096,
    });
    cache.set(role, model);
  }
  return model;
}
