import { GoogleGenAI } from '@google/genai';
import { resolveGeminiApiKey } from './agent-client.js';

const ALLOWED_MODELS = new Set([
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen'
]);

const DEFAULT_MODEL = 'gemini-helium';
const MAX_HISTORY_TURNS = 24;
const MAX_TEXT_LENGTH = 2000;
const MAX_SYSTEM_PROMPT_LENGTH = 1000;

const DEFAULT_SYSTEM_PROMPT =
  'You are a friendly, concise floating AI companion inside a tiny Picture-in-Picture window. Reply in 1 to 2 very short sentences (max 22 words) so it fits cleanly inside a speech bubble.';

// Simple in-memory per-IP rate limiter (30 requests per minute)
const rateBuckets = new Map();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;

function checkRateLimit(clientKey) {
  const now = Date.now();
  const entry = rateBuckets.get(clientKey);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    rateBuckets.set(clientKey, { windowStart: now, count: 1 });
    // Keep map bounded
    if (rateBuckets.size > 500) {
      for (const [k, v] of rateBuckets.entries()) {
        if (now - v.windowStart >= RATE_LIMIT_WINDOW_MS) {
          rateBuckets.delete(k);
        }
      }
    }
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX) {
    return false;
  }
  entry.count += 1;
  return true;
}

function getClientKey(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'local';
}

function sanitizeHistory(rawContents) {
  if (!Array.isArray(rawContents) || rawContents.length === 0) {
    return [];
  }
  const sliced = rawContents.slice(-MAX_HISTORY_TURNS);
  const steps = [];
  for (const item of sliced) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'model' ? 'model' : item.role === 'user' ? 'user' : null;
    if (!role) continue;
    const text =
      typeof item.text === 'string'
        ? item.text.trim()
        : Array.isArray(item.parts) && typeof item.parts[0]?.text === 'string'
          ? item.parts[0].text.trim()
          : '';
    if (!text) continue;
    const clipped = text.slice(0, MAX_TEXT_LENGTH);
    if (role === 'user') {
      steps.push({
        type: 'user_input',
        content: [{ type: 'text', text: clipped }]
      });
    } else {
      steps.push({
        type: 'model_output',
        content: [{ type: 'text', text: clipped }]
      });
    }
  }
  return steps;
}

function mapGeminiError(err) {
  const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown Gemini API error');
  const status = Number(err?.status || err?.statusCode || 0);

  if (status === 403 || /permission_denied|api_key_invalid|billing|outstanding balance/i.test(rawMsg)) {
    return {
      statusCode: 403,
      message:
        'Gemini API access was denied. Please check your GEMINI_API_KEY and billing status in Settings > Secrets.'
    };
  }
  if (status === 429 || /resource_exhausted|quota|rate limit/i.test(rawMsg)) {
    return {
      statusCode: 429,
      message:
        'Gemini API quota reached. Please try again shortly or check your API tier in Settings > Secrets.'
    };
  }
  if (status === 400 || /invalid_argument/i.test(rawMsg)) {
    return {
      statusCode: 400,
      message: 'The AI companion request was invalid. Please shorten your prompt and try again.'
    };
  }
  return {
    statusCode: status >= 400 && status < 600 ? status : 502,
    message: rawMsg.slice(0, 240)
  };
}

export async function runPipCompanionChat(req, body, authUser = null) {
  const rateKey = authUser?.uid ? `uid:${authUser.uid}` : `ip:${getClientKey(req)}`;
  if (!checkRateLimit(rateKey)) {
    const err = new Error('Too many companion requests. Please wait a moment and try again.');
    err.statusCode = 429;
    throw err;
  }

  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to enable live AI replies.'
    );
    err.statusCode = 503;
    throw err;
  }

  const requestedModel =
    typeof body?.model === 'string' ? body.model.trim() : DEFAULT_MODEL;
  const model = ALLOWED_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL;

  const systemInstruction =
    typeof body?.systemInstruction === 'string' && body.systemInstruction.trim()
      ? body.systemInstruction.trim().slice(0, MAX_SYSTEM_PROMPT_LENGTH)
      : DEFAULT_SYSTEM_PROMPT;

  const historySteps = sanitizeHistory(body?.contents);
  const directPrompt =
    typeof body?.prompt === 'string' ? body.prompt.trim().slice(0, MAX_TEXT_LENGTH) : '';

  if (historySteps.length === 0 && !directPrompt) {
    const err = new Error('Please enter a message for the AI companion.');
    err.statusCode = 400;
    throw err;
  }

  const input =
    historySteps.length > 0
      ? historySteps
      : directPrompt;

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });

  const payload = {
    model,
    input,
    system_instruction: systemInstruction,
    store: false
  };

  if (model === 'gemini-helium' || model === 'gemini-3.5-flash-lite') {
    payload.generation_config = { thinking_level: 'minimal' };
  } else {
    payload.generation_config = { thinking_level: 'low' };
  }

  try {
    const interaction = await ai.interactions.create(payload);
    const reply = (interaction?.output_text || '').trim();
    if (!reply) {
      return {
        reply: "I'm right here with you — ask me another quick question.",
        model
      };
    }
    return { reply, model };
  } catch (err) {
    const mapped = mapGeminiError(err);
    const wrapped = new Error(mapped.message);
    wrapped.statusCode = mapped.statusCode;
    throw wrapped;
  }
}

export function getPipChatModels() {
  return [
    { id: 'gemini-helium', label: 'Gemini Helium (Fast default)' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (Ultra-fast)' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Balanced)' }
  ];
}
