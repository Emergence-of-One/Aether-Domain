# Security Summary

**Reviewed Files**: 14  
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Build Artifact Secret Persistence | `scripts/build.mjs` | 59–128 | The production build script copied `GEMINI_API_KEY` into `dist/fresnel/server/runtime-env.json` and `dist/fresnel/.dev.env.json` on disk. | High | Fixed | Removed secret extraction/writing from the build script, cleaned up stale `.dev.env.json` files in `dist/`, and restricted `runtime-env.json` to non-secret project/model metadata. |
| Unrestricted Backend API Passthrough | `server/index.js` | 350–359 | `/api/gemini/v1beta/*` forwarded arbitrary subpaths and payloads upstream with the server's `GEMINI_API_KEY` attached, despite the frontend never calling it. | High | Fixed | Disabled the unauthenticated passthrough proxy so requests to `/api/gemini/v1beta/*` return `403`, keeping all model calls scoped to `/api/audit/*`. |
| Upstream Error Key Redaction | `server/agent-client.js` | 1668–1720, 1951, 3121 | Upstream HTTP error snippets were saved verbatim into session error status without stripping key/bearer patterns, and file fallbacks were checked before `process.env`. | Medium | Fixed | Added `redactSensitiveText()` to mask key/token patterns before storing or returning errors, and updated `resolveGeminiApiKeyCandidates()` to check `process.env` first. |
| Live Probe DNS & Redirect Safeguards | `server/gateway-probe.js` | 54–116, 184–188 | Live URL probing validated initial URL literals but used automatic redirects and did not check resolved DNS IPs or embedded URL credentials. | Medium | Fixed | Added `assertResolvedHostIsPublic()` DNS verification, blocked URLs with embedded credentials, and replaced automatic redirects with `fetchPublicWithSafeRedirects()` (`redirect: 'manual'`). |
| Static Path & Legacy File Hygiene | `server/index.js`, `public/index_local.html` | 797–812 | Static serving used a prefix check without a directory separator or dotfile block, and an unused legacy `public/index_local.html` file contained browser-side key storage and unescaped HTML templates. | Medium | Fixed | Blocked hidden/dotfile paths, enforced `path.sep` directory boundary checks in `server/index.js`, and deleted the unused `public/index_local.html` file. |
| Environment Template & Dependency Updates | `.env.example`, `package.json` | 1–7, 30 | `.env.example` included a non-empty placeholder for `GEMINI_API_KEY` and omitted `Hostafricaautomahcode`; `express` 4.x pulled in vulnerable `proxy-addr` and `qs` packages. | Medium | Fixed | Replaced the placeholder with empty variable declarations (`GEMINI_API_KEY=`, `Hostafricaautomahcode=`, `HCODE_API_KEY=`) and upgraded `express` to `5.3.0`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Gemini Managed Agent Secret (`GEMINI_API_KEY`) | `server/agent-client.js`, `server/index.js` | Stored in server runtime environment (`process.env.GEMINI_API_KEY`), verified active (`/api/config` `hasCloudApiKey: true`, `/api/agent/info` `hasApiKey: true`), and used exclusively server-side for GCP `phantom-gdemo-1` Managed Agent calls—never sent to browser bundles or API responses. |
| Hostafrica HCode Secret (`Hostafricaautomahcode`) | `server/hcode-client.js` | Stored in server runtime secrets under `Hostafricaautomahcode`, verified connected (`/api/hcode/status` `configured: true`, `connected: true`, `keyFormatValid: true`, 2 projects & 82 MCP tools), and sent strictly server-side in `Authorization: Bearer` headers to HTTPS allowlisted `*.hostafrica.com` / `*.hostafrica.co.za` hosts; status endpoints return only the variable name and boolean flags. |
| Outbound HCode Host & ID Validation | `server/hcode-client.js` | `resolveHCodeBaseUrl()` enforces an HTTPS HostAfrica domain allowlist, `assertSafeHCodeResourceId()` validates project IDs against a strict character allowlist, and `sanitizeHCodeError()` strips `hc_*` tokens from upstream error messages. |
| Client-Side Data & Templates | `src/app/services/` | Angular reactive templates bind values safely without raw HTML injection; browser `localStorage` stores only non-sensitive UI theme, sound preference, and local audit history metadata. |

## PoC Verification

### 1. Build Artifact Secret Persistence (`scripts/build.mjs`)
#### Summary
| Field | Value |
|---|---|
| Issue Type | Plaintext API key written into build output files |
| Impact | High |
| Affected File | `scripts/build.mjs:59-128` |
| Test Scenario | Run `npm run build` and inspect `dist/fresnel/.dev.env.json` existence and `dist/fresnel/server/runtime-env.json` keys |

#### How It Was Fixed
Removed the key-discovery loop and file writes for `GEMINI_API_KEY` from `scripts/build.mjs`, leaving only non-secret GCP project and model metadata in `runtime-env.json` and deleting any stale `.dev.env.json` in `dist/fresnel/`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `npm run build` invokes `scripts/build.mjs` | Build script executes `buildApp()` |
| 2 | `scripts/build.mjs:59-128` writes only `baseRuntimeEnvPayload` (`GCP_PROJECT`, `MODEL`, etc.) and removes any `.dev.env.json` in `dist/` | No secret keys written to disk |
| 3 | Post-build inspection of `dist/fresnel/.dev.env.json` (`false`) and `dist/fresnel/server/runtime-env.json` keys | **Handled Safely** |

#### Conclusion
**Fix Verified** - Running a production build no longer persists `GEMINI_API_KEY` into `dist/` artifacts, while runtime `process.env` continues powering server-side agent requests.

---

### 2. Disabled Direct Gemini Passthrough Proxy (`server/index.js`)
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unauthenticated backend passthrough proxy exposing server API key quota |
| Impact | High |
| Affected File | `server/index.js:350-359` |
| Test Scenario | `GET http://127.0.0.1:3000/api/gemini/v1beta/models` |

#### How It Was Fixed
Replaced the open `/api/gemini/v1beta/*` forwarding handler with an explicit `403` rejection so external callers cannot invoke arbitrary upstream Gemini API subpaths using the server's `GEMINI_API_KEY`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request `GET /api/gemini/v1beta/models` enters `handleFresnelApiRequest` | Matched by `pathname.startsWith('/api/gemini/v1beta/')` |
| 2 | Handler at `server/index.js:351-358` immediately invokes `sendJson(res, 403, { error: { code: 'proxy_disabled', ... } })` | Upstream `fetch()` is never called |
| 3 | Response returned to caller: HTTP `403` | **Handled Safely** |

#### Conclusion
**Fix Verified** - Arbitrary requests to `/api/gemini/v1beta/*` are blocked with HTTP `403` while all legitimate audit workflows continue using `/api/audit/*`.

---

### 3. Live Gateway Probe SSRF & Dotfile Access Controls (`server/gateway-probe.js`, `server/index.js`)
#### Summary
| Field | Value |
|---|---|
| Issue Type | Internal network / metadata endpoint probing and dotfile static access |
| Impact | Medium |
| Affected File | `server/gateway-probe.js:54-116`, `server/index.js:797-812` |
| Test Scenario | `POST /api/gateway/probe` with `http://169.254.169.254/latest/meta-data/`, `https://user:pass@example.com/`, and `GET /.dev.env.json` |

#### How It Was Fixed
Added embedded-credential rejection and DNS resolution checks (`assertResolvedHostIsPublic`), replaced automatic redirect following with manual hop-by-hop validation (`fetchPublicWithSafeRedirects`), and blocked dotfile segments plus non-delimited path prefixes in `handleFresnelRequest`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /api/gateway/probe` receives `http://169.254.169.254/latest/meta-data/` or `https://user:pass@example.com/` | Enters `assertSafePublicHttpUrl()` at `server/gateway-probe.js:39` |
| 2 | IP literal check (`isPrivateOrLoopbackIp`) or credential check (`parsed.username \|\| parsed.password`) throws validation error | Rejected with HTTP `400` before `fetch()` |
| 3 | `GET /.dev.env.json` enters `handleFresnelRequest` at `server/index.js:799` | Matched by `isHiddenSegment` and blocked with HTTP `403` |

#### Conclusion
**Fix Verified** - Private metadata IPs, embedded credentials, unsafe redirects, and dotfile paths are rejected with HTTP `400`/`403`, while public endpoint probing for `https://aethernex.ai.studio` returns HTTP `200`.
