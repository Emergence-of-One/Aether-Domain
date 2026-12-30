import {
  DestroyRef,
  Injectable,
  computed,
  effect,
  inject,
  linkedSignal,
  signal
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import {
  FirebaseService,
  type AuditPageCursor,
  type CommitPageCursor
} from './firebase.service';
import { SoundService } from './sound.service';
import { WebhookService } from './webhook.service';
import {
  AuditCommit,
  AuditHistorySession,
  AuditMode,
  AuditSession,
  FlowStep,
  FresnelLore,
  LighthouseCategory,
  PatchBundle,
  PullRequestResult
} from '../models/audit.model';

export const DEFAULT_SAMPLE_LHR_JSON = JSON.stringify(
  {
    lighthouseVersion: '12.2.0',
    fetchTime: '2026-10-06T13:35:00.000Z',
    requestedUrl: 'https://lumina-web.app/',
    finalDisplayedUrl: 'https://lumina-web.app/',
    categories: {
      performance: {
        id: 'performance',
        title: 'Performance',
        score: 0.68,
        auditRefs: [
          { id: 'largest-contentful-paint-element', weight: 25, group: 'diagnostics' },
          { id: 'render-blocking-resources', weight: 15, group: 'load-opportunities' },
          { id: 'unsized-images', weight: 10, group: 'diagnostics' }
        ]
      },
      accessibility: {
        id: 'accessibility',
        title: 'Accessibility',
        score: 0.74,
        auditRefs: [
          { id: 'color-contrast', weight: 7, group: 'a11y-color-contrast' },
          { id: 'button-name', weight: 10, group: 'a11y-names-labels' }
        ]
      },
      'best-practices': {
        id: 'best-practices',
        title: 'Best Practices',
        score: 0.83,
        auditRefs: [{ id: 'csp-xss', weight: 5, group: 'trust-safety' }]
      },
      seo: {
        id: 'seo',
        title: 'SEO',
        score: 0.82,
        auditRefs: [{ id: 'structured-data', weight: 5, group: 'seo-content' }]
      }
    },
    audits: {
      'largest-contentful-paint-element': {
        id: 'largest-contentful-paint-element',
        title: 'Largest Contentful Paint element',
        score: 0.28,
        scoreDisplayMode: 'metricSavings',
        numericValue: 3420,
        displayValue: '3,420 ms',
        metricSavings: { LCP: 1180 },
        details: {
          type: 'table',
          items: [
            {
              node: {
                selector: 'section.hero-stage > picture > img.hero-banner-media',
                snippet: '<img class="hero-banner-media" src="/assets/hero-lens.jpg">'
              }
            }
          ]
        }
      },
      'render-blocking-resources': {
        id: 'render-blocking-resources',
        title: 'Eliminate render-blocking resources',
        score: 0.42,
        scoreDisplayMode: 'metricSavings',
        displayValue: 'Potential savings of 640 ms',
        metricSavings: { FCP: 640, LCP: 480 }
      },
      'unsized-images': {
        id: 'unsized-images',
        title: 'Image elements do not have explicit width and height',
        score: 0.0,
        scoreDisplayMode: 'binary',
        displayValue: '3 elements found',
        metricSavings: { CLS: 0.14 }
      },
      'color-contrast': {
        id: 'color-contrast',
        title: 'Background and foreground colors do not have a sufficient contrast ratio',
        score: 0.0,
        scoreDisplayMode: 'binary',
        displayValue: '2 elements fail WCAG AA (3.1:1 vs 4.5:1)'
      }
    }
  },
  null,
  2
);

@Injectable({
  providedIn: 'root'
})
export class AuditService {
  private readonly http = inject(HttpClient);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  readonly sound = inject(SoundService);
  readonly firebase = inject(FirebaseService);
  readonly webhooks = inject(WebhookService);
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private cloudAuditsCursor: AuditPageCursor | null = null;
  private cloudCommitsCursor: CommitPageCursor | null = null;
  private activeCloudUid: string | null = null;
  private readonly syncedLocalIds = new Set<string>();
  private readonly selectionSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastSyncedSelections = new Map<string, string>();
  private hasPlayedScanningCue = false;
  private hasPlayedReportCue = false;

  readonly step = signal<FlowStep>(1);
  readonly isTransitioning = signal<boolean>(false);
  readonly theme = signal<'light' | 'dark'>('dark');
  readonly mode = signal<AuditMode>('live');

  readonly lore = signal<FresnelLore>({
    name: 'Fresnel',
    pronunciation: '/freɪˈnɛl/',
    origin:
      'Named after French physicist Augustin-Jean Fresnel (1788–1827), inventor of the stepped concentric lighthouse lens.',
    quote:
      '“Instead of a single heavy dome of glass, concentric stepped prism rings capture scattered light from every angle and refract it into one extraordinary, miles-long beam.”',
    explanation:
      'Just as the Fresnel lens concentrates a lighthouse’s beam to guide ships through fog, Fresnel takes the broad inspection beam of Lighthouse and focuses it onto raw source code—refining scattered issues across performance, accessibility, best practices, SEO, and light web application security findings into sharp, self-contained git commits.'
  });

  readonly session = signal<AuditSession | null>(null);
  readonly selectedCommitIds = signal<Set<string>>(new Set());
  readonly expandedDiffIds = signal<Set<string>>(new Set());

  private readonly sessionScopeKey = computed(
    () => `${this.session()?.id ?? 'init'}:${this.session()?.runPhase ?? 'static'}`
  );

  /** Automatically resets to 'all' whenever a new session or runPhase begins, while remaining writable */
  readonly categoryFilter = linkedSignal<string, LighthouseCategory>({
    source: this.sessionScopeKey,
    computation: () => 'all'
  });

  readonly patchBundle = signal<PatchBundle | null>(null);
  readonly isPatchDrawerOpen = signal<boolean>(false);
  readonly prResult = signal<PullRequestResult | null>(null);
  readonly isCreatingPr = signal<boolean>(false);

  /** Automatically defaults to 'inline' whenever a new PR bundle is generated, while remaining writable */
  readonly prCliMode = linkedSignal<PullRequestResult | null, 'inline' | 'short'>({
    source: this.prResult,
    computation: () => 'inline'
  });

  readonly lhrJsonInput = signal<string>('');
  readonly lhrFileName = signal<string>('');

  readonly allCommits = computed<AuditCommit[]>(() => this.session()?.commits ?? []);

  readonly filteredCommits = computed<AuditCommit[]>(() => {
    const commits = this.allCommits();
    const filter = this.categoryFilter();
    if (filter === 'all') return commits;
    return commits.filter((c) => c.category === filter);
  });

  readonly allFilteredDiffsExpanded = computed<boolean>(() => {
    const visible = this.filteredCommits();
    const expanded = this.expandedDiffIds();
    return visible.length > 0 && visible.every((c) => expanded.has(c.id));
  });

  readonly selectedCount = computed<number>(() => this.selectedCommitIds().size);
  readonly totalCommitsCount = computed<number>(() => this.allCommits().length);

  readonly filteredSelectedCount = computed<number>(() => {
    const selected = this.selectedCommitIds();
    return this.filteredCommits().filter((c) => selected.has(c.id)).length;
  });

  readonly allFilteredSelected = computed<boolean>(() => {
    const visible = this.filteredCommits();
    return visible.length > 0 && this.filteredSelectedCount() === visible.length;
  });

  readonly someFilteredSelected = computed<boolean>(() => {
    const count = this.filteredSelectedCount();
    const total = this.filteredCommits().length;
    return count > 0 && count < total;
  });

  readonly categoryCounts = computed<Record<LighthouseCategory, number>>(() => {
    const commits = this.allCommits();
    return {
      all: commits.length,
      performance: commits.filter((c) => c.category === 'performance').length,
      accessibility: commits.filter((c) => c.category === 'accessibility').length,
      'best-practices': commits.filter((c) => c.category === 'best-practices').length,
      seo: commits.filter((c) => c.category === 'seo').length,
      security: commits.filter((c) => c.category === 'security').length
    };
  });

  // =========================================================================
  // LOCAL HISTORY BROWSER SIGNALS & STATE
  // =========================================================================
  readonly history = signal<AuditHistorySession[]>([]);
  readonly isHistoryDrawerOpen = signal<boolean>(false);
  readonly historySearch = signal<string>('');
  readonly historyPhaseFilter = signal<'all' | 'static' | 'lhr'>('all');
  readonly historyToast = signal<string | null>(null);
  readonly hasMoreCloudAudits = signal<boolean>(false);
  readonly hasMoreCommits = signal<boolean>(false);

  readonly historyCount = computed<number>(() =>
    Math.max(this.history().length, this.firebase.cloudTotalAuditsCount() ?? 0)
  );
  readonly activeSessionId = computed<string | null>(() => this.session()?.id ?? null);

  readonly filteredHistory = computed<AuditHistorySession[]>(() => {
    let items = this.history();
    const phase = this.historyPhaseFilter();
    if (phase !== 'all') {
      items = items.filter((item) => item.runPhase === phase);
    }
    const q = this.historySearch().trim().toLowerCase();
    if (q) {
      items = items.filter((item) => {
        const repo = item.repoFullName.toLowerCase();
        const id = item.id.toLowerCase();
        const commitsMatch = item.session?.commits?.some(
          (c) => c.title.toLowerCase().includes(q) || c.ruleId.toLowerCase().includes(q)
        );
        return repo.includes(q) || id.includes(q) || Boolean(commitsMatch);
      });
    }
    return items;
  });

  constructor() {
    const savedTheme =
      typeof localStorage !== 'undefined'
        ? (localStorage.getItem('fresnel-theme') as 'light' | 'dark' | null)
        : null;
    if (savedTheme === 'dark' || savedTheme === 'light') {
      this.theme.set(savedTheme);
    }

    effect(() => {
      const activeTheme = this.theme();
      this.document?.documentElement?.setAttribute('data-theme', activeTheme);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('fresnel-theme', activeTheme);
      }
    });

    this.loadHistoryFromStorage();

    effect(() => {
      const ready = this.firebase.authReady();
      const user = this.firebase.user();

      if (!ready) return;

      if (user && user.emailVerified) {
        if (this.activeCloudUid === user.uid) return;
        this.activeCloudUid = user.uid;
        this.loadSyncedLocalIds(user.uid);

        void this.firebase
          .syncUserProfile(user, this.theme(), this.sound.soundEnabled())
          .then((remotePrefs) => {
            if (!remotePrefs) return;
            if (remotePrefs.theme === 'light' || remotePrefs.theme === 'dark') {
              this.theme.set(remotePrefs.theme);
            }
            if (typeof remotePrefs.soundEnabled === 'boolean') {
              this.sound.setSoundEnabled(remotePrefs.soundEnabled);
            }
          })
          .catch(() => {
            if (this.firebase.cloudSyncError()) {
              this.showHistoryToast(this.firebase.cloudSyncError()!);
            }
          });

        void this.loadInitialCloudAudits(user.uid, { refreshCount: true });
      } else {
        this.activeCloudUid = null;
        this.cloudAuditsCursor = null;
        this.hasMoreCloudAudits.set(false);
        this.syncedLocalIds.clear();
        this.clearAllSelectionTimers();
        this.lastSyncedSelections.clear();
      }
    });

    this.destroyRef.onDestroy(() => {
      this.stopPolling();
      this.clearAllSelectionTimers();
    });
  }

  private syncedIdsStorageKey(uid: string): string {
    return `fresnel_synced_audit_ids_v1_${uid}`;
  }

  private loadSyncedLocalIds(uid: string): void {
    this.syncedLocalIds.clear();
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(this.syncedIdsStorageKey(uid));
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed.slice(-200)) {
          if (typeof id === 'string' && id) {
            this.syncedLocalIds.add(id);
          }
        }
      }
    } catch {
      // Ignore malformed storage entries
    }
  }

  private markAuditSynced(uid: string, auditId: string): void {
    this.syncedLocalIds.add(auditId);
    if (typeof localStorage === 'undefined') return;
    try {
      const trimmed = Array.from(this.syncedLocalIds).slice(-200);
      localStorage.setItem(this.syncedIdsStorageKey(uid), JSON.stringify(trimmed));
    } catch {
      // Ignore storage quota errors
    }
  }

  private clearPersistedSyncedIds(uid: string | null): void {
    this.syncedLocalIds.clear();
    if (!uid || typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(this.syncedIdsStorageKey(uid));
    } catch {
      // Ignore storage errors
    }
  }

  private clearAllSelectionTimers(): void {
    for (const timer of this.selectionSyncTimers.values()) {
      clearTimeout(timer);
    }
    this.selectionSyncTimers.clear();
  }

  private selectionKey(ids: Iterable<string>): string {
    return Array.from(new Set(ids)).sort().join(',');
  }

  private async loadInitialCloudAudits(
    uid: string,
    options?: { refreshCount?: boolean }
  ): Promise<void> {
    this.cloudAuditsCursor = null;
    this.hasMoreCloudAudits.set(false);
    const shouldFetchCount =
      options?.refreshCount === true || this.firebase.cloudTotalAuditsCount() === null;
    try {
      const phase = this.historyPhaseFilter();
      const pagePromise = this.firebase.fetchUserAuditsPage(uid, {
        pageSize: 10,
        phaseFilter: phase
      });
      const [page] = shouldFetchCount
        ? await Promise.all([pagePromise, this.firebase.fetchUserAuditsCount(uid, 'all')])
        : [await pagePromise];

      this.cloudAuditsCursor = page.nextCursor;
      this.hasMoreCloudAudits.set(page.hasMore);
      for (const cloudItem of page.items) {
        this.markAuditSynced(uid, cloudItem.id);
        this.lastSyncedSelections.set(
          cloudItem.id,
          this.selectionKey(cloudItem.selectedCommitIds ?? [])
        );
      }
      this.mergeCloudAudits(page.items);

      if (phase === 'all') {
        const cloudIds = new Set(page.items.map((c) => c.id));
        const localUnsynced = this.history()
          .filter(
            (item) =>
              !cloudIds.has(item.id) &&
              !this.syncedLocalIds.has(item.id) &&
              (item.session?.commits?.length ?? 0) > 0
          )
          .slice(0, 10);
        if (localUnsynced.length > 0) {
          void this.firebase
            .saveAuditsBatchToCloud(uid, localUnsynced)
            .then((handledIds) => {
              for (const id of handledIds) {
                this.markAuditSynced(uid, id);
              }
            })
            .catch(() => {
              if (this.firebase.cloudSyncError()) {
                this.showHistoryToast(this.firebase.cloudSyncError()!);
              }
            });
        }
      }
    } catch {
      if (this.firebase.cloudSyncError()) {
        this.showHistoryToast(this.firebase.cloudSyncError()!);
      }
    }
  }

  setHistoryPhaseFilter(phase: 'all' | 'static' | 'lhr'): void {
    if (this.historyPhaseFilter() === phase) return;
    this.historyPhaseFilter.set(phase);
    const user = this.firebase.user();
    if (user?.emailVerified && (this.hasMoreCloudAudits() || phase !== 'all')) {
      void this.loadInitialCloudAudits(user.uid, { refreshCount: false });
    }
  }

  async loadMoreCloudAudits(): Promise<void> {
    const user = this.firebase.user();
    if (!user?.emailVerified || !this.cloudAuditsCursor || this.firebase.isLoadingMoreAudits()) {
      return;
    }
    try {
      const page = await this.firebase.fetchUserAuditsPage(user.uid, {
        pageSize: 10,
        phaseFilter: this.historyPhaseFilter(),
        cursor: this.cloudAuditsCursor
      });
      this.cloudAuditsCursor = page.nextCursor;
      this.hasMoreCloudAudits.set(page.hasMore);
      this.mergeCloudAudits(page.items);
    } catch {
      if (this.firebase.cloudSyncError()) {
        this.showHistoryToast(this.firebase.cloudSyncError()!);
      }
    }
  }

  setTheme(nextTheme: 'light' | 'dark'): void {
    this.theme.set(nextTheme);
    const user = this.firebase.user();
    if (user?.emailVerified) {
      void this.firebase.updateUserPreferences(user.uid, { theme: nextTheme }).catch(() => {
        if (this.firebase.cloudSyncError()) {
          this.showHistoryToast(this.firebase.cloudSyncError()!);
        }
      });
    }
  }

  toggleTheme(): void {
    const nextTheme: 'light' | 'dark' = this.theme() === 'light' ? 'dark' : 'light';
    this.setTheme(nextTheme);
  }

  transitionToStep(nextStep: FlowStep): void {
    if (this.step() === nextStep) return;
    if (nextStep !== 3 && nextStep !== 7) {
      this.webhooks.closeScreen();
    }
    this.isTransitioning.set(true);
    setTimeout(() => {
      this.step.set(nextStep);
      this.isTransitioning.set(false);
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }, 240);
  }

  private async buildAuthHeaders(): Promise<HttpHeaders> {
    const token = await this.firebase.getIdToken();
    return token ? new HttpHeaders({ Authorization: `Bearer ${token}` }) : new HttpHeaders();
  }

  private extractHttpError(err: unknown, fallback: string): string {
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

  async startAudit(repoUrl: string, mode: AuditMode = 'live'): Promise<void> {
    this.stopPolling();
    this.hasPlayedScanningCue = false;
    this.hasPlayedReportCue = false;
    this.sound.initAudioContext();
    this.mode.set(mode);
    this.isPatchDrawerOpen.set(false);

    try {
      const headers = await this.buildAuthHeaders();
      const response = await firstValueFrom(
        this.http.post<AuditSession>(
          '/api/audit/start',
          {
            repoUrl: mode === 'demo' ? 'https://github.com/fresnel-sandbox/lumina-web-app' : repoUrl,
            mode,
            branch: 'main',
            categories: ['performance', 'accessibility', 'best-practices', 'seo', 'security']
          },
          { headers }
        )
      );

      this.session.set(response);
      this.transitionToStep(2);

      this.pollTimer = setInterval(() => {
        void this.pollStatus();
      }, 680);
    } catch (err) {
      this.showHistoryToast(
        this.extractHttpError(err, 'Unable to start audit. Sign in with Google for live audits.')
      );
    }
  }

  openLighthouseJsonStep(): void {
    this.isPatchDrawerOpen.set(false);
    if (!this.lhrJsonInput()) {
      this.loadSampleLhrJson();
    }
    this.transitionToStep(5);
  }

  loadSampleLhrJson(): void {
    this.lhrJsonInput.set(DEFAULT_SAMPLE_LHR_JSON);
    this.lhrFileName.set('lighthouse-report-lhr.json (sample LHR)');
  }

  async startLhrAudit(): Promise<void> {
    this.stopPolling();
    this.hasPlayedScanningCue = false;
    this.hasPlayedReportCue = false;
    this.sound.initAudioContext();
    this.isPatchDrawerOpen.set(false);
    const currentId = this.session()?.id || 'demo';

    try {
      const headers = await this.buildAuthHeaders();
      const response = await firstValueFrom(
        this.http.post<AuditSession>(
          `/api/audit/${currentId}/lhr-start`,
          {
            lhrJson: this.lhrJsonInput() || DEFAULT_SAMPLE_LHR_JSON
          },
          { headers }
        )
      );

      this.session.set(response);
      this.transitionToStep(6);

      this.pollTimer = setInterval(() => {
        void this.pollStatus();
      }, 680);
    } catch (err) {
      this.showHistoryToast(
        this.extractHttpError(err, 'Unable to start Lighthouse JSON analysis.')
      );
    }
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollStatus(): Promise<void> {
    const current = this.session();
    if (!current) return;

    try {
      const updated = await firstValueFrom(
        this.http.get<AuditSession>(`/api/audit/${current.id}/status`)
      );
      this.session.set(updated);

      const isScanningDone =
        updated.progressPercent >= 18 ||
        (updated.steps && updated.steps.length >= 2) ||
        updated.status === 'completed';

      if (isScanningDone && !this.hasPlayedScanningCue) {
        this.hasPlayedScanningCue = true;
        this.sound.playScanningCompleteCue();
      }

      if (updated.status === 'completed') {
        if (updated.cloudManagedAgent?.error && updated.commits.length === 0) {
          this.showHistoryToast(updated.cloudManagedAgent.error);
        }
        if (!this.hasPlayedReportCue) {
          this.hasPlayedReportCue = true;
          this.sound.playReportReadyCue();
        }
        this.stopPolling();
        setTimeout(() => {
          if (this.step() === 2) {
            this.prepareReportState(updated);
            this.transitionToStep(3);
          } else if (this.step() === 6) {
            this.prepareReportState(updated);
            this.transitionToStep(7);
          }
        }, 650);
      }
    } catch (err) {
      this.stopPolling();
      console.error(
        'Status poll error:',
        err instanceof Error
          ? err
          : new Error(
              err instanceof Object && 'message' in err
                ? String((err as { message: unknown }).message)
                : String(err)
            )
      );
    }
  }

  async skipToReport(): Promise<void> {
    const current = this.session();
    if (!current || (current.mode !== 'demo' && this.mode() !== 'demo')) return;
    this.stopPolling();

    const updated = await firstValueFrom(
      this.http.post<AuditSession>(`/api/audit/${current.id}/fast-forward`, {})
    );
    this.session.set(updated);
    if (!this.hasPlayedScanningCue) {
      this.hasPlayedScanningCue = true;
    }
    if (!this.hasPlayedReportCue) {
      this.hasPlayedReportCue = true;
      this.sound.playReportReadyCue();
    }
    this.prepareReportState(updated);
    this.transitionToStep(updated.runPhase === 'lhr' ? 7 : 3);
  }

  private prepareReportState(sessionData: AuditSession): void {
    const allIds = new Set(sessionData.commits.map((c) => c.id));
    this.selectedCommitIds.set(allIds);
    const firstId = sessionData.commits[0]?.id;
    this.expandedDiffIds.set(firstId ? new Set([firstId]) : new Set());
    this.categoryFilter.set('all');
    this.prResult.set(sessionData.pr ?? null);
    void this.refreshPatchBundle();
    this.saveSessionToHistory(sessionData, allIds);
    const webhookEvent = sessionData.runPhase === 'lhr' ? 'lhr.completed' : 'audit.completed';
    void this.webhooks
      .dispatchEventForSession(webhookEvent, sessionData, allIds)
      .then((summary) => {
        if (summary.sent > 0) {
          this.showHistoryToast(
            summary.failed === 0
              ? `Notified ${summary.succeeded} CI/CD webhook${summary.succeeded === 1 ? '' : 's'}`
              : `Webhooks: ${summary.succeeded} sent, ${summary.failed} failed`
          );
        }
      });
  }

  toggleCommitSelection(commitId: string): void {
    const next = new Set(this.selectedCommitIds());
    if (next.has(commitId)) {
      next.delete(commitId);
    } else {
      next.add(commitId);
    }
    this.selectedCommitIds.set(next);
    void this.refreshPatchBundle();
    const cur = this.session();
    if (cur) {
      this.updateSessionSelectionInHistory(cur.id, next);
    }
  }

  selectAllCommits(): void {
    const next = new Set(this.allCommits().map((c) => c.id));
    this.selectedCommitIds.set(next);
    void this.refreshPatchBundle();
    const cur = this.session();
    if (cur) {
      this.updateSessionSelectionInHistory(cur.id, next);
    }
  }

  clearAllCommits(): void {
    const next = new Set<string>();
    this.selectedCommitIds.set(next);
    void this.refreshPatchBundle();
    const cur = this.session();
    if (cur) {
      this.updateSessionSelectionInHistory(cur.id, next);
    }
  }

  toggleAllFilteredCommits(): void {
    const visible = this.filteredCommits();
    if (visible.length === 0) return;
    const next = new Set(this.selectedCommitIds());
    if (this.allFilteredSelected()) {
      for (const c of visible) {
        next.delete(c.id);
      }
    } else {
      for (const c of visible) {
        next.add(c.id);
      }
    }
    this.selectedCommitIds.set(next);
    void this.refreshPatchBundle();
    const cur = this.session();
    if (cur) {
      this.updateSessionSelectionInHistory(cur.id, next);
    }
  }

  toggleDiff(commitId: string): void {
    const next = new Set(this.expandedDiffIds());
    if (next.has(commitId)) {
      next.delete(commitId);
    } else {
      next.add(commitId);
    }
    this.expandedDiffIds.set(next);
  }

  toggleAllFilteredDiffs(): void {
    const visible = this.filteredCommits();
    if (visible.length === 0) return;
    const next = new Set(this.expandedDiffIds());
    if (this.allFilteredDiffsExpanded()) {
      for (const c of visible) {
        next.delete(c.id);
      }
    } else {
      for (const c of visible) {
        next.add(c.id);
      }
    }
    this.expandedDiffIds.set(next);
  }

  buildClientSidePatchFallback(): { filename: string; content: string } {
    const current = this.session();
    const selectedSet = this.selectedCommitIds();
    const chosen = (current?.commits ?? []).filter((c) => selectedSet.has(c.id));
    const suffix = current?.runPhase === 'lhr' ? 'lhr-fixes' : 'code-audit';
    const filename = `fresnel-${current?.repo?.repo || 'repository'}-${suffix}.patch`;
    const total = chosen.length;
    if (total === 0) {
      return { filename, content: '# No commits selected\n' };
    }
    const content = chosen
      .map((c, idx) =>
        [
          `From ${c.fullSha || c.sha} Mon Sep 17 00:00:00 2001`,
          `From: ${c.author || 'Fresnel <fresnel@noreplies.github.com>'}`,
          `Date: ${c.date || new Date().toUTCString()}`,
          `Subject: [PATCH ${idx + 1}/${total}] ${c.commitMessage || c.title}`,
          ``,
          c.summary,
          `---`,
          c.diff,
          `-- `,
          `2.47.0`,
          ``
        ].join('\n')
      )
      .join('\n');
    return { filename, content };
  }

  async refreshPatchBundle(): Promise<PatchBundle | null> {
    const current = this.session();
    if (!current) return null;

    try {
      const bundle = await firstValueFrom(
        this.http.post<PatchBundle>(`/api/audit/${current.id}/patch`, {
          selectedCommitIds: Array.from(this.selectedCommitIds())
        })
      );
      this.patchBundle.set(bundle);
      return bundle;
    } catch {
      const fallback = this.buildClientSidePatchFallback();
      const repoName = current.repo?.repo || 'repository';
      const localBundle: PatchBundle = {
        filename: fallback.filename,
        selectedCount: this.selectedCommitIds().size,
        patchContent: fallback.content,
        downloadUrl: '',
        instructions: {
          cloneCmd: `git clone ${current.repo?.url || `https://github.com/owner/${repoName}`}`,
          branchCmd: `git checkout -b fresnel/audit-fixes`,
          applyAmCmd: `git am --3way < ${fallback.filename}`,
          applyDiffCmd: `git apply ${fallback.filename}`,
          verifyCmd: `npm test`,
          pushCmd: `git push -u origin fresnel/audit-fixes`
        }
      };
      this.patchBundle.set(localBundle);
      return localBundle;
    }
  }

  openPatchGuideAndDownload(): void {
    this.isPatchDrawerOpen.set(true);
    const cached = this.patchBundle();
    if (cached && cached.patchContent) {
      this.triggerBrowserDownload(cached.filename, cached.patchContent, cached.downloadUrl);
    } else {
      const fallback = this.buildClientSidePatchFallback();
      this.triggerBrowserDownload(fallback.filename, fallback.content);
    }
    void this.refreshPatchBundle();
  }

  triggerBrowserDownload(filename: string, content: string, downloadUrl?: string): void {
    if (!this.document?.body) return;
    try {
      const blob = new Blob([content], { type: 'text/x-diff;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = this.document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      this.document.body.appendChild(anchor);
      anchor.click();
      setTimeout(() => {
        anchor.remove();
        URL.revokeObjectURL(url);
      }, 250);
    } catch {
      if (downloadUrl && downloadUrl.startsWith('/api/') && this.document?.body) {
        const fallbackAnchor = this.document.createElement('a');
        fallbackAnchor.href = downloadUrl;
        fallbackAnchor.download = filename;
        fallbackAnchor.style.display = 'none';
        this.document.body.appendChild(fallbackAnchor);
        fallbackAnchor.click();
        setTimeout(() => fallbackAnchor.remove(), 250);
      } else {
        this.showHistoryToast('Unable to download patch file.');
      }
    }
  }

  async createPullRequest(): Promise<void> {
    const current = this.session();
    if (!current || this.selectedCommitIds().size === 0) return;

    this.isCreatingPr.set(true);
    try {
      const pr = await firstValueFrom(
        this.http.post<PullRequestResult>(`/api/audit/${current.id}/pr`, {
          selectedCommitIds: Array.from(this.selectedCommitIds())
        })
      );
      this.prResult.set(pr);
      this.prCliMode.set('inline');
      this.saveSessionToHistory(current, this.selectedCommitIds(), pr, { prUpdateOnly: true });
      void this.webhooks
        .dispatchEventForSession('pr.created', current, this.selectedCommitIds(), pr)
        .then((summary) => {
          if (summary.sent > 0) {
            this.showHistoryToast(
              summary.failed === 0
                ? `Dispatched PR webhook (${summary.succeeded})`
                : `PR webhooks: ${summary.succeeded} sent, ${summary.failed} failed`
            );
          }
        });
      this.transitionToStep(4);
    } finally {
      this.isCreatingPr.set(false);
    }
  }

  // =========================================================================
  // LOCAL HISTORY BROWSER OPERATIONS
  // =========================================================================

  private loadHistoryFromStorage(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem('fresnel_audit_history_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.history.set(parsed);
        }
      }
    } catch (e) {
      console.warn('Failed to load audit history from localStorage:', e);
    }
  }

  private persistHistory(items: AuditHistorySession[]): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem('fresnel_audit_history_v1', JSON.stringify(items));
    } catch (e) {
      console.warn('Failed to save audit history to localStorage:', e);
    }
  }

  showHistoryToast(message: string): void {
    this.historyToast.set(message);
    setTimeout(() => {
      if (this.historyToast() === message) {
        this.historyToast.set(null);
      }
    }, 2800);
  }

  toggleHistoryDrawer(): void {
    this.isHistoryDrawerOpen.update((open) => !open);
  }

  openHistoryDrawer(): void {
    this.isHistoryDrawerOpen.set(true);
  }

  closeHistoryDrawer(): void {
    this.isHistoryDrawerOpen.set(false);
  }

  saveSessionToHistory(
    sessionData: AuditSession,
    selectedIds?: Set<string>,
    pr?: PullRequestResult | null,
    options?: { prUpdateOnly?: boolean }
  ): void {
    if (!sessionData || !sessionData.commits || sessionData.commits.length === 0) return;

    const breakdown: Record<string, number> = {};
    for (const c of sessionData.commits) {
      breakdown[c.category] = (breakdown[c.category] || 0) + 1;
    }

    const selectedList = selectedIds ? Array.from(selectedIds) : sessionData.commits.map((c) => c.id);

    const newHistoryItem: AuditHistorySession = {
      id: sessionData.id,
      savedAt: new Date().toISOString(),
      timestamp: Date.now(),
      repoFullName: sessionData.repo?.fullName || 'fresnel-sandbox/lumina-web-app',
      repoUrl: sessionData.repo?.url || '',
      mode: sessionData.mode,
      runPhase: sessionData.runPhase,
      totalCommits: sessionData.commits.length,
      selectedCount: selectedList.length,
      categoryBreakdown: breakdown,
      categoriesImproved: sessionData.categoriesImproved,
      lhrMeta: sessionData.lhrMeta,
      session: sessionData,
      selectedCommitIds: selectedList,
      prResult: pr ?? sessionData.pr ?? null
    };

    const currentList = this.history();
    const existingIndex = currentList.findIndex((h) => h.id === sessionData.id);

    let updatedList: AuditHistorySession[];
    if (existingIndex >= 0) {
      updatedList = [...currentList];
      updatedList[existingIndex] = {
        ...updatedList[existingIndex],
        ...newHistoryItem,
        timestamp: currentList[existingIndex].timestamp,
        savedAt: currentList[existingIndex].savedAt
      };
    } else {
      updatedList = [newHistoryItem, ...currentList].slice(0, 50);
    }

    this.history.set(updatedList);
    this.persistHistory(updatedList);

    const user = this.firebase.user();
    if (user?.emailVerified) {
      const targetItem =
        existingIndex >= 0 ? updatedList[existingIndex] : updatedList[0];
      if (targetItem) {
        const pendingTimer = this.selectionSyncTimers.get(targetItem.id);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          this.selectionSyncTimers.delete(targetItem.id);
        }
        const nextKey = this.selectionKey(selectedList);

        if (options?.prUpdateOnly && existingIndex >= 0 && pr && this.syncedLocalIds.has(targetItem.id)) {
          this.lastSyncedSelections.set(targetItem.id, nextKey);
          void this.firebase
            .updateAuditPrInCloud(
              user.uid,
              targetItem.id,
              selectedList,
              pr.headBranch || '',
              pr.title || '',
              targetItem.totalCommits
            )
            .then(() => {
              this.showHistoryToast('PR metadata saved to Firebase Firestore');
            })
            .catch(() => {
              if (this.firebase.cloudSyncError()) {
                this.showHistoryToast(this.firebase.cloudSyncError()!);
              }
            });
          return;
        }

        void this.firebase
          .saveAuditToCloud(user.uid, targetItem)
          .then((written) => {
            this.markAuditSynced(user.uid, targetItem.id);
            this.lastSyncedSelections.set(targetItem.id, nextKey);
            if (written) {
              this.showHistoryToast('Audit saved to Firebase Firestore');
            }
          })
          .catch(() => {
            if (this.firebase.cloudSyncError()) {
              this.showHistoryToast(this.firebase.cloudSyncError()!);
            }
          });
      }
    }
  }

  updateSessionSelectionInHistory(sessionId: string, selectedIds: Set<string>): void {
    const currentList = this.history();
    const idx = currentList.findIndex((h) => h.id === sessionId);
    if (idx >= 0) {
      const nextIds = Array.from(selectedIds);
      const updated = [...currentList];
      updated[idx] = {
        ...updated[idx],
        selectedCommitIds: nextIds,
        selectedCount: selectedIds.size
      };
      this.history.set(updated);
      this.persistHistory(updated);

      const user = this.firebase.user();
      if (user?.emailVerified) {
        const total = updated[idx].totalCommits;
        const uid = user.uid;
        const prevTimer = this.selectionSyncTimers.get(sessionId);
        if (prevTimer) {
          clearTimeout(prevTimer);
        }
        const timer = setTimeout(() => {
          this.selectionSyncTimers.delete(sessionId);
          const latest = this.history().find((h) => h.id === sessionId);
          if (!latest || this.activeCloudUid !== uid) return;
          const latestIds = latest.selectedCommitIds ?? nextIds;
          const key = this.selectionKey(latestIds);
          if (this.lastSyncedSelections.get(sessionId) === key) return;
          this.lastSyncedSelections.set(sessionId, key);
          void this.firebase
            .updateAuditSelectionInCloud(uid, sessionId, latestIds, latest.totalCommits ?? total)
            .catch(() => {
              this.lastSyncedSelections.delete(sessionId);
              if (this.firebase.cloudSyncError()) {
                this.showHistoryToast(this.firebase.cloudSyncError()!);
              }
            });
        }, 1000);
        this.selectionSyncTimers.set(sessionId, timer);
      }
    }
  }

  async loadSessionFromHistory(historyItem: AuditHistorySession): Promise<void> {
    this.stopPolling();
    this.isPatchDrawerOpen.set(false);
    this.isHistoryDrawerOpen.set(false);
    this.webhooks.closeScreen();
    this.cloudCommitsCursor = null;
    this.hasMoreCommits.set(false);

    let sessionToLoad = historyItem.session;
    const user = this.firebase.user();
    if (
      (!sessionToLoad.commits || sessionToLoad.commits.length === 0) &&
      historyItem.totalCommits > 0 &&
      user?.emailVerified
    ) {
      this.showHistoryToast(`Loading ${historyItem.repoFullName} commits from cloud...`);
      try {
        const page = await this.firebase.fetchAuditCommitsPage(user.uid, historyItem.id, {
          pageSize: 15
        });
        this.cloudCommitsCursor = page.nextCursor;
        this.hasMoreCommits.set(page.hasMore);
        if (page.commits.length > 0) {
          sessionToLoad = {
            ...sessionToLoad,
            commits: page.commits,
            totalCommits: Math.max(historyItem.totalCommits, page.commits.length)
          };
          if (!page.hasMore) {
            const updatedHistory = this.history().map((entry) =>
              entry.id === historyItem.id ? { ...entry, session: sessionToLoad } : entry
            );
            this.history.set(updatedHistory);
            this.persistHistory(updatedHistory);
          }
        }
      } catch {
        // Error already surfaced via FirebaseService.handleFirestoreError
      }
    }

    // Set the session object
    this.session.set(sessionToLoad);
    this.mode.set(sessionToLoad.mode);

    // Restore selected commits
    if (historyItem.selectedCommitIds && historyItem.selectedCommitIds.length > 0) {
      this.selectedCommitIds.set(new Set(historyItem.selectedCommitIds));
    } else {
      this.selectedCommitIds.set(new Set(sessionToLoad.commits.map((c) => c.id)));
    }

    // Expand first commit diff
    const firstId = sessionToLoad.commits[0]?.id;
    this.expandedDiffIds.set(firstId ? new Set([firstId]) : new Set());

    // Restore PR if exists
    this.prResult.set(historyItem.prResult ?? null);

    // Reset category filter and sync patch bundle with the restored session
    this.categoryFilter.set('all');
    void this.refreshPatchBundle();

    // Transition directly to the appropriate report view without re-running any scan:
    const targetStep: FlowStep = sessionToLoad.runPhase === 'lhr' ? 7 : 3;
    this.transitionToStep(targetStep);

    this.showHistoryToast(`Loaded report: ${historyItem.repoFullName}`);
  }

  async loadMoreCommits(): Promise<void> {
    const user = this.firebase.user();
    const current = this.session();
    if (
      !user?.emailVerified ||
      !current ||
      !this.cloudCommitsCursor ||
      this.firebase.isLoadingMoreCommits()
    ) {
      return;
    }

    try {
      const page = await this.firebase.fetchAuditCommitsPage(user.uid, current.id, {
        pageSize: 15,
        cursor: this.cloudCommitsCursor
      });
      this.cloudCommitsCursor = page.nextCursor;
      this.hasMoreCommits.set(page.hasMore);

      if (page.commits.length > 0) {
        const existingIds = new Set(current.commits.map((c) => c.id));
        const appended = page.commits.filter((c) => !existingIds.has(c.id));
        const mergedCommits = [...current.commits, ...appended];
        const updatedSession: AuditSession = {
          ...current,
          commits: mergedCommits,
          totalCommits: Math.max(current.totalCommits, mergedCommits.length)
        };
        this.session.set(updatedSession);

        if (!page.hasMore) {
          const updatedHistory = this.history().map((entry) =>
            entry.id === current.id ? { ...entry, session: updatedSession } : entry
          );
          this.history.set(updatedHistory);
          this.persistHistory(updatedHistory);
        }
      }
    } catch {
      if (this.firebase.cloudSyncError()) {
        this.showHistoryToast(this.firebase.cloudSyncError()!);
      }
    }
  }

  deleteHistorySession(sessionId: string, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    const currentList = this.history();
    const updated = currentList.filter((item) => item.id !== sessionId);
    this.history.set(updated);
    this.persistHistory(updated);
    this.showHistoryToast('Session removed from history');

    const pendingTimer = this.selectionSyncTimers.get(sessionId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.selectionSyncTimers.delete(sessionId);
    }
    this.lastSyncedSelections.delete(sessionId);
    this.syncedLocalIds.delete(sessionId);

    const user = this.firebase.user();
    if (user?.emailVerified) {
      this.markAuditRemovedFromSynced(user.uid);
      void this.firebase.deleteAuditFromCloud(user.uid, sessionId).catch(() => {
        if (this.firebase.cloudSyncError()) {
          this.showHistoryToast(this.firebase.cloudSyncError()!);
        }
      });
    }
  }

  private markAuditRemovedFromSynced(uid: string): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const trimmed = Array.from(this.syncedLocalIds).slice(-200);
      localStorage.setItem(this.syncedIdsStorageKey(uid), JSON.stringify(trimmed));
    } catch {
      // Ignore storage errors
    }
  }

  clearAllHistory(): void {
    this.history.set([]);
    this.persistHistory([]);
    this.cloudAuditsCursor = null;
    this.hasMoreCloudAudits.set(false);
    this.clearAllSelectionTimers();
    this.lastSyncedSelections.clear();
    const user = this.firebase.user();
    this.clearPersistedSyncedIds(user?.uid ?? null);
    this.showHistoryToast('All history cleared');

    if (user?.emailVerified) {
      void this.firebase.clearAllCloudAudits(user.uid).catch(() => {
        if (this.firebase.cloudSyncError()) {
          this.showHistoryToast(this.firebase.cloudSyncError()!);
        }
      });
    }
  }

  exportHistoryJson(): void {
    const jsonStr = JSON.stringify(this.history(), null, 2);
    const dateStr = new Date().toISOString().slice(0, 10);
    this.triggerBrowserDownload(`fresnel-audit-history-${dateStr}.json`, jsonStr);
    this.showHistoryToast('Exported audit history JSON');
  }

  importHistoryJson(jsonContent: string): boolean {
    try {
      const parsed = JSON.parse(jsonContent);
      if (!Array.isArray(parsed)) {
        this.showHistoryToast('Invalid history JSON file');
        return false;
      }
      const validItems: AuditHistorySession[] = parsed.filter(
        (item): item is AuditHistorySession =>
          item && typeof item.id === 'string' && item.session && Array.isArray(item.session.commits)
      );
      if (validItems.length === 0) {
        this.showHistoryToast('No valid audit sessions found in file');
        return false;
      }
      const existing = this.history();
      const existingIds = new Set(existing.map((h) => h.id));
      const newOnes = validItems.filter((item) => !existingIds.has(item.id));
      const merged = [...newOnes, ...existing].slice(0, 50);
      this.history.set(merged);
      this.persistHistory(merged);
      this.showHistoryToast(`Imported ${validItems.length} audit session(s)`);

      const user = this.firebase.user();
      if (user?.emailVerified && newOnes.length > 0) {
        const uid = user.uid;
        void this.firebase
          .saveAuditsBatchToCloud(uid, newOnes.slice(0, 10))
          .then((handledIds) => {
            for (const id of handledIds) {
              this.markAuditSynced(uid, id);
            }
          })
          .catch(() => {
            if (this.firebase.cloudSyncError()) {
              this.showHistoryToast(this.firebase.cloudSyncError()!);
            }
          });
      }
      return true;
    } catch {
      this.showHistoryToast('Failed to parse history JSON');
      return false;
    }
  }

  private mergeCloudAudits(cloudItems: AuditHistorySession[]): void {
    const localMap = new Map(this.history().map((item) => [item.id, item]));
    const mergedMap = new Map<string, AuditHistorySession>();

    for (const cloudItem of cloudItems) {
      const localItem = localMap.get(cloudItem.id);
      if (localItem && (localItem.session?.commits?.length ?? 0) > 0) {
        mergedMap.set(cloudItem.id, {
          ...localItem,
          selectedCommitIds: cloudItem.selectedCommitIds ?? localItem.selectedCommitIds,
          selectedCount: cloudItem.selectedCount ?? localItem.selectedCount,
          prResult: localItem.prResult ?? cloudItem.prResult ?? null
        });
      } else {
        mergedMap.set(cloudItem.id, cloudItem);
      }
    }

    for (const [id, localItem] of localMap.entries()) {
      if (!mergedMap.has(id)) {
        mergedMap.set(id, localItem);
      }
    }

    const merged = Array.from(mergedMap.values())
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 50);

    this.history.set(merged);
    this.persistHistory(merged);
  }

  async loadSampleDemoToHistory(): Promise<void> {
    try {
      const startRes = await firstValueFrom(
        this.http.post<AuditSession>('/api/audit/start', {
          repoUrl: 'https://github.com/fresnel-sandbox/lumina-web-app',
          mode: 'demo',
          branch: 'main',
          categories: ['performance', 'accessibility', 'best-practices', 'seo', 'security']
        })
      );
      const ffRes = await firstValueFrom(
        this.http.post<AuditSession>(`/api/audit/${startRes.id}/fast-forward`, {})
      );
      this.isPatchDrawerOpen.set(false);
      this.webhooks.closeScreen();
      this.session.set(ffRes);
      this.prepareReportState(ffRes);
      this.mode.set('demo');
      this.transitionToStep(3);
      this.closeHistoryDrawer();
      this.showHistoryToast('Loaded and saved sample demo report!');
    } catch (e) {
      console.error('Failed to load sample demo session:', e);
      this.showHistoryToast('Could not load sample demo report');
    }
  }
}


