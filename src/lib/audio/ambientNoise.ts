import type { AmbientSoundType } from '../../types/book';

/**
 * 100% offline Web Audio API ambient soundscape synthesizer for immersive audiobook listening.
 */
class AmbientSoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private activeNodes: AudioNode[] = [];
  private currentType: AmbientSoundType = 'none';
  private volume = 0.22;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0;
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private clearNodes() {
    for (const node of this.activeNodes) {
      try {
        if ('stop' in node && typeof (node as AudioBufferSourceNode).stop === 'function') {
          (node as AudioBufferSourceNode).stop();
        }
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeNodes = [];
  }

  private createNoiseBuffer(ctx: AudioContext, kind: 'pink' | 'brown', seconds = 4): AudioBuffer {
    const length = ctx.sampleRate * seconds;
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const out = buffer.getChannelData(ch);
      if (kind === 'pink') {
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
        for (let i = 0; i < length; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.96900 * b2 + white * 0.1538520;
          b3 = 0.86650 * b3 + white * 0.3104856;
          b4 = 0.55000 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.0168980;
          out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.04;
          b6 = white * 0.115926;
        }
      } else {
        let last = 0;
        for (let i = 0; i < length; i++) {
          const white = Math.random() * 2 - 1;
          last = (last + 0.02 * white) / 1.02;
          out[i] = last * 0.9;
        }
      }
    }
    return buffer;
  }

  public start(type: AmbientSoundType, volume = this.volume) {
    this.volume = volume;
    if (type === 'none') {
      this.stop();
      return;
    }

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    if (this.currentType === type && this.activeNodes.length > 0) {
      this.setVolume(volume);
      return;
    }

    this.clearNodes();
    this.currentType = type;

    if (type === 'rain') {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, 'pink', 5);
      src.loop = true;

      const bandpass = ctx.createBiquadFilter();
      bandpass.type = 'bandpass';
      bandpass.frequency.value = 1150;
      bandpass.Q.value = 0.65;

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 3200;

      src.connect(bandpass);
      bandpass.connect(lowpass);
      lowpass.connect(this.masterGain);
      src.start();
      this.activeNodes.push(src, bandpass, lowpass);
    } else if (type === 'fireplace') {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, 'brown', 5);
      src.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 320;

      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.35;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 80;
      lfo.connect(lfoGain);
      lfoGain.connect(lp.frequency);

      src.connect(lp);
      lp.connect(this.masterGain);
      src.start();
      lfo.start();
      this.activeNodes.push(src, lp, lfo, lfoGain);
    } else if (type === 'breeze') {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, 'pink', 6);
      src.loop = true;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 460;
      filter.Q.value = 1.4;

      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.14;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 180;
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);

      src.connect(filter);
      filter.connect(this.masterGain);
      src.start();
      lfo.start();
      this.activeNodes.push(src, filter, lfo, lfoGain);
    } else if (type === 'night') {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, 'brown', 5);
      src.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 240;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 136.1;
      const oscGain = ctx.createGain();
      oscGain.gain.value = 0.04;

      src.connect(lp);
      lp.connect(this.masterGain);
      osc.connect(oscGain);
      oscGain.connect(this.masterGain);
      src.start();
      osc.start();
      this.activeNodes.push(src, lp, osc, oscGain);
    } else if (type === 'cafe') {
      const src = ctx.createBufferSource();
      src.buffer = this.createNoiseBuffer(ctx, 'pink', 6);
      src.loop = true;

      const warm = ctx.createBiquadFilter();
      warm.type = 'bandpass';
      warm.frequency.value = 680;
      warm.Q.value = 0.9;

      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.22;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 120;
      lfo.connect(lfoGain);
      lfoGain.connect(warm.frequency);

      src.connect(warm);
      warm.connect(this.masterGain);
      src.start();
      lfo.start();
      this.activeNodes.push(src, warm, lfo, lfoGain);
    }

    const now = ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
    this.masterGain.gain.linearRampToValueAtTime(Math.max(0.01, this.volume), now + 0.6);
  }

  public setVolume(vol: number) {
    this.volume = vol;
    if (!this.ctx || !this.masterGain || this.currentType === 'none') return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.linearRampToValueAtTime(Math.max(0.01, vol), now + 0.2);
  }

  public stop() {
    this.currentType = 'none';
    if (this.ctx && this.masterGain) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.linearRampToValueAtTime(0, now + 0.25);
      window.setTimeout(() => {
        if (this.currentType === 'none') this.clearNodes();
      }, 280);
    } else {
      this.clearNodes();
    }
  }
}

export const ambientEngine = new AmbientSoundEngine();

export const AMBIENT_OPTIONS: Array<{ id: AmbientSoundType; label: string; desc: string }> = [
  { id: 'none', label: '关闭白噪音', desc: '纯净主播人声' },
  { id: 'rain', label: '檐下细雨', desc: '轻柔雨声伴读' },
  { id: 'fireplace', label: '壁炉暖火', desc: '温暖低沉炉火声' },
  { id: 'breeze', label: '书房微风', desc: '清风拂窗舒缓声' },
  { id: 'night', label: '静谧夜色', desc: '深夜助眠氛围声' },
  { id: 'cafe', label: '午后书吧', desc: '舒缓轻柔书店氛围' },
];
