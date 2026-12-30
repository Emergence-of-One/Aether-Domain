export type WebhookProvider =
  | 'generic'
  | 'github-actions'
  | 'gitlab-ci'
  | 'slack'
  | 'discord';

export type WebhookEventType = 'audit.completed' | 'lhr.completed' | 'pr.created';

export type WebhookDeliveryStatus = 'none' | 'success' | 'failed';

export interface WebhookConfig {
  id: string;
  ownerUid: string;
  name: string;
  url: string;
  provider: WebhookProvider;
  enabled: boolean;
  events: WebhookEventType[];
  signingEnabled: boolean;
  repoFilter: string;
  lastDeliveryStatus: WebhookDeliveryStatus;
  lastDeliveryCode: number;
  lastDeliveryAtIso: string;
  lastDeliveryError: string;
  deliveryCount: number;
  clientTimestamp: number;
}

export interface WebhookDraft {
  id?: string;
  name: string;
  url: string;
  provider: WebhookProvider;
  enabled: boolean;
  events: WebhookEventType[];
  signingEnabled: boolean;
  signingSecret?: string;
  repoFilter: string;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  deliveryId: string;
  timestamp: string;
  signed: boolean;
  event: WebhookEventType;
  error: string;
  responseSnippet: string;
  warning?: string;
}

export interface WebhookAuditPayload {
  id: string;
  repoFullName: string;
  repoUrl: string;
  branch: string;
  mode: 'live' | 'demo';
  runPhase: 'static' | 'lhr';
  totalCommits: number;
  selectedCount: number;
  categoryBreakdown: {
    performance: number;
    accessibility: number;
    'best-practices': number;
    seo: number;
    security: number;
  };
  lhrScores: Record<string, number> | null;
  prBranch: string;
  prTitle: string;
}
