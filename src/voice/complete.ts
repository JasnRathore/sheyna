import type { ChatMessage } from "../openai-compat.js";

/** How many repository terms are sent to the intent model (keeps the paid call small). */
export const MAX_VOCABULARY_TERMS = 120;

export interface VoiceCompleteOptions {
  /** Upper bound for the reply length of this helper call. */
  maxTokens?: number;
}

/**
 * One-shot text completion for the voice steps (intent, explanation, teach
 * mode). The CLI wires this to the session's ChatClient; tests pass a fake.
 */
export type VoiceComplete = (
  messages: ChatMessage[],
  signal?: AbortSignal,
  options?: VoiceCompleteOptions,
) => Promise<string>;
