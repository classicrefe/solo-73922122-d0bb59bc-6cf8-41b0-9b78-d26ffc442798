/**
 * 内置自检：用虚拟时钟 + MockOutput 完整“试奏”以下场景——
 * 1. 基础等距网格与拍数；
 * 2. 提前 ≥100ms 提交，下一小节即换；
 * 3. 恰好 100ms 边界；不足 100ms 推迟一小节；
 * 4. 同一小节多组改动，最后提交者胜；
 * 5. 静音 / 解除静音的相位连续性，另一声部不受影响；
 * 6. 停止后无残留声音；
 * 7. 确定性随机“乱序操作”模糊校验：任意时刻提交 / 静音，
 *    最终有效排程必须与独立预言机计算的网格完全一致，
 *    且不存在重复拍、被取消的未来拍不会鸣响。
 *
 * 该文件不依赖 DOM / Vitest，因此可同时被 vitest 与浏览器自检页引用。
 */

import { PolyrhythmEngine, type SubmitResult } from './engine';
import { MockOutput, type MockHit } from './mockOutput';
import type { Pattern, VoiceId } from './pattern';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

const EPS = 1e-7;

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function approx(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

class Harness {
  readonly out = new MockOutput();
  readonly engine = new PolyrhythmEngine(this.out, { autoTick: false, startDelay: 0.1 });
  /** 每次提交的返回，作为独立预言机的输入。 */
  readonly submits: SubmitResult[] = [];
  /** 每个已到达时刻的 hit 的结果。 */
  readonly outcomes = new Map<number, { sounded: boolean; audible: boolean }>();
  private readonly step = 0.005;

  start(p: Pattern): void {
    this.engine.start(p);
  }

  /** 以 5ms 小步推进虚拟时钟并驱动 sync / 记录鸣响结果。 */
  advanceTo(target: number): void {
    // 允许从当前时刻直接跳到更大的目标；始终小步走。
    let guard = 0;
    while (this.out.t < target - 1e-12) {
      const next = this.out.t + this.step;
      if (next >= target - 1e-12) {
        this.out.t = target; // 末步直接落到精确目标，避免 toFixed 向下取整卡死
      } else {
        this.out.t = Number(next.toFixed(6));
      }
      this.engine.sync();
      this.collect();
      if (++guard > 1_000_000) throw new Error('advanceTo guard overflow');
    }
  }

  submit(p: Pattern): SubmitResult {
    const r = this.engine.submit(p);
    assert(r !== null, '播放中 submit 不应返回 null');
    this.submits.push(r);
    return r;
  }

  mute(voice: VoiceId, m: boolean): void {
    this.engine.setMuted(voice, m);
  }

  stop(): void {
    this.engine.stop();
  }

  /** 标记所有“时刻已到”的 hit 是否会鸣响 / 是否可闻。 */
  private collect(): void {
    for (const h of this.out.hits) {
      if (this.outcomes.has(h.id)) continue;
      if (h.time <= this.out.t + 1e-9) {
        if (h.cancelled) {
          this.outcomes.set(h.id, { sounded: false, audible: false });
        } else {
          this.outcomes.set(h.id, { sounded: true, audible: !this.out.muted[h.voice] });
        }
      }
    }
  }

  /** 强制把剩余未到达的 hit 也结算一次（用于停止后的断言）。 */
  settleAll(): void {
    this.out.t = Math.max(this.out.t, ...this.out.hits.map((h) => h.time)) + 1;
    this.collect();
  }

  hitsOfBar(barIndex: number, voice?: VoiceId): MockHit[] {
    return this.out.hits.filter(
      (h) => h.barIndex === barIndex && (voice === undefined || h.voice === voice),
    );
  }

  activeHitsOfBar(barIndex: number, voice: VoiceId): MockHit[] {
    return this.out
      .activeHits()
      .filter((h) => h.barIndex === barIndex && h.voice === voice)
      .sort((a, b) => a.time - b.time);
  }
}

// ---- 断言辅助 ---------------------------------------------------------

function expectGrid(
  h: Harness,
  barIndex: number,
  barStart: number,
  duration: number,
  counts: [number, number],
): void {
  ([0, 1] as VoiceId[]).forEach((voice) => {
    const actual = h.activeHitsOfBar(barIndex, voice);
    const n = counts[voice];
    assert(
      actual.length === n,
      `bar ${barIndex} voice ${voice}: 期望 ${n} 个有效拍，实际 ${actual.length}（共排程 ${h.hitsOfBar(barIndex, voice).length}）`,
    );
    const step = duration / n;
    actual.forEach((hit, j) => {
      const expectedTime = barStart + j * step;
      assert(
        approx(hit.time, expectedTime, 1e-6),
        `bar ${barIndex} v${voice} #${j}: 时间 ${hit.time.toFixed(6)} != ${expectedTime.toFixed(6)}`,
      );
      assert(hit.beatIndex === j, `bar ${barIndex} v${voice}: beatIndex 顺序错误`);
      assert(hit.accent === (j === 0), `bar ${barIndex} v${voice}: 重音标记错误`);
    });
  });
}

// ---- 场景 -------------------------------------------------------------

function checkBasicGrid(): void {
  const h = new Harness();
  h.start({ barDuration: 2, beats: [3, 2] });
  h.advanceTo(4.15); // bar0 [0.1,2.1), bar1 [2.1,4.1), 进入 bar2

  expectGrid(h, 0, 0.1, 2, [3, 2]);
  expectGrid(h, 1, 2.1, 2, [3, 2]);

  // 具体时间抽查。
  const a0 = h.activeHitsOfBar(0, 0).map((x) => x.time);
  assert(approx(a0[1], 0.1 + 2 / 3), 'A 第二拍应为 2/3 等分点');
  const b0 = h.activeHitsOfBar(0, 1).map((x) => x.time);
  assert(approx(b0[1], 1.1), 'B 第二拍应在小节中点');
}

function checkEarlyChange(): void {
  const h = new Harness();
  h.start({ barDuration: 2, beats: [2, 2] });
  h.advanceTo(0.5);

  const r = h.submit({ barDuration: 1, beats: [5, 4] });
  assert(!r.deferred, 'lead=1.6s 不应推迟');
  assert(r.targetBarIndex === 1, '应定在 bar1');

  h.advanceTo(5.2);

  // bar0 保持旧参数。
  expectGrid(h, 0, 0.1, 2, [2, 2]);
  // bar1 首拍时刻不变（2.1），换成 5:4 / 1s。
  expectGrid(h, 1, 2.1, 1, [5, 4]);
  // 新参数长期保持：bar2 start=3.1。
  expectGrid(h, 2, 3.1, 1, [5, 4]);
  expectGrid(h, 3, 4.1, 1, [5, 4]);

  assertNoDuplicateActive(h);
  assertCancelledFuturesNeverSound(h);
}

function checkLeadBoundaryExact100ms(): void {
  // 恰好 100ms：必须可以从下一小节换。
  const h = new Harness();
  h.start({ barDuration: 2, beats: [2, 2] }); // next start = 2.1
  h.out.t = 2.0; // lead = 0.100 整
  h.engine.sync();
  const r = h.submit({ barDuration: 1.5, beats: [3, 5] });
  assert(!r.deferred, `lead=${r.leadToNext} 恰好 100ms 应允许下一小节换`);
  assert(r.targetBarIndex === 1, '应定在 bar1');
  h.advanceTo(4.0);
  expectGrid(h, 1, 2.1, 1.5, [3, 5]);

  // 差 5ms：必须推迟。
  const h2 = new Harness();
  h2.start({ barDuration: 2, beats: [2, 2] });
  h2.out.t = 2.005; // lead = 0.095
  h2.engine.sync();
  const r2 = h2.submit({ barDuration: 1.5, beats: [3, 5] });
  assert(r2.deferred, 'lead=95ms 应推迟到下下小节');
  assert(r2.targetBarIndex === 2, '应定在 bar2');
  h2.advanceTo(6);
  expectGrid(h2, 1, 2.1, 2, [2, 2]); // bar1 旧
  expectGrid(h2, 2, 4.1, 1.5, [3, 5]); // bar2 新（2.1 + 2.0）
}

function checkLateChange(): void {
  const h = new Harness();
  h.start({ barDuration: 1, beats: [2, 2] }); // bar1 start 1.1, bar2 2.1
  h.out.t = 1.02; // lead 0.08 < 0.1
  h.engine.sync();

  const r = h.submit({ barDuration: 1, beats: [5, 5] });
  assert(r.deferred, '80ms 应推迟');
  assert(r.targetBarIndex === 2, '应定在 bar2');

  h.advanceTo(3.3);
  expectGrid(h, 1, 1.1, 1, [2, 2]);
  expectGrid(h, 2, 2.1, 1, [5, 5]);

  // bar1 的任何拍都不应被取消。
  const bar1Cancelled = h.hitsOfBar(1).filter((x) => x.cancelled);
  assert(bar1Cancelled.length === 0, '来不及换的下一小节不应被动到');
}

function checkLastWriteWinsSameBar(): void {
  // 同一 bar1，提前窗口内连提两组 -> 最后一组生效。
  const h = new Harness();
  h.start({ barDuration: 2, beats: [2, 2] });
  h.advanceTo(0.5);
  const r1 = h.submit({ barDuration: 2, beats: [5, 5] });
  h.advanceTo(0.6);
  const r2 = h.submit({ barDuration: 3, beats: [4, 3] });
  assert(r1.targetBarIndex === 1 && r2.targetBarIndex === 1, '两组都应定在 bar1');

  h.advanceTo(6);
  expectGrid(h, 1, 2.1, 3, [4, 3]);
  assert(h.hitsOfBar(1, 0).some((x) => x.cancelled), '第一组的旧排程应被取消');
  assertNoDuplicateActive(h);

  // 临界后的“晚窗口”内连提两组，同定 bar2，仍最后一组胜。
  const h2 = new Harness();
  h2.start({ barDuration: 1, beats: [2, 2] });
  h2.out.t = 1.02;
  const a = h2.submit({ barDuration: 1, beats: [5, 2] });
  h2.out.t = 1.05;
  const b = h2.submit({ barDuration: 2.5, beats: [3, 5] });
  assert(a.targetBarIndex === 2 && b.targetBarIndex === 2, '两组都应定在 bar2');
  h2.advanceTo(6);
  expectGrid(h2, 1, 1.1, 1, [2, 2]);
  expectGrid(h2, 2, 2.1, 2.5, [3, 5]);
  assertNoDuplicateActive(h2);
}

function checkMuteContinuity(): void {
  const h = new Harness();
  h.start({ barDuration: 2, beats: [4, 3] });
  // A: 0.1, 0.6, 1.1, 1.6, 2.1 ...  B: 0.1, 0.7667, 1.4333 ...
  h.advanceTo(0.8);
  h.mute(0, true);
  h.advanceTo(1.3);
  h.mute(0, false);
  h.advanceTo(4.2);

  assert(h.out.muted[0] === false, '结束时 A 应为解除状态');
  // start() 会先同步一次初始静音状态，因此只检查脚本产生的最后两次变更。
  const muteEvt = h.out.muteEvents.filter((e) => e.voice === 0).slice(-2);
  assert(muteEvt.length === 2, `应有一次静音 + 一次解除，实际尾部事件 ${muteEvt.length}`);
  assert(approx(muteEvt[0].at, 0.8) && muteEvt[0].muted === true, '静音时刻错误');
  assert(approx(muteEvt[1].at, 1.3) && muteEvt[1].muted === false, '解除时刻错误');

  // A 声部所有“有效且到达”的拍（含静音期）必须是不间断的 0.5s 等距网格。
  const aHeardTimes = h.out.hits
    .filter((x) => x.voice === 0 && !x.cancelled && x.time <= 4.2 + EPS)
    .map((x) => x.time)
    .sort((p, q) => p - q);
  assert(aHeardTimes.length >= 8, `A 排程拍数过少: ${aHeardTimes.length}`);
  for (let i = 1; i < aHeardTimes.length; i++) {
    assert(
      approx(aHeardTimes[i] - aHeardTimes[i - 1], 0.5, 1e-6),
      `静音破坏了 A 的相位连续性: 间隔 ${aHeardTimes[i] - aHeardTimes[i - 1]}`,
    );
  }

  // 1.1 那一拍正好落在静音窗 [0.8,1.3]：排程仍在，但不可闻；
  // 0.6（静音前）与 1.6（解除后）必须可闻。
  const audibleA = h.out.hits
    .filter((x) => {
      const o = h.outcomes.get(x.id);
      return o?.sounded && o.audible;
    })
    .map((x) => Number(x.time.toFixed(3)));
  assert(audibleA.includes(0.6), '静音前的 0.6 拍应可闻');
  assert(!audibleA.includes(1.1), '静音中的 1.1 拍不应可闻');
  assert(audibleA.includes(1.6), '解除后的 1.6 拍应立刻接上');

  // B 从未静音：所有到达的有效拍都可闻，且数量等于网格拍数（2 小节 *3 附近）。
  const bAudible = h.out.hits.filter((x) => {
    const o = h.outcomes.get(x.id);
    return x.voice === 1 && o?.sounded && o.audible;
  });
  const bSounded = h.out.hits.filter((x) => {
    const o = h.outcomes.get(x.id);
    return x.voice === 1 && o?.sounded;
  });
  assert(bAudible.length === bSounded.length && bAudible.length >= 6, 'B 声部应全程照常鸣响');
}

function checkStopCancelsFuture(): void {
  const h = new Harness();
  h.start({ barDuration: 2, beats: [4, 4] });
  h.advanceTo(0.45);
  h.stop();
  assert(!h.engine.isRunning(), 'stop 后 running 应为 false');
  assert(h.out.silenceCount === 1, 'stop 应调用 silenceTransport');

  // 引擎取消了所有仍持有令牌的排程（包括整小节预排）。
  const remaining = h.out.activeHits();
  assert(remaining.length === 0, `停止后不应残留有效排程，剩余 ${remaining.length}`);
}

function checkPreviousBarNotCancelledOnChange(): void {
  // 换拍只重排目标小节及其后；“前一小节”一个拍点都不能被取消，
  // 已响起的拍声（及其尾音）由输出层自然收尾。
  const h = new Harness();
  h.start({ barDuration: 2, beats: [3, 2] }); // bar0 [0.1,2.1)
  h.advanceTo(0.5);

  const r = h.submit({ barDuration: 1, beats: [5, 4] });
  assert(r.targetBarIndex === 1, '应定在 bar1');

  const bar0 = h.hitsOfBar(0);
  assert(bar0.length === 5, `bar0 原始排程应为 A3+B2=5 拍，实际 ${bar0.length}`);
  const cancelledBar0 = bar0.filter((x) => x.cancelled);
  assert(
    cancelledBar0.length === 0,
    `换拍取消了前一小节的 ${cancelledBar0.length} 个拍点，无法自然收尾`,
  );

  h.advanceTo(3.6);
  // bar0 的全部拍点（含提交瞬间尚未到达的 1.1 / 1.433 / 1.6）都必须真正鸣响。
  for (const hit of bar0) {
    const outcome = h.outcomes.get(hit.id);
    assert(outcome?.sounded === true, `前一小节拍点未鸣响: voice${hit.voice} t=${hit.time}`);
  }
  expectGrid(h, 1, 2.1, 1, [5, 4]);
  expectGrid(h, 2, 3.1, 1, [5, 4]);
  assertNoDuplicateActive(h);
}

function checkStopAndImmediateRestart(): void {
  // 停止后“同一时刻”立即重开：旧一轮排程必须全部保持取消，
  // 有效拍点只能属于新一轮，不能听到旧拍复活 / 新旧叠加。
  const h = new Harness();
  h.start({ barDuration: 2, beats: [4, 4] });
  h.advanceTo(0.45);
  h.stop();
  assert(h.out.activeHits().length === 0, '停止后不应残留有效排程');

  const oldIds = new Set(h.out.hits.map((x) => x.id));
  const restartT = h.out.t; // 0.45，不推进时钟，模拟立刻再点开始
  h.start({ barDuration: 1, beats: [3, 5] });
  const newT0 = restartT + 0.1; // Harness 构造参数 startDelay = 0.1

  h.advanceTo(restartT + 4);

  assert(h.out.restoreCount >= 1, '重新开始应调用 restoreTransport');
  // 旧 id 必须始终停留在 cancelled 状态。
  for (const hit of h.out.hits) {
    if (oldIds.has(hit.id)) {
      assert(hit.cancelled, `停止前的旧排程在重开后复活: id=${hit.id}`);
    }
  }
  // 所有有效拍点都必须来自新一轮（新 id、时间不早于新首拍）。
  const active = h.out.activeHits();
  assert(active.length > 0, '重开后应当存在新一轮有效排程');
  assert(
    active.every((x) => !oldIds.has(x.id)),
    '有效排程中混入了旧一轮的拍点',
  );
  assert(
    active.every((x) => x.time >= newT0 - 1e-9),
    '存在早于新一轮首拍的有效拍点',
  );

  // 新一轮网格正确（bar 编号从 0 重新开始；旧 bar0 已全部取消，不影响断言）。
  expectGrid(h, 0, newT0, 1, [3, 5]);
  expectGrid(h, 1, newT0 + 1, 1, [3, 5]);
  expectGrid(h, 2, newT0 + 2, 1, [3, 5]);
  assertNoDuplicateActive(h);
}

function checkVoiceBarBatching(): void {
  // 固定节奏下，引擎必须按“每小节每声部一次”发起整小节排程 ——
  // 生产实现里这恰好映射为每小节合计 2 个 Web Audio 声源节点。
  const h = new Harness();
  h.start({ barDuration: 2, beats: [5, 4] });
  h.advanceTo(8.5); // 连续经过多个小节，全程不提交、不静音

  assert(h.out.barSchedules.length > 0, 'MockOutput 应收到整小节排程调用');

  const perBar = new Map<number, number>();
  for (const req of h.out.barSchedules) {
    perBar.set(req.barIndex, (perBar.get(req.barIndex) ?? 0) + 1);

    const expectedBeats = req.voice === 0 ? 5 : 4;
    assert(
      req.hits.length === expectedBeats,
      `bar${req.barIndex} v${req.voice} 拍数 ${req.hits.length} != ${expectedBeats}`,
    );
    req.hits.forEach((hit, j) => {
      assert(hit.beatIndex === j, 'beatIndex 必须按序');
      const expectedTime = req.barStart + (j * req.barDuration) / expectedBeats;
      assert(
        approx(hit.time, expectedTime, 1e-6),
        `bar${req.barIndex} v${req.voice} #${j} 时间 ${hit.time} != ${expectedTime}`,
      );
      assert(hit.accent === (j === 0), '只有首拍应带重音标记');
    });
  }

  assert(perBar.size >= 4, `固定节奏下应已排程至少 4 个小节，实际 ${perBar.size}`);
  for (const [barIndex, count] of perBar) {
    assert(count === 2, `bar${barIndex} 整小节排程 ${count} 次，期望恰好 2 次（每声部 1 次）`);
  }
  assertNoDuplicateActive(h);
}

// ---- 公共不变量 -------------------------------------------------------

function assertNoDuplicateActive(h: Harness): void {
  const seen = new Set<string>();
  for (const hit of h.out.activeHits()) {
    const key = `${hit.voice}@${hit.time.toFixed(7)}`;
    assert(!seen.has(key), `出现重复拍: voice${hit.voice} time=${hit.time}`);
    seen.add(key);
  }
}

function assertCancelledFuturesNeverSound(h: Harness): void {
  for (const hit of h.out.hits) {
    if (hit.cancelled && hit.cancelledAt !== null && hit.time > hit.cancelledAt + EPS) {
      const o = h.outcomes.get(hit.id);
      assert(
        !o || o.sounded === false,
        `被取消的未来拍竟然鸣响了: bar${hit.barIndex} v${hit.voice} t=${hit.time}`,
      );
    }
  }
}

// ---- 确定性随机模糊测试 -----------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPattern(rand: () => number): Pattern {
  const dur = 1 + Math.floor(rand() * 31) / 10; // 1.0 .. 4.0 step .1
  return {
    barDuration: Math.round(dur * 10) / 10,
    beats: [2 + Math.floor(rand() * 4), 2 + Math.floor(rand() * 4)],
  };
}

function checkFuzz(seed: number): void {
  const rand = mulberry32(seed);
  const h = new Harness();
  const initial = randomPattern(rand);
  h.start(initial);

  // 随机脚本：在 ~14 虚拟秒内随机推进、提交、静音切换。
  let t = 0;
  const horizon = 14;
  while (t < horizon) {
    const dt = 0.04 + rand() * 0.9;
    t = Math.min(horizon, t + dt);
    h.advanceTo(t);

    const roll = rand();
    if (roll < 0.55) {
      h.submit(randomPattern(rand));
    } else if (roll < 0.7) {
      const voice = (rand() < 0.5 ? 0 : 1) as VoiceId;
      h.mute(voice, !h.engine.muted[voice]);
    }
  }
  h.advanceTo(horizon + 0.3);

  // ---- 独立预言机：根据每次 submit 的返回重建 commits ----
  const commits = new Map<number, Pattern>();
  commits.set(0, initial);
  for (const r of h.submits) commits.set(r.targetBarIndex, r.pattern);

  const effective = (i: number): Pattern => {
    if (commits.has(i)) return commits.get(i)!;
    let j = i - 1;
    while (j >= 0 && !commits.has(j)) j--;
    const p = commits.get(j);
    assert(p, `预言机找不到 bar ${i} 的生效 Pattern`);
    return p;
  };

  const barIndices = [...new Set(h.out.hits.map((x) => x.barIndex))].sort((a, b) => a - b);
  const maxBar = barIndices[barIndices.length - 1] ?? 0;
  const starts = new Map<number, number>();
  let cursor = 0.1;
  for (let i = 0; i <= maxBar; i++) {
    starts.set(i, cursor);
    cursor += effective(i).barDuration;
  }

  for (const i of barIndices) {
    const p = effective(i);
    const start = starts.get(i);
    assert(start !== undefined, `预言机缺少 bar ${i} 起点`);
    expectGrid(h, i, start, p.barDuration, p.beats);
  }

  assertNoDuplicateActive(h);
  assertCancelledFuturesNeverSound(h);
}

// ---- 运行全部 ---------------------------------------------------------

export function runSelfChecks(): CheckResult[] {
  const syncCases: Array<[string, () => void]> = [
    ['基础网格：2s 小节 3:2 拍点精确', checkBasicGrid],
    ['提前提交：下一小节即换且旧排程取消', checkEarlyChange],
    ['临界 100ms：恰好可换 / 95ms 推迟', checkLeadBoundaryExact100ms],
    ['不足 100ms：再等一小节', checkLateChange],
    ['同小节多组改动：最后提交者胜', checkLastWriteWinsSameBar],
    ['静音连续性：相位不停、解除接原拍、B 照常', checkMuteContinuity],
    ['换拍不取消前一小节：旧拍全部自然鸣响收尾', checkPreviousBarNotCancelledOnChange],
    ['停止：取消全部未响排程并静音总线', checkStopCancelsFuture],
    ['停止后立即重开：只有新一轮排程且网格正确', checkStopAndImmediateRestart],
    ['声源合并：固定节奏每小节恰好 2 次同声部整小节排程', checkVoiceBarBatching],
  ];

  const results: CheckResult[] = syncCases.map(([name, fn]) => {
    try {
      fn();
      return { name, ok: true, detail: '通过' };
    } catch (e) {
      return {
        name,
        ok: false,
        detail: e instanceof Error ? (e.stack ?? e.message) : String(e),
      };
    }
  });

  // 多个随机种子的模糊场景。
  for (const seed of [1, 7, 42, 1234, 2026]) {
    const name = `随机操作模糊校验 seed=${seed}`;
    try {
      checkFuzz(seed);
      results.push({ name, ok: true, detail: '通过' });
    } catch (e) {
      results.push({
        name,
        ok: false,
        detail: e instanceof Error ? (e.stack ?? e.message) : String(e),
      });
    }
  }

  return results;
}

export function allChecksPass(): boolean {
  return runSelfChecks().every((r) => r.ok);
}
