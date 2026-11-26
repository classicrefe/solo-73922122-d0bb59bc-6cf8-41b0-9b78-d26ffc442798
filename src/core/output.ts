/**
 * 音频输出抽象。引擎只依赖这个接口：
 * - 浏览器实现走 Web Audio（WebAudioOutput）；
 * - 测试实现记录排程 / 取消 / 静音（MockOutput），从而可以在 Node 里“试奏”。
 */
import type { VoiceId } from './pattern';

export interface HitToken {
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
}
