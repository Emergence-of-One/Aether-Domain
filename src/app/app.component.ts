import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { AuditService } from './services/audit.service';
import { FresnelLogoComponent } from './components/fresnel-logo/fresnel-logo.component';
import { FederationHubComponent } from './components/federation-hub/federation-hub.component';
import { IssuesDonutChartComponent } from './components/issues-donut-chart/issues-donut-chart.component';
import { DriveChatbotComponent } from './components/drive-chatbot/drive-chatbot.component';
import { WebhookConfigComponent } from './components/webhook-config/webhook-config.component';
import { PipStudioComponent } from './components/pip-studio/pip-studio.component';
import { MiniPipOverlayComponent } from './components/mini-pip-overlay/mini-pip-overlay.component';
import { PipStudioService } from './services/pip-studio.service';
import { AuditHistorySession, LighthouseCategory } from './models/audit.model';

export interface CategoryTabItem {
  key: LighthouseCategory;
  label: string;
  contextBadge?: string;
}

export interface CategoryMetricCard {
  id: LighthouseCategory;
  label: string;
  commitsCount: number;
  selectedCount: number;
  coveragePercent: number;
  displayValue: number;
  isLhrScore: boolean;
  ringOffset: number;
  badgeLabel: string;
  isPass: boolean;
  isActive: boolean;
}

export interface AuditTimelineStage {
  id: 'scanning' | 'analyzing' | 'committing';
  stepNumber: number;
  label: string;
  sublabel: string;
  status: 'pending' | 'active' | 'completed';
}

export interface DiffLineItem {
  text: string;
  type: 'file' | 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
  oldLine: number | null;
  newLine: number | null;
  filePath?: string;
}

@Component({
  selector: 'app-root',
  imports: [
    ReactiveFormsModule,
    FresnelLogoComponent,
    FederationHubComponent,
    IssuesDonutChartComponent,
    DriveChatbotComponent,
    WebhookConfigComponent,
    PipStudioComponent,
    MiniPipOverlayComponent
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:keydown.escape)': 'onEscapeKey()',
    '(window:keydown.alt.p)': 'onAltPKey($event)',
    '(window:keydown.alt.m)': 'onAltMKey($event)'
  }
})
export class AppComponent {
  readonly audit = inject(AuditService);
  readonly pip = inject(PipStudioService);
  readonly repoUrl = signal<string>('');
  readonly repoUrlControl = new FormControl<string>('', { nonNullable: true });
  readonly lhrJsonControl = new FormControl<string>('', { nonNullable: true });
  readonly copiedKey = signal<string | null>(null);
  readonly activeView = signal<'chatbot' | 'audit' | 'federation' | 'pip'>('audit');
  readonly ctaEmailControl = new FormControl<string>('', { nonNullable: true });
  readonly ctaSubscribedEmail = signal<string | null>(null);
  readonly ctaEmailError = signal<string | null>(null);

  readonly userDisplayLabel = computed<string>(() => {
    const user = this.audit.firebase.user();
    if (!user) return '';
    const name = (user.displayName || user.email || 'Account').trim();
    return name.split(/\s+/)[0] || name;
  });

  async onGoogleSignIn(): Promise<void> {
    const user = await this.audit.firebase.signInWithGoogle();
    if (user) {
      this.audit.showHistoryToast(`Signed in as ${user.displayName || user.email || 'Google user'}`);
    } else if (this.audit.firebase.authError()) {
      this.audit.showHistoryToast(this.audit.firebase.authError()!);
    }
  }

  async onSignOut(): Promise<void> {
    await this.audit.firebase.signOutUser();
    this.audit.showHistoryToast('Signed out · using local browser storage');
  }

  onToggleSound(): void {
    this.audit.sound.toggleSound();
    const user = this.audit.firebase.user();
    if (user?.emailVerified) {
      void this.audit.firebase.updateUserPreferences(user.uid, {
        soundEnabled: this.audit.sound.soundEnabled()
      });
    }
  }

  focusRepoInput(): void {
    if (typeof document !== 'undefined') {
      const el = document.getElementById('repo-url-input');
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.focus();
      }
    }
  }

  onSubmitHomepageCta(): void {
    const email = this.ctaEmailControl.value.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      this.ctaEmailError.set('Please enter a valid email address.');
      return;
    }
    this.ctaEmailError.set(null);
    this.ctaSubscribedEmail.set(email);
    this.ctaEmailControl.setValue('');
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('fresnel_preview_email', email);
      }
    } catch {
      // ignore storage quota errors
    }
    this.audit.showHistoryToast('Saved locally for preview only — no email was sent');
  }

  clearPreviewCtaEmail(): void {
    this.ctaSubscribedEmail.set(null);
    this.ctaEmailError.set(null);
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem('fresnel_preview_email');
      }
    } catch {
      // ignore storage errors
    }
  }

  copySquarespaceCtaHtml(): void {
    const snippet = `<section class="fresnel-sq-cta" aria-labelledby="sq-cta-heading">
  <div class="fresnel-sq-cta__inner">
    <div class="fresnel-sq-cta__copy">
      <p class="fresnel-sq-cta__eyebrow">Performance &amp; Accessibility</p>
      <h2 id="sq-cta-heading" class="fresnel-sq-cta__title">Ship faster, accessible pages without guesswork.</h2>
      <p class="fresnel-sq-cta__desc">Get a prioritized technical audit and clean implementation plan before your next launch.</p>
    </div>
    <div class="fresnel-sq-cta__actions">
      <a class="fresnel-sq-cta__btn" href="/services">Explore Audit Services →</a>
    </div>
  </div>
</section>
<style>
  .fresnel-sq-cta{background:#0c0c0e;color:#f8f7f4;border:1.5px solid rgba(248,247,244,.16);padding:clamp(2rem,5vw,4rem);border-radius:4px;font-family:inherit}
  .fresnel-sq-cta__inner{max-width:1040px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:2rem}
  .fresnel-sq-cta__copy{max-width:600px}
  .fresnel-sq-cta__eyebrow{margin:0 0 .75rem;font-size:.75rem;letter-spacing:.14em;text-transform:uppercase;color:#ff4d00;font-weight:700}
  .fresnel-sq-cta__title{margin:0 0 .75rem;font-size:clamp(1.75rem,3.5vw,2.75rem);line-height:1.08;letter-spacing:-.03em;color:#f8f7f4;text-wrap:balance}
  .fresnel-sq-cta__desc{margin:0;font-size:1.05rem;line-height:1.6;color:rgba(248,247,244,.78)}
  .fresnel-sq-cta__btn{display:inline-flex;align-items:center;gap:.65rem;padding:1rem 2rem;background:#ff4d00;color:#0c0c0e;text-decoration:none;font-weight:800;font-size:.95rem;letter-spacing:.03em;text-transform:uppercase;border-radius:2px;white-space:nowrap;transition:background-color .15s ease,transform .15s ease}
  .fresnel-sq-cta__btn:hover,.fresnel-sq-cta__btn:focus-visible{background:#ff6b2b;transform:translateY(-1px)}
</style>`;
    this.copyText('squarespace-cta', snippet);
    this.audit.showHistoryToast('Copied Squarespace HTML & CSS CTA block');
  }

  constructor() {
    this.repoUrlControl.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe((value) => this.repoUrl.set(value));

    this.lhrJsonControl.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe((value) => this.audit.lhrJsonInput.set(value));

    effect(() => {
      const nextLhr = this.audit.lhrJsonInput();
      if (this.lhrJsonControl.value !== nextLhr) {
        this.lhrJsonControl.setValue(nextLhr, { emitEvent: false });
      }
    });

    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const paramUrl = (params.get('url') || params.get('target') || '').trim();
      if (paramUrl) {
        this.repoUrl.set(paramUrl);
        this.repoUrlControl.setValue(paramUrl, { emitEvent: false });
      }
      try {
        const savedPreviewEmail = window.localStorage.getItem('fresnel_preview_email');
        if (savedPreviewEmail) {
          this.ctaSubscribedEmail.set(savedPreviewEmail);
        }
      } catch {
        // ignore storage errors
      }
    }
  }

  readonly timelineStages = computed<AuditTimelineStage[]>(() => {
    const session = this.audit.session();
    const percent = session?.progressPercent ?? 0;
    const isCompleted = session?.status === 'completed' || percent >= 100;
    const stepCount = session?.steps?.length ?? 0;
    const currentStepIndex = session?.currentStep?.index ?? 0;
    const commitsCount = session?.commits?.length ?? 0;
    const isLhr = session?.runPhase === 'lhr';
    const totalCommits = session?.totalCommits ?? (isLhr ? 12 : 15);

    // Stage 1: Scanning
    let scanningStatus: 'pending' | 'active' | 'completed' = 'active';
    if (isCompleted || percent >= 18 || currentStepIndex >= 2 || stepCount >= 2) {
      scanningStatus = 'completed';
    }

    // Stage 2: Analyzing
    let analyzingStatus: 'pending' | 'active' | 'completed' = 'pending';
    if (isCompleted || percent >= 55 || currentStepIndex >= 7) {
      analyzingStatus = 'completed';
    } else if (scanningStatus === 'completed') {
      analyzingStatus = 'active';
    }

    // Stage 3: Committing
    let committingStatus: 'pending' | 'active' | 'completed' = 'pending';
    if (isCompleted) {
      committingStatus = 'completed';
    } else if (currentStepIndex >= 2 || percent >= 20) {
      committingStatus = 'active';
    }

    const scanningSublabel =
      scanningStatus === 'completed'
        ? (isLhr ? 'Report parsed & indexed' : 'Source tree & structure mapped')
        : (isLhr ? 'Parsing Lighthouse report JSON...' : 'Inspecting repository source...');

    const analyzingSublabel =
      analyzingStatus === 'completed'
        ? (isLhr ? 'Failing audits & selectors resolved' : '5 categories evaluated')
        : analyzingStatus === 'active'
          ? (isLhr ? 'Matching audits to DOM selectors...' : 'Evaluating Lighthouse rules...')
          : 'Pending scan completion';

    const committingSublabel =
      committingStatus === 'completed'
        ? `${commitsCount || totalCommits} atomic commits synthesized`
        : committingStatus === 'active'
          ? `${commitsCount} of ${totalCommits} commits synthesized`
          : 'Awaiting analysis findings';

    return [
      {
        id: 'scanning',
        stepNumber: 1,
        label: 'Scanning',
        sublabel: scanningSublabel,
        status: scanningStatus
      },
      {
        id: 'analyzing',
        stepNumber: 2,
        label: 'Analyzing',
        sublabel: analyzingSublabel,
        status: analyzingStatus
      },
      {
        id: 'committing',
        stepNumber: 3,
        label: 'Committing',
        sublabel: committingSublabel,
        status: committingStatus
      }
    ];
  });

  showChatbot(): void {
    this.activeView.set('chatbot');
  }

  showFederation(): void {
    this.activeView.set('federation');
  }

  showAudit(): void {
    this.activeView.set('audit');
  }

  showPip(): void {
    this.activeView.set('pip');
  }

  toggleView(): void {
    this.activeView.update((current) => (current === 'federation' ? 'audit' : 'federation'));
  }

  onAuditRepoFromFederation(repoUrl: string): void {
    this.repoUrl.set(repoUrl);
    this.repoUrlControl.setValue(repoUrl, { emitEvent: false });
    this.activeView.set('audit');
    this.audit.transitionToStep(1);
  }

  onDonutCategorySelected(category: LighthouseCategory): void {
    this.audit.categoryFilter.set(category);
  }

  readonly allCategories: CategoryTabItem[] = [
    { key: 'all', label: 'All' },
    { key: 'performance', label: 'Performance' },
    { key: 'accessibility', label: 'Accessibility' },
    { key: 'best-practices', label: 'Best practices' },
    { key: 'seo', label: 'SEO' },
    {
      key: 'security',
      label: 'Web application security findings',
      contextBadge: 'Light'
    }
  ];

  /**
   * Excludes 'security' (Web application security findings) when running the
   * Lighthouse-specific JSON report audit (Run 2), since Lighthouse does not include it.
   */
  readonly visibleCategories = computed<CategoryTabItem[]>(() => {
    const isLhrRun = this.audit.session()?.runPhase === 'lhr';
    if (isLhrRun) {
      return this.allCategories.filter((cat) => cat.key !== 'security');
    }
    return this.allCategories;
  });

  readonly categoriesImprovedList = computed(() => {
    const session = this.audit.session();
    if (!session) return [];
    if (session.categoriesImproved && session.categoriesImproved.length > 0) {
      return session.categoriesImproved;
    }
    const commits = session.commits ?? [];
    const isLhr = session.runPhase === 'lhr';
    const base = [
      { id: 'performance', label: 'Performance' },
      { id: 'accessibility', label: 'Accessibility' },
      { id: 'best-practices', label: 'Best practices' },
      { id: 'seo', label: 'SEO' },
      ...(isLhr ? [] : [{ id: 'security', label: 'Web application security findings (light)' }])
    ];
    return base
      .map((item) => {
        const count = commits.filter((c) => c.category === item.id).length;
        return {
          id: item.id,
          label: item.label,
          improved: count > 0,
          commitsCount: count
        };
      })
      .filter((item) => item.improved);
  });

  readonly categoryMetricCards = computed<CategoryMetricCard[]>(() => {
    const items = this.categoriesImprovedList();
    const session = this.audit.session();
    const selectedIds = this.audit.selectedCommitIds();
    const activeFilter = this.audit.categoryFilter();
    const commits = session?.commits ?? [];
    const lhrScores = session?.lhrMeta?.categoryScores ?? {};
    const isLhrPhase = session?.runPhase === 'lhr';
    const circumference = 2 * Math.PI * 32;

    return items.map((item) => {
      const catId = item.id as LighthouseCategory;
      const catCommits = commits.filter((c) => c.category === item.id);
      const commitsCount = catCommits.length || item.commitsCount;
      const selectedCount = catCommits.filter((c) => selectedIds.has(c.id)).length;
      const coveragePercent =
        commitsCount > 0 ? Math.round((selectedCount / commitsCount) * 100) : 0;

      const rawLhrScore = isLhrPhase ? lhrScores[item.id] : undefined;
      const hasLhrScore = typeof rawLhrScore === 'number' && Number.isFinite(rawLhrScore);
      const displayValue = hasLhrScore ? Math.max(0, Math.min(100, Math.round(rawLhrScore))) : coveragePercent;
      const ringOffset = Number((circumference * (1 - displayValue / 100)).toFixed(2));
      const isAllSelected = commitsCount > 0 && selectedCount === commitsCount;

      return {
        id: catId,
        label: item.id === 'security' ? 'Security (Light)' : item.label,
        commitsCount,
        selectedCount,
        coveragePercent,
        displayValue,
        isLhrScore: hasLhrScore,
        ringOffset,
        badgeLabel: isAllSelected
          ? 'Pass'
          : selectedCount > 0
            ? `${selectedCount}/${commitsCount} ready`
            : 'Excluded',
        isPass: isAllSelected,
        isActive: activeFilter === catId
      };
    });
  });

  toggleCategoryMetricCard(category: LighthouseCategory): void {
    const current = this.audit.categoryFilter();
    this.audit.categoryFilter.set(current === category ? 'all' : category);
  }

  readonly currentPrCliCommand = computed<string>(() => {
    const pr = this.audit.prResult();
    if (!pr) return '';
    return this.audit.prCliMode() === 'inline'
      ? pr.terminalCommand ?? ''
      : pr.shortTerminalCommand ?? '';
  });

  async onStartLiveAudit(): Promise<void> {
    const url =
      this.repoUrl().trim() || 'https://github.com/fresnel-sandbox/lumina-web-app';
    await this.audit.startAudit(url, 'live');
  }

  async onStartDemoAudit(): Promise<void> {
    const demoUrl = 'https://github.com/fresnel-sandbox/lumina-web-app';
    this.repoUrl.set(demoUrl);
    this.repoUrlControl.setValue(demoUrl, { emitEvent: false });
    await this.audit.startAudit(demoUrl, 'demo');
  }

  async onAuditAethernex(): Promise<void> {
    const targetUrl = 'https://aethernex.ai.studio/';
    this.repoUrl.set(targetUrl);
    this.repoUrlControl.setValue(targetUrl, { emitEvent: false });
    await this.audit.startAudit(targetUrl, 'live');
  }

  onLhrFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) return;
    this.audit.lhrFileName.set(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        this.audit.lhrJsonInput.set(reader.result);
      }
    };
    reader.readAsText(file);
  }

  async onStartLhrAudit(): Promise<void> {
    await this.audit.startLhrAudit();
  }

  onBack(): void {
    if (this.audit.webhooks.isWebhookScreenOpen()) {
      this.audit.webhooks.closeScreen();
      return;
    }
    const current = this.audit.step();
    if (current === 2) {
      this.audit.stopPolling();
      this.audit.transitionToStep(1);
    } else if (current === 3) {
      this.audit.transitionToStep(1);
    } else if (current === 4) {
      this.audit.transitionToStep(this.audit.session()?.runPhase === 'lhr' ? 7 : 3);
    } else if (current === 5) {
      this.audit.transitionToStep(3);
    } else if (current === 6) {
      this.audit.stopPolling();
      this.audit.transitionToStep(5);
    } else if (current === 7) {
      this.audit.transitionToStep(5);
    }
  }

  isSelected(commitId: string): boolean {
    return this.audit.selectedCommitIds().has(commitId);
  }

  private readonly diffLineCache = new Map<string, DiffLineItem[]>();

  isDiffExpanded(commitId: string): boolean {
    return this.audit.expandedDiffIds().has(commitId);
  }

  splitDiffLines(diff: string): DiffLineItem[] {
    if (!diff || !diff.trim()) return [];
    const cached = this.diffLineCache.get(diff);
    if (cached) return cached;

    let oldLineNum = 0;
    let newLineNum = 0;
    const items: DiffLineItem[] = [];

    for (const line of diff.split('\n')) {
      if (line.startsWith('diff --git ')) {
        const fileMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
        items.push({
          text: line,
          type: 'file',
          filePath: fileMatch ? fileMatch[2] : line.replace('diff --git ', ''),
          oldLine: null,
          newLine: null
        });
      } else if (
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('new file mode') ||
        line.startsWith('deleted file mode')
      ) {
        items.push({ text: line, type: 'meta', oldLine: null, newLine: null });
      } else if (line.startsWith('@@')) {
        const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunkMatch) {
          oldLineNum = Number(hunkMatch[1]);
          newLineNum = Number(hunkMatch[2]);
        }
        items.push({ text: line, type: 'hunk', oldLine: null, newLine: null });
      } else if (line.startsWith('+')) {
        items.push({
          text: line,
          type: 'add',
          oldLine: null,
          newLine: newLineNum > 0 ? newLineNum++ : null
        });
      } else if (line.startsWith('-')) {
        items.push({
          text: line,
          type: 'del',
          oldLine: oldLineNum > 0 ? oldLineNum++ : null,
          newLine: null
        });
      } else {
        items.push({
          text: line,
          type: 'ctx',
          oldLine: oldLineNum > 0 ? oldLineNum++ : null,
          newLine: newLineNum > 0 ? newLineNum++ : null
        });
      }
    }

    if (this.diffLineCache.size > 80) {
      this.diffLineCache.clear();
    }
    this.diffLineCache.set(diff, items);
    return items;
  }

  toCurlyQuotes(rawText: string | undefined | null): string {
    if (!rawText) return '';
    return rawText
      .replace(/(\w)'(\w)/g, '$1’$2')
      .replace(/(^|[\s(\[{<—–-])"(\S)/g, '$1“$2')
      .replace(/"/g, '”')
      .replace(/(^|[\s(\[{<—–-])'(\S)/g, '$1‘$2')
      .replace(/'/g, '’');
  }

  plainText(rawText: string | undefined | null): string {
    if (!rawText) return '';
    const cleaned = rawText
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      .replace(/\*\*+/g, '')
      .replace(/__+/g, '')
      .replace(/`+/g, '')
      .replace(/(^|\s)\*+(\S)/g, '$1$2')
      .replace(/(\S)\*+(\s|$|[.,!?;:])/g, '$1$2')
      .replace(/^\s*#{1,6}\s+/gm, '')
      .replace(/^\s*[-*•]\s+/gm, '')
      .replace(/\b(?:powered\s+by|using|via|on|in)\s+(?:GCP\s+project\s+)?(?:Gemini\s*4\s*Argon(?:\s*EAP)?|gemini-4-argon|gemini-3\.8-flash|antigravity-[a-zA-Z0-9._-]+|phantom-gdemo-1)\b/gi, '')
      .replace(/\bGemini\s*4\s*Argon(?:\s*EAP)?\b/gi, '')
      .replace(/\b(?:gemini-4-argon|gemini-3\.8-flash)\b/gi, '')
      .replace(/\bantigravity-[a-zA-Z0-9._-]+\b/gi, '')
      .replace(/\bphantom-gdemo-1\b/gi, '')
      .replace(/\binteractions\/[a-zA-Z0-9._-]+\b/gi, '')
      .replace(/\/v1beta\/interactions\b/gi, '')
      .replace(/\/workspace\/[a-zA-Z0-9._-]+\//g, '')
      .replace(/\/workspace\b/g, 'the repository')
      .replace(/@import\s+font\s+stylesheets/gi, '@import stylesheets')
      .replace(/\bwith\s+display=swap\b/gi, 'with font-display:swap')
      .replace(/\(\s*\)/g, '')
      .replace(/\s+(?:using|on|via|with)\s*(?=[.,!?;:]|$)/gi, '')
      .replace(/\s+([.,!?;:])/g, '$1')
      .replace(/([a-z0-9%"'’”\]}>])([.!?])(["'‘“(\[{]*[A-Z])/g, '$1$2 $3')
      .replace(/([A-Z]{2,})([.!?])(["'‘“(\[{]*[A-Z])/g, '$1$2 $3')
      .replace(/\s+/g, ' ')
      .trim();
    return this.toCurlyQuotes(cleaned);
  }

  imperativeHeadline(rawText: string | undefined | null): string {
    const cleaned = this.plainText(rawText).replace(/[.!?]+$/, '').trim();
    if (!cleaned) return '';
    const map: Record<string, string> = {
      reading: 'Read',
      reads: 'Read',
      read: 'Read',
      inspecting: 'Inspect',
      inspects: 'Inspect',
      inspected: 'Inspect',
      scanning: 'Scan',
      scans: 'Scan',
      scanned: 'Scan',
      mapping: 'Map',
      maps: 'Map',
      mapped: 'Map',
      preparing: 'Prepare',
      prepares: 'Prepare',
      prepared: 'Prepare',
      parsing: 'Parse',
      parses: 'Parse',
      parsed: 'Parse',
      cloning: 'Clone',
      clones: 'Clone',
      cloned: 'Clone',
      classifying: 'Classify',
      classifies: 'Classify',
      classified: 'Classify',
      clearing: 'Clear',
      clears: 'Clear',
      cleared: 'Clear',
      closing: 'Close',
      closes: 'Close',
      closed: 'Close',
      adding: 'Add',
      adds: 'Add',
      added: 'Add',
      converting: 'Convert',
      converts: 'Convert',
      converted: 'Convert',
      replacing: 'Replace',
      replaces: 'Replace',
      replaced: 'Replace',
      splitting: 'Split',
      splits: 'Split',
      fixing: 'Fix',
      fixes: 'Fix',
      fixed: 'Fix',
      enforcing: 'Enforce',
      enforces: 'Enforce',
      enforced: 'Enforce',
      removing: 'Remove',
      removes: 'Remove',
      removed: 'Remove',
      validating: 'Validate',
      validates: 'Validate',
      validated: 'Validate',
      raising: 'Raise',
      raises: 'Raise',
      raised: 'Raise',
      generating: 'Generate',
      generates: 'Generate',
      generated: 'Generate',
      auditing: 'Audit',
      audits: 'Audit',
      audited: 'Audit',
      analyzing: 'Analyze',
      analyzes: 'Analyze',
      analyzed: 'Analyze',
      checking: 'Check',
      checks: 'Check',
      checked: 'Check',
      updating: 'Update',
      updates: 'Update',
      updated: 'Update',
      optimizing: 'Optimize',
      optimizes: 'Optimize',
      optimized: 'Optimize',
      securing: 'Secure',
      secures: 'Secure',
      secured: 'Secure',
      sanitizing: 'Sanitize',
      sanitizes: 'Sanitize',
      sanitized: 'Sanitize'
    };
    const m = cleaned.match(/^([A-Za-z]+)(\b[\s\S]*)$/);
    if (!m) return cleaned;
    const lower = m[1].toLowerCase();
    if (map[lower]) {
      return `${map[lower]}${m[2]}`;
    }
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }

  detailTense(
    rawText: string | undefined | null,
    mode: 'active' | 'done' = 'done',
    maxChars = 240
  ): string {
    const shortened = this.cleanSentences(rawText, maxChars);
    if (!shortened) return '';
    const thirdToPast: Record<string, string> = {
      adds: 'added',
      converts: 'converted',
      replaces: 'replaced',
      splits: 'split',
      fixes: 'fixed',
      enforces: 'enforced',
      removes: 'removed',
      validates: 'validated',
      raises: 'raised',
      generates: 'generated',
      creates: 'created',
      updates: 'updated',
      improves: 'improved',
      eliminates: 'eliminated',
      reduces: 'reduced',
      prevents: 'prevented',
      ensures: 'ensured',
      restores: 'restored',
      wires: 'wired',
      injects: 'injected',
      applies: 'applied',
      sets: 'set',
      wraps: 'wrapped',
      moves: 'moved',
      defers: 'deferred',
      preloads: 'preloaded',
      sanitizes: 'sanitized',
      escapes: 'escaped',
      blocks: 'blocked',
      restricts: 'restricted',
      hardens: 'hardened',
      reads: 'read',
      inspects: 'inspected',
      scans: 'scanned',
      maps: 'mapped',
      prepares: 'prepared',
      parses: 'parsed',
      traces: 'traced',
      correlates: 'correlated',
      identifies: 'identified',
      clones: 'cloned',
      classifies: 'classified',
      clears: 'cleared',
      closes: 'closed'
    };
    const baseToPast: Record<string, string> = {
      add: 'Added',
      convert: 'Converted',
      replace: 'Replaced',
      split: 'Split',
      fix: 'Fixed',
      enforce: 'Enforced',
      clone: 'Cloned',
      classify: 'Classified',
      clear: 'Cleared',
      close: 'Closed',
      remove: 'Removed',
      validate: 'Validated',
      raise: 'Raised',
      generate: 'Generated',
      create: 'Created',
      update: 'Updated',
      improve: 'Improved',
      eliminate: 'Eliminated',
      reduce: 'Reduced',
      prevent: 'Prevented',
      ensure: 'Ensured',
      restore: 'Restored',
      wire: 'Wired',
      inject: 'Injected',
      apply: 'Applied',
      set: 'Set',
      wrap: 'Wrapped',
      move: 'Moved',
      defer: 'Deferred',
      preload: 'Preloaded',
      sanitize: 'Sanitized',
      escape: 'Escaped',
      block: 'Blocked',
      restrict: 'Restricted',
      harden: 'Hardened',
      read: 'Read',
      inspect: 'Inspected',
      scan: 'Scanned',
      map: 'Mapped',
      prepare: 'Prepared',
      parse: 'Parsed',
      trace: 'Traced',
      correlate: 'Correlated',
      identify: 'Identified'
    };
    const baseToIng: Record<string, string> = {
      read: 'Reading',
      inspect: 'Inspecting',
      scan: 'Scanning',
      map: 'Mapping',
      prepare: 'Preparing',
      parse: 'Parsing',
      add: 'Adding',
      convert: 'Converting',
      replace: 'Replacing',
      split: 'Splitting',
      fix: 'Fixing',
      enforce: 'Enforcing',
      remove: 'Removing',
      validate: 'Validating',
      raise: 'Raising',
      generate: 'Generating',
      trace: 'Tracing',
      correlate: 'Correlating',
      identify: 'Identifying'
    };

    let result = shortened.replace(
      /\b(and|or|,)\s+([a-z]+s)\b/gi,
      (full, conj, verb) => {
        const mapped = thirdToPast[verb.toLowerCase()];
        return mapped ? `${conj} ${mapped}` : full;
      }
    );

    const m = result.match(/^([A-Za-z]+)(\b[\s\S]*)$/);
    if (!m) return result;
    const firstLower = m[1].toLowerCase();
    const rest = m[2];
    if (thirdToPast[firstLower]) {
      const p = thirdToPast[firstLower];
      return p.charAt(0).toUpperCase() + p.slice(1) + rest;
    }
    if (mode === 'active' && baseToIng[firstLower]) {
      return `${baseToIng[firstLower]}${rest}`;
    }
    if (baseToPast[firstLower]) {
      return `${baseToPast[firstLower]}${rest}`;
    }
    return result;
  }

  cleanSentences(rawText: string | undefined | null, maxChars = 240): string {
    const cleaned = this.plainText(rawText);
    if (!cleaned) return '';
    const sentences = cleaned
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (sentences.length === 0) return '';

    let result = '';
    for (const s of sentences) {
      const norm = /[.!?]$/.test(s) ? s : `${s}.`;
      if (!result) {
        result = norm;
      } else if (result.length + 1 + norm.length <= maxChars) {
        result = `${result} ${norm}`;
      } else {
        break;
      }
    }
    return result;
  }

  copyText(key: string, text: string): void {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(text);
      this.copiedKey.set(key);
      setTimeout(() => {
        if (this.copiedKey() === key) {
          this.copiedKey.set(null);
        }
      }, 1500);
    }
  }

  onEscapeKey(): void {
    if (this.pip.settingsOpen()) {
      this.pip.settingsOpen.set(false);
    } else if (this.audit.isHistoryDrawerOpen()) {
      this.audit.closeHistoryDrawer();
    } else if (this.audit.webhooks.isWebhookScreenOpen()) {
      this.audit.webhooks.closeScreen();
    }
  }

  private isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return target.isContentEditable;
  }

  onAltPKey(event: Event): void {
    if (event instanceof KeyboardEvent && !event.repeat && !this.isEditableTarget(event.target)) {
      event.preventDefault();
      void this.pip.togglePip();
    }
  }

  onAltMKey(event: Event): void {
    if (event instanceof KeyboardEvent && !event.repeat && !this.isEditableTarget(event.target)) {
      event.preventDefault();
      this.pip.toggleMute();
    }
  }

  formatRelativeTime(isoString: string | undefined | null): string {
    if (!isoString) return '';
    try {
      const then = new Date(isoString).getTime();
      const now = Date.now();
      const diffSec = Math.max(0, Math.floor((now - then) / 1000));
      if (diffSec < 45) return 'Just now';
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return `${diffMin}m ago`;
      const diffHours = Math.floor(diffMin / 60);
      if (diffHours < 24) return `${diffHours}h ago`;
      const diffDays = Math.floor(diffHours / 24);
      if (diffDays < 7) return `${diffDays}d ago`;
      return new Date(isoString).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric'
      });
    } catch {
      return '';
    }
  }

  formatFullDate(isoString: string | undefined | null): string {
    if (!isoString) return '';
    try {
      const d = new Date(isoString);
      return d.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return isoString;
    }
  }

  onImportHistoryFile(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        this.audit.importHistoryJson(reader.result);
      }
    };
    reader.readAsText(file);
    if (input) {
      input.value = '';
    }
  }

  getCategoryChips(breakdown: Record<string, number> | undefined | null): { name: string; count: number }[] {
    if (!breakdown) return [];
    const labels: Record<string, string> = {
      performance: 'Perf',
      accessibility: 'A11y',
      'best-practices': 'Best practices',
      seo: 'SEO',
      security: 'Security'
    };
    return Object.entries(breakdown).map(([key, count]) => ({
      name: labels[key] || key,
      count
    }));
  }
}

