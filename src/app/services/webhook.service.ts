import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from './firebase.service';
import { AuditSession, PullRequestResult } from '../models/audit.model';
import {
  WebhookAuditPayload,
  WebhookConfig,
  WebhookDeliveryResult,
  WebhookDraft,
  WebhookEventType,
  WebhookProvider
} from '../models/webhook.model';

const MAX_WEBHOOKS = 25;

@Injectable({
  providedIn: 'root'
})
export class WebhookService {
  private readonly http = inject(HttpClient);
  readonly firebase = inject(FirebaseService);

  private activeUid: string | null = null;
  /** Session-only signing secrets kept exclusively in memory (never written to Firestore or localStorage). */
  private readonly sessionSecrets = new Map<string, string>();

  readonly isWebhookScreenOpen = signal<boolean>(false);
  readonly webhooks = signal<WebhookConfig[]>([]);
  readonly isLoading = signal<boolean>(false);
  readonly isSaving = signal<boolean>(false);
  readonly isDispatchingAll = signal<boolean>(false);
  readonly testingWebhookId = signal<string | null>(null);
  readonly lastTestResult = signal<WebhookDeliveryResult | null>(null);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);

  readonly activeWebhooksCount = computed<number>(
    () => this.webhooks().filter((w) => w.enabled).length
  );

  constructor() {
    effect(() => {
      const ready = this.firebase.authReady();
      const user = this.firebase.user();
      if (!ready) return;

      if (user && user.emailVerified) {
        if (this.activeUid !== user.uid) {
          this.activeUid = user.uid;
          void this.loadWebhooksForUser(user.uid);
        }
      } else {
        this.activeUid = null;
        this.webhooks.set([]);
        this.sessionSecrets.clear();
        this.lastTestResult.set(null);
      }
    });
  }

  openScreen(): void {
    this.error.set(null);
    this.isWebhookScreenOpen.set(true);
  }

  closeScreen(): void {
    this.isWebhookScreenOpen.set(false);
  }

  getSessionSecret(webhookId: string): string {
    return this.sessionSecrets.get(webhookId) ?? '';
  }

  hasSessionSecret(webhookId: string): boolean {
    return Boolean(this.sessionSecrets.get(webhookId));
  }

  private showNotice(message: string): void {
    this.notice.set(message);
    setTimeout(() => {
      if (this.notice() === message) {
        this.notice.set(null);
      }
    }, 3200);
  }

  private async buildAuthHeaders(): Promise<HttpHeaders> {
    const token = await this.firebase.getIdToken();
    return token ? new HttpHeaders({ Authorization: `Bearer ${token}` }) : new HttpHeaders();
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      const msg = err.error?.error || err.error?.message;
      if (typeof msg === 'string' && msg.trim()) {
        return msg;
      }
    }
    if (err instanceof Error && err.message) {
      return err.message;
    }
    return fallback;
  }

  async loadWebhooksForUser(uid: string): Promise<void> {
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const list = await this.firebase.fetchUserWebhooks(uid);
      this.webhooks.set(list);
    } catch {
      this.error.set(
        this.firebase.cloudSyncError() || 'Unable to load saved webhook configurations.'
      );
    } finally {
      this.isLoading.set(false);
    }
  }

  validateDraftUrl(rawUrl: string): string | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) return 'Webhook URL is required.';
    if (/\s/.test(trimmed)) return 'Webhook URL cannot contain spaces.';
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return 'Enter a valid HTTPS URL (e.g. https://api.github.com/repos/org/repo/dispatches).';
    }
    if (parsed.protocol !== 'https:') {
      return 'Only https:// URLs are allowed for webhook delivery.';
    }
    if (parsed.username || parsed.password) {
      return 'Embedded credentials in webhook URLs are not allowed.';
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '169.254.169.254'
    ) {
      return 'Private, loopback, or local hostnames are not allowed.';
    }
    return null;
  }

  async saveWebhook(draft: WebhookDraft): Promise<WebhookConfig | null> {
    this.error.set(null);
    const urlError = this.validateDraftUrl(draft.url);
    if (urlError) {
      this.error.set(urlError);
      return null;
    }
    const name = draft.name.trim();
    if (!name) {
      this.error.set('Please enter a name for this webhook.');
      return null;
    }
    if (!draft.events || draft.events.length === 0) {
      this.error.set('Select at least one trigger event.');
      return null;
    }

    const user = this.firebase.user();
    if (!user?.emailVerified) {
      this.error.set('Sign in with a verified Google account to save webhooks to Cloud Firestore.');
      return null;
    }

    const existing = draft.id
      ? this.webhooks().find((w) => w.id === draft.id)
      : undefined;

    if (!existing && this.webhooks().length >= MAX_WEBHOOKS) {
      this.error.set(
        `You have reached the maximum of ${MAX_WEBHOOKS} webhooks. Delete an unused webhook to add a new one.`
      );
      return null;
    }

    this.isSaving.set(true);
    try {
      const saved = await this.firebase.saveWebhookToCloud(
        user.uid,
        {
          id: existing?.id,
          name,
          url: draft.url.trim(),
          provider: draft.provider,
          enabled: draft.enabled,
          events: draft.events,
          signingEnabled: draft.signingEnabled,
          repoFilter: draft.repoFilter.trim(),
          lastDeliveryStatus: existing?.lastDeliveryStatus ?? 'none',
          lastDeliveryCode: existing?.lastDeliveryCode ?? 0,
          lastDeliveryAtIso: existing?.lastDeliveryAtIso ?? '',
          lastDeliveryError: existing?.lastDeliveryError ?? '',
          deliveryCount: existing?.deliveryCount ?? 0,
          clientTimestamp: existing?.clientTimestamp ?? Date.now()
        },
        Boolean(existing)
      );

      if (draft.signingEnabled && draft.signingSecret && draft.signingSecret.trim()) {
        this.sessionSecrets.set(saved.id, draft.signingSecret.trim().slice(0, 256));
      } else if (!draft.signingEnabled) {
        this.sessionSecrets.delete(saved.id);
      }

      this.webhooks.update((list) =>
        existing
          ? list.map((w) => (w.id === saved.id ? saved : w))
          : [saved, ...list]
      );
      this.showNotice(existing ? `Updated webhook “${saved.name}”` : `Saved webhook “${saved.name}”`);
      return saved;
    } catch (err) {
      this.error.set(this.extractError(err, 'Unable to save webhook configuration.'));
      return null;
    } finally {
      this.isSaving.set(false);
    }
  }

  async toggleWebhookEnabled(webhook: WebhookConfig): Promise<void> {
    const user = this.firebase.user();
    if (!user?.emailVerified) return;
    const nextEnabled = !webhook.enabled;

    this.webhooks.update((list) =>
      list.map((w) => (w.id === webhook.id ? { ...w, enabled: nextEnabled } : w))
    );
    try {
      await this.firebase.toggleWebhookEnabledInCloud(user.uid, webhook.id, nextEnabled);
      this.showNotice(`${webhook.name} ${nextEnabled ? 'enabled' : 'paused'}`);
    } catch {
      this.webhooks.update((list) =>
        list.map((w) => (w.id === webhook.id ? { ...w, enabled: webhook.enabled } : w))
      );
      this.error.set(this.firebase.cloudSyncError() || 'Unable to update webhook status.');
    }
  }

  async deleteWebhook(webhookId: string): Promise<void> {
    const user = this.firebase.user();
    if (!user?.emailVerified) return;

    const prev = this.webhooks();
    this.webhooks.update((list) => list.filter((w) => w.id !== webhookId));
    this.sessionSecrets.delete(webhookId);
    try {
      await this.firebase.deleteWebhookFromCloud(user.uid, webhookId);
      this.showNotice('Webhook removed');
    } catch {
      this.webhooks.set(prev);
      this.error.set(this.firebase.cloudSyncError() || 'Unable to remove webhook.');
    }
  }

  buildAuditPayloadFromSession(
    session: AuditSession | null,
    selectedIds?: Set<string>,
    pr?: PullRequestResult | null
  ): WebhookAuditPayload {
    const commits = session?.commits ?? [];
    const breakdown = {
      performance: 0,
      accessibility: 0,
      'best-practices': 0,
      seo: 0,
      security: 0
    };
    for (const c of commits) {
      if (c.category in breakdown) {
        breakdown[c.category as keyof typeof breakdown] += 1;
      }
    }

    const totalCommits = session?.totalCommits || commits.length;
    const selectedCount = selectedIds ? selectedIds.size : totalCommits;

    return {
      id: session?.id || 'fresnel-sample',
      repoFullName: session?.repo?.fullName || 'fresnel-sandbox/lumina-web-app',
      repoUrl: session?.repo?.url || '',
      branch: session?.branch || 'main',
      mode: session?.mode === 'demo' ? 'demo' : 'live',
      runPhase: session?.runPhase === 'lhr' ? 'lhr' : 'static',
      totalCommits,
      selectedCount,
      categoryBreakdown: breakdown,
      lhrScores: session?.lhrMeta?.categoryScores ?? null,
      prBranch: pr?.headBranch || session?.pr?.headBranch || '',
      prTitle: pr?.title || session?.pr?.title || ''
    };
  }

  async sendWebhook(
    webhook: WebhookConfig,
    event: WebhookEventType,
    auditPayload: WebhookAuditPayload,
    isTest: boolean
  ): Promise<WebhookDeliveryResult | null> {
    const user = this.firebase.user();
    if (!user?.emailVerified) {
      this.error.set('Sign in with Google to send webhook deliveries.');
      return null;
    }

    this.error.set(null);
    if (isTest) {
      this.testingWebhookId.set(webhook.id);
    }

    try {
      const headers = await this.buildAuthHeaders();
      const endpoint = isTest ? '/api/webhooks/test' : '/api/webhooks/dispatch';
      const signingSecret = webhook.signingEnabled
        ? this.sessionSecrets.get(webhook.id) || ''
        : '';

      const result = await firstValueFrom(
        this.http.post<WebhookDeliveryResult>(
          endpoint,
          {
            url: webhook.url,
            provider: webhook.provider,
            event,
            isTest,
            signingEnabled: webhook.signingEnabled,
            signingSecret,
            audit: auditPayload
          },
          { headers }
        )
      );

      const nextCount = webhook.deliveryCount + 1;
      const status = result.ok ? 'success' : 'failed';
      this.webhooks.update((list) =>
        list.map((w) =>
          w.id === webhook.id
            ? {
                ...w,
                lastDeliveryStatus: status,
                lastDeliveryCode: result.statusCode,
                lastDeliveryAtIso: result.timestamp,
                lastDeliveryError: result.error,
                deliveryCount: nextCount
              }
            : w
        )
      );
      this.lastTestResult.set(result);

      void this.firebase
        .recordWebhookDeliveryInCloud(user.uid, webhook.id, {
          status,
          statusCode: result.statusCode,
          atIso: result.timestamp,
          error: result.error
        })
        .catch(() => {
          // Keep delivery UI responsive even if telemetry write fails
        });

      return result;
    } catch (err) {
      this.error.set(this.extractError(err, 'Webhook delivery failed.'));
      return null;
    } finally {
      if (isTest) {
        this.testingWebhookId.set(null);
      }
    }
  }

  async dispatchEventForSession(
    event: WebhookEventType,
    session: AuditSession,
    selectedIds?: Set<string>,
    pr?: PullRequestResult | null
  ): Promise<{ sent: number; succeeded: number; failed: number }> {
    const user = this.firebase.user();
    if (!user?.emailVerified) {
      return { sent: 0, succeeded: 0, failed: 0 };
    }

    const repoName = (session.repo?.fullName || '').toLowerCase();
    const matching = this.webhooks().filter((w) => {
      if (!w.enabled || !w.events.includes(event)) return false;
      const filter = w.repoFilter.trim().toLowerCase();
      if (!filter) return true;
      return repoName.includes(filter);
    });

    if (matching.length === 0) {
      return { sent: 0, succeeded: 0, failed: 0 };
    }

    this.isDispatchingAll.set(true);
    const auditPayload = this.buildAuditPayloadFromSession(session, selectedIds, pr);
    let succeeded = 0;
    let failed = 0;

    try {
      const results = await Promise.all(
        matching.map((wh) => this.sendWebhook(wh, event, auditPayload, false))
      );
      for (const r of results) {
        if (r?.ok) succeeded += 1;
        else failed += 1;
      }
      return { sent: matching.length, succeeded, failed };
    } finally {
      this.isDispatchingAll.set(false);
    }
  }

  buildPayloadPreview(
    provider: WebhookProvider,
    event: WebhookEventType,
    session: AuditSession | null,
    selectedIds?: Set<string>,
    pr?: PullRequestResult | null
  ): Record<string, unknown> {
    const audit = this.buildAuditPayloadFromSession(session, selectedIds, pr);
    const timestamp = new Date().toISOString();
    const deliveryId = 'whd_preview_01';
    const breakdownLine = `Perf ${audit.categoryBreakdown.performance} · A11y ${audit.categoryBreakdown.accessibility} · BP ${audit.categoryBreakdown['best-practices']} · SEO ${audit.categoryBreakdown.seo} · Sec ${audit.categoryBreakdown.security}`;

    if (provider === 'github-actions') {
      return {
        event_type: `fresnel-${event.replace(/\./g, '-')}`,
        client_payload: { deliveryId, timestamp, test: false, event, audit }
      };
    }

    if (provider === 'gitlab-ci') {
      return {
        object_kind: 'fresnel_audit',
        event,
        delivery_id: deliveryId,
        timestamp,
        variables: {
          FRESNEL_EVENT: event,
          FRESNEL_AUDIT_ID: audit.id,
          FRESNEL_REPO: audit.repoFullName,
          FRESNEL_BRANCH: audit.branch,
          FRESNEL_PHASE: audit.runPhase,
          FRESNEL_TOTAL_COMMITS: String(audit.totalCommits),
          FRESNEL_SELECTED_COMMITS: String(audit.selectedCount)
        },
        audit
      };
    }

    if (provider === 'slack') {
      return {
        text: `Fresnel ${event}: ${audit.repoFullName} (${audit.selectedCount}/${audit.totalCommits} commits selected) — ${breakdownLine}`
      };
    }

    if (provider === 'discord') {
      return {
        username: 'Fresnel Audit',
        content: `Fresnel ${event} for **${audit.repoFullName}**`,
        embeds: [
          {
            title: `${audit.repoFullName} (${audit.runPhase === 'lhr' ? 'Run 2 · LHR JSON' : 'Run 1 · Static Code'})`,
            description: `Session \`${audit.id}\` · ${audit.selectedCount}/${audit.totalCommits} commits selected`,
            color: 16731392
          }
        ]
      };
    }

    return {
      id: deliveryId,
      event,
      test: false,
      timestamp,
      source: 'fresnel',
      audit
    };
  }

  buildCurlSnippet(
    url: string,
    provider: WebhookProvider,
    event: WebhookEventType,
    signingEnabled: boolean,
    session: AuditSession | null,
    selectedIds?: Set<string>,
    pr?: PullRequestResult | null
  ): string {
    const targetUrl = (url.trim() || 'https://ci.example.com/webhooks/fresnel').replace(/'/g, "'\\''");
    const payloadJson = JSON.stringify(
      this.buildPayloadPreview(provider, event, session, selectedIds, pr),
      null,
      2
    ).replace(/'/g, "'\\''");
    const sigLine = signingEnabled
      ? `  -H "X-Fresnel-Signature-256: sha256=<hmac_hex>" \\\n`
      : '';
    return `curl -X POST '${targetUrl}' \\
  -H "Content-Type: application/json" \\
  -H "X-Fresnel-Event: ${event}" \\
${sigLine}  -d '${payloadJson}'`;
  }
}
