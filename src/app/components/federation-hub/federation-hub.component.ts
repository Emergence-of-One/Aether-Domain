import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { CLUSTERS_CONFIG, NETWORK_NODES } from '../../data/network-nodes.data';
import { ClusterInfo, NetworkCluster, NetworkNode, NodeAccount } from '../../models/network-node.model';
import { FirebaseService } from '../../services/firebase.service';
import { HCodeService } from '../../services/hcode.service';
import { HCodeProjectSummary } from '../../models/hcode.model';
import { OpenCodeService } from '../../services/opencode.service';
import { GatewayProbeResult } from '../../models/gateway-probe.model';

import { DiagnosticsService } from '../../services/diagnostics.service';

@Component({
  selector: 'app-federation-hub',
  imports: [CommonModule],
  templateUrl: './federation-hub.component.html',
  styleUrl: './federation-hub.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class FederationHubComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly firebase = inject(FirebaseService);
  readonly hcode = inject(HCodeService);
  readonly opencode = inject(OpenCodeService);
  readonly diagnostics = inject(DiagnosticsService);
  readonly auditRepoRequested = output<string>();
  readonly clusters: ClusterInfo[] = CLUSTERS_CONFIG;
  readonly allNodes: NetworkNode[] = NETWORK_NODES;

  readonly selectedCluster = signal<NetworkCluster>('all');
  readonly searchQuery = signal<string>('');
  readonly statusFilter = signal<'all' | 'deployed' | 'android_build' | 'draft'>('all');
  readonly accountFilter = signal<'all' | NodeAccount>('all');
  readonly copiedNodeId = signal<string | null>(null);
  readonly inspectingNode = signal<NetworkNode | null>(null);
  readonly diagnosticsPanelExpanded = signal<boolean>(true);
  readonly copiedReport = signal<boolean>(false);
  readonly hcodePanelExpanded = signal<boolean>(true);
  readonly openCodePanelExpanded = signal<boolean>(true);
  readonly openCodePrompt = signal<string>('');
  readonly probeResult = signal<GatewayProbeResult | null>(null);
  readonly isProbing = signal<boolean>(false);
  readonly probeError = signal<string | null>(null);
  private lastAuthUid: string | null = null;

  constructor() {
    effect(() => {
      if (!this.firebase.authReady()) return;
      const uid = this.firebase.user()?.uid ?? null;
      if (uid !== this.lastAuthUid) {
        this.lastAuthUid = uid;
        void this.hcode.loadStatus();
        void this.opencode.loadStatus();
        void this.diagnostics.runAllSmokeTests();
      }
    });
  }

  ngOnInit(): void {
    void this.hcode.loadStatus();
    void this.opencode.loadStatus();
    void this.diagnostics.runAllSmokeTests();
  }

  toggleDiagnosticsPanel(): void {
    this.diagnosticsPanelExpanded.update((open) => !open);
  }

  runSmokeTests(): void {
    void this.diagnostics.runAllSmokeTests();
  }

  copyDiagnosticsReport(): void {
    const md = this.diagnostics.generateDiagnosticsMarkdown();
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(md);
      this.copiedReport.set(true);
      setTimeout(() => this.copiedReport.set(false), 2000);
    }
  }

  toggleHCodePanel(): void {
    this.hcodePanelExpanded.update((open) => !open);
  }

  toggleOpenCodePanel(): void {
    this.openCodePanelExpanded.update((open) => !open);
  }

  onOpenCodeModelChange(modelId: string): void {
    this.opencode.selectedModel.set(modelId);
  }

  onOpenCodePromptSubmit(event: Event): void {
    event.preventDefault();
    void this.opencode.sendPrompt(this.openCodePrompt());
  }

  safeHttpUrl(rawUrl: string | null | undefined): string | null {
    if (!rawUrl) return null;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  }

  readRecordField(record: Record<string, unknown>, key: string, fallback = '—'): string {
    const value = record[key];
    if (value === null || value === undefined || value === '') return fallback;
    return String(value);
  }

  inspectHCodeProject(project: HCodeProjectSummary): void {
    void this.hcode.inspectProject(project);
  }

  auditHCodeRepository(repoUrl: string | null | undefined): void {
    const safeUrl = this.safeHttpUrl(repoUrl);
    if (!safeUrl) return;
    this.hcode.closeProjectInspector();
    this.auditRepoRequested.emit(safeUrl);
  }

  auditNodeInFresnel(node: NetworkNode, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    const safeUrl = this.safeHttpUrl(node.url);
    if (!safeUrl) return;
    this.closeInspect();
    this.auditRepoRequested.emit(safeUrl);
  }

  async probeEndpoint(rawUrl: string): Promise<void> {
    const safeUrl = this.safeHttpUrl(rawUrl);
    if (!safeUrl) return;
    this.isProbing.set(true);
    this.probeError.set(null);
    try {
      const token = await this.firebase.getIdToken();
      const headers = token
        ? new HttpHeaders({ Authorization: `Bearer ${token}` })
        : new HttpHeaders();
      const res = await firstValueFrom(
        this.http.post<GatewayProbeResult>('/api/gateway/probe', { url: safeUrl }, { headers })
      );
      this.probeResult.set(res);
    } catch (err) {
      let msg = 'Unable to probe live endpoint.';
      if (err instanceof HttpErrorResponse) {
        const bodyMsg = err.error?.error || err.error?.message;
        if (typeof bodyMsg === 'string' && bodyMsg.trim()) {
          msg = bodyMsg;
        }
      } else if (err instanceof Error && err.message) {
        msg = err.message;
      }
      this.probeError.set(msg);
    } finally {
      this.isProbing.set(false);
    }
  }

  readonly deployedCount = computed<number>(
    () => this.allNodes.filter((n) => n.status === 'deployed').length
  );

  readonly cloudRunCount = computed<number>(
    () => this.allNodes.filter((n) => n.tier === 'cloud_run').length
  );

  readonly aiStudioCount = computed<number>(
    () => this.allNodes.filter((n) => n.tier === 'ai_studio').length
  );

  readonly androidBuildCount = computed<number>(
    () => this.allNodes.filter((n) => n.tier === 'android_build').length
  );

  readonly workCount = computed<number>(
    () => this.allNodes.filter((n) => n.account === 'work').length
  );

  readonly personalCount = computed<number>(
    () => this.allNodes.filter((n) => n.account === 'personal').length
  );

  readonly clusterCounts = computed<Record<NetworkCluster, number>>(() => {
    return {
      all: this.allNodes.length,
      core: this.allNodes.filter((n) => n.cluster === 'core').length,
      creative: this.allNodes.filter((n) => n.cluster === 'creative').length,
      simulation: this.allNodes.filter((n) => n.cluster === 'simulation').length,
      enterprise: this.allNodes.filter((n) => n.cluster === 'enterprise').length
    };
  });

  readonly filteredNodes = computed<NetworkNode[]>(() => {
    let list = this.allNodes;

    // Cluster filter
    const activeCluster = this.selectedCluster();
    if (activeCluster !== 'all') {
      list = list.filter((n) => n.cluster === activeCluster);
    }

    // Status filter
    const activeStatus = this.statusFilter();
    if (activeStatus === 'android_build') {
      list = list.filter((n) => n.tier === 'android_build');
    } else if (activeStatus === 'draft') {
      list = list.filter((n) => n.tier === 'draft');
    } else if (activeStatus === 'deployed') {
      list = list.filter((n) => n.status === 'deployed');
    }

    // Account filter
    const activeAccount = this.accountFilter();
    if (activeAccount !== 'all') {
      list = list.filter((n) => n.account === activeAccount);
    }

    // Search query
    const q = this.searchQuery().trim().toLowerCase();
    if (q) {
      list = list.filter((n) => {
        const inName = n.name.toLowerCase().includes(q);
        const inDesc = n.description.toLowerCase().includes(q);
        const inTags = n.tags.some((t) => t.toLowerCase().includes(q));
        const inUrl = n.url ? n.url.toLowerCase().includes(q) : false;
        const inEmail = n.accountEmail.toLowerCase().includes(q);
        return inName || inDesc || inTags || inUrl || inEmail;
      });
    }

    return list;
  });

  setCluster(cluster: NetworkCluster): void {
    this.selectedCluster.set(cluster);
  }

  setSearch(query: string): void {
    this.searchQuery.set(query);
  }

  clearSearch(): void {
    this.searchQuery.set('');
  }

  toggleStatusFilter(status: 'deployed' | 'android_build' | 'draft'): void {
    this.statusFilter.update((current) => (current === status ? 'all' : status));
  }

  toggleAccountFilter(account: NodeAccount): void {
    this.accountFilter.update((current) => (current === account ? 'all' : account));
  }

  inspectNode(node: NetworkNode): void {
    this.inspectingNode.set(node);
    this.probeResult.set(null);
    this.probeError.set(null);
    if (node.url) {
      void this.probeEndpoint(node.url);
    }
  }

  closeInspect(): void {
    this.inspectingNode.set(null);
    this.probeResult.set(null);
    this.probeError.set(null);
  }

  copyNodeLink(node: NetworkNode, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    const textToCopy = node.url || `nexus-node://${node.id}`;
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(textToCopy);
      this.copiedNodeId.set(node.id);
      setTimeout(() => {
        if (this.copiedNodeId() === node.id) {
          this.copiedNodeId.set(null);
        }
      }, 1800);
    }
  }

  extractHostname(rawUrl: string | undefined): string | null {
    const safeUrl = this.safeHttpUrl(rawUrl);
    if (!safeUrl) return null;
    try {
      return new URL(safeUrl).hostname;
    } catch {
      return null;
    }
  }

  displayNodeTitle(node: NetworkNode): string {
    if (node.id === 'aethernex-platform') {
      return 'aethernex.ai.studio';
    }
    return node.name;
  }

  displayNodeSubtitle(node: NetworkNode): string | null {
    const host = this.extractHostname(node.url);
    if (node.id === 'aethernex-platform') {
      return 'Aetherium Nexus Sovereign Gateway';
    }
    if (node.tier === 'cloud_run') {
      return host ? `Cloud Run · ${host}` : 'Cloud Run';
    }
    if (host && !node.name.toLowerCase().includes(host.toLowerCase())) {
      return host;
    }
    return null;
  }

  getClusterLabel(clusterKey: string): string {
    const found = this.clusters.find((c) => c.id === clusterKey);
    return found ? found.label : clusterKey;
  }
}
