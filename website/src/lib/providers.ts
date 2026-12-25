export const PROVIDERS = [
  { id: "sarvam", name: "Sarvam AI", setup: "SARVAM_API_KEY" },
  { id: "openai", name: "OpenAI", setup: "OPENAI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", setup: "/provider add" },
  { id: "ollama", name: "Ollama", setup: "localhost:11434" },
  { id: "lmstudio", name: "LM Studio", setup: "localhost:1234" },
  { id: "custom", name: "Any API", setup: "SHEYNA_BASE_URL" },
] as const;

export const icon = (id: string) => `/providers/${id}.svg`;
