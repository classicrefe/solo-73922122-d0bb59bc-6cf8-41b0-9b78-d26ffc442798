/**
 * 复节奏核心领域类型与约束。
 * 这些内容不依赖 Web Audio / DOM，可直接在 Node 单测中运行。
 */

export type VoiceId = 0 | 1;

/** 一组节奏参数：小节时长（秒）+ 两个声部的拍数。 */
export interface Pattern {
  /** 小节长度，闭区间 [1, 4] 秒。 */
  barDuration: number;
  /** 两声部每小节等距拍数，各取 [2, 5]。 */
  beats: [number, number];
}

export const MIN_BAR_SECONDS = 1;
export const MAX_BAR_SECONDS = 4;
export const BAR_STEP = 0.1;
export const MIN_BEATS = 2;
export const MAX_BEATS = 5;

/** 换拍截止提前量：距下一小节首拍“至少 100ms”才允许从那一拍换。 */
export const COMMIT_LEAD_SECONDS = 0.1;

/** 始终预排多少个未来小节（整小节一次性排程，节点数很少）。 */
export const PLAN_AHEAD_BARS = 2;

const EPS = 1e-9;

export function clampBarDuration(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 2;
  // 吸附到 0.1s 步进，避免滑块浮点尾巴。
  const stepped = Math.round(n / BAR_STEP) * BAR_STEP;
  return Math.min(MAX_BAR_SECONDS, Math.max(MIN_BAR_SECONDS, Math.round(stepped * 10) / 10));
}

export function clampBeatCount(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return MIN_BEATS;
  return Math.min(MAX_BEATS, Math.max(MIN_BEATS, n));
}

/** 把任意输入收敛成合法 Pattern（UI / 外部调用的统一入口）。 */
export function clampPattern(input: Partial<Pattern> | null | undefined): Pattern {
  const beatsInput = input?.beats;
  const a = Array.isArray(beatsInput) ? beatsInput[0] : undefined;
  const b = Array.isArray(beatsInput) ? beatsInput[1] : undefined;
  return {
    barDuration: clampBarDuration(input?.barDuration),
    beats: [clampBeatCount(a), clampBeatCount(b)],
  };
}

/** 第 beatIndex 个等距拍相对小节首拍的时间偏移。N 拍把小节 N 等分：j * duration / N。 */
export function beatOffset(barDuration: number, beatCount: number, beatIndex: number): number {
  return (beatIndex * barDuration) / beatCount;
}

/** 判断 lead（距下一小节首拍的秒数）是否满足“至少 100ms”。 */
export function canSwitchAtNextBar(lead: number): boolean {
  return lead + EPS >= COMMIT_LEAD_SECONDS;
}
