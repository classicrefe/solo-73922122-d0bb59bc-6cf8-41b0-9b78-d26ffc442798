/**
 * WebAudioOutput —— 浏览器真实发声实现。
 *
 * 音频图：
 *   每次击拍: Oscillator -> hitGain(包络) -> voiceGain[声部]
 *   voiceGain -> masterGain -> compressor -> destination
 *
 * 静音只把对应 voiceGain 拉到 0；所有拍点照常排程，相位连续，
 * 因此解除静音后接到的正是“原来的下一拍”。
 */
import type { AudioOutput, HitToken, ScheduleHitRequest } from '../core/output';
import type { VoiceId } from '../core/pattern';

interface WebHitToken extends HitToken {
  source: AudioScheduledSourceNode;
  hitGain: GainNode;
}

export class WebAudioOutput implements AudioOutput {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private readonly voiceGain: [GainNode | null, GainNode | null] = [null, null];
  private readonly voiceAnalyser: [AnalyserNode | null, AnalyserNode | null] = [null, null];
  private readonly rmsBuf: [Uint8Array<ArrayBuffer> | null, Uint8Array<ArrayBuffer> | null] = [
    null,
    null,
  ];
  private readonly activeSources = new Set<AudioScheduledSourceNode>();
  private readonly muted: [boolean, boolean] = [false, false];
  private idSeq = 0;

  /** 必须在用户手势（点击开始）中调用。 */
  unlock(): void {
    if (!this.ctx) {
      const Ctor: typeof AudioContext | undefined =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error('当前浏览器不支持 Web Audio API');

      const ctx = new Ctor();
      this.ctx = ctx;

      this.master = ctx.createGain();
      this.master.gain.value = 1;

      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -14;
      this.compressor.knee.value = 24;
      this.compressor.ratio.value = 6;

      this.master.connect(this.compressor);
      this.compressor.connect(ctx.destination);

      ([0, 1] as VoiceId[]).forEach((voice) => {
        const g = ctx.createGain();
        g.gain.value = this.muted[voice] ? 0 : 1;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        // 声部增益 -> 分析器 -> 总线：分析器位于静音增益之后，
        // 因此静音时 getVoiceRms 必然接近 0，可用于实测静音效果。
        g.connect(analyser);
        analyser.connect(this.master!);
        this.voiceGain[voice] = g;
        this.voiceAnalyser[voice] = analyser;
        this.rmsBuf[voice] = new Uint8Array(analyser.fftSize);
      });
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  get context(): AudioContext | null {
    return this.ctx;
  }

  now(): number {
    return this.ctx ? this.ctx.currentTime : performance.now() / 1000;
  }

  /**
   * 某声部当前分析窗的 RMS 能量（0..1）。
   * 位于声部静音增益之后，可用于自动化实测“是否真的出声 / 静音”。
   */
  getVoiceRms(voice: VoiceId): number {
    const analyser = this.voiceAnalyser[voice];
    const buf = this.rmsBuf[voice];
    if (!analyser || !buf) return 0;
    analyser.getByteTimeDomainData(buf);
    let sumSq = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / buf.length);
  }

  restoreTransport(): void {
    if (!this.ctx || !this.master) return;
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setValueAtTime(1, t);
  }

  silenceTransport(): void {
    if (!this.ctx || !this.master) return;
    const t = this.ctx.currentTime;
    // 快速淡出，杜绝停止瞬间的爆音。
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setTargetAtTime(0.0001, t, 0.012);
    // 兜底：停掉所有还在响 / 尚未启动的源。
    for (const source of this.activeSources) {
      try {
        source.stop(t + 0.06);
      } catch {
        /* 已停止 */
      }
    }
    this.activeSources.clear();
  }

  setMuted(voice: VoiceId, muted: boolean): void {
    this.muted[voice] = muted;
    const g = this.voiceGain[voice];
    const ctx = this.ctx;
    if (!g || !ctx) return;
    const t = ctx.currentTime;
    g.gain.cancelScheduledValues(t);
    // 很短的线性淡出 / 淡入，避免咔哒声；相对于拍点间隔足够快。
    g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), t);
    g.gain.linearRampToValueAtTime(muted ? 0.0001 : 1, t + 0.012);
    if (muted) {
      // 到点后彻底归零。
      g.gain.setTargetAtTime(0, t + 0.014, 0.004);
    }
  }

  scheduleHit(req: ScheduleHitRequest): HitToken {
    if (!this.ctx || !this.voiceGain[req.voice]) {
      // 理论上 UI 会先 unlock；兜底尝试一次。
      this.unlock();
    }
    const ctx = this.ctx!;
    const destination = this.voiceGain[req.voice]!;
    const { time, accent, voice } = req;

    const hitGain = ctx.createGain();
    hitGain.gain.value = 0.0001;
    hitGain.connect(destination);

    const source =
      voice === 0
        ? this.buildHighVoice(ctx, hitGain, time, accent)
        : this.buildLowVoice(ctx, hitGain, time, accent);

    const token: WebHitToken = { id: ++this.idSeq, source, hitGain };

    source.onended = () => {
      this.activeSources.delete(source);
      try {
        hitGain.disconnect();
      } catch {
        /* already disconnected */
      }
    };
    this.activeSources.add(source);

    source.start(time);
    // 包络本身已经淡出；这里给一个确定的回收时刻。
    source.stop(time + 0.3);
    return token;
  }

  cancelHit(token: HitToken): void {
    const t = token as WebHitToken;
    if (!t || !t.source) return;
    this.activeSources.delete(t.source);
    // 先断开本拍增益：即使个别浏览器对“取消未来 start”处理不同，也不会出声。
    try {
      t.hitGain.disconnect();
    } catch {
      /* noop */
    }
    try {
      t.source.onended = null;
      t.source.stop();
    } catch {
      /* 已经开始并结束 / 已停止 */
    }
    try {
      t.source.disconnect();
    } catch {
      /* noop */
    }
  }

  /** 声部 A：高亮、短促的高音梆子 / 木片声。 */
  private buildHighVoice(
    ctx: AudioContext,
    out: GainNode,
    time: number,
    accent: boolean,
  ): AudioScheduledSourceNode {
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    const base = accent ? 1560 : 1320;
    const end = accent ? 940 : 800;
    osc.frequency.setValueAtTime(base, time);
    osc.frequency.exponentialRampToValueAtTime(end, time + 0.035);

    const peak = accent ? 0.85 : 0.55;
    out.gain.setValueAtTime(0.0001, time);
    out.gain.exponentialRampToValueAtTime(peak, time + 0.004);
    out.gain.exponentialRampToValueAtTime(0.0001, time + 0.11);

    // 加一点高八度的“叩击”泛音。
    const click = ctx.createOscillator();
    click.type = 'square';
    click.frequency.setValueAtTime(base * 2.05, time);
    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(accent ? 0.18 : 0.1, time);
    clickGain.gain.exponentialRampToValueAtTime(0.0001, time + 0.025);
    click.connect(clickGain);
    clickGain.connect(out);
    click.start(time);
    click.stop(time + 0.04);

    osc.connect(out);
    return osc;
  }

  /** 声部 B：低沉的鼓 / 通鼓声。 */
  private buildLowVoice(
    ctx: AudioContext,
    out: GainNode,
    time: number,
    accent: boolean,
  ): AudioScheduledSourceNode {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(accent ? 175 : 148, time);
    osc.frequency.exponentialRampToValueAtTime(52, time + 0.12);

    const peak = accent ? 1.0 : 0.78;
    out.gain.setValueAtTime(0.0001, time);
    out.gain.exponentialRampToValueAtTime(peak, time + 0.006);
    out.gain.exponentialRampToValueAtTime(0.0001, time + 0.22);

    osc.connect(out);
    return osc;
  }
}
