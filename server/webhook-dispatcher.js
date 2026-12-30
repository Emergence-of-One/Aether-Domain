import crypto from 'node:crypto';
import { assertResolvedHostIsPublic } from './gateway-probe.js';

export const VALID_WEBHOOK_EVENTS = new Set([
  'audit.completed',
  'lhr.completed',
  'pr.created'
]);

export const VALID_WEBHOOK_PROVIDERS = new Set([
  'generic',
  'github-actions',
  'gitlab-ci',
  'slack',
  'discord'
]);

const MAX_PAYLOAD_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 7000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_WINDOW = 20;

const userRateBuckets = new Map();

function checkRateLimit(uid) {
  const key = String(uid || 'anonymous');
  const now = Date.now();
  const bucket = userRateBuckets.get(key) || [];
  const active = bucket.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (active.length >= RATE_LIMIT_MAX_PER_WINDOW) {
    userRateBuckets.set(key, active);
    const err = new Error('Webhook delivery rate limit exceeded (max 20 per minute). Please wait and try again.');
    err.statusCode = 429;
    throw err;
  }
  active.push(now);
  userRateBuckets.set(key, active);
}

function clampString(val, maxLen, fallback = '') {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampInt(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function redactResponseSnippet(text) {
  return String(text || '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(/\b(hc_|ghp_|gho_|glpat-|xox[baprs]-|sk-|AIza)[A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

/**
 * Validates that a webhook destination URL is a public HTTPS endpoint
 * without embedded credentials or private/loopback/link-local targets.
 */
export async function assertSafeWebhookUrl(rawUrl) {
  const cleaned = clampString(rawUrl, 500, '');
  if (!cleaned) {
    const err = new Error('Webhook URL is required.');
    err.statusCode = 400;
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    const err = new Error('Invalid webhook URL format.');
    err.statusCode = 400;
    throw err;
  }

  if (parsed.protocol !== 'https:') {
    const err = new Error('Webhook URLs must use https:// for secure delivery.');
    err.statusCode = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('Webhook URLs with embedded credentials are not allowed.');
    err.statusCode = 400;
    throw err;
  }

  try {
    return await assertResolvedHostIsPublic(parsed.toString());
  } catch (err) {
    const wrapped = new Error(err instanceof Error ? err.message : 'Webhook destination host is not allowed.');
    wrapped.statusCode = 400;
    throw wrapped;
  }
}

function sanitizeAuditPayload(rawAudit) {
  const src = rawAudit && typeof rawAudit === 'object' ? rawAudit : {};
  const breakdownSrc = src.categoryBreakdown && typeof src.categoryBreakdown === 'object'
    ? src.categoryBreakdown
    : {};

  const categoryBreakdown = {
    performance: clampInt(breakdownSrc.performance, 0, 50, 0),
    accessibility: clampInt(breakdownSrc.accessibility, 0, 50, 0),
    'best-practices': clampInt(breakdownSrc['best-practices'], 0, 50, 0),
    seo: clampInt(breakdownSrc.seo, 0, 50, 0),
    security: clampInt(breakdownSrc.security, 0, 50, 0)
  };

  let lhrScores = null;
  if (src.lhrScores && typeof src.lhrScores === 'object') {
    lhrScores = {};
    for (const [k, v] of Object.entries(src.lhrScores)) {
      if (['performance', 'accessibility', 'best-practices', 'seo'].includes(k) && typeof v === 'number' && Number.isFinite(v)) {
        lhrScores[k] = clampInt(v, 0, 100, 0);
      }
    }
  }

  return {
    id: clampString(src.id, 128, 'sample-audit'),
    repoFullName: clampString(src.repoFullName, 200, 'fresnel-sandbox/lumina-web-app'),
    repoUrl: clampString(src.repoUrl, 500, ''),
    branch: clampString(src.branch, 120, 'main'),
    mode: src.mode === 'demo' ? 'demo' : 'live',
    runPhase: src.runPhase === 'lhr' ? 'lhr' : 'static',
    totalCommits: clampInt(src.totalCommits, 0, 50, 0),
    selectedCount: clampInt(src.selectedCount, 0, 50, 0),
    categoryBreakdown,
    lhrScores,
    prBranch: clampString(src.prBranch, 200, ''),
    prTitle: clampString(src.prTitle, 300, '')
  };
}

export function buildWebhookPayload({ provider, event, deliveryId, timestamp, isTest, audit }) {
  const safeProvider = VALID_WEBHOOK_PROVIDERS.has(provider) ? provider : 'generic';
  const safeEvent = VALID_WEBHOOK_EVENTS.has(event) ? event : 'audit.completed';
  const safeAudit = sanitizeAuditPayload(audit);
  const label = isTest ? `[TEST] Fresnel ${safeEvent}` : `Fresnel ${safeEvent}`;
  const breakdownLine = `Perf ${safeAudit.categoryBreakdown.performance} · A11y ${safeAudit.categoryBreakdown.accessibility} · BP ${safeAudit.categoryBreakdown['best-practices']} · SEO ${safeAudit.categoryBreakdown.seo} · Sec ${safeAudit.categoryBreakdown.security}`;

  if (safeProvider === 'github-actions') {
    return {
      event_type: `fresnel-${safeEvent.replace(/\./g, '-')}`,
      client_payload: {
        deliveryId,
        timestamp,
        test: Boolean(isTest),
        event: safeEvent,
        audit: safeAudit
      }
    };
  }

  if (safeProvider === 'gitlab-ci') {
    return {
      object_kind: 'fresnel_audit',
      event: safeEvent,
      delivery_id: deliveryId,
      timestamp,
      test: Boolean(isTest),
      variables: {
        FRESNEL_EVENT: safeEvent,
        FRESNEL_AUDIT_ID: safeAudit.id,
        FRESNEL_REPO: safeAudit.repoFullName,
        FRESNEL_BRANCH: safeAudit.branch,
        FRESNEL_PHASE: safeAudit.runPhase,
        FRESNEL_TOTAL_COMMITS: String(safeAudit.totalCommits),
        FRESNEL_SELECTED_COMMITS: String(safeAudit.selectedCount)
      },
      audit: safeAudit
    };
  }

  if (safeProvider === 'slack') {
    return {
      text: `${label}: ${safeAudit.repoFullName} (${safeAudit.selectedCount}/${safeAudit.totalCommits} commits selected) — ${breakdownLine}`,
      blocks: [
        {
          type: 'header',
          text: {
            type: 'plain_text',
            text: `${label} · ${safeAudit.repoFullName}`
          }
        },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*Session:*\n\`${safeAudit.id}\`` },
            { type: 'mrkdwn', text: `*Phase:*\n${safeAudit.runPhase === 'lhr' ? 'Lighthouse JSON (Run 2)' : 'Static Code Audit (Run 1)'}` },
            { type: 'mrkdwn', text: `*Commits:*\n${safeAudit.selectedCount} / ${safeAudit.totalCommits} selected` },
            { type: 'mrkdwn', text: `*Breakdown:*\n${breakdownLine}` }
          ]
        }
      ]
    };
  }

  if (safeProvider === 'discord') {
    return {
      username: 'Fresnel Audit',
      content: `${label} for **${safeAudit.repoFullName}**`,
      embeds: [
        {
          title: `${safeAudit.repoFullName} (${safeAudit.runPhase === 'lhr' ? 'Run 2 · LHR JSON' : 'Run 1 · Static Code'})`,
          description: `Session \`${safeAudit.id}\` · ${safeAudit.selectedCount}/${safeAudit.totalCommits} commits selected`,
          color: 16731392,
          fields: [
            { name: 'Performance', value: String(safeAudit.categoryBreakdown.performance), inline: true },
            { name: 'Accessibility', value: String(safeAudit.categoryBreakdown.accessibility), inline: true },
            { name: 'Best Practices', value: String(safeAudit.categoryBreakdown['best-practices']), inline: true },
            { name: 'SEO', value: String(safeAudit.categoryBreakdown.seo), inline: true },
            { name: 'Security (Light)', value: String(safeAudit.categoryBreakdown.security), inline: true }
          ],
          timestamp
        }
      ]
    };
  }

  return {
    id: deliveryId,
    event: safeEvent,
    test: Boolean(isTest),
    timestamp,
    source: 'fresnel',
    audit: safeAudit
  };
}

export function signWebhookBody(secret, timestamp, body) {
  return `sha256=${crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex')}`;
}

/**
 * Dispatches a single validated HTTPS webhook POST request with optional HMAC-SHA256 signing.
 * Secrets are never logged, stored, or echoed back in the response.
 */
export async function dispatchWebhookRequest({
  uid,
  url,
  provider = 'generic',
  event = 'audit.completed',
  isTest = false,
  signingEnabled = false,
  sessionSecret = '',
  audit = null
}) {
  checkRateLimit(uid);
  const safeUrl = await assertSafeWebhookUrl(url);
  const safeEvent = VALID_WEBHOOK_EVENTS.has(event) ? event : 'audit.completed';
  const safeProvider = VALID_WEBHOOK_PROVIDERS.has(provider) ? provider : 'generic';

  const deliveryId = `whd_${crypto.randomBytes(8).toString('hex')}`;
  const timestamp = new Date().toISOString();
  const payload = buildWebhookPayload({
    provider: safeProvider,
    event: safeEvent,
    deliveryId,
    timestamp,
    isTest,
    audit
  });

  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) {
    const err = new Error('Webhook payload exceeds maximum allowed size (64 KB).');
    err.statusCode = 400;
    throw err;
  }

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'Fresnel-Audit-Webhook/1.0',
    'X-Fresnel-Event': safeEvent,
    'X-Fresnel-Delivery': deliveryId,
    'X-Fresnel-Timestamp': timestamp
  };

  let signed = false;
  let warning = '';
  if (signingEnabled) {
    const envSecret = typeof process.env.WEBHOOK_SIGNING_SECRET === 'string'
      ? process.env.WEBHOOK_SIGNING_SECRET.trim()
      : '';
    const candidateSecret = clampString(sessionSecret, 256, '') || envSecret;
    if (candidateSecret) {
      headers['X-Fresnel-Signature-256'] = signWebhookBody(candidateSecret, timestamp, body);
      signed = true;
    } else {
      warning = 'Sent unsigned: no session signing secret or server WEBHOOK_SIGNING_SECRET is configured.';
    }
  }

  const startedAt = Date.now();
  try {
    const response = await fetch(safeUrl, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const latencyMs = Date.now() - startedAt;

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs,
        deliveryId,
        timestamp,
        signed,
        event: safeEvent,
        error: `Endpoint responded with HTTP ${response.status} redirect; redirects are not followed for security.`,
        responseSnippet: '',
        ...(warning ? { warning } : {})
      };
    }

    const rawResp = await response.text().catch(() => '');
    const snippet = redactResponseSnippet(rawResp);
    return {
      ok: response.ok,
      statusCode: response.status,
      latencyMs,
      deliveryId,
      timestamp,
      signed,
      event: safeEvent,
      error: response.ok ? '' : `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${snippet ? `: ${snippet}` : ''}`.slice(0, 240),
      responseSnippet: snippet,
      ...(warning ? { warning } : {})
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const rawMsg = err instanceof Error ? err.message : 'Network error during webhook delivery';
    return {
      ok: false,
      statusCode: 0,
      latencyMs,
      deliveryId,
      timestamp,
      signed,
      event: safeEvent,
      error: redactResponseSnippet(rawMsg) || 'Webhook request timed out or failed.',
      responseSnippet: '',
      ...(warning ? { warning } : {})
    };
  }
}
