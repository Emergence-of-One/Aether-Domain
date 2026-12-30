import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import {
  API_BASE_URL,
  FRESNEL_AGENT_CONFIG,
  FRESNEL_IDENTITY_LORE,
  SAMPLE_LIGHTHOUSE_LHR_JSON,
  parseRepoUrl,
  buildComprehensiveCommits,
  buildAgentTelemetrySteps,
  buildCategoriesImproved,
  generateGitFormatPatch,
  buildPullRequestCliBundle,
  analyzeLighthouseReportJson,
  resolveGeminiApiKey,
  loadAgentFiles,
  startCloudManagedAgentAudit
} from './agent-client.js';
import {
  getHCodeConnectionStatus,
  listHCodeProjects,
  getHCodeProjectDetails,
  triggerHCodeDeployment,
  getHCodeProjectLogs,
  listHCodeMcpTools
} from './hcode-client.js';
import {
  resolveOpenCodeSecretMeta,
  getOpenCodeConnectionStatus,
  listOpenCodeModels,
  runOpenCodeCompletion
} from './opencode-client.js';
import {
  assertSafePublicHttpUrl,
  probeLiveWebTarget
} from './gateway-probe.js';
import {
  resolveRagNamespace,
  listDriveFolders,
  listDriveDocs,
  ingestDocuments,
  listIndexedDocuments,
  deleteIndexedDocument,
  runRagChat
} from './rag-chatbot.js';
import {
  verifyFirebaseIdTokenFromRequest,
  requireVerifiedFirebaseUser
} from './firebase-auth.js';
import { dispatchWebhookRequest } from './webhook-dispatcher.js';
import { runPipCompanionChat, getPipChatModels } from './pip-chat.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.join(__dirname, '..');
const SRC_APP_DIR = path.join(ROOT_DIR, 'src', 'app');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function resolveAngularDistDir() {
  const devBrowserDir = path.join(ROOT_DIR, 'dist', 'fresnel', 'browser');
  if (fs.existsSync(path.join(devBrowserDir, 'index.html'))) {
    return devBrowserDir;
  }
  const sharedBrowserDir = path.join(ROOT_DIR, 'browser');
  if (fs.existsSync(path.join(sharedBrowserDir, 'index.html'))) {
    return sharedBrowserDir;
  }
  if (fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) {
    return PUBLIC_DIR;
  }
  return devBrowserDir;
}

const RECAPTCHA_PLACEHOLDER_VALUES = new Set([
  '',
  'TODO',
  'YOUR_RECAPTCHA_SITE_KEY',
  'YOUR_RECAPTCHA_ENTERPRISE_SITE_KEY',
  'YOUR_SITE_KEY',
  'undefined',
  'null'
]);

const PREFERRED_RECAPTCHA_ENV_KEYS = [
  'RECAPTCHA_ENTERPRISE_SITE_KEY',
  'RECAPTCHA_ENTERPRISE_KEY',
  'CAPTCHA_ENTERPRISE_SITE_KEY',
  'CAPTCHA_ENTERPRISE_KEY',
  'RECAPTCHA_SITE_KEY',
  'CAPTCHA_SITE_KEY',
  'FIREBASE_APP_CHECK_SITE_KEY',
  'FIREBASE_RECAPTCHA_ENTERPRISE_SITE_KEY',
  'FIREBASE_RECAPTCHA_SITE_KEY',
  'APP_CHECK_RECAPTCHA_ENTERPRISE_KEY',
  'APP_CHECK_SITE_KEY',
  'GOOGLE_RECAPTCHA_ENTERPRISE_SITE_KEY',
  'GOOGLE_RECAPTCHA_SITE_KEY',
  'VITE_RECAPTCHA_ENTERPRISE_SITE_KEY',
  'VITE_RECAPTCHA_SITE_KEY'
];

const NON_CAPTCHA_ENV_PREFIXES = [
  'GEMINI_',
  'HCODE_',
  'HOSTAFRICA',
  'SUPABASE_',
  'SQL_',
  'NODE_',
  'NGINX_',
  'NPM_',
  'CLOUD_RUN_',
  'PLAYWRIGHT_'
];

function isValidRecaptchaCandidate(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || RECAPTCHA_PLACEHOLDER_VALUES.has(trimmed)) return false;
  if (trimmed.length < 16 || /\s/.test(trimmed)) return false;
  if (trimmed.startsWith('hc_') || trimmed.startsWith('eyJ')) return false;
  return true;
}

function isStandardRecaptchaSiteKeyFormat(val) {
  return typeof val === 'string' && /^6L[a-zA-Z0-9_-]{20,}$/.test(val.trim());
}

export function resolveRecaptchaEnterpriseConfig() {
  for (const keyName of PREFERRED_RECAPTCHA_ENV_KEYS) {
    const val = process.env[keyName];
    if (isValidRecaptchaCandidate(val)) {
      const siteKey = val.trim();
      return {
        configured: true,
        provider: 'recaptcha-enterprise',
        siteKey,
        detectedVarName: keyName,
        keyFormatValid: isStandardRecaptchaSiteKeyFormat(siteKey)
      };
    }
  }

  // Fallback scan 1: any env var whose name mentions captcha / recaptcha / appcheck
  const namedCandidates = [];
  for (const [envName, envVal] of Object.entries(process.env)) {
    const upper = envName.toUpperCase();
    if (NON_CAPTCHA_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (/(recaptcha|captcha|app_?check)/i.test(envName) && isValidRecaptchaCandidate(envVal)) {
      const trimmed = envVal.trim();
      namedCandidates.push({
        envName,
        siteKey: trimmed,
        score:
          (isStandardRecaptchaSiteKeyFormat(trimmed) ? 10 : 0) +
          (/site/i.test(envName) ? 5 : 0) +
          (/enterprise/i.test(envName) ? 3 : 0) -
          (/secret|private/i.test(envName) ? 4 : 0)
      });
    }
  }
  if (namedCandidates.length > 0) {
    namedCandidates.sort((a, b) => b.score - a.score);
    const best = namedCandidates[0];
    return {
      configured: true,
      provider: 'recaptcha-enterprise',
      siteKey: best.siteKey,
      detectedVarName: best.envName,
      keyFormatValid: isStandardRecaptchaSiteKeyFormat(best.siteKey)
    };
  }

  // Fallback scan 2: any env var whose value matches a Google reCAPTCHA site key (6L...)
  for (const [envName, envVal] of Object.entries(process.env)) {
    const upper = envName.toUpperCase();
    if (NON_CAPTCHA_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (typeof envVal === 'string' && isStandardRecaptchaSiteKeyFormat(envVal)) {
      const siteKey = envVal.trim();
      return {
        configured: true,
        provider: 'recaptcha-enterprise',
        siteKey,
        detectedVarName: envName,
        keyFormatValid: true
      };
    }
  }

  // Fallback 3: firebase-applet-config.json recaptchaSiteKey
  try {
    const fbConfigPath = path.join(ROOT_DIR, 'firebase-applet-config.json');
    if (fs.existsSync(fbConfigPath)) {
      const fbConfig = JSON.parse(fs.readFileSync(fbConfigPath, 'utf-8'));
      const cfgKey = typeof fbConfig?.recaptchaSiteKey === 'string' ? fbConfig.recaptchaSiteKey.trim() : '';
      if (isValidRecaptchaCandidate(cfgKey)) {
        return {
          configured: true,
          provider: 'recaptcha-enterprise',
          siteKey: cfgKey,
          detectedVarName: 'firebase-applet-config.json:recaptchaSiteKey',
          keyFormatValid: isStandardRecaptchaSiteKeyFormat(cfgKey)
        };
      }
    }
  } catch {
    // ignore config read error
  }

  return {
    configured: false,
    provider: 'recaptcha-enterprise',
    siteKey: '',
    detectedVarName: null,
    keyFormatValid: false
  };
}

let angularBuildPromise = null;

function cleanupLegacyVanillaFiles() {
  // No-op: preserve workspace files across shared instances
}

function hasNewerSourceFile(dir, distMtime) {
  if (!fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (hasNewerSourceFile(fullPath, distMtime)) return true;
    } else if (entry.isFile() && /\.(ts|html|scss|css)$/i.test(entry.name)) {
      if (fs.statSync(fullPath).mtimeMs > distMtime + 1000) return true;
    }
  }
  return false;
}

function isAngularDistFresh() {
  try {
    // In a shared/deployed app.tar.gz container, /app/applet/browser/index.html is prebuilt
    const sharedIndex = path.join(ROOT_DIR, 'browser', 'index.html');
    if (fs.existsSync(sharedIndex) && !fs.existsSync(SRC_APP_DIR)) {
      return true;
    }
    const devDistIndex = path.join(ROOT_DIR, 'dist', 'fresnel', 'browser', 'index.html');
    const candidateIndex = fs.existsSync(devDistIndex)
      ? devDistIndex
      : fs.existsSync(sharedIndex)
        ? sharedIndex
        : '';
    if (!candidateIndex) return false;
    const distMtime = fs.statSync(candidateIndex).mtimeMs;
    return !hasNewerSourceFile(path.join(ROOT_DIR, 'src'), distMtime);
  } catch {
    return false;
  }
}

function ensureAngularBuild() {
  if (isAngularDistFresh()) {
    return Promise.resolve(true);
  }
  if (angularBuildPromise) {
    return angularBuildPromise;
  }
  const devDistIndex = path.join(ROOT_DIR, 'dist', 'fresnel', 'browser', 'index.html');
  const buildScript = path.join(ROOT_DIR, 'scripts', 'build.mjs');
  const ngBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'ng');
  if (!fs.existsSync(buildScript) && !fs.existsSync(ngBin)) {
    return Promise.resolve(fs.existsSync(devDistIndex));
  }

  angularBuildPromise = new Promise((resolve) => {
    const cmd = fs.existsSync(buildScript) ? process.execPath : ngBin;
    const cmdArgs = fs.existsSync(buildScript) ? [buildScript] : ['build'];
    const child = spawn(cmd, cmdArgs, {
      cwd: ROOT_DIR,
      stdio: 'ignore',
      detached: false
    });
    child.on('close', () => {
      angularBuildPromise = null;
      resolve(fs.existsSync(devDistIndex));
    });
    child.on('error', () => {
      angularBuildPromise = null;
      resolve(fs.existsSync(devDistIndex));
    });
  });

  return angularBuildPromise;
}

export function resolvePortAndHost() {
  const args = process.argv.slice(2);
  let cliPort = null;
  let host = process.env.HOST || '0.0.0.0';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const p = Number(args[i + 1]);
      if (!Number.isNaN(p) && p > 0) cliPort = p;
      i++;
    } else if (arg.startsWith('--port=')) {
      const p = Number(arg.split('=')[1]);
      if (!Number.isNaN(p) && p > 0) cliPort = p;
    } else if (arg === '--host' && args[i + 1]) {
      host = args[i + 1];
      i++;
    } else if (arg.startsWith('--host=')) {
      host = arg.split('=')[1] || host;
    }
  }

  if (cliPort) {
    return { port: cliPort, host };
  }

  // When running behind AI Studio's container Nginx (where NGINX_PORT=8080 and DEFAULT_APP_PORT=3000),
  // bind to DEFAULT_APP_PORT (3000) so Nginx can proxy requests and EADDRINUSE on 8080 is avoided.
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT);
  if (!Number.isNaN(defaultAppPort) && defaultAppPort > 0) {
    return { port: defaultAppPort, host };
  }

  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (!Number.isNaN(envPort) && envPort > 0 && envPort !== nginxPort) {
    return { port: envPort, host };
  }

  return { port: 3000, host };
}

const { port: PORT, host: HOST } = resolvePortAndHost();

/** In-memory store of Managed Agent audit sessions */
const auditSessions = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.patch': 'text/x-diff; charset=utf-8'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5e6) {
        reject(new Error('Request payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function computeSessionState(session) {
  const isCloudLive =
    session.mode === 'live' &&
    session.cloudManagedAgent &&
    (session.cloudManagedAgent.active || session.cloudManagedAgent.completed);

  let status = 'in_progress';
  let progressPercent = 12;
  let visibleSteps = session.steps;
  let visibleCommits = session.commits;

  if (session.fastForwarded || (isCloudLive && session.cloudManagedAgent.completed)) {
    status = 'completed';
    progressPercent = 100;
    visibleSteps = session.steps;
    visibleCommits = session.commits;
  } else if (isCloudLive && session.cloudManagedAgent.active) {
    status = 'in_progress';
    const elapsedSec = Math.max(1, (Date.now() - session.startedAt) / 1000);
    progressPercent = Math.min(94, Math.max(14, Math.round(session.steps.length * 14 + elapsedSec * 3)));
    visibleSteps = session.steps;
    visibleCommits = session.commits;
  } else {
    const now = Date.now();
    const elapsedMs = session.fastForwarded
      ? session.totalDurationMs
      : Math.max(0, now - session.startedAt);
    const ratio = Math.min(1, elapsedMs / session.totalDurationMs);
    const totalSteps = session.steps.length;
    const visibleStepCount =
      ratio >= 1
        ? totalSteps
        : Math.max(1, Math.min(totalSteps - 1, Math.floor(ratio * totalSteps) + 1));

    visibleSteps = session.steps.slice(0, visibleStepCount);
    const discoveredCommitIds = new Set(
      visibleSteps.filter((s) => s.commitId).map((s) => s.commitId)
    );

    visibleCommits =
      ratio >= 1
        ? session.commits
        : session.commits.filter((c) => discoveredCommitIds.has(c.id));

    status = ratio >= 1 ? 'completed' : 'in_progress';
    progressPercent = Math.round(ratio * 100);
  }

  const currentStep = visibleSteps[visibleSteps.length - 1] || session.steps[0];

  const trackedCategories =
    session.runPhase === 'lhr'
      ? ['performance', 'accessibility', 'best-practices', 'seo']
      : ['performance', 'accessibility', 'best-practices', 'seo', 'security'];

  const categoriesProgress = {};
  for (const cat of trackedCategories) {
    const totalForCat = session.commits.filter((c) => c.category === cat).length;
    const doneForCat = visibleCommits.filter((c) => c.category === cat).length;
    categoriesProgress[cat] = {
      totalCommits: totalForCat,
      completedCommits: doneForCat,
      percent: totalForCat === 0 ? 100 : Math.round((doneForCat / totalForCat) * 100)
    };
  }

  const categoriesImproved = buildCategoriesImproved(
    session.commits,
    session.runPhase || 'static'
  );

  return {
    id: session.id,
    interactionId: session.interactionId,
    environmentId: session.environmentId || null,
    mode: session.mode,
    runPhase: session.runPhase || 'static',
    categoriesImproved,
    lhrMeta: session.lhrMeta || null,
    status,
    progressPercent,
    repo: session.repo,
    branch: session.branch,
    categories: session.categories,
    agentConfig: {
      gcpProject: FRESNEL_AGENT_CONFIG.gcpProject,
      gcpProjectNumber: FRESNEL_AGENT_CONFIG.gcpProjectNumber,
      gcpLocation: FRESNEL_AGENT_CONFIG.gcpLocation,
      agentHarness:
        session.cloudManagedAgent?.agentHarness || FRESNEL_AGENT_CONFIG.agentHarness,
      model: FRESNEL_AGENT_CONFIG.model,
      fallbackModel: FRESNEL_AGENT_CONFIG.fallbackModel,
      executionPolicy: FRESNEL_AGENT_CONFIG.executionPolicy
    },
    cloudManagedAgent: session.cloudManagedAgent || null,
    currentStep,
    steps: visibleSteps,
    totalSteps: session.steps.length,
    commits: status === 'completed' ? session.commits : visibleCommits,
    totalCommits: session.commits.length,
    categoriesProgress,
    liveProbe: session.liveProbe
      ? {
          requestedUrl: session.liveProbe.requestedUrl,
          finalUrl: session.liveProbe.finalUrl,
          status: session.liveProbe.status,
          latencyMs: session.liveProbe.latencyMs,
          server: session.liveProbe.server,
          isServiceUnavailable: session.liveProbe.isServiceUnavailable,
          mcp: session.liveProbe.mcp
        }
      : null,
    pr: session.pr || null
  };
}

/**
 * Handles all Fresnel API routes and static file fallback.
 * Returns true if the request was handled, or false if caller (e.g. Vite middleware) should handle it.
 */
export async function handleFresnelApiRequest(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // 0a. Fast non-blocking health check for Cloud Run / AI Studio load balancers
  if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/healthz')) {
    sendJson(res, 200, {
      ok: true,
      service: 'fresnel',
      host: HOST,
      port: PORT,
      distReady: isAngularDistFresh(),
      uptimeSec: Math.round(process.uptime())
    });
    return true;
  }

  // 0. Block direct arbitrary /api/gemini/v1beta/* passthrough proxy (use /api/audit/* endpoints)
  if (pathname.startsWith('/api/gemini/v1beta/')) {
    sendJson(res, 403, {
      error: {
        code: 'proxy_disabled',
        message: 'Direct Gemini API proxy endpoint is disabled; use /api/audit/* endpoints.'
      }
    });
    return true;
  }

  // 0b. GET /api/agent/info (AI Studio Managed Agent metadata & sources)
  if (req.method === 'GET' && pathname === '/api/agent/info') {
    const agentFiles = loadAgentFiles();
    const sourcesCount = Array.isArray(agentFiles)
      ? agentFiles.length
      : agentFiles?.sources?.length || 0;
    sendJson(res, 200, {
      agent: FRESNEL_AGENT_CONFIG,
      hasApiKey: Boolean(resolveGeminiApiKey()),
      sourcesCount
    });
    return true;
  }

  // 0c. GET /api/agent/executions (Check all current & pending agent executions, active sessions, and errors)
  if (req.method === 'GET' && (pathname === '/api/agent/executions' || pathname === '/api/audit/sessions')) {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;

    const sessionsList = Array.from(auditSessions.values()).map((session) => {
      const state = computeSessionState(session);
      return {
        id: session.id,
        interactionId: session.interactionId,
        environmentId: session.environmentId || null,
        mode: session.mode,
        runPhase: session.runPhase,
        status: state.status,
        progressPercent: state.progressPercent,
        repo: session.repo?.fullName,
        startedAt: session.startedAt,
        durationMs: Date.now() - session.startedAt,
        cloudManagedAgent: session.cloudManagedAgent,
        currentStep: state.currentStep,
        commitsCount: state.commits.length,
        error: session.cloudManagedAgent?.error || null
      };
    });

    const pending = sessionsList.filter((s) => s.status === 'in_progress');
    const withErrors = sessionsList.filter((s) => Boolean(s.error));

    sendJson(res, 200, {
      total: sessionsList.length,
      pendingCount: pending.length,
      errorsCount: withErrors.length,
      pending,
      sessions: sessionsList
    });
    return true;
  }

  // 1. GET /api/config
  if (req.method === 'GET' && pathname === '/api/config') {
    const appCheck = resolveRecaptchaEnterpriseConfig();
    sendJson(res, 200, {
      brand: 'Fresnel',
      lore: FRESNEL_IDENTITY_LORE,
      agentConfig: FRESNEL_AGENT_CONFIG,
      hasCloudApiKey: Boolean(resolveGeminiApiKey()),
      hasOpenCodeApiKey: Boolean(resolveOpenCodeSecretMeta().apiKey),
      appCheck: {
        configured: appCheck.configured,
        provider: appCheck.provider,
        siteKey: appCheck.siteKey,
        keyFormatValid: appCheck.keyFormatValid
      },
      sampleLhrJson: SAMPLE_LIGHTHOUSE_LHR_JSON
    });
    return true;
  }

  // 1b. GET /api/app-check/status
  if (req.method === 'GET' && pathname === '/api/app-check/status') {
    const appCheck = resolveRecaptchaEnterpriseConfig();
    sendJson(res, 200, {
      configured: appCheck.configured,
      provider: appCheck.provider,
      keyFormatValid: appCheck.keyFormatValid
    });
    return true;
  }

  // 2. POST /api/audit/start (Run 1: Static Code Audit + Light Web Application Security Findings — No Lighthouse Scores)
  if (req.method === 'POST' && pathname === '/api/audit/start') {
    const body = await readJsonBody(req);
    const mode = body.mode === 'demo' ? 'demo' : 'live';
    if (mode === 'live') {
      const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
      if (!authUser) return true;
    }

    const repoMeta = parseRepoUrl(
      body.repoUrl || FRESNEL_AGENT_CONFIG.demoRepositoryUrl,
      mode
    );
    const branch = (body.branch || 'main').trim() || 'main';
    const categories =
      Array.isArray(body.categories) && body.categories.length > 0
        ? body.categories
        : ['performance', 'accessibility', 'best-practices', 'seo', 'security'];

    const sessionId = `fresnel-${crypto.randomBytes(5).toString('hex')}`;
    const interactionId = `interactions/${crypto.randomBytes(8).toString('hex')}`;

    const commits = mode === 'demo' ? buildComprehensiveCommits(repoMeta, categories) : [];
    const steps = mode === 'demo' ? buildAgentTelemetrySteps(repoMeta, commits) : [];

    const session = {
      id: sessionId,
      interactionId,
      environmentId: null,
      previousInteractionId: null,
      mode,
      runPhase: 'static',
      lhrMeta: null,
      repo: repoMeta,
      branch,
      categories,
      commits,
      steps,
      startedAt: Date.now(),
      totalDurationMs: Number(body.durationMs) || 6800,
      fastForwarded: false,
      pr: null
    };

    auditSessions.set(sessionId, session);

    // When mode === 'live', trigger the real Cloud Managed Agent in GCP (phantom-gdemo-1)
    if (mode === 'live') {
      void startCloudManagedAgentAudit(session);
    }

    sendJson(res, 201, computeSessionState(session));
    return true;
  }

  // 3. POST /api/audit/:id/lhr-start (Run 2: Lighthouse Report JSON Deep Analysis — excludes Web Application security findings)
  const lhrStartMatch = pathname.match(/^\/api\/audit\/([^/]+)\/lhr-start$/);
  if (req.method === 'POST' && lhrStartMatch) {
    const baseSession = auditSessions.get(lhrStartMatch[1]);
    const body = await readJsonBody(req);
    const mode = baseSession ? baseSession.mode : body.mode === 'live' ? 'live' : 'demo';
    if (mode === 'live') {
      const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
      if (!authUser) return true;
    }

    const repoMeta = baseSession
      ? baseSession.repo
      : parseRepoUrl(body.repoUrl || FRESNEL_AGENT_CONFIG.demoRepositoryUrl, mode);

    const lhrResult = analyzeLighthouseReportJson(repoMeta, body.lhrJson);
    const lhrSessionId = `fresnel-lhr-${crypto.randomBytes(5).toString('hex')}`;
    const interactionId = `interactions/${crypto.randomBytes(8).toString('hex')}`;

    const lhrSession = {
      id: lhrSessionId,
      interactionId,
      environmentId: baseSession?.environmentId || null,
      previousInteractionId: baseSession?.interactionId || null,
      mode,
      runPhase: 'lhr',
      lhrMeta: {
        lighthouseVersion: lhrResult.lhrVersion,
        requestedUrl: lhrResult.requestedUrl,
        fetchTime: lhrResult.fetchTime,
        categoryScores: lhrResult.categoryScores || {}
      },
      repo: repoMeta,
      branch: baseSession ? baseSession.branch : 'main',
      categories: ['performance', 'accessibility', 'best-practices', 'seo'],
      commits: mode === 'demo' ? lhrResult.commits : [],
      steps: mode === 'demo' ? lhrResult.steps : [],
      startedAt: Date.now(),
      totalDurationMs: Number(body.durationMs) || 6400,
      fastForwarded: false,
      pr: null
    };

    auditSessions.set(lhrSessionId, lhrSession);

    if (mode === 'live') {
      void startCloudManagedAgentAudit(lhrSession, {
        lhrSummary: {
          lighthouseVersion: lhrResult.lhrVersion,
          categoriesImproved: lhrResult.categoriesImproved
        }
      });
    }

    sendJson(res, 201, computeSessionState(lhrSession));
    return true;
  }

  // 4. GET /api/audit/:id/status
  const statusMatch = pathname.match(/^\/api\/audit\/([^/]+)\/status$/);
  if (req.method === 'GET' && statusMatch) {
    const session = auditSessions.get(statusMatch[1]);
    if (!session) {
      sendJson(res, 404, { error: 'Audit session not found' });
      return true;
    }
    sendJson(res, 200, computeSessionState(session));
    return true;
  }

  // 5. POST /api/audit/:id/fast-forward
  const ffMatch = pathname.match(/^\/api\/audit\/([^/]+)\/fast-forward$/);
  if (req.method === 'POST' && ffMatch) {
    const session = auditSessions.get(ffMatch[1]);
    if (!session) {
      sendJson(res, 404, { error: 'Audit session not found' });
      return true;
    }
    session.fastForwarded = true;
    if (session.abortController) {
      try {
        session.abortController.abort();
      } catch {
        // ignore abort errors
      }
    }
    if (session.cloudManagedAgent) {
      session.cloudManagedAgent.active = false;
      session.cloudManagedAgent.completed = true;
    }
    if (session.steps.length < 4 && session.runPhase !== 'lhr') {
      session.steps = buildAgentTelemetrySteps(session.repo, session.commits);
    }
    sendJson(res, 200, computeSessionState(session));
    return true;
  }

  // 6. GET /api/audit/:id/patch.diff (Direct Attachment Download)
  const patchGetMatch = pathname.match(/^\/api\/audit\/([^/]+)\/patch\.diff$/);
  if (req.method === 'GET' && patchGetMatch) {
    const session = auditSessions.get(patchGetMatch[1]);
    if (!session) {
      res.writeHead(404);
      res.end('Audit session not found');
      return true;
    }
    const commitsParam = url.searchParams.get('commits');
    const selectedCommitIds = commitsParam
      ? commitsParam.split(',').filter(Boolean)
      : session.commits.map((c) => c.id);
    const patchContent = generateGitFormatPatch(session, selectedCommitIds);
    const suffix = session.runPhase === 'lhr' ? 'lhr-fixes' : 'code-audit';
    const filename = `fresnel-${session.repo.repo}-${suffix}.patch`;

    res.writeHead(200, {
      'Content-Type': 'text/x-diff; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store'
    });
    res.end(patchContent);
    return true;
  }

  // 7. POST /api/audit/:id/patch
  const patchMatch = pathname.match(/^\/api\/audit\/([^/]+)\/patch$/);
  if (req.method === 'POST' && patchMatch) {
    const session = auditSessions.get(patchMatch[1]);
    if (!session) {
      sendJson(res, 404, { error: 'Audit session not found' });
      return true;
    }
    const body = await readJsonBody(req);
    const selectedCommitIds = body.selectedCommitIds || session.commits.map((c) => c.id);
    const patchContent = generateGitFormatPatch(session, selectedCommitIds);
    const suffix = session.runPhase === 'lhr' ? 'lhr-fixes' : 'code-audit';
    const filename = `fresnel-${session.repo.repo}-${suffix}.patch`;

    sendJson(res, 200, {
      filename,
      selectedCount: selectedCommitIds.length,
      patchContent,
      downloadUrl: `/api/audit/${session.id}/patch.diff?commits=${encodeURIComponent(selectedCommitIds.join(','))}`,
      instructions: {
        cloneCmd: `git clone ${session.repo.url}.git && cd ${session.repo.repo}`,
        branchCmd: `git checkout -b fresnel/${suffix} origin/${session.branch}`,
        applyAmCmd: `git am --3way < ~/Downloads/${filename}`,
        applyDiffCmd: `git apply --3way ~/Downloads/${filename}`,
        verifyCmd: `git log --oneline -n ${selectedCommitIds.length}`,
        pushCmd: `git push -u origin fresnel/${suffix}`
      }
    });
    return true;
  }

  // 8. POST /api/audit/:id/pr (Zero-Env-Var 1-Click Terminal Command: git am + gh pr create)
  const prMatch = pathname.match(/^\/api\/audit\/([^/]+)\/pr$/);
  if (req.method === 'POST' && prMatch) {
    const session = auditSessions.get(prMatch[1]);
    if (!session) {
      sendJson(res, 404, { error: 'Audit session not found' });
      return true;
    }
    const body = await readJsonBody(req);
    const prData = buildPullRequestCliBundle(session, body.selectedCommitIds, {
      headBranch: body.headBranch,
      prTitle: body.prTitle
    });

    session.pr = prData;
    sendJson(res, 201, prData);
    return true;
  }

  // 9. Hostafrica HCode Standard Automation Proxy Routes (/api/hcode/*)
  if (req.method === 'GET' && pathname === '/api/hcode/status') {
    const authUser = await verifyFirebaseIdTokenFromRequest(req);
    const status = await getHCodeConnectionStatus();
    if (!authUser) {
      sendJson(res, 200, {
        configured: status.configured,
        connected: status.connected,
        detectedVarName: null,
        keyFormatValid: status.keyFormatValid,
        baseUrl: status.baseUrl,
        projectsCount: status.projectsCount,
        projects: [],
        mcpConnected: status.mcpConnected,
        mcpToolsCount: status.mcpToolsCount,
        mcpTools: [],
        error: status.configured
          ? 'Sign in with Google to inspect HCode projects and trigger deployments.'
          : status.error
      });
      return true;
    }
    sendJson(res, 200, status);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/hcode/projects') {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const result = await listHCodeProjects();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 502, {
        error: err instanceof Error ? err.message : 'Failed to list HCode projects'
      });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/hcode/mcp/tools') {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const tools = await listHCodeMcpTools();
      sendJson(res, 200, { tools });
    } catch (err) {
      sendJson(res, err?.statusCode || 502, {
        error: err instanceof Error ? err.message : 'Failed to list HCode MCP tools'
      });
    }
    return true;
  }

  const hcodeDeployMatch = pathname.match(/^\/api\/hcode\/projects\/([^/]+)\/deploy$/);
  if (req.method === 'POST' && hcodeDeployMatch) {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const body = await readJsonBody(req);
      const result = await triggerHCodeDeployment(decodeURIComponent(hcodeDeployMatch[1]), body);
      sendJson(res, 201, result);
    } catch (err) {
      const statusCode = err?.message?.startsWith('Invalid ') ? 400 : err?.statusCode || 502;
      sendJson(res, statusCode, {
        error: err instanceof Error ? err.message : 'Failed to trigger HCode deployment'
      });
    }
    return true;
  }

  const hcodeLogsMatch = pathname.match(/^\/api\/hcode\/projects\/([^/]+)\/logs$/);
  if (req.method === 'GET' && hcodeLogsMatch) {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const limit = url.searchParams.get('limit');
      const result = await getHCodeProjectLogs(decodeURIComponent(hcodeLogsMatch[1]), limit);
      sendJson(res, 200, result);
    } catch (err) {
      const statusCode = err?.message?.startsWith('Invalid ') ? 400 : err?.statusCode || 502;
      sendJson(res, statusCode, {
        error: err instanceof Error ? err.message : 'Failed to fetch HCode project logs'
      });
    }
    return true;
  }

  const hcodeProjectMatch = pathname.match(/^\/api\/hcode\/projects\/([^/]+)$/);
  if (req.method === 'GET' && hcodeProjectMatch) {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const result = await getHCodeProjectDetails(decodeURIComponent(hcodeProjectMatch[1]));
      sendJson(res, 200, result);
    } catch (err) {
      const statusCode = err?.message?.startsWith('Invalid ') ? 400 : err?.statusCode || 502;
      sendJson(res, statusCode, {
        error: err instanceof Error ? err.message : 'Failed to fetch HCode project details'
      });
    }
    return true;
  }

  // 9b. OpenCode Zen Gateway Proxy Routes (/api/opencode/*)
  if (req.method === 'GET' && pathname === '/api/opencode/status') {
    const authUser = await verifyFirebaseIdTokenFromRequest(req);
    const status = await getOpenCodeConnectionStatus();
    if (!authUser) {
      sendJson(res, 200, {
        configured: status.configured,
        connected: status.connected,
        detectedVarName: null,
        keyFormatValid: status.keyFormatValid,
        baseUrl: status.baseUrl,
        modelsCount: status.modelsCount,
        models: [],
        error: !status.configured
          ? status.error
          : status.connected
            ? 'Sign in with Google to run OpenCode Zen prompts.'
            : 'Key detected, but OpenCode Zen connection failed. Sign in with Google to inspect full upstream diagnostics.'
      });
      return true;
    }
    sendJson(res, 200, status);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/opencode/models') {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const models = await listOpenCodeModels();
      sendJson(res, 200, { models });
    } catch (err) {
      sendJson(res, err?.statusCode || 502, {
        error: err instanceof Error ? err.message : 'Failed to list OpenCode models'
      });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/opencode/chat') {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const body = await readJsonBody(req);
      const result = await runOpenCodeCompletion(body);
      sendJson(res, 200, result);
    } catch (err) {
      const statusCode = err?.message?.startsWith('Invalid ') ? 400 : err?.statusCode || 502;
      sendJson(res, statusCode, {
        error: err instanceof Error ? err.message : 'Failed to run OpenCode completion'
      });
    }
    return true;
  }

  // 10. Live Web & MCP Gateway Probe (/api/gateway/probe)
  if ((req.method === 'POST' || req.method === 'GET') && pathname === '/api/gateway/probe') {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      let targetUrl = url.searchParams.get('url') || '';
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        targetUrl = body?.url || targetUrl;
      }
      const safeUrl = assertSafePublicHttpUrl(targetUrl);
      const result = await probeLiveWebTarget(safeUrl);
      sendJson(res, 200, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to probe live gateway';
      const isBadInput = /required|invalid|only http|private|loopback|credentials|redirect/i.test(msg);
      sendJson(res, isBadInput ? 400 : 502, { error: msg });
    }
    return true;
  }

  // 10b. CI/CD Webhook Delivery Routes (/api/webhooks/test and /api/webhooks/dispatch)
  if (req.method === 'POST' && (pathname === '/api/webhooks/test' || pathname === '/api/webhooks/dispatch')) {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const body = await readJsonBody(req);
      const isTest = pathname === '/api/webhooks/test' || Boolean(body?.isTest);
      const result = await dispatchWebhookRequest({
        uid: authUser.uid,
        url: body?.url,
        provider: body?.provider,
        event: body?.event,
        isTest,
        signingEnabled: Boolean(body?.signingEnabled),
        sessionSecret: typeof body?.signingSecret === 'string' ? body.signingSecret : '',
        audit: body?.audit
      });
      sendJson(res, 200, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to deliver webhook';
      const statusCode = err?.statusCode || (/required|invalid|https|private|loopback|credentials|size/i.test(msg) ? 400 : 502);
      sendJson(res, statusCode, { error: msg });
    }
    return true;
  }

  // 11. Drive RAG Chatbot Routes (/api/drive/* and /api/chat*)
  if (req.method === 'GET' && pathname === '/api/drive/folders') {
    try {
      const ctx = await resolveRagNamespace(req, { requireDriveToken: true });
      const search = url.searchParams.get('q') || '';
      const folders = await listDriveFolders(ctx.accessToken, search);
      sendJson(res, 200, { folders });
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to list Google Drive folders'
      });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/drive/docs') {
    try {
      const ctx = await resolveRagNamespace(req, { requireDriveToken: true });
      const folderId = url.searchParams.get('folderId') || '';
      const query = url.searchParams.get('q') || '';
      const docs = await listDriveDocs(ctx.accessToken, { folderId, query });
      sendJson(res, 200, { docs });
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to list Google Docs'
      });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/chat/documents') {
    try {
      const result = await listIndexedDocuments(req);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to load indexed documents'
      });
    }
    return true;
  }

  const chatDocDeleteMatch = pathname.match(/^\/api\/chat\/documents\/([^/]+)$/);
  if (req.method === 'DELETE' && chatDocDeleteMatch) {
    try {
      const result = await deleteIndexedDocument(req, chatDocDeleteMatch[1]);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to remove indexed document'
      });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/chat/ingest') {
    try {
      const body = await readJsonBody(req);
      const result = await ingestDocuments(req, body);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to index documents'
      });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
    try {
      const body = await readJsonBody(req);
      const result = await runRagChat(req, body);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to generate chat response'
      });
    }
    return true;
  }

  // 12. PiP Studio AI Companion Routes (/api/pip/*)
  if (req.method === 'GET' && pathname === '/api/pip/models') {
    sendJson(res, 200, {
      models: getPipChatModels(),
      hasCloudApiKey: Boolean(resolveGeminiApiKey())
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/pip/chat') {
    const authUser = await requireVerifiedFirebaseUser(req, res, sendJson);
    if (!authUser) return true;
    try {
      const body = await readJsonBody(req);
      const result = await runPipCompanionChat(req, body, authUser);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        error: err instanceof Error ? err.message : 'Failed to generate companion reply'
      });
    }
    return true;
  }

  return false;
}

export async function handleFresnelRequest(req, res) {
  try {
    const handled = await handleFresnelApiRequest(req, res);
    if (handled) return;

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    await ensureAngularBuild();

    const staticRoot = path.resolve(resolveAngularDistDir());
    const safePath = pathname === '/' ? '/index.html' : pathname;
    const isHiddenSegment = safePath.split('/').some((seg) => seg.startsWith('.'));
    if (isHiddenSegment) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const filePath = path.resolve(staticRoot, `.${safePath}`);

    if (filePath !== staticRoot && !filePath.startsWith(staticRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': contentType });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // Fallback to public/logo.svg if requested directly before asset copy
    if (safePath === '/logo.svg') {
      const publicLogo = path.join(PUBLIC_DIR, 'logo.svg');
      if (fs.existsSync(publicLogo) && fs.statSync(publicLogo).isFile()) {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        fs.createReadStream(publicLogo).pipe(res);
        return;
      }
    }

    // Do NOT return index.html (text/html) for missing static assets (.css, .js, .mjs, .svg, etc.)
    const requestedExt = path.extname(safePath).toLowerCase();
    if (requestedExt && requestedExt !== '.html') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    // Fallback to Angular index.html for extensionless SPA routes
    const indexFallback = path.join(staticRoot, 'index.html');
    if (fs.existsSync(indexFallback)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(indexFallback).pipe(res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
}

let fresnelServerStarted = false;

export function startFresnelServer(port = PORT, host = HOST) {
  if (fresnelServerStarted) {
    return null;
  }
  fresnelServerStarted = true;
  cleanupLegacyVanillaFiles();
  void ensureAngularBuild();
  const server = http.createServer(handleFresnelRequest);
  server.listen(port, host, () => {
    console.log(`[Fresnel] Managed Agent Server (phantom-gdemo-1) listening at http://${host}:${port}`);
  });

  // Also bind to process.env.PORT (e.g. 8080) if running in a direct Cloud Run container without Nginx
  const envPort = Number(process.env.PORT);
  if (!Number.isNaN(envPort) && envPort > 0 && envPort !== port) {
    const directServer = http.createServer(handleFresnelRequest);
    directServer.on('error', () => {
      // Ignore EADDRINUSE when Nginx already owns port 8080 and proxies to 3000
    });
    directServer.listen(envPort, host);
  }

  return server;
}

// Start automatically only when executed directly as server/index.js
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === __filename &&
  path.basename(__filename) === 'index.js'
) {
  startFresnelServer(PORT, HOST);
}
