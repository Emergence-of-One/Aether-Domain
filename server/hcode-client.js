import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_HCODE_BASE_URL = 'https://hcode.hostafrica.com';

const ALLOWED_HCODE_HOSTS = new Set([
  'hcode.hostafrica.com',
  'api.hostafrica.com',
  'mcp.hostafrica.com'
]);

const PLACEHOLDER_KEYS = new Set([
  '',
  'MY_HCODE_API_KEY',
  'PLACEHOLDER_API_KEY',
  'YOUR_HCODE_API_KEY',
  'YOUR_API_KEY',
  'TODO',
  'undefined',
  'null'
]);

const PREFERRED_ENV_KEYS = [
  'Hostafricaautomahcode',
  'HCODE_API_KEY',
  'HOSTAFRICA_HCODE_API_KEY',
  'HOSTAFRICA_API_KEY',
  'HCODE_STANDARD_AUTOMATION_API_KEY',
  'HOSTAFRICA_HCODE_STANDARD_AUTOMATION_API_KEY',
  'HOSTAFRICA_STANDARD_AUTOMATION_API_KEY',
  'HCODE_AUTOMATION_API_KEY',
  'HCODE_TOKEN',
  'HOSTAFRICA_TOKEN'
];

function isValidSecretString(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || PLACEHOLDER_KEYS.has(trimmed)) return false;
  return trimmed.length >= 8;
}

/**
 * Resolves the Hostafrica HCode API key strictly on the server.
 * Never returns or logs the secret to clients; exposes only `detectedVarName` for diagnostics.
 */
export function resolveHCodeSecretMeta() {
  for (const keyName of PREFERRED_ENV_KEYS) {
    const val = process.env[keyName];
    if (isValidSecretString(val)) {
      const trimmed = val.trim();
      return {
        apiKey: trimmed,
        detectedVarName: keyName,
        keyFormatValid: trimmed.startsWith('hc_')
      };
    }
  }

  // Fallback scan for user-defined secret names mentioning HCode / Hostafrica
  for (const [envName, envVal] of Object.entries(process.env)) {
    if (
      /(hcode|hostafrica)/i.test(envName) &&
      /(key|token|secret|auth|api|automation)/i.test(envName) &&
      isValidSecretString(envVal)
    ) {
      const trimmed = envVal.trim();
      return {
        apiKey: trimmed,
        detectedVarName: envName,
        keyFormatValid: trimmed.startsWith('hc_')
      };
    }
  }

  // Fallback scan for any secret starting with `hc_` in case a generic secret name was chosen
  for (const [envName, envVal] of Object.entries(process.env)) {
    if (
      typeof envVal === 'string' &&
      envVal.trim().startsWith('hc_') &&
      envVal.trim().length >= 16 &&
      !envName.toUpperCase().includes('GEMINI')
    ) {
      return {
        apiKey: envVal.trim(),
        detectedVarName: envName,
        keyFormatValid: true
      };
    }
  }

  // Check local .dev.env.json if running in local dev container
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
              keyFormatValid: trimmed.startsWith('hc_')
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
 * Validates and resolves the HCode base URL against an HTTPS HostAfrica allowlist (SSRF protection).
 */
export function resolveHCodeBaseUrl() {
  const raw = (process.env.HCODE_BASE_URL || DEFAULT_HCODE_BASE_URL).trim();
  try {
    const parsed = new URL(raw);
    const hostname = parsed.hostname.toLowerCase();
    const isAllowedDomain =
      ALLOWED_HCODE_HOSTS.has(hostname) ||
      hostname.endsWith('.hostafrica.com') ||
      hostname.endsWith('.hostafrica.co.za');

    if (parsed.protocol === 'https:' && isAllowedDomain) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    }
  } catch {
    // Fall back to canonical HCode origin
  }
  return DEFAULT_HCODE_BASE_URL;
}

export function assertSafeHCodeResourceId(value, label = 'projectId') {
  const cleaned = String(value || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(cleaned) || cleaned.includes('..')) {
    throw new Error(`Invalid ${label} format`);
  }
  return cleaned;
}

function sanitizeHCodeError(status, bodyText) {
  if (status === 401) {
    return 'HCode API rejected authentication (401). Verify your Standard Automation key is active and not expired.';
  }
  if (status === 403) {
    return 'HCode API denied access (403). Check that the key has the required project/automation scopes.';
  }
  if (status === 404) {
    return 'Requested HCode resource or endpoint was not found (404).';
  }
  const snippet = String(bodyText || '')
    .replace(/hc_[a-zA-Z0-9_-]+/g, '[redacted]')
    .slice(0, 220)
    .trim();
  return snippet || `HCode upstream returned HTTP ${status}`;
}

async function fetchHCodeUpstream(subpath, options = {}) {
  const { apiKey } = resolveHCodeSecretMeta();
  if (!apiKey) {
    const err = new Error('HCODE_API_KEY is not configured in server secrets.');
    err.statusCode = 401;
    throw err;
  }

  const baseUrl = resolveHCodeBaseUrl();
  const normalizedSubpath = subpath.startsWith('/') ? subpath : `/${subpath}`;
  const targetUrl = `${baseUrl}${normalizedSubpath}`;

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json, text/event-stream',
    ...(options.body ? { 'Content-Type': 'application/json' } : {})
  };

  const response = await fetch(targetUrl, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs || 12000)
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

function normalizeProjectsList(payload) {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.projects)
      ? payload.projects
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.items)
          ? payload.items
          : [];

  return rawList.map((item) => ({
    id: String(item?.id ?? item?.projectId ?? item?.slug ?? ''),
    name: String(item?.name ?? item?.slug ?? item?.id ?? 'Unnamed Project'),
    slug: item?.slug ? String(item.slug) : null,
    subdomain: item?.subdomain ? String(item.subdomain) : null,
    framework: item?.framework ?? item?.runtime ?? null,
    sizeName: item?.sizeName ?? item?.size ?? null,
    status: item?.status ?? item?.state ?? 'unknown',
    url: item?.url ?? item?.primaryUrl ?? item?.domain ?? null,
    repositoryUrl: item?.repositoryUrl ?? item?.repoUrl ?? item?.gitUrl ?? null,
    branch: item?.branch ?? item?.defaultBranch ?? 'main',
    region: item?.region ?? 'South Africa (HCode)',
    updatedAt: item?.updatedAt ?? item?.lastDeployedAt ?? item?.createdAt ?? null
  }));
}

function parseSseOrJsonRpc(rawText, jsonParsed) {
  if (jsonParsed && typeof jsonParsed === 'object') {
    return jsonParsed;
  }
  const lines = String(rawText || '').split('\n');
  for (const line of lines) {
    if (line.startsWith('data:')) {
      const candidate = line.slice(5).trim();
      if (!candidate || candidate === '[DONE]') continue;
      try {
        return JSON.parse(candidate);
      } catch {
        // continue scanning SSE lines
      }
    }
  }
  return null;
}

export async function callHCodeMcp(method, params = {}) {
  const res = await fetchHCodeUpstream('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: Date.now(),
      method,
      params
    }
  });

  const rpcPayload = parseSseOrJsonRpc(res.rawText, res.data);
  if (!res.ok) {
    const err = new Error(sanitizeHCodeError(res.status, res.rawText));
    err.statusCode = res.status;
    throw err;
  }
  if (rpcPayload?.error) {
    const err = new Error(rpcPayload.error.message || 'HCode MCP error');
    err.statusCode = 502;
    throw err;
  }
  return rpcPayload?.result ?? rpcPayload ?? {};
}

export async function listHCodeMcpTools() {
  const result = await callHCodeMcp('tools/list', {});
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  return tools.map((t) => ({
    name: String(t?.name || ''),
    description: String(t?.description || '')
  }));
}

export async function listHCodeProjects() {
  const candidatePaths = [
    '/api/customer/v1/projects',
    '/api/v1/projects'
  ];

  let lastResult = null;
  for (const endpoint of candidatePaths) {
    const res = await fetchHCodeUpstream(endpoint, { method: 'GET' });
    lastResult = res;
    if (res.ok) {
      return {
        endpoint,
        projects: normalizeProjectsList(res.data)
      };
    }
    if (res.status === 401 || res.status === 403) {
      const err = new Error(sanitizeHCodeError(res.status, res.rawText));
      err.statusCode = res.status;
      throw err;
    }
  }

  // Fallback: attempt MCP tools/call if REST path differs for this key tier
  try {
    const mcpTools = await listHCodeMcpTools();
    const listTool = mcpTools.find((t) => /list_projects|get_projects|projects/i.test(t.name));
    if (listTool) {
      const callRes = await callHCodeMcp('tools/call', {
        name: listTool.name,
        arguments: {}
      });
      const textContent = callRes?.content?.[0]?.text;
      if (textContent) {
        try {
          const parsed = JSON.parse(textContent);
          return {
            endpoint: `/mcp (${listTool.name})`,
            projects: normalizeProjectsList(parsed)
          };
        } catch {
          // ignore non-JSON MCP text
        }
      }
    }
  } catch {
    // ignore MCP fallback failure and surface REST error
  }

  const err = new Error(
    sanitizeHCodeError(lastResult?.status || 502, lastResult?.rawText || '')
  );
  err.statusCode = lastResult?.status || 502;
  throw err;
}

export async function getHCodeProjectDetails(rawProjectId) {
  const projectId = assertSafeHCodeResourceId(rawProjectId, 'projectId');
  const [projectRes, deploymentsRes, databasesRes] = await Promise.allSettled([
    fetchHCodeUpstream(`/api/customer/v1/projects/${encodeURIComponent(projectId)}`),
    fetchHCodeUpstream(`/api/customer/v1/projects/${encodeURIComponent(projectId)}/deployments`),
    fetchHCodeUpstream(`/api/customer/v1/projects/${encodeURIComponent(projectId)}/databases`)
  ]);

  const projectData =
    projectRes.status === 'fulfilled' && projectRes.value.ok
      ? projectRes.value.data
      : null;

  if (
    projectRes.status === 'fulfilled' &&
    !projectRes.value.ok &&
    (projectRes.value.status === 401 || projectRes.value.status === 403 || projectRes.value.status === 404)
  ) {
    const err = new Error(
      sanitizeHCodeError(projectRes.value.status, projectRes.value.rawText)
    );
    err.statusCode = projectRes.value.status;
    throw err;
  }

  const deploymentsPayload =
    deploymentsRes.status === 'fulfilled' && deploymentsRes.value.ok
      ? deploymentsRes.value.data
      : null;

  const databasesPayload =
    databasesRes.status === 'fulfilled' && databasesRes.value.ok
      ? databasesRes.value.data
      : null;

  const deployments = Array.isArray(deploymentsPayload)
    ? deploymentsPayload
    : Array.isArray(deploymentsPayload?.deployments)
      ? deploymentsPayload.deployments
      : Array.isArray(deploymentsPayload?.data)
        ? deploymentsPayload.data
        : [];

  const databases = Array.isArray(databasesPayload)
    ? databasesPayload
    : Array.isArray(databasesPayload?.databases)
      ? databasesPayload.databases
      : Array.isArray(databasesPayload?.data)
        ? databasesPayload.data
        : [];

  return {
    project: projectData?.project ?? projectData,
    deployments: deployments.slice(0, 15),
    databases: databases.slice(0, 10)
  };
}

export async function triggerHCodeDeployment(rawProjectId, options = {}) {
  const projectId = assertSafeHCodeResourceId(rawProjectId, 'projectId');

  const safeBody = {};
  if (typeof options.branch === 'string' && options.branch.trim()) {
    safeBody.branch = options.branch.trim().slice(0, 120);
  }
  if (typeof options.commitSha === 'string' && /^[a-fA-F0-9]{7,40}$/.test(options.commitSha.trim())) {
    safeBody.commitSha = options.commitSha.trim();
  }
  if (typeof options.note === 'string' && options.note.trim()) {
    safeBody.note = options.note.trim().slice(0, 240);
  }

  const candidatePaths = [
    `/api/customer/v1/projects/${encodeURIComponent(projectId)}/deployments`,
    `/api/customer/v1/projects/${encodeURIComponent(projectId)}/deploy`
  ];

  let lastRes = null;
  for (const endpoint of candidatePaths) {
    const res = await fetchHCodeUpstream(endpoint, {
      method: 'POST',
      body: Object.keys(safeBody).length > 0 ? safeBody : {}
    });
    lastRes = res;
    if (res.ok) {
      return {
        triggered: true,
        endpoint,
        deployment: res.data ?? { status: 'queued' }
      };
    }
    if (res.status === 401 || res.status === 403) {
      const err = new Error(sanitizeHCodeError(res.status, res.rawText));
      err.statusCode = res.status;
      throw err;
    }
  }

  const err = new Error(
    sanitizeHCodeError(lastRes?.status || 502, lastRes?.rawText || '')
  );
  err.statusCode = lastRes?.status || 502;
  throw err;
}

export async function getHCodeProjectLogs(rawProjectId, limit = 100) {
  const projectId = assertSafeHCodeResourceId(rawProjectId, 'projectId');
  const safeLimit = Math.max(10, Math.min(300, Number(limit) || 100));

  const res = await fetchHCodeUpstream(
    `/api/customer/v1/projects/${encodeURIComponent(projectId)}/logs?limit=${safeLimit}`
  );
  if (!res.ok) {
    const err = new Error(sanitizeHCodeError(res.status, res.rawText));
    err.statusCode = res.status;
    throw err;
  }
  return {
    projectId,
    logs: res.data ?? res.rawText
  };
}

export async function getHCodeConnectionStatus() {
  const secretMeta = resolveHCodeSecretMeta();
  const baseUrl = resolveHCodeBaseUrl();

  if (!secretMeta.apiKey) {
    return {
      configured: false,
      connected: false,
      detectedVarName: null,
      keyFormatValid: false,
      baseUrl,
      projectsCount: 0,
      projects: [],
      mcpToolsCount: 0,
      error:
        'No Hostafrica HCode API key detected in server environment yet. Set HCODE_API_KEY in Settings → Secrets and restart the server.'
    };
  }

  let projects = [];
  let projectsConnected = false;
  let projectsError = null;
  let endpointUsed = null;

  try {
    const result = await listHCodeProjects();
    projects = result.projects;
    endpointUsed = result.endpoint;
    projectsConnected = true;
  } catch (err) {
    projectsError = err instanceof Error ? err.message : 'Unable to reach HCode REST API';
  }

  let mcpTools = [];
  let mcpConnected = false;
  try {
    mcpTools = await listHCodeMcpTools();
    mcpConnected = mcpTools.length > 0;
  } catch {
    mcpConnected = false;
  }

  return {
    configured: true,
    connected: projectsConnected || mcpConnected,
    detectedVarName: secretMeta.detectedVarName,
    keyFormatValid: secretMeta.keyFormatValid,
    baseUrl,
    endpointUsed,
    projectsCount: projects.length,
    projects,
    mcpConnected,
    mcpToolsCount: mcpTools.length,
    mcpTools: mcpTools.slice(0, 20),
    error: projectsConnected || mcpConnected ? null : projectsError
  };
}
