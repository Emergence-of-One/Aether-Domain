# Security Policy

## Supported Versions

Fresnel actively maintains security fixes for the current `1.x` release line:

| Version | Supported |
| ------- | --------- |
| 1.x (current) | Supported |
| < 1.0 | Unsupported |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately through **GitHub Security Advisories** so maintainers can investigate and issue a fix before public disclosure:

- Open a private advisory at: `https://github.com/Emergence-of-One/Aether-Domain/security/advisories/new`

Please do **not** open public GitHub issues, pull requests, or discussions containing exploit details, credentials, or reproduction payloads.

### What to Include

- A clear description of the affected endpoint, component, or workflow
- Minimal steps to reproduce the issue and expected vs. observed behavior
- Potential impact (for example, unauthorized data access, secret exposure, or privilege escalation)

### Response Expectations

- **Initial acknowledgment:** Within 3 business days of receiving an advisory
- **Triage & remediation:** Verified issues are prioritized for patch development, regression testing, and coordinated release notes
- **Scope note:** Demo audit sessions (`/api/audit/start` in `demo` mode) intentionally use synthetic fixture data; private backend API keys, Firestore user collections, and authenticated proxy routes (`/api/audit/*` live mode, `/api/hcode/*`, `/api/opencode/*`, `/api/webhooks/*`, `/api/pip/chat`, `/api/drive/*`, `/api/chat*`) are in scope.
