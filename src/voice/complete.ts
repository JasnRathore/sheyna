import type { ChatMessage } from "../openai-compat.js";

/**
 * One-shot text completion for the voice steps (intent, explanation, teach
 * mode). The CLI wires this to the session's ChatClient; tests pass a fake.
 */
export type VoiceComplete = (messages: ChatMessage[], signal?: AbortSignal) => Promise<string>;
