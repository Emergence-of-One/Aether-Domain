import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_OPENCODE_BASE_URL = 'https://opencode.ai/zen/v1';

const ALLOWED_OPENCODE_HOSTS = new Set(['opencode.ai', 'api.opencode.ai']);

const PLACEHOLDER_KEYS = new Set([
  '',
  'MY_OPENCODE_API_KEY',
  'PLACEHOLDER_API_KEY',
  'YOUR_OPENCODE_API_KEY',
  'YOUR_API_KEY',
  'TODO',
  'undefined',
  'null'
]);

const PREFERRED_ENV_KEYS = [
  'OPENCODE_API_KEY',
  'OPENCODE_ZEN_API_KEY',
  'OPENCODE_ZEN_KEY',
  'OPENCODE_KEY',
  'OPENCODE_SECRET',
  'OPENCODE_TOKEN',
  'opencode',
  'OPENCODE'
];

const EXCLUDED_ENV_PREFIXES = [
  'GEMINI_',
  'HCODE_',
  'HOSTAFRICA',
  'SUPABASE_',
  'SQL_',
  'NODE_',
  'NGINX_',
  'NPM_',
  'CLOUD_RUN_',
  'PLAYWRIGHT_',
  'RECAPTCHA',
  'CAPTCHA'
];

function isValidSecretString(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || PLACEHOLDER_KEYS.has(trimmed)) return false;
  if (trimmed.length < 12 || /\s/.test(trimmed)) return false;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return false;
  return true;
}

function isExpectedOpenCodeKeyFormat(trimmed) {
  return (
    trimmed.length >= 16 &&
    !trimmed.startsWith('hc_') &&
    !trimmed.startsWith('6L') &&
    !/\s/.test(trimmed)
  );
}

/**
 * Resolves the OpenCode API key strictly on the server.
 * Never returns or logs the secret to clients; exposes only `detectedVarName` for diagnostics.
 */
export function resolveOpenCodeSecretMeta() {
  for (const keyName of PREFERRED_ENV_KEYS) {
    const val = process.env[keyName];
    if (isValidSecretString(val)) {
      const trimmed = val.trim();
      return {
        apiKey: trimmed,
        detectedVarName: keyName,
        keyFormatValid: isExpectedOpenCodeKeyFormat(trimmed)
      };
    }
  }

  for (const [envName, envVal] of Object.entries(process.env)) {
    const upper = envName.toUpperCase();
    if (EXCLUDED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (upper === 'OPENCODE_BASE_URL') continue;
    if (/opencode/i.test(envName) && isValidSecretString(envVal)) {
      const trimmed = envVal.trim();
      return {
        apiKey: trimmed,
        detectedVarName: envName,
        keyFormatValid: isExpectedOpenCodeKeyFormat(trimmed)
      };
    }
  }

  const envFilePaths = [
    '/app/.dev.env.json',
    path.join(process.cwd(), '.dev.env.json'),
    path.join(__dirname, '..', '.dev.env.json'),
    '/tmp/.dev.env.json'
  ];

  for (const filePath of envFilePaths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const scopes = [parsed, parsed?.env].filter((obj) => obj && typeof obj === 'object');
      for (const scope of scopes) {
        for (const keyName of PREFERRED_ENV_KEYS) {
          if (isValidSecretString(scope[keyName])) {
            const trimmed = scope[keyName].trim();
            return {
              apiKey: trimmed,
              detectedVarName: keyName,
              keyFormatValid: isExpectedOpenCodeKeyFormat(trimmed)
            };
          }
        }
      }
    } catch {
      // Ignore unreadable or malformed env files
    }
  }

  return {
    apiKey: '',
    detectedVarName: null,
    keyFormatValid: false
  };
}

/**
 * Validates and resolves the OpenCode Zen base URL against an HTTPS opencode.ai allowlist (SSRF protection).
 */
export function resolveOpenCodeBaseUrl() {
  const raw = (process.env.OPENCODE_BASE_URL || DEFAULT_OPENCODE_BASE_URL).trim();
  try {
    const parsed = new URL(raw);
    const hostname = parsed.hostname.toLowerCase();
    const isAllowedDomain =
      ALLOWED_OPENCODE_HOSTS.has(hostname) || hostname.endsWith('.opencode.ai');

    if (parsed.protocol === 'https:' && isAllowedDomain) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    }
  } catch {
    // Fall back to canonical OpenCode Zen endpoint
  }
  return DEFAULT_OPENCODE_BASE_URL;
}

function sanitizeOpenCodeError(status, bodyText) {
  if (status === 401) {
    return 'OpenCode Zen rejected authentication (401). Verify your OPENCODE_API_KEY in Settings → Secrets is active and matches your tier (Zen vs Go).';
  }
  if (status === 403) {
    return 'OpenCode Zen denied access (403). Check that your OpenCode key has inference permissions.';
  }
  if (status === 404) {
    return 'Requested OpenCode Zen endpoint or model was not found (404). Verify OPENCODE_BASE_URL in Settings → Secrets.';
  }
  if (status === 429) {
    return 'OpenCode Zen rate limit reached (429). Please retry shortly.';
  }
  if (status >= 500) {
    return `OpenCode Zen upstream service error (HTTP ${status}). Try again shortly.`;
  }
  const snippet = String(bodyText || '')
    .replace(/((?:oc_sk_|sk-)[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._-]+)/gi, '[redacted]')
    .slice(0, 220)
    .trim();
  return snippet || `OpenCode Zen upstream returned HTTP ${status}`;
}

function formatOpenCodeConnectionError(err) {
  if (!err) return 'Unable to reach OpenCode Zen API.';
  if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    return 'OpenCode Zen upstream request timed out. Check network connectivity or retry.';
  }
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/((?:oc_sk_|sk-)[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._-]+)/gi, '[redacted]')
    .slice(0, 220);
}

async function fetchOpenCodeUpstream(subpath, options = {}) {
  const { apiKey } = resolveOpenCodeSecretMeta();
  if (!apiKey) {
    const err = new Error('OPENCODE_API_KEY is not configured in server secrets.');
    err.statusCode = 401;
    throw err;
  }

  const baseUrl = options.baseUrlOverride || resolveOpenCodeBaseUrl();
  const normalizedSubpath = subpath.startsWith('/') ? subpath : `/${subpath}`;
  const targetUrl = `${baseUrl}${normalizedSubpath}`;

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    ...(options.body ? { 'Content-Type': 'application/json' } : {})
  };

  const response = await fetch(targetUrl, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs || 15000)
  });

  const rawText = await response.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    data: parsed,
    rawText
  };
}

function normalizeOpenCodeModels(payload) {
  const rawList = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : [];

  return rawList
    .filter(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        item.id.trim().length > 0 &&
        (!item.type || item.type === 'chat')
    )
    .map((item) => ({
      id: item.id.trim(),
      ownedBy: typeof item.owned_by === 'string' ? item.owned_by : 'opencode'
    }))
    .slice(0, 60);
}

export async function listOpenCodeModels() {
  let res = await fetchOpenCodeUpstream('/models', { method: 'GET', timeoutMs: 10000 });
  if (!res.ok && res.status === 401 && !process.env.OPENCODE_BASE_URL) {
    const goRes = await fetchOpenCodeUpstream('/models', {
      method: 'GET',
      timeoutMs: 10000,
      baseUrlOverride: 'https://opencode.ai/zen/go/v1'
    });
    if (goRes.ok) {
      res = goRes;
    }
  }
  if (!res.ok) {
    const err = new Error(sanitizeOpenCodeError(res.status, res.rawText));
    err.statusCode = res.status;
    throw err;
  }

  return normalizeOpenCodeModels(res.data);
}

export async function getOpenCodeConnectionStatus() {
  const secretMeta = resolveOpenCodeSecretMeta();
  let baseUrl = resolveOpenCodeBaseUrl();

  if (!secretMeta.apiKey) {
    return {
      configured: false,
      connected: false,
      detectedVarName: null,
      keyFormatValid: false,
      baseUrl,
      modelsCount: 0,
      models: [],
      error:
        'No OpenCode API key detected in server environment yet. Set OPENCODE_API_KEY in Settings → Secrets and restart the server.'
    };
  }

  let models = [];
  let connected = false;
  let error = null;

  try {
    models = await listOpenCodeModels();
    connected = true;
  } catch (err) {
    if (err?.statusCode === 401 && !process.env.OPENCODE_BASE_URL) {
      try {
        const goRes = await fetchOpenCodeUpstream('/models', {
          method: 'GET',
          timeoutMs: 10000,
          baseUrlOverride: 'https://opencode.ai/zen/go/v1'
        });
        if (goRes.ok) {
          baseUrl = 'https://opencode.ai/zen/go/v1';
          models = normalizeOpenCodeModels(goRes.data);
          connected = true;
          error = null;
        }
      } catch {
        // ignore fallback failure
      }
    }
    if (!connected) {
      error = formatOpenCodeConnectionError(err);
    }
  }

  return {
    configured: true,
    connected,
    detectedVarName: secretMeta.detectedVarName,
    keyFormatValid: secretMeta.keyFormatValid,
    baseUrl,
    modelsCount: models.length,
    models: models.slice(0, 40),
    error
  };
}

export async function runOpenCodeCompletion(options = {}) {
  const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
  if (!prompt) {
    const err = new Error('Invalid prompt: non-empty prompt is required.');
    err.statusCode = 400;
    throw err;
  }
  if (prompt.length > 8000) {
    const err = new Error('Invalid prompt: exceeds maximum length of 8000 characters.');
    err.statusCode = 400;
    throw err;
  }

  const rawModel = typeof options.model === 'string' ? options.model.trim() : '';
  if (rawModel && !/^[a-zA-Z0-9._:/-]{2,120}$/.test(rawModel)) {
    const err = new Error('Invalid model identifier.');
    err.statusCode = 400;
    throw err;
  }

  let model = rawModel;
  if (!model) {
    try {
      const models = await listOpenCodeModels();
      model = models[0]?.id || 'gpt-5-nano';
    } catch {
      model = 'gpt-5-nano';
    }
  }

  const messages = [];
  if (typeof options.systemInstruction === 'string' && options.systemInstruction.trim()) {
    messages.push({
      role: 'system',
      content: options.systemInstruction.trim().slice(0, 2000)
    });
  }
  messages.push({ role: 'user', content: prompt });

  let res = await fetchOpenCodeUpstream('/chat/completions', {
    method: 'POST',
    timeoutMs: 25000,
    body: {
      model,
      messages,
      temperature: 0.2
    }
  });

  if (!res.ok && res.status === 401 && !process.env.OPENCODE_BASE_URL) {
    const goRes = await fetchOpenCodeUpstream('/chat/completions', {
      method: 'POST',
      timeoutMs: 25000,
      baseUrlOverride: 'https://opencode.ai/zen/go/v1',
      body: {
        model,
        messages,
        temperature: 0.2
      }
    });
    if (goRes.ok) {
      res = goRes;
    }
  }

  if (!res.ok) {
    const err = new Error(sanitizeOpenCodeError(res.status, res.rawText));
    err.statusCode = res.status;
    throw err;
  }

  const reply =
    res.data?.choices?.[0]?.message?.content ??
    res.data?.content?.[0]?.text ??
    '';

  return {
    model: typeof res.data?.model === 'string' ? res.data.model : model,
    reply: String(reply).trim(),
    usage: res.data?.usage ?? null
  };
}
