import net from 'node:net';
import dns from 'node:dns/promises';

const PRIVATE_HOSTNAME_PATTERNS = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /\.localhost$/i
];

function isPrivateOrLoopbackIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrLoopbackIp(lower.slice(7));
    }
    return false;
  }
  return false;
}

/**
 * Validates that a user-supplied URL is a safe public HTTP/HTTPS target (SSRF protection).
 */
export function assertSafePublicHttpUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim();
  if (!cleaned) {
    throw new Error('URL is required.');
  }

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not supported.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || PRIVATE_HOSTNAME_PATTERNS.some((re) => re.test(hostname))) {
    throw new Error('Private or local hostnames cannot be probed.');
  }

  if (net.isIP(hostname) && isPrivateOrLoopbackIp(hostname)) {
    throw new Error('Private or loopback IP addresses cannot be probed.');
  }

  return parsed.toString();
}

export async function assertResolvedHostIsPublic(rawUrl) {
  const safeUrl = assertSafePublicHttpUrl(rawUrl);
  const { hostname } = new URL(safeUrl);
  if (net.isIP(hostname)) {
    if (isPrivateOrLoopbackIp(hostname)) {
      throw new Error('Private or loopback IP addresses cannot be probed.');
    }
    return safeUrl;
  }
  try {
    const records = await dns.lookup(hostname, { all: true });
    for (const rec of records) {
      if (isPrivateOrLoopbackIp(rec.address)) {
        throw new Error('Resolved private or loopback IP addresses cannot be probed.');
      }
    }
  } catch (err) {
    if (err instanceof Error && /private or loopback/i.test(err.message)) {
      throw err;
    }
    // Let fetch report NXDOMAIN/network errors gracefully if DNS lookup fails transiently
  }
  return safeUrl;
}

async function fetchPublicWithSafeRedirects(initialUrl, init = {}, maxRedirects = 3) {
  let currentUrl = await assertResolvedHostIsPublic(initialUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetch(currentUrl, {
      ...init,
      redirect: 'manual'
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        return { response, finalUrl: currentUrl };
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = await assertResolvedHostIsPublic(nextUrl);
      continue;
    }
    return { response, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects while probing target URL.');
}

function extractHtmlHeadMetadata(html) {
  const safeHtml = String(html || '');
  const titleMatch = safeHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch =
    safeHtml.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["'][^>]*>/i) ||
    safeHtml.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["'][^>]*>/i);
  const viewportMatch =
    safeHtml.match(/<meta[^>]+name=["']viewport["'][^>]+content=["']([^"']*)["'][^>]*>/i) ||
    safeHtml.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']viewport["'][^>]*>/i);
  const canonicalMatch =
    safeHtml.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*)["'][^>]*>/i) ||
    safeHtml.match(/<link[^>]+href=["']([^"']*)["'][^>]+rel=["']canonical["'][^>]*>/i);
  const ogTitleMatch =
    safeHtml.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["'][^>]*>/i) ||
    safeHtml.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["'][^>]*>/i);
  const langMatch = safeHtml.match(/<html[^>]+lang=["']([^"']+)["'][^>]*>/i);

  const jsonLdMatches = safeHtml.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>/gi) || [];
  const stylesheetMatches = safeHtml.match(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi) || [];
  const scriptMatches = safeHtml.match(/<script\b[^>]*src=/gi) || [];
  const imgTags = safeHtml.match(/<img\b[^>]*>/gi) || [];
  const imgsMissingAlt = imgTags.filter((tag) => !/\balt\s*=/i.test(tag)).length;
  const imgsMissingSize = imgTags.filter(
    (tag) => !(/\bwidth\s*=/i.test(tag) && /\bheight\s*=/i.test(tag))
  ).length;

  return {
    title: titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : null,
    description: descMatch ? descMatch[1].trim() : null,
    viewport: viewportMatch ? viewportMatch[1].trim() : null,
    canonical: canonicalMatch ? canonicalMatch[1].trim() : null,
    ogTitle: ogTitleMatch ? ogTitleMatch[1].trim() : null,
    htmlLang: langMatch ? langMatch[1].trim() : null,
    jsonLdCount: jsonLdMatches.length,
    stylesheetCount: stylesheetMatches.length,
    externalScriptCount: scriptMatches.length,
    imageCount: imgTags.length,
    imgsMissingAlt,
    imgsMissingSize
  };
}

function parseSseOrJson(rawText) {
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    const lines = String(rawText).split('\n');
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const candidate = line.slice(5).trim();
        if (!candidate || candidate === '[DONE]') continue;
        try {
          return JSON.parse(candidate);
        } catch {
          // continue scanning
        }
      }
    }
    return null;
  }
}

async function probeMcpEndpoint(origin) {
  const mcpUrl = `${origin}/mcp`;
  try {
    const safeMcpUrl = await assertResolvedHostIsPublic(mcpUrl);
    const res = await fetch(safeMcpUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {}
      }),
      signal: AbortSignal.timeout(4500)
    });

    const rawText = await res.text();
    const parsed = parseSseOrJson(rawText);
    const tools = Array.isArray(parsed?.result?.tools)
      ? parsed.result.tools.map((t) => ({
          name: String(t?.name || ''),
          description: String(t?.description || '').slice(0, 180)
        }))
      : [];

    return {
      endpoint: mcpUrl,
      reachable: res.ok && tools.length > 0,
      status: res.status,
      toolsCount: tools.length,
      tools: tools.slice(0, 20)
    };
  } catch (err) {
    return {
      endpoint: mcpUrl,
      reachable: false,
      status: null,
      toolsCount: 0,
      tools: [],
      note: err instanceof Error ? err.message : 'MCP endpoint unreachable'
    };
  }
}

async function probeAuxiliaryText(url) {
  try {
    const { response: res } = await fetchPublicWithSafeRedirects(url, {
      method: 'GET',
      signal: AbortSignal.timeout(3500)
    });
    if (!res.ok) return { ok: false, status: res.status, preview: null };
    const text = await res.text();
    return { ok: true, status: res.status, preview: text.slice(0, 2000) };
  } catch {
    return { ok: false, status: null, preview: null };
  }
}

/**
 * Probes a live web application URL for HTTP status, security headers,
 * HTML <head> metadata, robots/manifest, and Streamable HTTP MCP tools.
 */
export async function probeLiveWebTarget(rawUrl) {
  const targetUrl = await assertResolvedHostIsPublic(rawUrl);
  const parsed = new URL(targetUrl);
  const startedAt = Date.now();

  let status = null;
  let statusText = '';
  let finalUrl = targetUrl;
  let headersObj = {};
  let html = '';
  let fetchError = null;
  let attempts = 0;
  let coldStartRetried = false;

  const probeHeaders = {
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'User-Agent': 'Fresnel-Audit-Probe/1.0'
  };

  try {
    attempts = 1;
    let { response, finalUrl: resolvedFinalUrl } = await fetchPublicWithSafeRedirects(targetUrl, {
      method: 'GET',
      headers: probeHeaders,
      signal: AbortSignal.timeout(8000)
    });

    if (response.status === 502 || response.status === 503 || response.status === 504) {
      coldStartRetried = true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      attempts = 2;
      const retryAttempt = await fetchPublicWithSafeRedirects(targetUrl, {
        method: 'GET',
        headers: probeHeaders,
        signal: AbortSignal.timeout(8000)
      });
      response = retryAttempt.response;
      resolvedFinalUrl = retryAttempt.finalUrl;
    }

    status = response.status;
    statusText = response.statusText || '';
    finalUrl = resolvedFinalUrl || targetUrl;
    headersObj = Object.fromEntries(response.headers.entries());

    const rawBody = await response.text();
    html = rawBody.slice(0, 262144);
  } catch (err) {
    fetchError = err instanceof Error ? err.message : 'Network request failed';
  }

  const latencyMs = Date.now() - startedAt;

  const securityHeaders = [
    {
      name: 'Content-Security-Policy',
      header: 'content-security-policy',
      present: Boolean(headersObj['content-security-policy']),
      value: headersObj['content-security-policy'] || null
    },
    {
      name: 'Strict-Transport-Security',
      header: 'strict-transport-security',
      present: Boolean(headersObj['strict-transport-security']),
      value: headersObj['strict-transport-security'] || null
    },
    {
      name: 'X-Content-Type-Options',
      header: 'x-content-type-options',
      present: Boolean(headersObj['x-content-type-options']),
      value: headersObj['x-content-type-options'] || null
    },
    {
      name: 'X-Frame-Options',
      header: 'x-frame-options',
      present: Boolean(headersObj['x-frame-options']),
      value: headersObj['x-frame-options'] || null
    },
    {
      name: 'Referrer-Policy',
      header: 'referrer-policy',
      present: Boolean(headersObj['referrer-policy']),
      value: headersObj['referrer-policy'] || null
    },
    {
      name: 'Cache-Control',
      header: 'cache-control',
      present: Boolean(headersObj['cache-control']),
      value: headersObj['cache-control'] || null
    }
  ];

  const [mcpResult, robotsResult, manifestResult] = await Promise.all([
    probeMcpEndpoint(parsed.origin),
    probeAuxiliaryText(`${parsed.origin}/robots.txt`),
    probeAuxiliaryText(`${parsed.origin}/manifest.json`)
  ]);

  const headMeta = extractHtmlHeadMetadata(html);
  const isOk = typeof status === 'number' && status >= 200 && status < 400;
  const isServiceUnavailable = status === 503 || status === 502 || status === 504;
  const retryAfter = headersObj['retry-after'] || null;
  const remediationHints = isServiceUnavailable
    ? [
        'Wait 30-60 seconds for the Cloud Run or AI Studio container cold start to finish booting, then re-probe.',
        'Verify the server binds to 0.0.0.0 and process.env.PORT (rather than localhost or 127.0.0.1) in deployment logs.',
        'Set --min-instances=1 on the Cloud Run service if this Federation node must stay warm without cold-start 503s.'
      ]
    : [];

  return {
    requestedUrl: targetUrl,
    finalUrl,
    hostname: parsed.hostname,
    probedAt: new Date().toISOString(),
    latencyMs,
    attempts,
    coldStartRetried,
    retryAfter,
    remediationHints,
    reachable: typeof status === 'number',
    ok: isOk,
    isServiceUnavailable,
    status,
    statusText,
    server: headersObj['server'] || null,
    contentType: headersObj['content-type'] || null,
    fetchError,
    securityHeaders,
    headers: headersObj,
    headMeta,
    robots: { ok: robotsResult.ok, status: robotsResult.status, preview: robotsResult.preview },
    manifest: { ok: manifestResult.ok, status: manifestResult.status, preview: manifestResult.preview },
    mcp: mcpResult,
    htmlLength: html.length,
    htmlPreview: html.slice(0, 60000)
  };
}

/**
 * Packages the live web probe into inline workspace files so the Cloud Managed Agent
 * can audit a live URL (HTML, HTTP headers, robots, manifest, MCP gateway) statically.
 */
export function buildLiveUrlInlineSources(repoMeta, probe) {
  const base = repoMeta?.repo || 'live-web-app';
  const htmlContent =
    probe?.htmlPreview && probe.htmlPreview.trim()
      ? probe.htmlPreview
      : `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${repoMeta?.fullName || 'Live Endpoint'} — Status ${probe?.status ?? 'Unreachable'}</title>
  </head>
  <body>
    <main>
      <h1>Endpoint Probe: ${probe?.requestedUrl || repoMeta?.url}</h1>
      <p>HTTP Status: ${probe?.status ?? 'Network error'} ${probe?.statusText || ''}</p>
    </main>
  </body>
</html>`;

  const headersJson = JSON.stringify(
    {
      requestedUrl: probe?.requestedUrl,
      finalUrl: probe?.finalUrl,
      status: probe?.status,
      statusText: probe?.statusText,
      latencyMs: probe?.latencyMs,
      server: probe?.server,
      isServiceUnavailable: probe?.isServiceUnavailable,
      fetchError: probe?.fetchError,
      securityHeaders: probe?.securityHeaders || [],
      headMeta: probe?.headMeta || {}
    },
    null,
    2
  );

  const gatewayJson = JSON.stringify(
    {
      hostname: probe?.hostname,
      robots: probe?.robots || { ok: false },
      manifest: probe?.manifest || { ok: false },
      mcp: probe?.mcp || { reachable: false, toolsCount: 0, tools: [] }
    },
    null,
    2
  );

  return [
    {
      type: 'inline',
      target: `${base}/live-page.html`,
      content: htmlContent
    },
    {
      type: 'inline',
      target: `${base}/http-headers.json`,
      content: headersJson
    },
    {
      type: 'inline',
      target: `${base}/gateway-probe.json`,
      content: gatewayJson
    }
  ];
}
