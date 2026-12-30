import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AuditSession, PullRequestResult } from '../../models/audit.model';
import {
  WebhookConfig,
  WebhookEventType,
  WebhookProvider
} from '../../models/webhook.model';
import { WebhookService } from '../../services/webhook.service';

interface ProviderOption {
  id: WebhookProvider;
  label: string;
  hint: string;
  placeholderUrl: string;
}

interface EventOption {
  id: WebhookEventType;
  label: string;
  description: string;
}

@Component({
  selector: 'app-webhook-config',
  imports: [FormsModule],
  templateUrl: './webhook-config.component.html',
  styleUrl: './webhook-config.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class WebhookConfigComponent {
  readonly webhookService = inject(WebhookService);

  readonly session = input<AuditSession | null>(null);
  readonly selectedCommitIds = input<Set<string>>(new Set());
  readonly prResult = input<PullRequestResult | null>(null);

  readonly closeRequested = output<void>();
  readonly signInRequested = output<void>();

  readonly providers: ReadonlyArray<ProviderOption> = [
    {
      id: 'generic',
      label: 'Generic JSON',
      hint: 'Structured Fresnel event JSON for custom CI runners or serverless endpoints.',
      placeholderUrl: 'https://ci.example.com/webhooks/fresnel'
    },
    {
      id: 'github-actions',
      label: 'GitHub Actions',
      hint: 'Formats payload as repository_dispatch (event_type + client_payload).',
      placeholderUrl: 'https://api.github.com/repos/owner/repo/dispatches'
    },
    {
      id: 'gitlab-ci',
      label: 'GitLab CI',
      hint: 'Includes FRESNEL_* pipeline variables alongside the audit summary.',
      placeholderUrl: 'https://gitlab.com/api/v4/projects/123456/trigger/pipeline'
    },
    {
      id: 'slack',
      label: 'Slack',
      hint: 'Sends formatted Block Kit status messages to an incoming webhook.',
      placeholderUrl: 'https://hooks.slack.com/services/T000/B000/XXXX'
    },
    {
      id: 'discord',
      label: 'Discord',
      hint: 'Sends an embedded category breakdown card to a channel webhook.',
      placeholderUrl: 'https://discord.com/api/webhooks/000000/XXXX'
    }
  ];

  readonly eventOptions: ReadonlyArray<EventOption> = [
    {
      id: 'audit.completed',
      label: 'Static audit completed',
      description: 'Run 1 finishes generating code commits and security findings.'
    },
    {
      id: 'lhr.completed',
      label: 'Lighthouse JSON completed',
      description: 'Run 2 finishes mapping fixes to a Lighthouse LHR JSON report.'
    },
    {
      id: 'pr.created',
      label: 'PR bundle created',
      description: 'A pull request terminal command bundle is generated from the report.'
    }
  ];

  // Form draft signals
  readonly editingId = signal<string | null>(null);
  readonly draftName = signal<string>('');
  readonly draftUrl = signal<string>('');
  readonly draftProvider = signal<WebhookProvider>('generic');
  readonly draftEnabled = signal<boolean>(true);
  readonly draftEvents = signal<WebhookEventType[]>(['audit.completed', 'lhr.completed']);
  readonly draftSigningEnabled = signal<boolean>(false);
  readonly draftSigningSecret = signal<string>('');
  readonly draftRepoFilter = signal<string>('');
  readonly showSecret = signal<boolean>(false);
  readonly previewEvent = signal<WebhookEventType>('audit.completed');
  readonly previewTab = signal<'json' | 'curl'>('json');
  readonly copiedKey = signal<string | null>(null);
  readonly formTouched = signal<boolean>(false);

  readonly activeProviderMeta = computed<ProviderOption>(
    () =>
      this.providers.find((p) => p.id === this.draftProvider()) ?? this.providers[0]
  );

  readonly inlineUrlError = computed<string | null>(() => {
    const raw = this.draftUrl().trim();
    if (!raw && !this.formTouched()) return null;
    return this.webhookService.validateDraftUrl(raw);
  });

  readonly payloadPreviewJson = computed<string>(() =>
    JSON.stringify(
      this.webhookService.buildPayloadPreview(
        this.draftProvider(),
        this.previewEvent(),
        this.session(),
        this.selectedCommitIds(),
        this.prResult()
      ),
      null,
      2
    )
  );

  readonly curlSnippet = computed<string>(() =>
    this.webhookService.buildCurlSnippet(
      this.draftUrl(),
      this.draftProvider(),
      this.previewEvent(),
      this.draftSigningEnabled(),
      this.session(),
      this.selectedCommitIds(),
      this.prResult()
    )
  );

  selectProvider(provider: WebhookProvider): void {
    this.draftProvider.set(provider);
  }

  isEventSelected(eventId: WebhookEventType): boolean {
    return this.draftEvents().includes(eventId);
  }

  toggleEvent(eventId: WebhookEventType): void {
    const current = this.draftEvents();
    if (current.includes(eventId)) {
      if (current.length === 1) return; // keep at least one event selected
      this.draftEvents.set(current.filter((e) => e !== eventId));
    } else {
      this.draftEvents.set([...current, eventId]);
    }
  }

  generateSecret(): void {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    this.draftSigningEnabled.set(true);
    this.draftSigningSecret.set(`whsec_${hex}`);
    this.showSecret.set(true);
  }

  async onSubmit(): Promise<void> {
    this.formTouched.set(true);
    const saved = await this.webhookService.saveWebhook({
      id: this.editingId() ?? undefined,
      name: this.draftName(),
      url: this.draftUrl(),
      provider: this.draftProvider(),
      enabled: this.draftEnabled(),
      events: this.draftEvents(),
      signingEnabled: this.draftSigningEnabled(),
      signingSecret: this.draftSigningSecret(),
      repoFilter: this.draftRepoFilter()
    });
    if (saved) {
      this.resetForm();
    }
  }

  startEdit(webhook: WebhookConfig): void {
    this.editingId.set(webhook.id);
    this.draftName.set(webhook.name);
    this.draftUrl.set(webhook.url);
    this.draftProvider.set(webhook.provider);
    this.draftEnabled.set(webhook.enabled);
    this.draftEvents.set([...webhook.events]);
    this.draftSigningEnabled.set(webhook.signingEnabled);
    this.draftSigningSecret.set(this.webhookService.getSessionSecret(webhook.id));
    this.draftRepoFilter.set(webhook.repoFilter);
    this.formTouched.set(false);
    this.webhookService.error.set(null);
  }

  resetForm(): void {
    this.editingId.set(null);
    this.draftName.set('');
    this.draftUrl.set('');
    this.draftProvider.set('generic');
    this.draftEnabled.set(true);
    this.draftEvents.set(['audit.completed', 'lhr.completed']);
    this.draftSigningEnabled.set(false);
    this.draftSigningSecret.set('');
    this.draftRepoFilter.set('');
    this.showSecret.set(false);
    this.formTouched.set(false);
  }

  async onSendTest(webhook: WebhookConfig): Promise<void> {
    const event = webhook.events[0] ?? 'audit.completed';
    const payload = this.webhookService.buildAuditPayloadFromSession(
      this.session(),
      this.selectedCommitIds(),
      this.prResult()
    );
    await this.webhookService.sendWebhook(webhook, event, payload, true);
  }

  async onNotifyMatchingNow(): Promise<void> {
    const current = this.session();
    if (!current) return;
    const event: WebhookEventType =
      current.runPhase === 'lhr' ? 'lhr.completed' : 'audit.completed';
    const summary = await this.webhookService.dispatchEventForSession(
      event,
      current,
      this.selectedCommitIds(),
      this.prResult()
    );
    if (summary.sent === 0) {
      this.webhookService.error.set(
        `No active webhooks are subscribed to “${event}” for ${current.repo?.fullName || 'this repository'}.`
      );
    }
  }

  async onDelete(webhookId: string): Promise<void> {
    if (this.editingId() === webhookId) {
      this.resetForm();
    }
    await this.webhookService.deleteWebhook(webhookId);
  }

  providerLabel(provider: WebhookProvider): string {
    return this.providers.find((p) => p.id === provider)?.label ?? provider;
  }

  eventShortLabel(event: WebhookEventType): string {
    if (event === 'audit.completed') return 'Run 1';
    if (event === 'lhr.completed') return 'Run 2 LHR';
    return 'PR Created';
  }

  copyValue(key: string, value: string): void {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
      this.copiedKey.set(key);
      setTimeout(() => {
        if (this.copiedKey() === key) {
          this.copiedKey.set(null);
        }
      }, 1500);
    }
  }

  formatTimestamp(iso: string): string {
    if (!iso) return 'Never sent';
    try {
      return new Date(iso).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return iso;
    }
  }
}
