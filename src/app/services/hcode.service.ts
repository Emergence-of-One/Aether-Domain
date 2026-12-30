import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from './firebase.service';
import {
  HCodeConnectionStatus,
  HCodeDeployResponse,
  HCodeProjectDetailsResponse,
  HCodeProjectLogsResponse,
  HCodeProjectSummary
} from '../models/hcode.model';

@Injectable({
  providedIn: 'root'
})
export class HCodeService {
  private readonly http = inject(HttpClient);
  private readonly firebase = inject(FirebaseService);

  readonly status = signal<HCodeConnectionStatus | null>(null);
  readonly isLoading = signal<boolean>(false);
  readonly error = signal<string | null>(null);
  readonly selectedProject = signal<HCodeProjectSummary | null>(null);
  readonly projectDetails = signal<HCodeProjectDetailsResponse | null>(null);
  readonly isLoadingDetails = signal<boolean>(false);
  readonly projectLogs = signal<string | null>(null);
  readonly isLoadingLogs = signal<boolean>(false);
  readonly logsError = signal<string | null>(null);
  readonly deployingProjectId = signal<string | null>(null);
  readonly deployFeedback = signal<string | null>(null);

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

  private formatLogsPayload(logs: unknown): string {
    if (typeof logs === 'string') {
      return logs.trim();
    }
    if (Array.isArray(logs)) {
      return logs
        .map((entry) =>
          typeof entry === 'string' ? entry : JSON.stringify(entry)
        )
        .join('\n')
        .trim();
    }
    if (logs && typeof logs === 'object') {
      const record = logs as Record<string, unknown>;
      if (Array.isArray(record['logs'])) {
        return this.formatLogsPayload(record['logs']);
      }
      if (typeof record['logs'] === 'string') {
        return record['logs'].trim();
      }
      return JSON.stringify(logs, null, 2);
    }
    return '';
  }

  async loadStatus(): Promise<void> {
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const headers = await this.buildAuthHeaders();
      const res = await firstValueFrom(
        this.http.get<HCodeConnectionStatus>('/api/hcode/status', { headers })
      );
      this.status.set(res);
    } catch (err) {
      this.error.set(
        this.extractError(err, 'Could not verify HCode server status.')
      );
    } finally {
      this.isLoading.set(false);
    }
  }

  async inspectProject(project: HCodeProjectSummary): Promise<void> {
    this.selectedProject.set(project);
    this.projectDetails.set(null);
    this.projectLogs.set(null);
    this.logsError.set(null);
    this.isLoadingDetails.set(true);
    try {
      const headers = await this.buildAuthHeaders();
      const details = await firstValueFrom(
        this.http.get<HCodeProjectDetailsResponse>(
          `/api/hcode/projects/${encodeURIComponent(project.id)}`,
          { headers }
        )
      );
      this.projectDetails.set(details);
    } catch (err) {
      this.deployFeedback.set(
        this.extractError(err, `Failed to load details for ${project.name}.`)
      );
      this.projectDetails.set({ project: null, deployments: [], databases: [] });
    } finally {
      this.isLoadingDetails.set(false);
    }
  }

  async loadProjectLogs(projectId: string, limit = 100): Promise<void> {
    if (!projectId || this.isLoadingLogs()) return;
    this.isLoadingLogs.set(true);
    this.logsError.set(null);
    try {
      const headers = await this.buildAuthHeaders();
      const res = await firstValueFrom(
        this.http.get<HCodeProjectLogsResponse>(
          `/api/hcode/projects/${encodeURIComponent(projectId)}/logs?limit=${limit}`,
          { headers }
        )
      );
      this.projectLogs.set(this.formatLogsPayload(res.logs));
    } catch (err) {
      this.logsError.set(
        this.extractError(err, 'Failed to fetch project logs.')
      );
    } finally {
      this.isLoadingLogs.set(false);
    }
  }

  closeProjectInspector(): void {
    this.selectedProject.set(null);
    this.projectDetails.set(null);
    this.projectLogs.set(null);
    this.logsError.set(null);
  }

  async triggerDeploy(project: HCodeProjectSummary): Promise<void> {
    if (!project.id || this.deployingProjectId()) return;
    this.deployingProjectId.set(project.id);
    this.deployFeedback.set(null);
    try {
      const headers = await this.buildAuthHeaders();
      const result = await firstValueFrom(
        this.http.post<HCodeDeployResponse>(
          `/api/hcode/projects/${encodeURIComponent(project.id)}/deploy`,
          {
            branch: project.branch || 'main',
            note: 'Triggered via Fresnel HCode Automation'
          },
          { headers }
        )
      );
      if (result.triggered) {
        this.deployFeedback.set(`Deployment queued for ${project.name}.`);
        await this.loadStatus();
      }
    } catch (err) {
      this.deployFeedback.set(
        this.extractError(err, `Failed to trigger deploy for ${project.name}.`)
      );
    } finally {
      this.deployingProjectId.set(null);
    }
  }
}
