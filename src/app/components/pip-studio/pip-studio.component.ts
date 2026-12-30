import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  inject,
  signal
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { PipStudioService } from '../../services/pip-studio.service';
import {
  PIP_PERSONA_PRESETS,
  PIP_QUICK_PROMPTS,
  PIP_THEME_LIST,
  PipModelOption,
  PipPersonaId,
  PipSourceType,
  PipThemeId
} from '../../models/pip.model';

interface SourceOption {
  id: PipSourceType;
  label: string;
}

@Component({
  selector: 'app-pip-studio',
  imports: [ReactiveFormsModule],
  templateUrl: './pip-studio.component.html',
  styleUrl: './pip-studio.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class PipStudioComponent implements AfterViewInit, OnDestroy {
  readonly pip = inject(PipStudioService);

  @ViewChild('previewCanvas') previewCanvasRef?: ElementRef<HTMLCanvasElement>;
  @ViewChild('previewVideo') previewVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('videoFileInput') videoFileInputRef?: ElementRef<HTMLInputElement>;

  readonly themes = PIP_THEME_LIST;
  readonly quickPrompts = PIP_QUICK_PROMPTS;
  readonly personaKeys: ReadonlyArray<Exclude<PipPersonaId, 'custom'>> = [
    'concise',
    'coach',
    'study',
    'hype'
  ];
  readonly personaPresets = PIP_PERSONA_PRESETS;
  readonly timerPresets: ReadonlyArray<{ minutes: number; label: string }> = [
    { minutes: 25, label: '25m Focus' },
    { minutes: 5, label: '5m Break' },
    { minutes: 15, label: '15m Break' },
    { minutes: 50, label: '50m Deep' }
  ];
  readonly sourceOptions: ReadonlyArray<SourceOption> = [
    { id: 'ai', label: 'AI Companion' },
    { id: 'canvas', label: 'Live Clock' },
    { id: 'camera', label: 'Webcam' },
    { id: 'screen', label: 'Screen Share' },
    { id: 'file', label: 'Video File' }
  ];

  readonly promptControl = new FormControl<string>('', { nonNullable: true });
  readonly ratePreview = signal<number>(1.05);

  readonly settingsForm = new FormGroup({
    model: new FormControl<PipModelOption['id']>('gemini-helium', { nonNullable: true }),
    persona: new FormControl<PipPersonaId>('concise', { nonNullable: true }),
    systemPrompt: new FormControl<string>(PIP_PERSONA_PRESETS.concise.prompt, { nonNullable: true }),
    voiceURI: new FormControl<string>('', { nonNullable: true }),
    voiceRate: new FormControl<number>(1.05, { nonNullable: true })
  });

  ngAfterViewInit(): void {
    this.pip.registerPreviewElements(
      this.previewCanvasRef?.nativeElement ?? null,
      this.previewVideoRef?.nativeElement ?? null
    );
  }

  ngOnDestroy(): void {
    this.pip.registerPreviewElements(null, null);
  }

  selectSource(id: PipSourceType): void {
    switch (id) {
      case 'ai':
        this.pip.startAiCompanionStream();
        break;
      case 'canvas':
        this.pip.startCanvasClockStream();
        break;
      case 'camera':
        void this.pip.startCameraStream();
        break;
      case 'screen':
        void this.pip.startScreenShareStream();
        break;
      case 'file':
        this.videoFileInputRef?.nativeElement.click();
        break;
    }
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (file) {
      this.pip.loadLocalVideoFile(file);
    }
    if (input) {
      input.value = '';
    }
  }

  async onSubmitPrompt(): Promise<void> {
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

  onSelectTheme(themeId: PipThemeId): void {
    this.pip.setTheme(themeId);
  }

  onTimerPresetChange(event: Event): void {
    const select = event.target as HTMLSelectElement | null;
    const mins = Number(select?.value);
    if (Number.isFinite(mins) && mins > 0) {
      this.pip.resetTimer(mins);
    }
  }

  openSettings(): void {
    this.settingsForm.setValue({
      model: this.pip.selectedModel(),
      persona: this.pip.selectedPersona(),
      systemPrompt: this.pip.systemPrompt(),
      voiceURI: this.pip.selectedVoiceURI(),
      voiceRate: this.pip.voiceRate()
    });
    this.ratePreview.set(this.pip.voiceRate());
    this.pip.settingsOpen.set(true);
  }

  closeSettings(): void {
    this.pip.settingsOpen.set(false);
  }

  onPersonaChange(): void {
    const persona = this.settingsForm.controls.persona.value;
    if (persona !== 'custom' && persona in this.personaPresets) {
      this.settingsForm.controls.systemPrompt.setValue(this.personaPresets[persona].prompt);
    }
  }

  onSystemPromptInput(): void {
    const current = this.settingsForm.controls.systemPrompt.value.trim();
    const matchesPreset = this.personaKeys.some(
      (key) => this.personaPresets[key].prompt === current
    );
    if (!matchesPreset && this.settingsForm.controls.persona.value !== 'custom') {
      this.settingsForm.controls.persona.setValue('custom');
    }
  }

  onRateChange(): void {
    this.ratePreview.set(Number(this.settingsForm.controls.voiceRate.value) || 1.05);
  }

  saveSettings(): void {
    const v = this.settingsForm.getRawValue();
    this.pip.saveSettings({
      model: v.model,
      persona: v.persona,
      systemPrompt: v.systemPrompt,
      voiceURI: v.voiceURI,
      voiceRate: Number(v.voiceRate) || 1.05
    });
  }
}
