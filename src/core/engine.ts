/**
 * PolyrhythmEngine —— 与发声方式解耦的排程引擎。
 *
 * 时间线模型：
 * - 小节按 0,1,2,... 编号，bar0 在 startAudioTime 同时起拍；
 * - 每个小节使用一份 Pattern，声部 v 的第 j 拍在
 *   bar.start + j * barDuration / beats[v]（j = 0..N-1）；
 * - 每次“提交一组改动”时，依据输出层时钟计算距下一小节首拍的 lead：
 *     lead >= 100ms -> 该组定在下一小节（target = current+1）
 *     lead <  100ms -> 再等一小节（target = current+2）
 * - commits: barIndex -> Pattern。同一 target 多次 set，最后提交者覆盖；
 * - 目标小节及其后已排程的内容会被整段取消并按新参数重排，
 *   且目标首拍距当前至少 100ms，所有被取消的声音都还没到鸣响时刻，
 *   因此未静音声部不会漏拍，也不会残留旧拍 / 多响。
 *
 * 静音：引擎始终为两个声部排程全部拍点，静音只是输出层增益为 0。
 * 所以解除静音时，声部自然落在“它原来的下一拍”上，相位从未中断。
 */

import {
  canSwitchAtNextBar,
  clampPattern,
  PLAN_AHEAD_BARS,
  type Pattern,
  type VoiceId,
} from './pattern';
import type { AudioOutput, HitToken } from './output';

interface PlannedBar {
  index: number;
  start: number;
  pattern: Pattern;
  /** tokens[voice][beatIndex] */
  tokens: [Map<number, HitToken>, Map<number, HitToken>];
}

export interface SubmitResult {
  /** 改动最终定在第几小节（绝对小节号，从 0 开始）。 */
  targetBarIndex: number;
  /** 当时的下一小节号。 */
  nextBarIndex: number;
  /** 提交瞬间距下一小节首拍的秒数。 */
  leadToNext: number;
  /** true = 不足 100ms，推迟到了下下小节。 */
  deferred: boolean;
  pattern: Pattern;
}

export interface PendingChangeView {
  targetBarIndex: number;
  pattern: Pattern;
}

export interface EngineView {
  running: boolean;
  now: number;
  currentBarIndex: number;
  barStart: number;
  barEnd: number;
  /** 0..1，小节内平滑进度。 */
  barProgress: number;
  pattern: Pattern;
  /** 各声部当前应高亮的拍点（-1 表示尚未进入第一拍）。 */
  activeBeat: [number, number];
  muted: [boolean, boolean];
  /** 距下一小节首拍的秒数。 */
  nextBarLead: number;
  pending: PendingChangeView[];
}

export interface EngineOptions {
  /** 是否自动起内部定时器；单测用 false 后手动调 sync()。 */
  autoTick?: boolean;
  intervalMs?: number;
  /** start() 时相对 output.now() 的起拍提前量。 */
  startDelay?: number;
}

export class PolyrhythmEngine {
  readonly output: AudioOutput;
  readonly muted: [boolean, boolean] = [false, false];

  private readonly autoTick: boolean;
  private readonly intervalMs: number;
  private readonly startDelay: number;

  private bars: PlannedBar[] = [];
  private readonly commits = new Map<number, Pattern>();
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private greatestBarIndex = 0;
  private lastStandingPattern: Pattern = clampPattern(null);

  constructor(output: AudioOutput, options: EngineOptions = {}) {
    this.output = output;
    this.autoTick = options.autoTick ?? true;
    this.intervalMs = options.intervalMs ?? 100;
    this.startDelay = options.startDelay ?? 0.12;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** 开始循环。initial 为第 0 小节使用的节奏。 */
  start(initial: Partial<Pattern>): void {
    if (this.running) return;
    const pattern = clampPattern(initial);
    this.lastStandingPattern = pattern;
    this.bars = [];
    this.commits.clear();
    this.greatestBarIndex = 0;

    // 确保 AudioContext 在用户手势中被唤醒 / 恢复，总线解除静音。
    this.output.restoreTransport();
    this.output.setMuted(0, this.muted[0]);
    this.output.setMuted(1, this.muted[1]);

    const t0 = this.output.now() + this.startDelay;
    this.commits.set(0, pattern);
    this.bars.push(this.createBar(0, t0, pattern));
    this.running = true;

    this.sync();

    if (this.autoTick) {
      this.timer = setInterval(() => this.sync(), this.intervalMs);
      // 不阻止进程退出（Node 测试环境里的保险）。
      if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
        (this.timer as unknown as { unref(): void }).unref();
      }
    }
  }

  /** 停止并取消所有已排程声音。 */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const bar of this.bars) this.cancelBarTokens(bar);
    this.bars = [];
    this.commits.clear();
    this.output.silenceTransport();
  }

  /**
   * 提交一组改动。规则见文件头。
   * 未在播放时返回 null（此时参数直接作为下一次 start 的初始节奏）。
   */
  submit(input: Partial<Pattern>): SubmitResult | null {
    if (!this.running) return null;
    const pattern = clampPattern(input);

    // 先同步，保证 current / next / next+1 小节都已正确规划。
    this.sync();

    const now = this.output.now();
    const current = this.bars[0];
    const next = this.requireBar(current.index + 1);
    const leadToNext = next.start - now;
    const switchNext = canSwitchAtNextBar(leadToNext);

    const targetBarIndex = switchNext ? current.index + 1 : current.index + 2;
    this.commitAt(targetBarIndex, pattern);

    return {
      targetBarIndex,
      nextBarIndex: current.index + 1,
      leadToNext,
      deferred: !switchNext,
      pattern,
    };
  }

  setMuted(voice: VoiceId, muted: boolean): void {
    this.muted[voice] = muted;
    this.output.setMuted(voice, muted);
  }

  toggleMute(voice: VoiceId): boolean {
    this.setMuted(voice, !this.muted[voice]);
    return this.muted[voice];
  }

  /**
   * 推进规划：清理已结束小节，并补足未来小节。
   * 由内部定时器周期调用；测试中用虚拟时钟手动调用。
   */
  sync(): void {
    if (!this.running) return;
    const now = this.output.now();

    // 移除已经完整结束的小节（边界时刻即移交下一小节）。
    while (this.bars.length > 0 && this.barEnd(this.bars[0]) <= now) {
      this.bars.shift();
    }

    // 防御性分支：时钟大幅跳变（如系统挂起很久）导致所有规划小节都过去。
    // 正常前向播放 + 预排两小节时不会走到。
    if (this.bars.length === 0) {
      const index = this.greatestBarIndex + 1;
      const start = now + 0.08;
      this.greatestBarIndex = index;
      this.bars.push(this.createBar(index, start, this.lastStandingPattern));
    }

    const headIndex = this.bars[0].index;
    while (this.lastBar().index < headIndex + PLAN_AHEAD_BARS) {
      this.appendNextBar();
    }
  }

  /** 给 UI / 自检使用的只读快照。 */
  getView(): EngineView | null {
    if (!this.running) return null;
    this.sync();
    if (this.bars.length === 0) return null;

    const now = this.output.now();
    const bar = this.bars[0];
    const end = this.barEnd(bar);
    const duration = bar.pattern.barDuration;

    const activeBeat = [0, 1].map((v) => {
      const voice = v as VoiceId;
      const count = bar.pattern.beats[voice];
      const step = duration / count;
      if (now < bar.start) return -1;
      return Math.min(count - 1, Math.floor((now - bar.start) / step));
    }) as [number, number];

    const next = this.bars.find((b) => b.index === bar.index + 1);
    const pending: PendingChangeView[] = [];
    for (const [targetBarIndex, pattern] of this.commits) {
      if (targetBarIndex > bar.index) pending.push({ targetBarIndex, pattern });
    }
    pending.sort((a, b) => a.targetBarIndex - b.targetBarIndex);

    return {
      running: true,
      now,
      currentBarIndex: bar.index,
      barStart: bar.start,
      barEnd: end,
      barProgress: Math.min(1, Math.max(0, (now - bar.start) / duration)),
      pattern: bar.pattern,
      activeBeat,
      muted: [this.muted[0], this.muted[1]],
      nextBarLead: next ? next.start - now : Number.POSITIVE_INFINITY,
      pending,
    };
  }

  // ---- 内部实现 -------------------------------------------------------

  private createBar(index: number, start: number, pattern: Pattern): PlannedBar {
    this.greatestBarIndex = Math.max(this.greatestBarIndex, index);
    this.lastStandingPattern = pattern;

    const bar: PlannedBar = {
      index,
      start,
      pattern,
      tokens: [new Map(), new Map()],
    };

    ([0, 1] as VoiceId[]).forEach((voice) => {
      const count = pattern.beats[voice];
      const step = pattern.barDuration / count;
      for (let j = 0; j < count; j++) {
        const time = start + j * step;
        const token = this.output.scheduleHit({
          time,
          voice,
          barIndex: index,
          beatIndex: j,
          accent: j === 0,
        });
        bar.tokens[voice].set(j, token);
      }
    });

    return bar;
  }

  private appendNextBar(): void {
    const prev = this.lastBar();
    const index = prev.index + 1;
    // 显式提交优先；否则沿用前一小节的生效参数（改动长期保持）。
    const pattern = this.commits.get(index) ?? prev.pattern;
    // 下一小节首拍 = 上一小节首拍 + 上一小节的实际时长。
    const start = prev.start + prev.pattern.barDuration;
    this.bars.push(this.createBar(index, start, pattern));
  }

  /**
   * 把 pattern 定到 index 小节；同 index 覆盖（最后提交者胜）。
   * 若该小节已规划，则保留其首拍时刻，取消它及其后所有已排程拍点后重排。
   */
  private commitAt(index: number, pattern: Pattern): void {
    this.commits.set(index, pattern);

    const pos = this.bars.findIndex((b) => b.index === index);
    if (pos === -1) return; // 尚未规划：appendNextBar 时会读到 commits。

    const preservedStart = this.bars[pos].start;

    // 取消目标小节及其后的全部旧排程。
    for (const bar of this.bars.slice(pos)) {
      this.cancelBarTokens(bar);
    }
    this.bars.length = pos;

    this.bars.push(this.createBar(index, preservedStart, pattern));
    this.sync();
  }

  private cancelBarTokens(bar: PlannedBar): void {
    for (const voiceMap of bar.tokens) {
      for (const token of voiceMap.values()) {
        try {
          this.output.cancelHit(token);
        } catch {
          // 取消失败不应中断状态迁移；输出层断开连接本身也会保证静音。
        }
      }
      voiceMap.clear();
    }
  }

  private barEnd(bar: PlannedBar): number {
    return bar.start + bar.pattern.barDuration;
  }

  private lastBar(): PlannedBar {
    const bar = this.bars[this.bars.length - 1];
    if (!bar) throw new Error('Timeline empty');
    return bar;
  }

  private requireBar(index: number): PlannedBar {
    const bar = this.bars.find((b) => b.index === index);
    if (!bar) throw new Error(`Bar ${index} is not planned`);
    return bar;
  }
}
