import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from './firebase.service';
import {
  OpenCodeChatResponse,
  OpenCodeConnectionStatus
} from '../models/opencode.model';

@Injectable({
  providedIn: 'root'
})
export class OpenCodeService {
  private readonly http = inject(HttpClient);
  private readonly firebase = inject(FirebaseService);

  readonly status = signal<OpenCodeConnectionStatus | null>(null);
  readonly isLoading = signal<boolean>(false);
  readonly error = signal<string | null>(null);

  readonly selectedModel = signal<string>('');
  readonly isRunningPrompt = signal<boolean>(false);
  readonly promptReply = signal<string | null>(null);
  readonly promptModelUsed = signal<string | null>(null);
  readonly promptError = signal<string | null>(null);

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

  async loadStatus(): Promise<void> {
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const headers = await this.buildAuthHeaders();
      const res = await firstValueFrom(
        this.http.get<OpenCodeConnectionStatus>('/api/opencode/status', { headers })
      );
      this.status.set(res);
      if (!this.selectedModel() && res.models?.length > 0) {
        this.selectedModel.set(res.models[0].id);
      }
    } catch (err) {
      this.error.set(
        this.extractError(err, 'Could not verify OpenCode server status.')
      );
    } finally {
      this.isLoading.set(false);
    }
  }

  async sendPrompt(prompt: string): Promise<void> {
    const trimmed = prompt.trim();
    if (!trimmed || this.isRunningPrompt()) return;

    this.isRunningPrompt.set(true);
    this.promptError.set(null);
    this.promptReply.set(null);
    try {
      const headers = await this.buildAuthHeaders();
      const res = await firstValueFrom(
        this.http.post<OpenCodeChatResponse>(
          '/api/opencode/chat',
          {
            model: this.selectedModel() || undefined,
            prompt: trimmed
          },
          { headers }
        )
      );
      this.promptReply.set(res.reply || '(Empty response)');
      this.promptModelUsed.set(res.model);
    } catch (err) {
      this.promptError.set(
        this.extractError(err, 'Failed to query OpenCode Zen.')
      );
    } finally {
      this.isRunningPrompt.set(false);
    }
  }
}
