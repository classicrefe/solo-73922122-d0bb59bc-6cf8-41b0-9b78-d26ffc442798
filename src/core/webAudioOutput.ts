/**
 * WebAudioOutput —— 浏览器真实发声实现。
 *
 * 音频图：
 *   每小节每声部: AudioBufferSourceNode(预渲染整小节) -> voiceGain[声部]
 *   voiceGain -> masterGain -> compressor -> destination
 *
 * 声源节点优化：
 *   旧实现“每一拍”都现场建 1~2 个 OscillatorNode（高音声部还有一个 click
 *   泛音振荡器）。现在每个“声部 × 节奏型”只通过 OfflineAudioContext 离线
 *   渲染一次整小节 AudioBuffer（合成图 / 包络 / 首拍重音与旧实现逐帧一致），
 *   之后该节奏的每一小节只用 1 个 AudioBufferSourceNode 播放。
 *   => 固定节奏下，每多排一个小节，两声部合计恰好新建 2 个 Web Audio 声源。
 *   离线渲染用的振荡器挂在 OfflineAudioContext 上且按节奏型缓存，不会随
 *   小节增长；实时 AudioContext 上不再创建 OscillatorNode。
 *
 * 静音只把对应 voiceGain 拉到 0；所有拍点照常排程，相位连续，
 * 因此解除静音后接到的正是“原来的下一拍”。
 */
import type {
  AudioOutput,
  BarToken,
  HitToken,
  ScheduleHitRequest,
  ScheduleVoiceBarRequest,
} from '../core/output';
import type { Pattern, VoiceId } from '../core/pattern';

/** 与旧实现 `source.stop(time + 0.3)` 对齐的尾音余量（秒）。 */
const HIT_TAIL_SECONDS = 0.3;
/** 最多缓存多少个“声部 × 节奏型”整小节缓冲，防止拖动滑块扫出太多节奏。 */
const BUFFER_CACHE_LIMIT = 48;

interface WebHitToken extends HitToken {
  source: AudioScheduledSourceNode;
  hitGain: GainNode;
}

interface WebBarToken extends BarToken {
  voice: VoiceId;
  startTime: number;
  cancelled: boolean;
  /** 缓冲渲染完成后挂上的实时声源；未完成时为 null。 */
  source: AudioBufferSourceNode | null;
  /** 极端环境没有 OfflineAudioContext 时的逐拍回退令牌。 */
  fallbackHits: HitToken[] | null;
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

  /** 实测 / 排障计数：实时 AudioContext 上累计新建的声源节点总数。 */
  liveSourceCreatedCount = 0;
  liveOscillatorCreatedCount = 0;
  liveBufferSourceCreatedCount = 0;
  /** 离线渲染上下文里创建过的振荡器数（每个节奏型仅首次渲染时增长）。 */
  offlineOscillatorCreatedCount = 0;

  /** key=`voice|barDuration|beats` -> 已渲染整小节缓冲。 */
  private readonly barBufferCache = new Map<string, AudioBuffer>();
  private readonly barBufferPending = new Map<string, Promise<AudioBuffer>>();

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

  /** 提前渲染某个节奏两个声部的整小节缓冲（可在非手势时调用）。 */
  prefetchPattern(pattern: Pattern): Promise<void> {
    return Promise.all(
      ([0, 1] as VoiceId[]).map((voice) =>
        this.getBarBuffer(voice, pattern.barDuration, pattern.beats[voice]).catch(() => {
          /* 预渲染失败会在真正排程时再走兜底，这里忽略。 */
        }),
      ),
    ).then(() => undefined);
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
    // 兜底：停掉所有还在响 / 尚未启动的源
    // （例如已被引擎移出时间线、但尾音尚未奏完的上一小节缓冲源）。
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

  // ---- 整小节合并排程（声源优化主路径） -------------------------------

  scheduleVoiceBar(req: ScheduleVoiceBarRequest): BarToken {
    if (!this.ctx || !this.voiceGain[req.voice]) {
      // 理论上 UI 会先 unlock；兜底尝试一次。
      this.unlock();
    }

    const token: WebBarToken = {
      id: ++this.idSeq,
      voice: req.voice,
      startTime: req.barStart,
      cancelled: false,
      source: null,
      fallbackHits: null,
    };

    if (!this.hasOfflineContext()) {
      // 极端老浏览器：回退逐拍现场合成（正确性优先于节点数指标）。
      token.fallbackHits = req.hits.map((h) =>
        this.scheduleHit({
          time: h.time,
          voice: req.voice,
          barIndex: req.barIndex,
          beatIndex: h.beatIndex,
          accent: h.accent,
        }),
      );
      return token;
    }

    const key = this.bufferKey(req.voice, req.barDuration, req.hits.length);
    const cached = this.barBufferCache.get(key);
    if (cached) {
      // 固定节奏的稳态路径：同步创建并 start 声源，调用方在同一任务内即可计数。
      this.startBarSource(token, req, cached);
      return token;
    }

    // 新节奏型的首次排程：等待离线渲染（通常已被 prefetch 预热）。
    void this.getBarBuffer(req.voice, req.barDuration, req.hits.length)
      .then((buffer) => {
        this.startBarSource(token, req, buffer);
      })
      .catch(() => {
        if (token.cancelled) return;
        // 离线渲染失败的兜底：逐拍实时合成，保证不漏拍。
        token.fallbackHits = req.hits.map((h) =>
          this.scheduleHit({
            time: h.time,
            voice: req.voice,
            barIndex: req.barIndex,
            beatIndex: h.beatIndex,
            accent: h.accent,
          }),
        );
      });

    return token;
  }

  /** 真正在实时 AudioContext 上创建“每声部每小节 1 个”的缓冲声源。 */
  private startBarSource(
    token: WebBarToken,
    req: ScheduleVoiceBarRequest,
    buffer: AudioBuffer,
  ): void {
    // 渲染期间该小节可能已被取消 / 覆盖 / 停止：绝不创建声源。
    if (token.cancelled) return;
    const ctx = this.ctx;
    const destination = this.voiceGain[req.voice];
    if (!ctx || !destination) return;

    // 渲染异常缓慢时的兜底：计算需要跳过的缓冲偏移；若整段都已过期，
    // 不再创建声源（正常有 prefetch + 100ms 规则，走不到这里）。
    const now = ctx.currentTime;
    let when = req.barStart;
    let offset = 0;
    if (when + 1e-6 < now) {
      offset = now - when;
      when = now;
      if (offset >= buffer.duration) return;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(destination);
    token.source = source;

    this.liveBufferSourceCreatedCount += 1;
    this.liveSourceCreatedCount += 1;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      try {
        source.disconnect();
      } catch {
        /* already disconnected */
      }
    };

    source.start(when, offset);
    try {
      source.stop(when + (buffer.duration - offset));
    } catch {
      /* 若计算出的停止时刻异常，缓冲播完也会自行结束。 */
    }
  }

  cancelBar(token: BarToken): void {
    const t = token as WebBarToken | undefined;
    if (!t || t.cancelled) return;
    t.cancelled = true;

    if (t.fallbackHits) {
      for (const hit of t.fallbackHits) this.cancelHit(hit);
      t.fallbackHits = null;
    }

    const source = t.source;
    if (!source) {
      // 缓冲仍在渲染：then 回调会检查 cancelled，不会再建声源。
      return;
    }
    this.activeSources.delete(source);
    // 与旧 cancelHit 同样的顺序：先摘掉回调 / 断开，再停止，保证旧拍不再响。
    try {
      source.onended = null;
    } catch {
      /* noop */
    }
    try {
      source.stop();
    } catch {
      /* 尚未启动或已停止 */
    }
    try {
      source.disconnect();
    } catch {
      /* noop */
    }
  }

  // ---- 逐拍排程（AudioOutput 基础接口 / 兜底路径） --------------------

  scheduleHit(req: ScheduleHitRequest): HitToken {
    if (!this.ctx || !this.voiceGain[req.voice]) {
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

    // 声源计数由 createOscillator 工厂统一完成（A 声部 2 个、B 声部 1 个）。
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
    source.stop(time + HIT_TAIL_SECONDS);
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

  // ---- 整小节缓冲的离线渲染与缓存 -------------------------------------

  private hasOfflineContext(): boolean {
    const w = window as unknown as {
      OfflineAudioContext?: unknown;
      webkitOfflineAudioContext?: unknown;
    };
    return typeof w.OfflineAudioContext === 'function' || typeof w.webkitOfflineAudioContext === 'function';
  }

  private bufferKey(voice: VoiceId, barDuration: number, beats: number): string {
    return `${voice}|${barDuration.toFixed(2)}|${beats}`;
  }

  private getBarBuffer(
    voice: VoiceId,
    barDuration: number,
    beats: number,
  ): Promise<AudioBuffer> {
    const key = this.bufferKey(voice, barDuration, beats);
    const cached = this.barBufferCache.get(key);
    if (cached) return Promise.resolve(cached);

    const pending = this.barBufferPending.get(key);
    if (pending) return pending;

    const job = this.renderBarBuffer(voice, barDuration, beats)
      .then((buffer) => {
        this.barBufferPending.delete(key);
        this.barBufferCache.set(key, buffer);
        // 简单 LRU 上限：Map 按插入顺序迭代，删最旧的节奏型缓冲。
        while (this.barBufferCache.size > BUFFER_CACHE_LIMIT) {
          const oldest = this.barBufferCache.keys().next().value;
          if (oldest === undefined) break;
          this.barBufferCache.delete(oldest);
        }
        return buffer;
      })
      .catch((err) => {
        this.barBufferPending.delete(key);
        throw err;
      });
    this.barBufferPending.set(key, job);
    return job;
  }

  /**
   * 用与实时合成完全相同的 buildHighVoice/buildLowVoice 图，在
   * OfflineAudioContext 上渲染“一个声部一小节”的单声道缓冲。
   * 时间轴从 0 开始：第 j 拍位于 j * barDuration / beats，j=0 为重音。
   */
  private async renderBarBuffer(
    voice: VoiceId,
    barDuration: number,
    beats: number,
  ): Promise<AudioBuffer> {
    const w = window as unknown as {
      OfflineAudioContext?: typeof OfflineAudioContext;
      webkitOfflineAudioContext?: typeof OfflineAudioContext;
    };
    const OfflineCtor = w.OfflineAudioContext ?? w.webkitOfflineAudioContext;
    if (!OfflineCtor) throw new Error('OfflineAudioContext 不可用');

    // 与实时上下文同采样率（尚未 unlock 时用 48k 兜底，重采样由浏览器处理）。
    const sampleRate = this.ctx?.sampleRate ?? 48000;
    const totalSeconds = barDuration + HIT_TAIL_SECONDS;
    const length = Math.max(1, Math.ceil(totalSeconds * sampleRate));
    const offline = new OfflineCtor(1, length, sampleRate);

    const mix = offline.createGain();
    mix.gain.value = 1;
    mix.connect(offline.destination);

    const step = barDuration / beats;
    for (let j = 0; j < beats; j++) {
      const time = j * step;
      const accent = j === 0;
      const hitGain = offline.createGain();
      hitGain.gain.value = 0.0001;
      hitGain.connect(mix);

      const main =
        voice === 0
          ? this.buildHighVoice(offline, hitGain, time, accent)
          : this.buildLowVoice(offline, hitGain, time, accent);
      main.start(time);
      main.stop(time + HIT_TAIL_SECONDS);
    }

    return offline.startRendering();
  }

  /** 统一的振荡器工厂：区分实时 / 离线上下文并累计实测计数。 */
  private createOscillator(ctx: BaseAudioContext): OscillatorNode {
    const osc = ctx.createOscillator();
    if (ctx === this.ctx) {
      this.liveOscillatorCreatedCount += 1;
      this.liveSourceCreatedCount += 1;
    } else {
      this.offlineOscillatorCreatedCount += 1;
    }
    return osc;
  }

  /** 声部 A：高亮、短促的高音梆子 / 木片声。 */
  private buildHighVoice(
    ctx: BaseAudioContext,
    out: GainNode,
    time: number,
    accent: boolean,
  ): AudioScheduledSourceNode {
    const osc = this.createOscillator(ctx);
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
    const click = this.createOscillator(ctx);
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
    ctx: BaseAudioContext,
    out: GainNode,
    time: number,
    accent: boolean,
  ): AudioScheduledSourceNode {
    const osc = this.createOscillator(ctx);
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
