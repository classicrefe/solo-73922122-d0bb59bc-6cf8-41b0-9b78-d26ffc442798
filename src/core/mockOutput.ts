/**
 * MockOutput —— Node 单测与浏览器内置自检共用的虚拟音频输出。
 * 记录每次排程 / 取消 / 静音，配合虚拟时钟即可完整“试奏”换拍与静音。
 */
import type { AudioOutput, HitToken, ScheduleHitRequest } from './output';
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
  silenceCount = 0;
  restoreCount = 0;
  private nextId = 1;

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
