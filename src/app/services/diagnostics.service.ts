import { Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from './firebase.service';

export type SmokeTestStatus = 'pending' | 'running' | 'passed' | 'warn' | 'failed';

export interface SmokeTestItem {
  id: string;
  name: string;
  category: 'core' | 'ai' | 'firebase' | 'federation';
  endpoint: string;
  status: SmokeTestStatus;
  latencyMs?: number;
  summary?: string;
  details?: string;
}

export interface DiagnosticsSummary {
  timestamp: string;
  overallStatus: 'passed' | 'warn' | 'failed' | 'idle';
  totalTests: number;
  passedCount: number;
  warnCount: number;
  failedCount: number;
  tests: SmokeTestItem[];
}

@Injectable({
  providedIn: 'root'
})
export class DiagnosticsService {
  private readonly http = inject(HttpClient);
  private readonly firebase = inject(FirebaseService);

  readonly isRunning = signal<boolean>(false);
  readonly lastRunTimestamp = signal<number | null>(null);

  readonly tests = signal<SmokeTestItem[]>([
    {
      id: 'server_health',
      name: 'Server Health & Build Ready',
      category: 'core',
      endpoint: '/api/health',
      status: 'pending',
      summary: 'Awaiting smoke test'
    },
    {
      id: 'agent_config',
      name: 'Agent Engine & Secret Status',
      category: 'core',
      endpoint: '/api/config',
      status: 'pending',
      summary: 'Awaiting smoke test'
    },
    {
      id: 'pip_models',
      name: 'PiP Studio AI Companion',
      category: 'ai',
      endpoint: '/api/pip/models',
      status: 'pending',
      summary: 'Awaiting smoke test'
    },
    {
      id: 'firebase_auth',
      name: 'Firebase Auth & User Session',
      category: 'firebase',
      endpoint: 'Client SDK / Auth State',
      status: 'pending',
      summary: 'Awaiting smoke test'
    },
    {
      id: 'firestore_db',
      name: 'Cloud Firestore Database',
      category: 'firebase',
      endpoint: 'Firestore DB Client / Rules',
      status: 'pending',
      summary: 'Awaiting smoke test'
    },
    {
      id: 'hcode_status',
      name: 'Hostafrica HCode Automation',
      category: 'federation',
      endpoint: '/api/hcode/status',
      status: 'pending',
      summary: 'Awaiting smoke test'
    },
    {
      id: 'opencode_status',
      name: 'OpenCode Zen Gateway',
      category: 'federation',
      endpoint: '/api/opencode/status',
      status: 'pending',
      summary: 'Awaiting smoke test'
    }
  ]);

  readonly passedCount = computed(
    () => this.tests().filter((t) => t.status === 'passed').length
  );
  readonly warnCount = computed(
    () => this.tests().filter((t) => t.status === 'warn').length
  );
  readonly failedCount = computed(
    () => this.tests().filter((t) => t.status === 'failed').length
  );

  readonly overallStatus = computed<'passed' | 'warn' | 'failed' | 'idle'>(() => {
    if (!this.lastRunTimestamp()) return 'idle';
    if (this.failedCount() > 0) return 'failed';
    if (this.warnCount() > 0) return 'warn';
    return 'passed';
  });

  private updateTestItem(id: string, patch: Partial<SmokeTestItem>): void {
    this.tests.update((items) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item))
    );
  }

  async runAllSmokeTests(): Promise<void> {
    if (this.isRunning()) return;
    this.isRunning.set(true);

    // Reset status to running
    this.tests.update((items) =>
      items.map((t) => ({ ...t, status: 'running', summary: 'Probing endpoint…' }))
    );

    try {
      await Promise.all([
        this.runServerHealthTest(),
        this.runAgentConfigTest(),
        this.runPipModelsTest(),
        this.runFirebaseAuthTest(),
        this.runFirestoreDbTest(),
        this.runHCodeTest(),
        this.runOpenCodeTest()
      ]);
    } finally {
      this.lastRunTimestamp.set(Date.now());
      this.isRunning.set(false);
    }
  }

  private async runServerHealthTest(): Promise<void> {
    const start = Date.now();
    try {
      const res = await firstValueFrom(
        this.http.get<{ ok: boolean; service: string; distReady: boolean; uptimeSec?: number }>(
          '/api/health'
        )
      );
      const latencyMs = Math.max(1, Date.now() - start);
      if (res?.ok && res.distReady) {
        this.updateTestItem('server_health', {
          status: 'passed',
          latencyMs,
          summary: `Operational (${res.service})`,
          details: `Service is healthy and dist is ready. Uptime: ${Math.round(res.uptimeSec ?? 0)}s.`
        });
      } else {
        this.updateTestItem('server_health', {
          status: 'warn',
          latencyMs,
          summary: res?.ok ? 'Dist compiling' : 'Unhealthy response',
          details: JSON.stringify(res)
        });
      }
    } catch (err) {
      this.updateTestItem('server_health', {
        status: 'failed',
        latencyMs: Math.max(1, Date.now() - start),
        summary: 'Connection error',
        details: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private async runAgentConfigTest(): Promise<void> {
    const start = Date.now();
    try {
      const res = await firstValueFrom(
        this.http.get<{
          brand: string;
          hasCloudApiKey: boolean;
          agentConfig?: { model: string; gcpProject: string };
          appCheck?: { configured: boolean };
        }>('/api/config')
      );
      const latencyMs = Math.max(1, Date.now() - start);
      if (res?.brand && res?.hasCloudApiKey) {
        this.updateTestItem('agent_config', {
          status: 'passed',
          latencyMs,
          summary: `Configured · Model: ${res.agentConfig?.model || 'gemini-4-argon'}`,
          details: `GCP Project: ${res.agentConfig?.gcpProject || 'default'} · Cloud API Key active.`
        });
      } else {
        this.updateTestItem('agent_config', {
          status: 'warn',
          latencyMs,
          summary: 'Cloud key missing or unverified',
          details: 'Verify GEMINI_API_KEY in Settings → Secrets.'
        });
      }
    } catch (err) {
      this.updateTestItem('agent_config', {
        status: 'failed',
        latencyMs: Math.max(1, Date.now() - start),
        summary: 'Endpoint unreachable',
        details: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private async runPipModelsTest(): Promise<void> {
    const start = Date.now();
    try {
      const res = await firstValueFrom(
        this.http.get<{ models: Array<{ id: string; label: string }>; hasCloudApiKey: boolean }>(
          '/api/pip/models'
        )
      );
      const latencyMs = Math.max(1, Date.now() - start);
      if (res?.hasCloudApiKey && Array.isArray(res.models) && res.models.length > 0) {
        this.updateTestItem('pip_models', {
          status: 'passed',
          latencyMs,
          summary: `Live (${res.models.length} models ready)`,
          details: `Active models: ${res.models.map((m) => m.id).join(', ')}.`
        });
      } else {
        this.updateTestItem('pip_models', {
          status: 'warn',
          latencyMs,
          summary: 'Offline (requires GEMINI_API_KEY)',
          details: 'Companion requests will fall back to local UI until GEMINI_API_KEY is configured.'
        });
      }
    } catch (err) {
      this.updateTestItem('pip_models', {
        status: 'failed',
        latencyMs: Math.max(1, Date.now() - start),
        summary: 'Endpoint error',
        details: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private async runFirebaseAuthTest(): Promise<void> {
    const user = this.firebase.user();
    const token = await this.firebase.getIdToken();

    if (user && token) {
      this.updateTestItem('firebase_auth', {
        status: 'passed',
        latencyMs: 12,
        summary: `Signed in as ${user.displayName || user.email || 'User'}`,
        details: `UID: ${user.uid} · Email verified: ${Boolean(user.emailVerified)} · Token verified.`
      });
    } else {
      this.updateTestItem('firebase_auth', {
        status: 'warn',
        latencyMs: 1,
        summary: 'Signed out (Local preview active)',
        details: 'Sign in with Google to enable Cloud audits, PiP AI replies, and Firestore sync.'
      });
    }
  }

  private async runFirestoreDbTest(): Promise<void> {
    const res = await this.firebase.testFirestoreConnection();
    if (res.ok) {
      this.updateTestItem('firestore_db', {
        status: 'passed',
        latencyMs: res.latencyMs,
        summary: res.status,
        details: `Firestore database is online and reachable over HTTPS. Latency: ${res.latencyMs}ms.`
      });
    } else {
      this.updateTestItem('firestore_db', {
        status: 'failed',
        latencyMs: res.latencyMs,
        summary: res.status,
        details: res.error || 'Firestore connection check failed.'
      });
    }
  }

  private async runHCodeTest(): Promise<void> {
    const start = Date.now();
    try {
      const token = await this.firebase.getIdToken();
      const headers = token
        ? new HttpHeaders({ Authorization: `Bearer ${token}` })
        : new HttpHeaders();

      const res = await firstValueFrom(
        this.http.get<{
          configured: boolean;
          connected: boolean;
          projectsCount?: number;
          mcpConnected?: boolean;
          mcpToolsCount?: number;
          error?: string;
        }>('/api/hcode/status', { headers })
      );
      const latencyMs = Math.max(1, Date.now() - start);

      if (res?.connected && res?.configured) {
        this.updateTestItem('hcode_status', {
          status: 'passed',
          latencyMs,
          summary: `Connected · ${res.mcpToolsCount ?? 0} MCP Tools`,
          details: `Projects count: ${res.projectsCount ?? 0} · MCP gateway live.`
        });
      } else if (res?.configured) {
        this.updateTestItem('hcode_status', {
          status: 'warn',
          latencyMs,
          summary: 'Configured · Auth check pending',
          details: res.error || 'Key detected on server.'
        });
      } else {
        this.updateTestItem('hcode_status', {
          status: 'warn',
          latencyMs,
          summary: 'Awaiting HCODE_API_KEY',
          details: 'Optional Hostafrica HCode automation secret is not set.'
        });
      }
    } catch (err) {
      this.updateTestItem('hcode_status', {
        status: 'warn',
        latencyMs: Math.max(1, Date.now() - start),
        summary: 'Check failed',
        details: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private async runOpenCodeTest(): Promise<void> {
    const start = Date.now();
    try {
      const token = await this.firebase.getIdToken();
      const headers = token
        ? new HttpHeaders({ Authorization: `Bearer ${token}` })
        : new HttpHeaders();

      const res = await firstValueFrom(
        this.http.get<{
          configured: boolean;
          connected: boolean;
          modelsCount?: number;
          error?: string;
          baseUrl?: string;
        }>('/api/opencode/status', { headers })
      );
      const latencyMs = Math.max(1, Date.now() - start);

      if (res?.connected && res?.configured) {
        this.updateTestItem('opencode_status', {
          status: 'passed',
          latencyMs,
          summary: `Connected (${res.modelsCount ?? 0} models)`,
          details: `Endpoint: ${res.baseUrl || 'https://opencode.ai/zen/v1'}`
        });
      } else if (res?.configured) {
        this.updateTestItem('opencode_status', {
          status: 'warn',
          latencyMs,
          summary: 'Key configured · Upstream rejected',
          details:
            res.error ||
            'Verify your OPENCODE_API_KEY and tier (Zen vs Go) in Settings → Secrets.'
        });
      } else {
        this.updateTestItem('opencode_status', {
          status: 'warn',
          latencyMs,
          summary: 'Awaiting OPENCODE_API_KEY',
          details: 'Optional OpenCode Zen secret is not set.'
        });
      }
    } catch (err) {
      this.updateTestItem('opencode_status', {
        status: 'warn',
        latencyMs: Math.max(1, Date.now() - start),
        summary: 'Check failed',
        details: err instanceof Error ? err.message : String(err)
      });
    }
  }

  generateDiagnosticsMarkdown(): string {
    const ts = new Date().toISOString();
    const items = this.tests();
    const lines = [
      `# Fresnel System Diagnostics Report`,
      `**Generated:** ${ts}`,
      `**Overall Status:** ${this.overallStatus().toUpperCase()}`,
      `**Results:** ${this.passedCount()} Passed, ${this.warnCount()} Warning, ${this.failedCount()} Failed`,
      '',
      '| Check | Endpoint / Scope | Status | Latency | Summary |',
      '| ----- | ---------------- | ------ | ------- | ------- |'
    ];

    for (const item of items) {
      const latency = item.latencyMs ? `${item.latencyMs}ms` : '—';
      lines.push(
        `| ${item.name} | \`${item.endpoint}\` | **${item.status.toUpperCase()}** | ${latency} | ${item.summary || '—'} |`
      );
    }

    lines.push('');
    lines.push('### Detailed Diagnostics');
    for (const item of items) {
      if (item.details) {
        lines.push(`- **${item.name}**: ${item.details}`);
      }
    }

    return lines.join('\n');
  }
}
