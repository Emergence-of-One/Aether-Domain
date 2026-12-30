export interface HCodeProjectSummary {
  id: string;
  name: string;
  slug: string | null;
  subdomain?: string | null;
  framework: string | null;
  sizeName?: string | null;
  status: string;
  url: string | null;
  repositoryUrl: string | null;
  branch: string;
  region: string;
  updatedAt: string | null;
}

export interface HCodeMcpToolSummary {
  name: string;
  description: string;
}

export interface HCodeConnectionStatus {
  configured: boolean;
  connected: boolean;
  detectedVarName: string | null;
  keyFormatValid: boolean;
  baseUrl: string;
  endpointUsed?: string | null;
  projectsCount: number;
  projects: HCodeProjectSummary[];
  mcpConnected?: boolean;
  mcpToolsCount?: number;
  mcpTools?: HCodeMcpToolSummary[];
  error: string | null;
}

export interface HCodeProjectDetailsResponse {
  project: Record<string, unknown> | null;
  deployments: Record<string, unknown>[];
  databases: Record<string, unknown>[];
}

export interface HCodeDeployResponse {
  triggered: boolean;
  endpoint: string;
  deployment: Record<string, unknown>;
}

export interface HCodeProjectLogsResponse {
  projectId: string;
  logs: unknown;
}

