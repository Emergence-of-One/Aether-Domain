import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.join(__dirname, '..');

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedProjectId = null;
let cachedCerts = null;
let cachedCertsExpiresAt = 0;

function getFirebaseProjectId() {
  if (cachedProjectId) return cachedProjectId;
  try {
    const cfgPath = path.join(ROOT_DIR, 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      if (typeof parsed?.projectId === 'string' && parsed.projectId.trim()) {
        cachedProjectId = parsed.projectId.trim();
        return cachedProjectId;
      }
    }
  } catch {
    // ignore read error
  }
  return '';
}

function decodeBase64UrlJson(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

function decodeBase64UrlBuffer(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

async function fetchFirebasePublicCerts() {
  const now = Date.now();
  if (cachedCerts && now < cachedCertsExpiresAt) {
    return cachedCerts;
  }

  const res = await fetch(FIREBASE_CERTS_URL, {
    method: 'GET',
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) {
    throw new Error(`Unable to fetch Firebase verification certificates (HTTP ${res.status})`);
  }

  const certs = await res.json();
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.max(60, Number(maxAgeMatch[1])) : 3600;

  cachedCerts = certs;
  cachedCertsExpiresAt = now + maxAgeSec * 1000;
  return certs;
}

/**
 * Verifies a Firebase Auth ID token (RS256) against Google's public securetoken x509 certificates.
 * Returns { uid, email, emailVerified } on success, or null if absent/invalid.
 */
export async function verifyFirebaseIdTokenFromRequest(req) {
  const authHeader = String(req?.headers?.authorization || '').trim();
  const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i);
  if (!match) {
    return null;
  }

  const token = match[1];
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const projectId = getFirebaseProjectId();
  if (!projectId) return null;

  let header;
  let payload;
  try {
    header = decodeBase64UrlJson(parts[0]);
    payload = decodeBase64UrlJson(parts[1]);
  } catch {
    return null;
  }

  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload?.aud !== projectId ||
    payload?.iss !== `https://securetoken.google.com/${projectId}` ||
    typeof payload?.sub !== 'string' ||
    !payload.sub ||
    payload.sub.length > 128 ||
    typeof payload?.exp !== 'number' ||
    payload.exp <= nowSec ||
    typeof payload?.iat !== 'number' ||
    payload.iat > nowSec + 300 ||
    typeof payload?.auth_time !== 'number' ||
    payload.auth_time > nowSec + 300
  ) {
    return null;
  }

  if (payload.email_verified !== true) {
    return null;
  }

  let certs;
  try {
    certs = await fetchFirebasePublicCerts();
  } catch {
    return null;
  }

  const pem = certs?.[header.kid];
  if (typeof pem !== 'string' || !pem.includes('BEGIN CERTIFICATE')) {
    return null;
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();

  const signature = decodeBase64UrlBuffer(parts[2]);
  if (!verifier.verify(pem, signature)) {
    return null;
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: true
  };
}

/**
 * Requires a verified Firebase ID token on protected backend endpoints.
 * Writes 401 JSON and returns null when authentication is missing or invalid.
 */
export async function requireVerifiedFirebaseUser(req, res, sendJson) {
  const user = await verifyFirebaseIdTokenFromRequest(req);
  if (!user) {
    sendJson(res, 401, {
      error: 'Authentication required. Please sign in with a verified Google account to use this feature.'
    });
    return null;
  }
  return user;
}
