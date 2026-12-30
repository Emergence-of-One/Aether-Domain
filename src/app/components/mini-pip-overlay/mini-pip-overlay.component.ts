import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  effect,
  inject,
  output,
  signal,
  viewChild
} from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { PipStudioService } from '../../services/pip-studio.service';
import { PIP_QUICK_PROMPTS } from '../../models/pip.model';

@Component({
  selector: 'app-mini-pip-overlay',
  imports: [ReactiveFormsModule],
  templateUrl: './mini-pip-overlay.component.html',
  styleUrl: './mini-pip-overlay.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class MiniPipOverlayComponent implements OnDestroy {
  readonly pip = inject(PipStudioService);

  readonly expandRequested = output<void>();

  private readonly miniCanvasRef = viewChild<ElementRef<HTMLCanvasElement>>('miniCanvas');
  private readonly miniVideoRef = viewChild<ElementRef<HTMLVideoElement>>('miniVideo');
  private readonly panelElRef = viewChild<ElementRef<HTMLElement>>('panelEl');

  readonly quickPrompts = PIP_QUICK_PROMPTS.slice(0, 3);
  readonly promptControl = new FormControl<string>('', { nonNullable: true });
  readonly isDragging = signal<boolean>(false);

  private dragOffsetX = 0;
  private dragOffsetY = 0;

  constructor() {
    effect(() => {
      const canvas = this.miniCanvasRef()?.nativeElement ?? null;
      const video = this.miniVideoRef()?.nativeElement ?? null;
      this.pip.registerMiniElements(canvas, video);
    });
  }

  ngOnDestroy(): void {
    this.pip.registerMiniElements(null, null);
  }

  async onSubmit(): Promise<void> {
    const text = this.promptControl.value.trim();
    if (!text) return;
    this.promptControl.setValue('');
    const ok = await this.pip.submitPrompt(text);
    if (!ok && !this.promptControl.value.trim()) {
      this.promptControl.setValue(text);
    }
  }

  onQuickPrompt(prompt: string): void {
    void this.pip.submitPrompt(prompt);
  }

  onExpand(): void {
    this.expandRequested.emit();
  }

  onPointerDown(event: PointerEvent): void {
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;

    const panel = this.panelElRef()?.nativeElement;
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    this.dragOffsetX = event.clientX - rect.left;
    this.dragOffsetY = event.clientY - rect.top;
    this.isDragging.set(true);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  onPointerMove(event: PointerEvent): void {
    if (!this.isDragging()) return;
    const panel = this.panelElRef()?.nativeElement;
    if (!panel) return;

    const w = panel.offsetWidth || 340;
    const h = panel.offsetHeight || 280;
    const maxX = Math.max(8, window.innerWidth - w - 8);
    const maxY = Math.max(8, window.innerHeight - h - 8);
    const nextX = Math.min(maxX, Math.max(8, event.clientX - this.dragOffsetX));
    const nextY = Math.min(maxY, Math.max(8, event.clientY - this.dragOffsetY));
    this.pip.miniPipPos.set({ x: nextX, y: nextY });
  }

  onPointerUp(event: PointerEvent): void {
    if (!this.isDragging()) return;
    this.isDragging.set(false);
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // ignore if already released
    }
  }
}
