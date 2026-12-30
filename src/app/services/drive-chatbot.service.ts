import { Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from './firebase.service';
import {
  ChatbotPersonaId,
  ChatHistoryTurn,
  ChatUiMessage,
  DriveDocItem,
  DriveFolderItem,
  IndexedKnowledgeDoc,
  RagChatApiResponse
} from '../models/chatbot.model';

function createEphemeralSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `rag-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

@Injectable({
  providedIn: 'root'
})
export class DriveChatbotService {
  private readonly http = inject(HttpClient);
  readonly firebase = inject(FirebaseService);

  /** Ephemeral in-memory session key used only for local text uploads before Google sign-in. */
  private readonly ephemeralSessionId = createEphemeralSessionId();

  readonly driveFolders = signal<DriveFolderItem[]>([]);
  readonly driveDocs = signal<DriveDocItem[]>([]);
  readonly selectedFolderId = signal<string>('');
  readonly selectedDocIds = signal<Set<string>>(new Set());

  readonly indexedDocs = signal<IndexedKnowledgeDoc[]>([]);
  readonly totalChunks = signal<number>(0);

  readonly messages = signal<ChatUiMessage[]>([]);
  readonly history = signal<ChatHistoryTurn[]>([]);
  readonly selectedPersonaId = signal<ChatbotPersonaId>('default');

  readonly isLoadingDrive = signal<boolean>(false);
  readonly isIndexing = signal<boolean>(false);
  readonly isSending = signal<boolean>(false);
  readonly statusMessage = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);

  readonly isDriveConnected = computed<boolean>(() => Boolean(this.firebase.driveAccessToken()));

  private buildHeaders(requireDrive = false): HttpHeaders {
    const token = this.firebase.driveAccessToken();
    if (token) {
      return new HttpHeaders({
        Authorization: `Bearer ${token}`
      });
    }
    if (requireDrive) {
      return new HttpHeaders();
    }
    return new HttpHeaders({
      'X-Rag-Session': this.ephemeralSessionId
    });
  }

  private extractErrorMessage(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      if (err.status === 401 && this.firebase.driveAccessToken()) {
        this.firebase.clearDriveAccessToken();
      }
      const serverMsg = err.error?.error || err.error?.message;
      if (typeof serverMsg === 'string' && serverMsg.trim()) {
        return serverMsg;
      }
    }
    if (err instanceof Error && err.message) {
      return err.message;
    }
    return fallback;
  }

  async connectGoogleDrive(): Promise<boolean> {
    this.errorMessage.set(null);
    const token = await this.firebase.connectGoogleDrive();
    if (!token) {
      const authErr = this.firebase.authError();
      if (authErr) {
        this.errorMessage.set(authErr);
      }
      return false;
    }
    await Promise.all([this.loadDriveFolders(), this.loadDriveDocs(), this.loadIndexedDocuments()]);
    return true;
  }

  async loadDriveFolders(searchQuery = ''): Promise<void> {
    if (!this.firebase.driveAccessToken()) return;
    this.isLoadingDrive.set(true);
    this.errorMessage.set(null);
    try {
      const params = searchQuery.trim() ? `?q=${encodeURIComponent(searchQuery.trim())}` : '';
      const res = await firstValueFrom(
        this.http.get<{ folders: DriveFolderItem[] }>(`/api/drive/folders${params}`, {
          headers: this.buildHeaders(true)
        })
      );
      this.driveFolders.set(Array.isArray(res?.folders) ? res.folders : []);
    } catch (err) {
      this.errorMessage.set(this.extractErrorMessage(err, 'Failed to load Google Drive folders.'));
    } finally {
      this.isLoadingDrive.set(false);
    }
  }

  async loadDriveDocs(folderId = this.selectedFolderId(), query = ''): Promise<void> {
    if (!this.firebase.driveAccessToken()) return;
    this.isLoadingDrive.set(true);
    this.errorMessage.set(null);
    try {
      const qp = new URLSearchParams();
      if (folderId.trim()) qp.set('folderId', folderId.trim());
      if (query.trim()) qp.set('q', query.trim());
      const suffix = qp.toString() ? `?${qp.toString()}` : '';
      const res = await firstValueFrom(
        this.http.get<{ docs: DriveDocItem[] }>(`/api/drive/docs${suffix}`, {
          headers: this.buildHeaders(true)
        })
      );
      const docs = Array.isArray(res?.docs) ? res.docs : [];
      this.driveDocs.set(docs);
      this.selectedDocIds.set(new Set(docs.map((d) => d.id)));
    } catch (err) {
      this.errorMessage.set(this.extractErrorMessage(err, 'Failed to list Google Docs from Drive.'));
    } finally {
      this.isLoadingDrive.set(false);
    }
  }

  toggleDocSelection(docId: string): void {
    const next = new Set(this.selectedDocIds());
    if (next.has(docId)) {
      next.delete(docId);
    } else {
      next.add(docId);
    }
    this.selectedDocIds.set(next);
  }

  selectAllDocs(): void {
    this.selectedDocIds.set(new Set(this.driveDocs().map((d) => d.id)));
  }

  clearDocSelection(): void {
    this.selectedDocIds.set(new Set());
  }

  async loadIndexedDocuments(): Promise<void> {
    try {
      const res = await firstValueFrom(
        this.http.get<{ documents: IndexedKnowledgeDoc[]; totalDocs: number; totalChunks: number }>(
          '/api/chat/documents',
          { headers: this.buildHeaders(false) }
        )
      );
      this.indexedDocs.set(Array.isArray(res?.documents) ? res.documents : []);
      this.totalChunks.set(typeof res?.totalChunks === 'number' ? res.totalChunks : 0);
    } catch {
      // Keep current list on transient load failure
    }
  }

  async indexSelectedDriveDocs(): Promise<void> {
    const fileIds = Array.from(this.selectedDocIds());
    if (fileIds.length === 0) {
      this.errorMessage.set('Select at least one Google Doc to index.');
      return;
    }
    await this.runIngest({ fileIds }, true);
  }

  async indexDriveFolder(folderId: string): Promise<void> {
    const trimmed = folderId.trim();
    if (!trimmed) {
      this.errorMessage.set('Enter or select a Google Drive folder first.');
      return;
    }
    await this.runIngest({ folderId: trimmed }, true);
  }

  async indexRawDocuments(rawDocs: { title: string; content: string }[]): Promise<void> {
    if (rawDocs.length === 0) return;
    await this.runIngest({ rawDocs }, false);
  }

  private async runIngest(
    payload: { folderId?: string; fileIds?: string[]; rawDocs?: { title: string; content: string }[] },
    requireDrive: boolean
  ): Promise<void> {
    this.isIndexing.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set('Chunking and embedding documents with Gemini…');
    try {
      const res = await firstValueFrom(
        this.http.post<{
          indexed: { docId: string; name: string; chunkCount: number }[];
          totalDocs: number;
          totalChunks: number;
          message?: string;
        }>('/api/chat/ingest', payload, {
          headers: this.buildHeaders(requireDrive)
        })
      );
      const count = Array.isArray(res?.indexed) ? res.indexed.length : 0;
      const chunks = Array.isArray(res?.indexed)
        ? res.indexed.reduce((sum, item) => sum + (item.chunkCount || 0), 0)
        : 0;
      this.statusMessage.set(
        count > 0
          ? `Indexed ${count} document${count === 1 ? '' : 's'} (${chunks} chunks).`
          : res?.message || 'No text content found to index.'
      );
      await this.loadIndexedDocuments();
    } catch (err) {
      this.statusMessage.set(null);
      this.errorMessage.set(this.extractErrorMessage(err, 'Failed to index documents.'));
    } finally {
      this.isIndexing.set(false);
    }
  }

  async deleteIndexedDocument(docId: string): Promise<void> {
    this.errorMessage.set(null);
    try {
      await firstValueFrom(
        this.http.delete<{ deleted: boolean; totalDocs: number; totalChunks: number }>(
          `/api/chat/documents/${encodeURIComponent(docId)}`,
          { headers: this.buildHeaders(false) }
        )
      );
      await this.loadIndexedDocuments();
    } catch (err) {
      this.errorMessage.set(this.extractErrorMessage(err, 'Failed to remove document from index.'));
    }
  }

  async sendMessage(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (!text || this.isSending()) return;

    this.errorMessage.set(null);
    const userTurnId = `msg-u-${Date.now()}`;
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    this.messages.update((prev) => [
      ...prev,
      {
        id: userTurnId,
        role: 'user',
        text,
        timestamp
      }
    ]);

    this.isSending.set(true);
    const currentHistory = this.history();

    try {
      const data = await firstValueFrom(
        this.http.post<RagChatApiResponse>(
          '/api/chat',
          {
            message: text,
            history: currentHistory,
            matchCount: 3,
            personaId: this.selectedPersonaId()
          },
          { headers: this.buildHeaders(false) }
        )
      );

      this.history.update((prev) => [
        ...prev,
        { role: 'user', parts: [{ text }] },
        { role: 'model', parts: [{ text: data.reply }] }
      ]);

      this.messages.update((prev) => [
        ...prev,
        {
          id: `msg-m-${Date.now()}`,
          role: 'model',
          text: data.reply,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          personaId: data.persona_id ?? this.selectedPersonaId(),
          noveltyScore: data.novelty_score,
          bestSimilarity: data.best_similarity,
          sources: Array.isArray(data.sources) ? data.sources : [],
          matches: Array.isArray(data.matches) ? data.matches : []
        }
      ]);
    } catch (err) {
      const msg = this.extractErrorMessage(err, 'Failed to get response from chatbot.');
      this.errorMessage.set(msg);
      this.messages.update((prev) => [
        ...prev,
        {
          id: `msg-err-${Date.now()}`,
          role: 'model',
          text: msg,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isError: true
        }
      ]);
    } finally {
      this.isSending.set(false);
    }
  }

  clearChat(): void {
    this.messages.set([]);
    this.history.set([]);
    this.errorMessage.set(null);
  }
}
