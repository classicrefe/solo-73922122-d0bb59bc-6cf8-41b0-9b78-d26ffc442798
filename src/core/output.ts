/**
 * 音频输出抽象。引擎只依赖这个接口：
 * - 浏览器实现走 Web Audio（WebAudioOutput）；
 * - 测试实现记录排程 / 取消 / 静音（MockOutput），从而可以在 Node 里“试奏”。
 *
 * 两种排程粒度：
 * - scheduleHit/cancelHit：逐拍排程（基础接口，任何实现都必须提供）；
 * - scheduleVoiceBar/cancelBar：可选的“整小节同声部”排程，
 *   生产实现借此把一整组拍点合并进单个声源节点（每声部每小节最多 1 个声源）。
 *   未实现该组方法时，引擎自动回退到逐拍 scheduleHit，行为完全一致。
 */
import type { Pattern, VoiceId } from './pattern';

export interface HitToken {
  readonly id: number;
}

export interface BarToken {
  readonly id: number;
}

export interface ScheduleHitRequest {
  /** 音频上下文时间轴上的绝对时间（秒）。 */
  time: number;
  voice: VoiceId;
  barIndex: number;
  beatIndex: number;
  /** 小节首拍加重。 */
  accent: boolean;
}

/** 同一小节、同一声部内需要排程的全部拍点。 */
export interface VoiceBarHit {
  beatIndex: number;
  /** 音频上下文时间轴上的绝对时间（秒）。 */
  time: number;
  /** 小节首拍加重。 */
  accent: boolean;
}

export interface ScheduleVoiceBarRequest {
  voice: VoiceId;
  barIndex: number;
  /** 该小节首拍的绝对时间（秒）。 */
  barStart: number;
  /** 小节名义时长（秒），决定缓冲长度与等距网格。 */
  barDuration: number;
  /** 该声部本小节的全部拍点（按 beatIndex 升序）。 */
  hits: VoiceBarHit[];
}

export interface AudioOutput {
  /** 当前音频时间（秒）。测试中为虚拟时钟。 */
  now(): number;
  /** 排程一次击拍，返回可用于取消的令牌。 */
  scheduleHit(req: ScheduleHitRequest): HitToken;
  /** 取消一次尚未鸣响的排程（必须保证旧拍不会再响）。 */
  cancelHit(token: HitToken): void;
  /** 声部静音 / 解除静音；实现侧只改增益，声部相位继续前进。 */
  setMuted(voice: VoiceId, muted: boolean): void;
  /** 立即压低总线并终止传输中的声音（停止播放）。 */
  silenceTransport(): void;
  /** 恢复总线（再次开始播放）。 */
  restoreTransport(): void;

  /**
   * 可选：一次性排程“某声部在某小节内的全部拍点”。
   * 实现可以把这些拍点合并进同一个 Web Audio 声源（如预渲染小节缓冲）。
   */
  scheduleVoiceBar?(req: ScheduleVoiceBarRequest): BarToken;
  /** 取消整小节排程；必须保证其中尚未鸣响的拍点不会再响。 */
  cancelBar?(token: BarToken): void;
  /** 可选：提前准备某个节奏需要的音频资源（如离线渲染缓冲）。 */
  prefetchPattern?(pattern: Pattern): void;
}
