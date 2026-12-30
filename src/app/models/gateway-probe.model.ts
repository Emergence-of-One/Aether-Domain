export interface SecurityHeaderCheck {
  name: string;
  header: string;
  present: boolean;
  value: string | null;
}

export interface GatewayHeadMetadata {
  title: string | null;
  description: string | null;
  viewport: string | null;
  canonical: string | null;
  ogTitle: string | null;
  htmlLang: string | null;
  jsonLdCount: number;
  stylesheetCount: number;
  externalScriptCount: number;
  imageCount: number;
  imgsMissingAlt: number;
  imgsMissingSize: number;
}

export interface GatewayMcpProbe {
  endpoint: string;
  reachable: boolean;
  status: number | null;
  toolsCount: number;
  tools: { name: string; description: string }[];
  note?: string;
}

export interface GatewayProbeResult {
  requestedUrl: string;
  finalUrl: string;
  hostname: string;
  probedAt: string;
  latencyMs: number;
  attempts?: number;
  coldStartRetried?: boolean;
  retryAfter?: string | null;
  remediationHints?: string[];
  reachable: boolean;
  ok: boolean;
  isServiceUnavailable: boolean;
  status: number | null;
  statusText: string;
  server: string | null;
  contentType: string | null;
  fetchError: string | null;
  securityHeaders: SecurityHeaderCheck[];
  headMeta: GatewayHeadMetadata;
  robots: { ok: boolean; status: number | null };
  manifest: { ok: boolean; status: number | null };
  mcp: GatewayMcpProbe;
  htmlLength: number;
}
