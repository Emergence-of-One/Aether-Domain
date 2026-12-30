import { Injectable, signal } from '@angular/core';

@Injectable({
  providedIn: 'root'
})
export class SoundService {
  private audioCtx: AudioContext | null = null;
  readonly soundEnabled = signal<boolean>(true);

  constructor() {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem('fresnel-sound-cues');
      if (stored !== null) {
        this.soundEnabled.set(stored === 'true');
      }
    }
  }

  toggleSound(): void {
    const nextState = !this.soundEnabled();
    this.soundEnabled.set(nextState);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('fresnel-sound-cues', String(nextState));
    }
    // If enabling sound, give a tiny haptic/audio confirmation chime
    if (nextState) {
      this.playTone(880, 0.05, 0.06, 'sine');
    }
  }

  setSoundEnabled(enabled: boolean): void {
    this.soundEnabled.set(enabled);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('fresnel-sound-cues', String(enabled));
    }
  }

  initAudioContext(): void {
    if (typeof window === 'undefined') return;
    try {
      if (!this.audioCtx) {
        const AudioCtxClass =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtxClass) {
          this.audioCtx = new AudioCtxClass();
        }
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume();
      }
    } catch {
      // AudioContext unavailable or restricted
    }
  }

  /**
   * Subtle, pleasant two-tone chime when the 'Scanning' stage finishes
   * and transitions into 'Analyzing'.
   * Pattern: E5 (659 Hz) -> B5 (988 Hz) with soft exponential decay.
   */
  playScanningCompleteCue(): void {
    if (!this.soundEnabled() || typeof window === 'undefined') return;
    try {
      this.initAudioContext();
      if (!this.audioCtx) return;

      const now = this.audioCtx.currentTime;

      // Note 1: E5 (659.25 Hz)
      this.scheduleTone(659.25, now, 0.16, 0.07);

      // Note 2: B5 (987.77 Hz), starting 80ms later
      this.scheduleTone(987.77, now + 0.08, 0.26, 0.09);
    } catch {
      // Audio playback failed gracefully
    }
  }

  /**
   * Warm, harmonic 3-note ascending chime when the audit completes
   * and the final report with all 15 commits is ready for inspection.
   * Pattern: C5 (523 Hz) -> G5 (784 Hz) -> C6 (1046.5 Hz) with a light resonant shimmer.
   */
  playReportReadyCue(): void {
    if (!this.soundEnabled() || typeof window === 'undefined') return;
    try {
      this.initAudioContext();
      if (!this.audioCtx) return;

      const now = this.audioCtx.currentTime;

      // Triad: C5 -> G5 -> C6
      this.scheduleTone(523.25, now, 0.22, 0.08);
      this.scheduleTone(783.99, now + 0.09, 0.28, 0.09);
      this.scheduleTone(1046.5, now + 0.18, 0.48, 0.11);

      // High octave whisper harmonic for crystalline finish (G6)
      this.scheduleTone(1567.98, now + 0.22, 0.35, 0.025);
    } catch {
      // Audio playback failed gracefully
    }
  }

  private scheduleTone(
    frequency: number,
    startTime: number,
    duration: number,
    peakVolume: number
  ): void {
    if (!this.audioCtx) return;

    const osc = this.audioCtx.createOscillator();
    const gain = this.audioCtx.createGain();
    const filter = this.audioCtx.createBiquadFilter();

    // Gentle lowpass filter to remove harsh digital edges
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3200, startTime);

    osc.type = 'sine';
    osc.frequency.setValueAtTime(frequency, startTime);

    // Smooth envelope: quick attack to avoid clicking, exponential decay
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakVolume, startTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.audioCtx.destination);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.05);
  }

  private playTone(
    frequency: number,
    duration: number,
    volume: number,
    type: OscillatorType = 'sine'
  ): void {
    try {
      this.initAudioContext();
      if (!this.audioCtx) return;
      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();

      osc.type = type;
      osc.frequency.setValueAtTime(frequency, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(volume, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      osc.connect(gain);
      gain.connect(this.audioCtx.destination);

      osc.start(now);
      osc.stop(now + duration + 0.05);
    } catch {
      // Audio playback failed gracefully
    }
  }
}
