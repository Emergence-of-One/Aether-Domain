export interface DriveFolderItem {
  id: string;
  name: string;
  modifiedTime?: string;
}

export interface DriveDocItem {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
}

export interface IndexedKnowledgeDoc {
  id: string;
  name: string;
  sourceType: 'google-drive' | 'uploaded-text';
  webViewLink?: string | null;
  chunkCount: number;
  charCount?: number;
  indexedAt: string;
}

export interface ChatHistoryTurn {
  role: 'user' | 'model';
  parts: { text: string }[];
}

export interface RagMatchSnippet {
  source_name: string;
  chunk_index: number;
  similarity: number;
  snippet: string;
}

export type ChatbotPersonaId = 'default' | 'tutor' | 'architect' | 'scribe';

export interface RagChatApiResponse {
  reply: string;
  persona_id?: ChatbotPersonaId;
  novelty_score: number;
  best_similarity: number;
  sources: string[];
  matches: RagMatchSnippet[];
}

export interface ChatUiMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  timestamp: string;
  personaId?: ChatbotPersonaId;
  noveltyScore?: number;
  bestSimilarity?: number;
  sources?: string[];
  matches?: RagMatchSnippet[];
  isError?: boolean;
}
