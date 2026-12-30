import { Injectable, OnDestroy, PLATFORM_ID, computed, effect, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { FirebaseService } from './firebase.service';
import {
  PIP_MODELS,
  PIP_PERSONA_PRESETS,
  PIP_QUICK_PROMPTS,
  PIP_THEMES,
  PipActiveMode,
  PipActivityEntry,
  PipAiStatus,
  PipChatMessage,
  PipModelOption,
  PipPersonaId,
  PipSourceType,
  PipThemeId,
  PipToastMessage
} from '../models/pip.model';

interface DocumentPipApi {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    documentPictureInPicture?: DocumentPipApi;
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  }
}

const DEFAULT_GREETING = "Hi! I'm your floating AI companion. Ask me anything.";
const MAX_HISTORY_MESSAGES = 24;

@Injectable({ providedIn: 'root' })
export class PipStudioService implements OnDestroy {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly http = inject(HttpClient);
  readonly firebase = inject(FirebaseService);
  private readonly isBrowser = isPlatformBrowser(this.platformId);

  // Core reactive state
  readonly isSignedIn = computed(() => Boolean(this.firebase.user()));
  readonly activeSource = signal<PipSourceType>('ai');
  readonly sourceLabel = signal<string>('AI Companion');
  readonly pipMode = signal<PipActiveMode>('none');
  readonly isMuted = signal<boolean>(true);
  readonly isPipActive = computed(() => this.pipMode() !== 'none');

  readonly pipStatusLabel = computed<string>(() => {
    switch (this.pipMode()) {
      case 'document':
        return 'Doc PiP active';
      case 'video':
        return 'Video PiP active';
      case 'mini':
        return 'Mini PiP active';
      default:
        return 'PiP ready';
    }
  });

  // Companion chat & status state
  readonly chatHistory = signal<PipChatMessage[]>([]);
  readonly historyCount = computed(() => this.chatHistory().length);
  readonly aiStatus = signal<PipAiStatus>('idle');
  readonly aiStatusLabel = computed<string>(() => {
    switch (this.aiStatus()) {
      case 'thinking':
        return 'Thinking';
      case 'speaking':
        return 'Responding';
      case 'error':
        return 'Offline';
      default:
        return 'Idle';
    }
  });
  readonly aiMessage = signal<string>(DEFAULT_GREETING);
  readonly lastAiReply = signal<string>(DEFAULT_GREETING);
  readonly lastError = signal<string | null>(null);
  readonly isListening = signal<boolean>(false);
  readonly serverKeyAvailable = signal<boolean | null>(null);

  // Preferences (persisted to localStorage)
  readonly currentTheme = signal<PipThemeId>('obsidian');
  readonly selectedModel = signal<PipModelOption['id']>('gemini-helium');
  readonly selectedPersona = signal<PipPersonaId>('concise');
  readonly systemPrompt = signal<string>(PIP_PERSONA_PRESETS.concise.prompt);
  readonly voiceEnabled = signal<boolean>(false);
  readonly selectedVoiceURI = signal<string>('');
  readonly voiceRate = signal<number>(1.05);
  readonly availableVoices = signal<SpeechSynthesisVoice[]>([]);
  readonly availableModels = signal<ReadonlyArray<PipModelOption>>(PIP_MODELS);

  // Focus timer state
  readonly timerPresetMinutes = signal<number>(25);
  readonly timerTotalSeconds = signal<number>(25 * 60);
  readonly timerRemainingSeconds = signal<number>(25 * 60);
  readonly timerRunning = signal<boolean>(false);
  readonly timerFormatted = computed<string>(() => {
    const secs = this.timerRemainingSeconds();
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  });

  // Mini in-app PiP floating position
  readonly miniPipPos = signal<{ x: number; y: number } | null>(null);

  // Activity log & toasts
  readonly activityLog = signal<PipActivityEntry[]>([]);
  readonly toasts = signal<PipToastMessage[]>([]);

  // Settings modal flag
  readonly settingsOpen = signal<boolean>(false);

  // Attached canvas/video DOM elements (registered by view when mounted)
  private offscreenCanvas: HTMLCanvasElement | null = null;
  private offscreenCtx: CanvasRenderingContext2D | null = null;
  private previewCanvasEl: HTMLCanvasElement | null = null;
  private previewVideoEl: HTMLVideoElement | null = null;
  private miniCanvasEl: HTMLCanvasElement | null = null;
  private miniVideoEl: HTMLVideoElement | null = null;
  private docPipWindow: Window | null = null;
  private docPipCanvasEl: HTMLCanvasElement | null = null;
  private docPipTimerEl: HTMLElement | null = null;
  private docPipStatusEl: HTMLElement | null = null;
  private docPipAuthBarEl: HTMLElement | null = null;

  private currentStream: MediaStream | null = null;
  private uploadedObjectUrl: string | null = null;
  private animationFrameId: number | null = null;
  private timerIntervalId: ReturnType<typeof setInterval> | null = null;
  private speakingResetTimer: ReturnType<typeof setTimeout> | null = null;
  private recognition: SpeechRecognitionLike | null = null;

  private angle = 0;
  private blinkTimer = 0;
  private logSeq = 1;
  private toastSeq = 1;
  private booted = false;

  constructor() {
    if (this.isBrowser) {
      this.loadPreferences();
      this.initSpeechRecognition();
      this.initVoices();
      void this.refreshModelAvailability();
      this.ensureCanvasLoop();
      effect(() => {
        this.syncDocPipAuthBar(this.isSignedIn());
      });
    }
  }

  private readStorage(key: string, fallback = ''): string {
    try {
      const value = window.localStorage.getItem(key);
      return value !== null ? value : fallback;
    } catch {
      return fallback;
    }
  }

  private writeStorage(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // ignore storage errors
    }
  }

  private loadPreferences(): void {
    const savedTheme = this.readStorage('pip_studio_theme', 'obsidian') as PipThemeId;
    if (savedTheme && savedTheme in PIP_THEMES) {
      this.currentTheme.set(savedTheme);
    }
    const savedModel = this.readStorage('pip_studio_model', 'gemini-helium') as PipModelOption['id'];
    if (PIP_MODELS.some((m) => m.id === savedModel)) {
      this.selectedModel.set(savedModel);
    }
    const savedPersona = this.readStorage('pip_studio_persona', 'concise') as PipPersonaId;
    if (savedPersona === 'custom' || savedPersona in PIP_PERSONA_PRESETS) {
      this.selectedPersona.set(savedPersona);
    }
    const savedPrompt = this.readStorage('pip_studio_system_prompt', '');
    if (savedPrompt.trim()) {
      this.systemPrompt.set(savedPrompt.trim());
    }
    this.voiceEnabled.set(this.readStorage('pip_studio_voice_enabled', 'false') === 'true');
    this.selectedVoiceURI.set(this.readStorage('pip_studio_voice_uri', ''));
    const rate = parseFloat(this.readStorage('pip_studio_voice_rate', '1.05'));
    if (Number.isFinite(rate) && rate >= 0.7 && rate <= 1.5) {
      this.voiceRate.set(rate);
    }
  }

  private async refreshModelAvailability(): Promise<void> {
    try {
      const res = await firstValueFrom(
        this.http.get<{ models: PipModelOption[]; hasCloudApiKey: boolean }>('/api/pip/models')
      );
      if (Array.isArray(res?.models) && res.models.length > 0) {
        this.availableModels.set(res.models);
      }
      this.serverKeyAvailable.set(Boolean(res?.hasCloudApiKey));
    } catch {
      this.serverKeyAvailable.set(null);
    }
  }

  private ensureOffscreenCanvas(): HTMLCanvasElement | null {
    if (!this.isBrowser) return null;
    if (!this.offscreenCanvas) {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      this.offscreenCanvas = canvas;
      this.offscreenCtx = canvas.getContext('2d');
    }
    return this.offscreenCanvas;
  }

  ensureBooted(): void {
    if (!this.isBrowser || this.booted) return;
    this.booted = true;
    this.startAiCompanionStream();
  }

  registerPreviewElements(canvas: HTMLCanvasElement | null, video: HTMLVideoElement | null): void {
    this.previewCanvasEl = canvas;
    this.previewVideoEl = video;
    if (video) {
      video.muted = this.isMuted();
      this.attachStreamToVideo(video);
    }
    this.ensureBooted();
  }

  registerMiniElements(canvas: HTMLCanvasElement | null, video: HTMLVideoElement | null): void {
    this.miniCanvasEl = canvas;
    this.miniVideoEl = video;
    if (video) {
      video.muted = this.isMuted();
      this.attachStreamToVideo(video);
    }
  }

  private attachStreamToVideo(video: HTMLVideoElement): void {
    if (this.activeSource() === 'file' && this.uploadedObjectUrl) {
      video.srcObject = null;
      if (video.src !== this.uploadedObjectUrl) {
        video.src = this.uploadedObjectUrl;
      }
      void video.play().catch(() => {});
      return;
    }
    if (this.currentStream) {
      if (video.srcObject !== this.currentStream) {
        video.srcObject = this.currentStream;
        video.removeAttribute('src');
      }
      void video.play().catch(() => {});
    }
  }

  private syncAllVideos(): void {
    if (this.previewVideoEl) {
      this.previewVideoEl.muted = this.isMuted();
      this.attachStreamToVideo(this.previewVideoEl);
    }
    if (this.miniVideoEl) {
      this.miniVideoEl.muted = this.isMuted();
      this.attachStreamToVideo(this.miniVideoEl);
    }
  }

  addLog(message: string): void {
    const time = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    const entry: PipActivityEntry = { id: this.logSeq++, time, message };
    this.activityLog.update((list) => [entry, ...list].slice(0, 120));
  }

  clearLog(): void {
    this.activityLog.set([]);
    this.addLog('Activity log cleared.');
  }

  showToast(message: string, type: 'info' | 'error' = 'info'): void {
    const id = this.toastSeq++;
    this.toasts.update((list) => [...list.slice(-3), { id, message, type }]);
    setTimeout(() => {
      this.toasts.update((list) => list.filter((t) => t.id !== id));
    }, 3200);
  }

  async copyText(text: string): Promise<boolean> {
    if (!this.isBrowser) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  async copyLastReply(): Promise<void> {
    const ok = await this.copyText(this.lastAiReply());
    this.showToast(ok ? 'Last reply copied.' : 'Could not copy reply.', ok ? 'info' : 'error');
  }

  async copyActivityLog(): Promise<void> {
    const lines = this.activityLog()
      .slice()
      .reverse()
      .map((entry) => `[${entry.time}] ${entry.message}`)
      .join('\n');
    if (!lines) {
      this.showToast('Activity log is empty.');
      return;
    }
    const ok = await this.copyText(lines);
    this.showToast(ok ? 'Activity log copied.' : 'Could not copy log.', ok ? 'info' : 'error');
  }

  // Theme & Preferences
  setTheme(themeId: PipThemeId): void {
    this.currentTheme.set(themeId);
    this.writeStorage('pip_studio_theme', themeId);
    this.addLog(`Theme switched to ${PIP_THEMES[themeId].label}.`);
  }

  saveSettings(prefs: {
    model: PipModelOption['id'];
    persona: PipPersonaId;
    systemPrompt: string;
    voiceURI: string;
    voiceRate: number;
  }): void {
    const cleanPrompt = prefs.systemPrompt.trim() || PIP_PERSONA_PRESETS.concise.prompt;
    const clampedRate = Math.max(0.7, Math.min(1.5, Number(prefs.voiceRate) || 1.05));

    this.selectedModel.set(prefs.model);
    this.selectedPersona.set(prefs.persona);
    this.systemPrompt.set(cleanPrompt);
    this.selectedVoiceURI.set(prefs.voiceURI);
    this.voiceRate.set(clampedRate);

    this.writeStorage('pip_studio_model', prefs.model);
    this.writeStorage('pip_studio_persona', prefs.persona);
    this.writeStorage('pip_studio_system_prompt', cleanPrompt);
    this.writeStorage('pip_studio_voice_uri', prefs.voiceURI);
    this.writeStorage('pip_studio_voice_rate', String(clampedRate));

    this.settingsOpen.set(false);
    this.showToast('Companion settings saved.');
    this.addLog(`Settings updated (${prefs.model}, ${prefs.persona} persona).`);
  }

  toggleVoice(): void {
    const next = !this.voiceEnabled();
    this.voiceEnabled.set(next);
    this.writeStorage('pip_studio_voice_enabled', String(next));
    if (!next && this.isBrowser && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    this.showToast(next ? 'Spoken replies enabled.' : 'Spoken replies muted.');
  }

  toggleMute(): void {
    const next = !this.isMuted();
    this.isMuted.set(next);
    if (this.previewVideoEl) this.previewVideoEl.muted = next;
    if (this.miniVideoEl) this.miniVideoEl.muted = next;
    this.addLog(next ? 'Audio muted.' : 'Audio unmuted.');
  }

  // Focus Timer
  startTimer(): void {
    if (this.timerRunning()) return;
    if (this.timerRemainingSeconds() <= 0) {
      this.timerRemainingSeconds.set(this.timerTotalSeconds());
    }
    this.timerRunning.set(true);
    this.syncDocPipMeta();
    this.addLog(`Focus timer started (${this.timerFormatted()}).`);

    this.timerIntervalId = setInterval(() => {
      const next = Math.max(0, this.timerRemainingSeconds() - 1);
      this.timerRemainingSeconds.set(next);
      this.syncDocPipMeta();
      if (next === 0) {
        this.pauseTimer();
        const mins = Math.round(this.timerTotalSeconds() / 60);
        const doneMsg =
          mins <= 15
            ? "Break's over. Ready to jump back into focus?"
            : `Nice work. ${mins}-minute focus session complete.`;
        this.showToast(doneMsg);
        this.addLog(`Timer complete (${mins}m).`);
        this.presentReply(doneMsg);
      }
    }, 1000);
  }

  pauseTimer(): void {
    this.timerRunning.set(false);
    if (this.timerIntervalId) {
      clearInterval(this.timerIntervalId);
      this.timerIntervalId = null;
    }
    this.syncDocPipMeta();
  }

  toggleTimer(): void {
    if (this.timerRunning()) {
      this.pauseTimer();
      this.addLog('Focus timer paused.');
    } else {
      this.startTimer();
    }
  }

  resetTimer(presetMinutes?: number): void {
    this.pauseTimer();
    const mins = presetMinutes ?? this.timerPresetMinutes();
    this.timerPresetMinutes.set(mins);
    this.timerTotalSeconds.set(mins * 60);
    this.timerRemainingSeconds.set(mins * 60);
    this.syncDocPipMeta();
    this.addLog(`Timer reset to ${mins}m.`);
  }

  // Media Sources
  private stopActiveTracks(): void {
    if (this.currentStream) {
      this.currentStream.getTracks().forEach((track) => track.stop());
      this.currentStream = null;
    }
    if (this.uploadedObjectUrl) {
      URL.revokeObjectURL(this.uploadedObjectUrl);
      this.uploadedObjectUrl = null;
    }
  }

  private captureOffscreenStream(): void {
    const canvas = this.ensureOffscreenCanvas();
    if (!canvas) return;
    if (typeof canvas.captureStream === 'function') {
      try {
        this.currentStream = canvas.captureStream(30);
      } catch (err) {
        this.addLog(`Stream fallback: ${err instanceof Error ? err.message : 'direct canvas'}`);
      }
    }
    this.syncAllVideos();
  }

  startAiCompanionStream(): void {
    this.stopActiveTracks();
    this.activeSource.set('ai');
    this.sourceLabel.set('AI Companion');
    this.ensureCanvasLoop();
    this.captureOffscreenStream();
    this.addLog('Switched to AI Companion.');
  }

  startCanvasClockStream(): void {
    this.stopActiveTracks();
    this.activeSource.set('canvas');
    this.sourceLabel.set('Live Canvas Clock');
    this.ensureCanvasLoop();
    this.captureOffscreenStream();
    this.addLog('Switched to Live Canvas Clock.');
  }

  async startCameraStream(): Promise<void> {
    if (!this.isBrowser || !navigator.mediaDevices?.getUserMedia) {
      this.showToast('Camera API is not available in this browser.', 'error');
      this.addLog('Camera API unavailable.');
      return;
    }
    this.stopActiveTracks();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      this.currentStream = stream;
      this.activeSource.set('camera');
      this.sourceLabel.set('Webcam Feed');
      this.syncAllVideos();
      this.addLog('Webcam feed started.');
    } catch (err) {
      this.showToast('Camera access denied or unavailable.', 'error');
      this.addLog(`Camera error: ${err instanceof Error ? err.message : 'permission denied'}`);
      this.startAiCompanionStream();
    }
  }

  async startScreenShareStream(): Promise<void> {
    if (!this.isBrowser || !navigator.mediaDevices?.getDisplayMedia) {
      this.showToast('Screen sharing is not supported in this browser.', 'error');
      this.addLog('Screen share API unavailable.');
      return;
    }
    this.stopActiveTracks();
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          this.addLog('Screen sharing ended.');
          this.startAiCompanionStream();
        });
      }
      this.currentStream = stream;
      this.activeSource.set('screen');
      this.sourceLabel.set('Screen Share');
      this.syncAllVideos();
      this.addLog('Screen sharing started.');
    } catch (err) {
      this.showToast('Screen sharing canceled or unavailable.', 'error');
      this.addLog(`Screen share error: ${err instanceof Error ? err.message : 'canceled'}`);
      this.startAiCompanionStream();
    }
  }

  loadLocalVideoFile(file: File): void {
    if (!this.isBrowser || !file) return;
    if (!file.type.startsWith('video/')) {
      this.showToast('Please select a valid video file (MP4, WebM, etc.).', 'error');
      return;
    }
    this.stopActiveTracks();
    this.uploadedObjectUrl = URL.createObjectURL(file);
    this.activeSource.set('file');
    this.sourceLabel.set(file.name);
    this.syncAllVideos();
    this.addLog(`Loaded video file: ${file.name}`);
  }

  // Picture-in-Picture Modes
  async togglePip(): Promise<void> {
    if (!this.isBrowser) return;
    this.ensureBooted();

    if (this.pipMode() !== 'none') {
      await this.exitPip();
      return;
    }

    const src = this.activeSource();

    // 1. Prefer interactive Document Picture-in-Picture for AI Companion / Clock
    if ((src === 'ai' || src === 'canvas') && 'documentPictureInPicture' in window && window.documentPictureInPicture) {
      try {
        await this.openDocumentPip();
        return;
      } catch {
        this.addLog('Document PiP unavailable in this context; trying Video PiP.');
      }
    }

    // 2. Native Video Picture-in-Picture
    const videoEl = this.previewVideoEl;
    if (
      videoEl &&
      document.pictureInPictureEnabled &&
      (videoEl.srcObject || videoEl.src)
    ) {
      try {
        await videoEl.requestPictureInPicture();
        return;
      } catch {
        this.addLog('Native Video PiP blocked or unsupported; opening in-app floating PiP.');
      }
    }

    // 3. In-app floating mini PiP overlay (always works, even inside sandboxed iframes!)
    this.openMiniPip();
  }

  openMiniPip(): void {
    this.ensureBooted();
    if (this.docPipWindow && !this.docPipWindow.closed) {
      this.docPipWindow.close();
    }
    this.pipMode.set('mini');
    this.addLog('Opened floating Mini PiP overlay.');
  }

  async exitPip(): Promise<void> {
    if (this.docPipWindow && !this.docPipWindow.closed) {
      this.docPipWindow.close();
    }
    if (this.isBrowser && document.pictureInPictureElement) {
      try {
        await document.exitPictureInPicture();
      } catch {
        // ignore exit error
      }
    }
    if (this.pipMode() === 'mini') {
      this.pipMode.set('none');
      this.addLog('Closed Mini PiP overlay.');
    }
  }

  onVideoEnterPip(): void {
    this.pipMode.set('video');
    this.addLog('Entered native Video Picture-in-Picture.');
  }

  onVideoLeavePip(): void {
    if (this.pipMode() === 'video') {
      this.pipMode.set('none');
      this.addLog('Exited native Video Picture-in-Picture.');
    }
  }

  private async openDocumentPip(): Promise<void> {
    const pipApi = window.documentPictureInPicture;
    if (!pipApi) throw new Error('Document PiP API unavailable');

    const pipWin = await pipApi.requestWindow({ width: 420, height: 380 });
    this.docPipWindow = pipWin;

    const style = pipWin.document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; font-family: 'Plus Jakarta Sans', system-ui, sans-serif; }
      body { margin: 0; background: #0c0c0e; color: #f8f7f4; display: flex; flex-direction: column; height: 100vh; padding: 10px; gap: 8px; }
      .stage { position: relative; flex: 1; background: #16161b; border: 1px solid rgba(248,247,244,0.14); border-radius: 6px; overflow: hidden; display: flex; align-items: center; justify-content: center; }
      canvas { width: 100%; height: 100%; object-fit: cover; display: block; }
      .meta { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: rgba(248,247,244,0.65); font-variant-numeric: tabular-nums; padding: 0 2px; }
      .chips { display: flex; gap: 4px; flex-wrap: wrap; }
      .chip { background: #1f1f26; color: #f8f7f4; border: 1px solid rgba(248,247,244,0.16); border-radius: 4px; padding: 4px 8px; font-size: 11px; cursor: pointer; }
      .chip:hover { border-color: #ff4d00; }
      .auth-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; border-radius: 4px; background: #16161b; border: 1px solid rgba(248,247,244,0.16); font-size: 11px; color: rgba(248,247,244,0.85); }
      .auth-bar button { background: #1f1f26; color: #f8f7f4; border: 1px solid rgba(248,247,244,0.22); border-radius: 4px; padding: 3px 8px; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; }
      .auth-bar button:hover { border-color: #ff4d00; }
      form { display: flex; gap: 6px; }
      input { flex: 1; min-width: 0; background: #16161b; border: 1px solid rgba(248,247,244,0.2); color: #f8f7f4; border-radius: 4px; padding: 8px 10px; font-size: 12px; outline: none; }
      input:focus { border-color: #ff4d00; }
      button.send { background: #ff4d00; color: #0c0c0e; border: none; border-radius: 4px; padding: 8px 12px; font-size: 12px; font-weight: 700; cursor: pointer; }
      button.mic { background: #1f1f26; color: #f8f7f4; border: 1px solid rgba(248,247,244,0.16); border-radius: 4px; padding: 8px 10px; font-size: 12px; cursor: pointer; }
    `;
    pipWin.document.head.appendChild(style);

    const stage = pipWin.document.createElement('div');
    stage.className = 'stage';
    const canvas = pipWin.document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    stage.appendChild(canvas);
    pipWin.document.body.appendChild(stage);
    this.docPipCanvasEl = canvas;

    const meta = pipWin.document.createElement('div');
    meta.className = 'meta';
    const statusEl = pipWin.document.createElement('span');
    statusEl.textContent = this.aiStatusLabel();
    const timerEl = pipWin.document.createElement('span');
    timerEl.textContent = this.timerFormatted();
    meta.appendChild(statusEl);
    meta.appendChild(timerEl);
    pipWin.document.body.appendChild(meta);
    this.docPipStatusEl = statusEl;
    this.docPipTimerEl = timerEl;

    const chips = pipWin.document.createElement('div');
    chips.className = 'chips';
    for (const item of PIP_QUICK_PROMPTS.slice(0, 3)) {
      const btn = pipWin.document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.textContent = item.label;
      btn.addEventListener('click', () => void this.submitPrompt(item.prompt));
      chips.appendChild(btn);
    }
    pipWin.document.body.appendChild(chips);

    const authBar = pipWin.document.createElement('div');
    authBar.className = 'auth-bar';
    const authMsg = pipWin.document.createElement('span');
    authMsg.textContent = 'Sign in with Google for AI replies';
    const authBtn = pipWin.document.createElement('button');
    authBtn.type = 'button';
    authBtn.textContent = 'Sign in';
    authBtn.addEventListener('click', () => void this.signInForAi());
    authBar.appendChild(authMsg);
    authBar.appendChild(authBtn);
    pipWin.document.body.appendChild(authBar);
    this.docPipAuthBarEl = authBar;
    this.syncDocPipAuthBar(this.isSignedIn());

    const form = pipWin.document.createElement('form');
    const micBtn = pipWin.document.createElement('button');
    micBtn.type = 'button';
    micBtn.className = 'mic';
    micBtn.textContent = 'Mic';
    micBtn.title = 'Voice input';
    micBtn.addEventListener('click', () => this.toggleMicListening());

    const input = pipWin.document.createElement('input');
    input.type = 'text';
    input.placeholder = 'Ask companion...';

    const sendBtn = pipWin.document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.className = 'send';
    sendBtn.textContent = 'Ask';

    form.appendChild(micBtn);
    form.appendChild(input);
    form.appendChild(sendBtn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      input.value = '';
      const ok = await this.submitPrompt(val);
      if (!ok && !input.value.trim()) {
        input.value = val;
      }
    });
    pipWin.document.body.appendChild(form);

    this.pipMode.set('document');
    this.addLog('Opened interactive Document PiP window.');

    pipWin.addEventListener('pagehide', () => {
      this.docPipWindow = null;
      this.docPipCanvasEl = null;
      this.docPipTimerEl = null;
      this.docPipStatusEl = null;
      this.docPipAuthBarEl = null;
      if (this.pipMode() === 'document') {
        this.pipMode.set('none');
      }
      this.addLog('Closed Document PiP window.');
    });
  }

  private syncDocPipAuthBar(signedIn: boolean): void {
    if (this.docPipAuthBarEl) {
      this.docPipAuthBarEl.style.display = signedIn ? 'none' : 'flex';
    }
  }

  private syncDocPipMeta(): void {
    if (this.docPipTimerEl) {
      this.docPipTimerEl.textContent = this.timerFormatted();
    }
    if (this.docPipStatusEl) {
      this.docPipStatusEl.textContent = this.aiStatusLabel();
    }
  }

  // AI Companion Chat (Server-side Gemini API route)
  clearChat(): void {
    this.chatHistory.set([]);
    this.aiStatus.set('idle');
    this.lastError.set(null);
    this.aiMessage.set(DEFAULT_GREETING);
    this.lastAiReply.set(DEFAULT_GREETING);
    this.syncDocPipMeta();
    this.showToast('Conversation memory cleared.');
    this.addLog('Conversation history cleared.');
  }

  private pushHistory(role: 'user' | 'model', text: string): void {
    this.chatHistory.update((list) => {
      const next = [...list, { role, text }];
      return next.length > MAX_HISTORY_MESSAGES ? next.slice(next.length - MAX_HISTORY_MESSAGES) : next;
    });
  }

  private presentReply(reply: string): void {
    this.aiStatus.set('speaking');
    this.lastError.set(null);
    this.aiMessage.set(reply);
    this.lastAiReply.set(reply);
    this.syncDocPipMeta();
    this.addLog(`AI: ${reply}`);
    this.speakReply(reply);

    if (this.speakingResetTimer) {
      clearTimeout(this.speakingResetTimer);
    }
    this.speakingResetTimer = setTimeout(() => {
      if (this.aiStatus() === 'speaking') {
        this.aiStatus.set('idle');
        this.syncDocPipMeta();
      }
    }, 6000);
  }

  async signInForAi(): Promise<void> {
    const user = await this.firebase.signInWithGoogle();
    if (user) {
      this.lastError.set(null);
      if (this.aiStatus() === 'error') {
        this.aiStatus.set('idle');
        this.aiMessage.set(DEFAULT_GREETING);
        this.syncDocPipMeta();
      }
      this.showToast(`Signed in as ${user.displayName || user.email || 'Google user'}.`);
      this.addLog('Signed in for AI Companion replies.');
    } else if (this.firebase.authError()) {
      this.showToast(this.firebase.authError()!, 'error');
    }
  }

  async submitPrompt(rawPrompt: string): Promise<boolean> {
    const prompt = rawPrompt.trim();
    if (!prompt) return false;

    this.ensureBooted();
    if (this.activeSource() !== 'ai') {
      this.startAiCompanionStream();
    }

    const idToken = await this.firebase.getIdToken();
    if (!idToken) {
      const authMsg = 'Sign in with Google to use AI Companion replies.';
      this.aiStatus.set('error');
      this.lastError.set(authMsg);
      this.aiMessage.set(authMsg);
      this.syncDocPipMeta();
      this.showToast(authMsg, 'error');
      this.addLog('AI Companion paused: Google sign-in required.');
      return false;
    }

    this.aiStatus.set('thinking');
    this.lastError.set(null);
    this.aiMessage.set(`“${prompt}”`);
    this.syncDocPipMeta();
    this.addLog(`You: ${prompt}`);

    const nextContents = [...this.chatHistory(), { role: 'user' as const, text: prompt }].slice(
      -MAX_HISTORY_MESSAGES
    );

    try {
      const headers = new HttpHeaders({ Authorization: `Bearer ${idToken}` });
      const response = await firstValueFrom(
        this.http.post<{ reply: string; model: string }>(
          '/api/pip/chat',
          {
            model: this.selectedModel(),
            systemInstruction: this.systemPrompt(),
            contents: nextContents
          },
          { headers }
        )
      );
      const reply = (response?.reply || '').trim() || "I'm right here with you.";
      this.pushHistory('user', prompt);
      this.pushHistory('model', reply);
      this.presentReply(reply);
      return true;
    } catch (err) {
      const serverMsg =
        err instanceof HttpErrorResponse
          ? err.error?.error || err.message || 'Could not reach the AI companion service.'
          : err instanceof Error
            ? err.message
            : 'Could not reach the AI companion service.';
      this.aiStatus.set('error');
      this.lastError.set(serverMsg);
      this.aiMessage.set(serverMsg);
      this.syncDocPipMeta();
      this.showToast(serverMsg, 'error');
      this.addLog(`AI Error: ${serverMsg}`);
      return false;
    }
  }

  // Speech Synthesis & Recognition
  private initVoices(): void {
    if (!this.isBrowser || !('speechSynthesis' in window)) return;
    const load = () => {
      const list = window.speechSynthesis.getVoices();
      if (list.length > 0) {
        this.availableVoices.set(list);
      }
    };
    load();
    window.speechSynthesis.addEventListener('voiceschanged', load);
  }

  private speakReply(text: string): void {
    if (!this.voiceEnabled() || !this.isBrowser || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = this.voiceRate();
    utter.pitch = 1.02;
    const uri = this.selectedVoiceURI();
    if (uri) {
      const match = this.availableVoices().find((v) => v.voiceURI === uri);
      if (match) utter.voice = match;
    }
    window.speechSynthesis.speak(utter);
  }

  private initSpeechRecognition(): void {
    if (!this.isBrowser) return;
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onstart = () => {
      this.isListening.set(true);
      this.addLog('Listening for voice prompt...');
    };
    rec.onend = () => {
      this.isListening.set(false);
    };
    rec.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript?.trim();
      if (transcript) {
        void this.submitPrompt(transcript);
      }
    };
    rec.onerror = () => {
      this.isListening.set(false);
      this.showToast('Could not capture voice input.', 'error');
    };
    this.recognition = rec;
  }

  toggleMicListening(): void {
    if (!this.recognition) {
      this.showToast('Voice input is not supported in this browser.', 'error');
      return;
    }
    try {
      if (this.isListening()) {
        this.recognition.stop();
      } else {
        this.recognition.start();
      }
    } catch {
      this.showToast('Could not start microphone.', 'error');
    }
  }

  // Canvas Rendering Loop
  private ensureCanvasLoop(): void {
    if (!this.isBrowser || this.animationFrameId !== null) return;
    const render = () => {
      this.drawFrame();
      this.animationFrameId = window.requestAnimationFrame(render);
    };
    this.animationFrameId = window.requestAnimationFrame(render);
  }

  private drawFrame(): void {
    const src = this.activeSource();
    if (src !== 'ai' && src !== 'canvas') {
      return;
    }
    const canvas = this.ensureOffscreenCanvas();
    const ctx = this.offscreenCtx;
    if (!canvas || !ctx) return;

    if (src === 'ai') {
      this.drawAiCompanion(ctx, canvas.width, canvas.height);
    } else {
      this.drawClockCanvas(ctx, canvas.width, canvas.height);
    }

    // Mirror onto visible surfaces
    if (this.previewCanvasEl) {
      const pCtx = this.previewCanvasEl.getContext('2d');
      if (pCtx) {
        pCtx.drawImage(canvas, 0, 0, this.previewCanvasEl.width, this.previewCanvasEl.height);
      }
    }
    if (this.miniCanvasEl) {
      const mCtx = this.miniCanvasEl.getContext('2d');
      if (mCtx) {
        mCtx.drawImage(canvas, 0, 0, this.miniCanvasEl.width, this.miniCanvasEl.height);
      }
    }
    if (this.docPipWindow && !this.docPipWindow.closed && this.docPipCanvasEl) {
      const dCtx = this.docPipCanvasEl.getContext('2d');
      if (dCtx) {
        dCtx.drawImage(canvas, 0, 0, this.docPipCanvasEl.width, this.docPipCanvasEl.height);
      }
    }
  }

  private wrapCanvasText(
    context: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    maxWidth: number,
    lineHeight: number,
    maxLines = 4
  ): void {
    const paragraphs = String(text || '').split(/\n+/);
    const lines: string[] = [];
    let truncated = false;

    outer: for (let p = 0; p < paragraphs.length; p++) {
      const words = paragraphs[p].trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;
      let line = words[0];

      for (let n = 1; n < words.length; n++) {
        const testLine = `${line} ${words[n]}`;
        if (context.measureText(testLine).width > maxWidth) {
          lines.push(line);
          if (lines.length === maxLines) {
            truncated = true;
            break outer;
          }
          line = words[n];
        } else {
          line = testLine;
        }
      }
      lines.push(line);
      if (lines.length === maxLines && p < paragraphs.length - 1) {
        truncated = true;
        break;
      }
    }

    if (truncated && lines.length > 0) {
      let last = lines[lines.length - 1].replace(/[.,;:!?]*$/, '');
      while (last.length > 0 && context.measureText(`${last}…`).width > maxWidth) {
        last = last.slice(0, -1).trimEnd();
      }
      lines[lines.length - 1] = `${last}…`;
    }

    lines.forEach((l, i) => {
      context.fillText(l, x, y + i * lineHeight);
    });
  }

  private drawAiCompanion(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const theme = PIP_THEMES[this.currentTheme()] || PIP_THEMES.obsidian;
    const status = this.aiStatus();

    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, theme.bg1);
    grad.addColorStop(1, theme.bg2);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle dot matrix grid for studio texture
    ctx.fillStyle = 'rgba(248, 247, 244, 0.04)';
    for (let gx = 40; gx < w; gx += 48) {
      for (let gy = 40; gy < h; gy += 48) {
        ctx.fillRect(gx, gy, 2, 2);
      }
    }

    const bob = Math.sin(this.angle * 2) * (status === 'speaking' ? 14 : 8);
    const avatarX = 265;
    const avatarY = h / 2 + 18 + bob;

    const glow = ctx.createRadialGradient(avatarX, avatarY, 20, avatarX, avatarY, 210);
    if (status === 'thinking') {
      glow.addColorStop(0, 'rgba(250, 204, 21, 0.3)');
    } else if (status === 'error') {
      glow.addColorStop(0, 'rgba(244, 63, 94, 0.32)');
    } else if (status === 'speaking') {
      glow.addColorStop(0, theme.glow);
    } else {
      glow.addColorStop(0, theme.glow);
    }
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(avatarX, avatarY, 210, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.translate(avatarX, avatarY);

    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(0, -110);
    ctx.lineTo(0, -155);
    ctx.stroke();

    const eyeColor = status === 'thinking' ? '#facc15' : status === 'error' ? '#fb7185' : theme.accent;
    ctx.fillStyle = eyeColor;
    ctx.beginPath();
    ctx.arc(0, -165, 16, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#e7e5e0';
    ctx.beginPath();
    ctx.roundRect(-115, -115, 230, 200, 56);
    ctx.fill();

    ctx.fillStyle = '#0c0c0e';
    ctx.beginPath();
    ctx.roundRect(-90, -85, 180, 140, 34);
    ctx.fill();

    this.blinkTimer = (this.blinkTimer + 1) % 180;
    const isBlinking = this.blinkTimer > 170;

    ctx.fillStyle = eyeColor;
    if (isBlinking) {
      ctx.fillRect(-55, -25, 36, 8);
      ctx.fillRect(19, -25, 36, 8);
    } else if (status === 'thinking') {
      ctx.beginPath();
      ctx.arc(-37, -38, 16, 0, Math.PI * 2);
      ctx.arc(37, -38, 16, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.roundRect(-55, -48, 36, 48, 16);
      ctx.roundRect(19, -48, 36, 48, 16);
      ctx.fill();
    }

    ctx.strokeStyle = eyeColor;
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.beginPath();
    if (status === 'speaking') {
      const mouthOpen = Math.abs(Math.sin(this.angle * 8)) * 14 + 4;
      ctx.ellipse(0, 24, 22, mouthOpen, 0, 0, Math.PI * 2);
    } else if (status === 'thinking' || status === 'error') {
      ctx.moveTo(-18, 26);
      ctx.lineTo(18, 26);
    } else {
      ctx.arc(0, 14, 22, 0.2 * Math.PI, 0.8 * Math.PI);
    }
    ctx.stroke();
    ctx.restore();

    // Speech Bubble
    const bubbleX = 455;
    const bubbleY = 152;
    const bubbleW = 755;
    const bubbleH = 416;

    ctx.fillStyle = 'rgba(22, 22, 27, 0.94)';
    ctx.strokeStyle =
      status === 'thinking'
        ? 'rgba(250, 204, 21, 0.55)'
        : status === 'error'
          ? 'rgba(244, 63, 94, 0.55)'
          : theme.border;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(bubbleX, bubbleY, bubbleW, bubbleH, 28);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = 'rgba(22, 22, 27, 0.94)';
    ctx.beginPath();
    ctx.moveTo(bubbleX, h / 2 - 20);
    ctx.lineTo(bubbleX - 36, h / 2 + 10);
    ctx.lineTo(bubbleX, h / 2 + 34);
    ctx.closePath();
    ctx.fill();

    // Bubble Header
    ctx.textAlign = 'left';
    ctx.fillStyle =
      status === 'thinking' ? '#facc15' : status === 'error' ? '#fb7185' : theme.header;
    ctx.font = 'bold 26px "Space Mono", monospace';
    const headerLabel =
      status === 'thinking'
        ? 'THINKING…'
        : status === 'error'
          ? 'CONNECTION NEEDED'
          : status === 'speaking'
            ? 'AI COMPANION'
            : 'READY TO HELP';
    ctx.fillText(headerLabel, bubbleX + 48, bubbleY + 72);

    // Focus timer readout inside speech bubble
    if (this.timerRunning() || this.timerRemainingSeconds() !== this.timerTotalSeconds()) {
      const pillText = this.timerFormatted();
      ctx.font = 'bold 26px "Space Mono", monospace';
      const pw = ctx.measureText(pillText).width + 38;
      ctx.fillStyle = this.timerRunning() ? 'rgba(255, 77, 0, 0.2)' : 'rgba(248, 247, 244, 0.08)';
      ctx.strokeStyle = this.timerRunning() ? theme.border : 'rgba(248, 247, 244, 0.22)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(bubbleX + bubbleW - pw - 42, bubbleY + 38, pw, 44, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f8f7f4';
      ctx.textAlign = 'center';
      ctx.fillText(pillText, bubbleX + bubbleW - pw / 2 - 42, bubbleY + 69);
      ctx.textAlign = 'left';
    }

    const msg = this.aiMessage();
    const fontSize = msg.length > 130 ? 28 : msg.length > 80 ? 34 : 40;
    const lineHeight = msg.length > 130 ? 42 : msg.length > 80 ? 48 : 56;
    const maxLines = msg.length > 130 ? 6 : 4;

    ctx.fillStyle = '#f8f7f4';
    ctx.font = `500 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
    this.wrapCanvasText(ctx, msg, bubbleX + 48, bubbleY + 148, bubbleW - 96, lineHeight, maxLines);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(248, 247, 244, 0.55)';
    ctx.font = '500 22px "Space Mono", monospace';
    ctx.fillText(
      new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      w - 56,
      h - 42
    );

    this.angle += 0.03;
  }

  private drawClockCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const theme = PIP_THEMES[this.currentTheme()] || PIP_THEMES.obsidian;

    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, theme.bg1);
    grad.addColorStop(1, theme.bg2);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const orb1X = w * 0.35 + Math.sin(this.angle) * 140;
    const orb1Y = h * 0.45 + Math.cos(this.angle * 0.8) * 90;
    const glow1 = ctx.createRadialGradient(orb1X, orb1Y, 10, orb1X, orb1Y, 280);
    glow1.addColorStop(0, theme.glow);
    glow1.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow1;
    ctx.fillRect(0, 0, w, h);

    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour12: false });
    const dateStr = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });

    ctx.textAlign = 'center';
    ctx.fillStyle = '#f8f7f4';
    ctx.font = 'bold 116px "Space Mono", monospace';
    ctx.fillText(timeStr, w / 2, h / 2 + 12);

    ctx.fillStyle = 'rgba(248, 247, 244, 0.72)';
    ctx.font = '500 32px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.fillText(dateStr, w / 2, h / 2 + 78);

    if (this.timerRunning() || this.timerRemainingSeconds() !== this.timerTotalSeconds()) {
      ctx.fillStyle = this.timerRunning() ? theme.accent : 'rgba(248, 247, 244, 0.5)';
      ctx.font = 'bold 30px "Space Mono", monospace';
      ctx.fillText(`FOCUS TIMER  ${this.timerFormatted()}`, w / 2, h / 2 + 142);
    }

    ctx.fillStyle = 'rgba(248, 247, 244, 0.45)';
    ctx.font = '700 20px "Space Mono", monospace';
    ctx.fillText('PIP STUDIO · LIVE CANVAS STREAM', w / 2, h - 42);

    this.angle += 0.015;
  }

  ngOnDestroy(): void {
    this.stopActiveTracks();
    this.pauseTimer();
    if (this.animationFrameId !== null && this.isBrowser) {
      window.cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    if (this.speakingResetTimer) {
      clearTimeout(this.speakingResetTimer);
      this.speakingResetTimer = null;
    }
    if (this.isBrowser && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    if (this.docPipWindow && !this.docPipWindow.closed) {
      this.docPipWindow.close();
    }
  }
}
