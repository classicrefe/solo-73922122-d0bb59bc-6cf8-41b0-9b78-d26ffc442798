/**
 * MockOutput —— Node 单测与浏览器内置自检共用的虚拟音频输出。
 * 记录每次排程 / 取消 / 静音，配合虚拟时钟即可完整“试奏”换拍与静音。
 *
 * 同时实现整小节接口 scheduleVoiceBar：它把一整组拍点展开成与逐拍
 * scheduleHit 完全相同的 MockHit 记录，因此既有网格 / 取消断言无需改动，
 * 还能用 barSchedules 核对“每小节每声部只排程一次”的合并行为。
 */
import type {
  AudioOutput,
  BarToken,
  HitToken,
  ScheduleHitRequest,
  ScheduleVoiceBarRequest,
} from './output';
import type { VoiceId } from './pattern';

export interface MockHit extends ScheduleHitRequest {
  id: number;
  cancelled: boolean;
  cancelledAt: number | null;
}

export interface MuteEvent {
  at: number;
  voice: VoiceId;
  muted: boolean;
}

export class MockOutput implements AudioOutput {
  t = 0;
  readonly hits: MockHit[] = [];
  readonly muteEvents: MuteEvent[] = [];
  readonly muted: [boolean, boolean] = [false, false];
  /** 每次整小节排程的原始请求（用于核对合并粒度）。 */
  readonly barSchedules: ScheduleVoiceBarRequest[] = [];
  silenceCount = 0;
  restoreCount = 0;
  private nextId = 1;
  private nextBarId = 1;
  private readonly barTokenHits = new Map<number, number[]>();

  now(): number {
    return this.t;
  }

  scheduleHit(req: ScheduleHitRequest): HitToken {
    const hit: MockHit = {
      ...req,
      id: this.nextId++,
      cancelled: false,
      cancelledAt: null,
    };
    this.hits.push(hit);
    return { id: hit.id };
  }

  cancelHit(token: HitToken): void {
    const hit = this.hits.find((h) => h.id === token.id);
    if (hit && !hit.cancelled) {
      hit.cancelled = true;
      hit.cancelledAt = this.t;
    }
  }

  scheduleVoiceBar(req: ScheduleVoiceBarRequest): BarToken {
    this.barSchedules.push(req);
    const ids: number[] = [];
    for (const h of req.hits) {
      const token = this.scheduleHit({
        time: h.time,
        voice: req.voice,
        barIndex: req.barIndex,
        beatIndex: h.beatIndex,
        accent: h.accent,
      });
      ids.push(token.id);
    }
    const token: BarToken = { id: this.nextBarId++ };
    this.barTokenHits.set(token.id, ids);
    return token;
  }

  cancelBar(token: BarToken): void {
    const ids = this.barTokenHits.get(token.id);
    if (!ids) return;
    for (const id of ids) this.cancelHit({ id });
    this.barTokenHits.delete(token.id);
  }

  setMuted(voice: VoiceId, muted: boolean): void {
    this.muted[voice] = muted;
    this.muteEvents.push({ at: this.t, voice, muted });
  }

  silenceTransport(): void {
    this.silenceCount++;
  }

  restoreTransport(): void {
    this.restoreCount++;
  }

  /** 未被取消、最终仍然有效的排程。 */
  activeHits(): MockHit[] {
    return this.hits.filter((h) => !h.cancelled);
  }
}
