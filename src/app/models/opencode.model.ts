export interface OpenCodeModelSummary {
  id: string;
  ownedBy: string;
}

export interface OpenCodeConnectionStatus {
  configured: boolean;
  connected: boolean;
  detectedVarName: string | null;
  keyFormatValid: boolean;
  baseUrl: string;
  modelsCount: number;
  models: OpenCodeModelSummary[];
  error?: string | null;
}

export interface OpenCodeChatResponse {
  model: string;
  reply: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  } | null;
}
