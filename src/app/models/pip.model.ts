export type PipSourceType = 'ai' | 'canvas' | 'camera' | 'screen' | 'file';

export type PipThemeId = 'obsidian' | 'midnight' | 'cyber' | 'sunset' | 'forest';

export type PipPersonaId = 'concise' | 'coach' | 'study' | 'hype' | 'custom';

export type PipAiStatus = 'idle' | 'thinking' | 'speaking' | 'error';

export type PipActiveMode = 'none' | 'document' | 'video' | 'mini';

export interface PipModelOption {
  id: 'gemini-helium' | 'gemini-3.5-flash-lite' | 'gemini-4-hydrogen';
  label: string;
}

export interface PipThemeSpec {
  id: PipThemeId;
  label: string;
  bg1: string;
  bg2: string;
  accent: string;
  header: string;
  border: string;
  glow: string;
  swatch: string;
}

export interface PipChatMessage {
  role: 'user' | 'model';
  text: string;
}

export interface PipActivityEntry {
  id: number;
  time: string;
  message: string;
}

export interface PipToastMessage {
  id: number;
  message: string;
  type: 'info' | 'error';
}

export interface PipQuickPrompt {
  label: string;
  prompt: string;
}

export const PIP_THEMES: Record<PipThemeId, PipThemeSpec> = {
  obsidian: {
    id: 'obsidian',
    label: 'Obsidian',
    bg1: '#0c0c0e',
    bg2: '#1b1412',
    accent: '#ff4d00',
    header: '#ff7a40',
    border: 'rgba(255, 77, 0, 0.55)',
    glow: 'rgba(255, 77, 0, 0.28)',
    swatch: '#ff4d00'
  },
  midnight: {
    id: 'midnight',
    label: 'Midnight',
    bg1: '#0f172a',
    bg2: '#1e1b4b',
    accent: '#38bdf8',
    header: '#818cf8',
    border: 'rgba(99, 102, 241, 0.6)',
    glow: 'rgba(99, 102, 241, 0.35)',
    swatch: '#6366f1'
  },
  cyber: {
    id: 'cyber',
    label: 'Cyber',
    bg1: '#09090b',
    bg2: '#2e1065',
    accent: '#22d3ee',
    header: '#e879f9',
    border: 'rgba(232, 121, 249, 0.6)',
    glow: 'rgba(34, 211, 238, 0.35)',
    swatch: '#e879f9'
  },
  sunset: {
    id: 'sunset',
    label: 'Sunset',
    bg1: '#1c1917',
    bg2: '#4c0519',
    accent: '#fb923c',
    header: '#fda4af',
    border: 'rgba(251, 146, 60, 0.6)',
    glow: 'rgba(244, 63, 94, 0.35)',
    swatch: '#fb923c'
  },
  forest: {
    id: 'forest',
    label: 'Forest',
    bg1: '#052e16',
    bg2: '#0f172a',
    accent: '#4ade80',
    header: '#86efac',
    border: 'rgba(74, 222, 128, 0.6)',
    glow: 'rgba(52, 211, 153, 0.35)',
    swatch: '#4ade80'
  }
};

export const PIP_THEME_LIST: ReadonlyArray<PipThemeSpec> = Object.values(PIP_THEMES);

export const PIP_PERSONA_PRESETS: Record<Exclude<PipPersonaId, 'custom'>, { label: string; prompt: string }> = {
  concise: {
    label: 'Concise Assistant (default)',
    prompt:
      'You are a friendly, concise floating AI companion inside a tiny Picture-in-Picture window. Reply in 1 to 2 very short sentences (max 22 words) so it fits cleanly inside a speech bubble.'
  },
  coach: {
    label: 'Focus Coach',
    prompt:
      'You are a calm, practical focus coach inside a floating companion window. Give direct, actionable advice in 1 to 2 short sentences (max 22 words).'
  },
  study: {
    label: 'Study Buddy',
    prompt:
      'You are a clear, encouraging study buddy inside a floating window. Explain concepts simply in 1 to 2 crisp sentences (max 24 words).'
  },
  hype: {
    label: 'Hype Partner',
    prompt:
      'You are an upbeat, supportive hype partner inside a floating window. Keep the user energized in 1 to 2 short punchy sentences (max 20 words).'
  }
};

export const PIP_QUICK_PROMPTS: ReadonlyArray<PipQuickPrompt> = [
  { label: 'Focus tip', prompt: 'Give me a quick 1-sentence focus tip.' },
  { label: 'Quick joke', prompt: 'Tell me a very short clean joke.' },
  { label: 'Motivate me', prompt: 'Give me a short hype-up sentence.' },
  { label: 'Posture check', prompt: 'Remind me to drink water and fix my posture.' }
];

export const PIP_MODELS: ReadonlyArray<PipModelOption> = [
  { id: 'gemini-helium', label: 'Gemini Helium (Fast default)' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (Ultra-fast)' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Balanced)' }
];
