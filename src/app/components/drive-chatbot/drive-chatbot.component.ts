import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnInit,
  ViewChild,
  computed,
  effect,
  inject,
  signal
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DriveChatbotService } from '../../services/drive-chatbot.service';
import { ChatbotPersonaId } from '../../models/chatbot.model';

@Component({
  selector: 'app-drive-chatbot',
  imports: [CommonModule, ReactiveFormsModule],
  templateUrl: './drive-chatbot.component.html',
  styleUrl: './drive-chatbot.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class DriveChatbotComponent implements OnInit {
  readonly chatbot = inject(DriveChatbotService);

  @ViewChild('chatScrollContainer') private chatScrollContainer?: ElementRef<HTMLDivElement>;

  readonly messageControl = new FormControl<string>('', { nonNullable: true });
  readonly folderIdControl = new FormControl<string>('', { nonNullable: true });
  readonly driveSearchControl = new FormControl<string>('', { nonNullable: true });
  readonly noteTitleControl = new FormControl<string>('', { nonNullable: true });
  readonly noteBodyControl = new FormControl<string>('', { nonNullable: true });

  readonly showPasteNote = signal<boolean>(false);
  readonly expandedMatchMessageIds = signal<Set<string>>(new Set());

  readonly starterPrompts: ReadonlyArray<string> = [
    'Summarize the core ideas across the indexed documents.',
    'What key requirements or milestones are specified in these docs?',
    'List any open risks, dependencies, or unanswered questions.'
  ];

  readonly knowledgeSummary = computed<string>(() => {
    const docCount = this.chatbot.indexedDocs().length;
    const chunkCount = this.chatbot.totalChunks();
    if (docCount === 0) {
      return 'No documents indexed yet';
    }
    return `${docCount} doc${docCount === 1 ? '' : 's'} · ${chunkCount} chunk${chunkCount === 1 ? '' : 's'}`;
  });

  constructor() {
    this.folderIdControl.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe((val) => this.chatbot.selectedFolderId.set(val));

    effect(() => {
      const count = this.chatbot.messages().length;
      const sending = this.chatbot.isSending();
      if (count > 0 || sending) {
        queueMicrotask(() => this.scrollToBottom());
      }
    });
  }

  ngOnInit(): void {
    void this.chatbot.loadIndexedDocuments();
    if (this.chatbot.isDriveConnected()) {
      void this.chatbot.loadDriveFolders();
      void this.chatbot.loadDriveDocs();
    }
  }

  async onConnectDrive(): Promise<void> {
    await this.chatbot.connectGoogleDrive();
  }

  onFolderSelected(event: Event): void {
    const select = event.target as HTMLSelectElement | null;
    const folderId = select?.value ?? '';
    this.folderIdControl.setValue(folderId);
    void this.chatbot.loadDriveDocs(folderId, this.driveSearchControl.value);
  }

  onRefreshDriveDocs(): void {
    void this.chatbot.loadDriveDocs(this.folderIdControl.value, this.driveSearchControl.value);
  }

  onIndexSelected(): void {
    void this.chatbot.indexSelectedDriveDocs();
  }

  onIndexFolder(): void {
    void this.chatbot.indexDriveFolder(this.folderIdControl.value);
  }

  togglePasteNote(): void {
    this.showPasteNote.update((v) => !v);
  }

  async onSubmitPasteNote(): Promise<void> {
    const title = this.noteTitleControl.value.trim();
    const content = this.noteBodyControl.value.trim();
    if (!title || !content) return;
    await this.chatbot.indexRawDocuments([{ title, content }]);
    this.noteTitleControl.setValue('');
    this.noteBodyControl.setValue('');
    this.showPasteNote.set(false);
  }

  onLocalFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const files = input?.files;
    if (!files || files.length === 0) return;

    const readers: Promise<{ title: string; content: string }>[] = [];
    for (let i = 0; i < Math.min(files.length, 10); i++) {
      const file = files[i];
      readers.push(
        new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => {
            resolve({
              title: file.name,
              content: typeof reader.result === 'string' ? reader.result : ''
            });
          };
          reader.onerror = () => resolve({ title: file.name, content: '' });
          reader.readAsText(file);
        })
      );
    }

    void Promise.all(readers).then((docs) => {
      const valid = docs.filter((d) => d.content.trim().length > 0);
      if (valid.length > 0) {
        void this.chatbot.indexRawDocuments(valid);
      }
      if (input) input.value = '';
    });
  }

  onDeleteDoc(docId: string): void {
    void this.chatbot.deleteIndexedDocument(docId);
  }

  async onSendMessage(): Promise<void> {
    const text = this.messageControl.value.trim();
    if (!text || this.chatbot.isSending()) return;
    this.messageControl.setValue('');
    await this.chatbot.sendMessage(text);
  }

  onUseStarterPrompt(prompt: string): void {
    if (this.chatbot.isSending()) return;
    void this.chatbot.sendMessage(prompt);
  }

  onComposerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.onSendMessage();
    }
  }

  onPersonaSelected(event: Event): void {
    const select = event.target as HTMLSelectElement | null;
    const value = select?.value;
    if (value === 'default' || value === 'tutor' || value === 'architect' || value === 'scribe') {
      this.chatbot.selectedPersonaId.set(value as ChatbotPersonaId);
    }
  }

  toggleMatchDetails(messageId: string): void {
    const next = new Set(this.expandedMatchMessageIds());
    if (next.has(messageId)) {
      next.delete(messageId);
    } else {
      next.add(messageId);
    }
    this.expandedMatchMessageIds.set(next);
  }

  isMatchExpanded(messageId: string): boolean {
    return this.expandedMatchMessageIds().has(messageId);
  }

  formatNoveltyLabel(score: number | undefined): string {
    if (typeof score !== 'number' || Number.isNaN(score)) return '';
    if (score < 0.4) return 'High Emergence';
    if (score <= 0.65) return 'Moderate Novelty';
    return 'High Novelty';
  }

  formatNoveltyValue(score: number | undefined): string {
    if (typeof score !== 'number' || Number.isNaN(score)) return '0.000';
    return score.toFixed(3);
  }

  private scrollToBottom(): void {
    const el = this.chatScrollContainer?.nativeElement;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }
}
