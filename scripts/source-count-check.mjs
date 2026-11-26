/**
 * 声源数实测 + 浏览器行为核查脚本（Playwright + Chromium）。
 * 前置：npm run build && npm run preview（或 DEMO_URL 指向 docker compose 的 8080）。
 *
 * 做四类实测：
 *  1. /?selftest=1 内置 15 项时序场景在真实浏览器全部通过；
 *  2. 固定节奏下逐小节统计“实时 AudioContext 新建声源节点数”，
 *     核对每多排一个小节两声部合计恰好 +2（独立用 Web Audio 原型插桩交叉验证）；
 *  3. UI 换拍 / 分声部静音 / 解除 / 停止后立即重开，全程无控制台错误；
 *  4. 结果写入 artifacts/source-count.json，截图 artifacts/source-count.png。
 *
 * 用法：node scripts/source-count-check.mjs
 * 可选环境变量：DEMO_URL（默认 http://127.0.0.1:4173）、CHROME_BIN。
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

const BASE = process.env.DEMO_URL ?? 'http://127.0.0.1:4173';
const report = { base: BASE, startedAt: new Date().toISOString(), checks: [], sourceTimeline: [] };
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  report.checks.push({ name, ok: !!cond, extra: String(extra) });
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_BIN || undefined,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

// 在页面任何脚本之前插桩 Web Audio 声源工厂。
const context = await browser.newContext({ viewport: { width: 1180, height: 980 } });
await context.addInitScript(() => {
  window.__srcEvents = [];
  const describe = (self) => (self && self.constructor ? self.constructor.name : 'Unknown');
  try {
    const Base = window.BaseAudioContext;
    if (!Base || !Base.prototype) throw new Error('BaseAudioContext missing');
    for (const method of ['createOscillator', 'createBufferSource', 'createConstantSource']) {
      const orig = Base.prototype[method];
      if (typeof orig !== 'function') continue;
      Base.prototype[method] = function patched(...args) {
        window.__srcEvents.push({ method, context: describe(this), at: performance.now() });
        return orig.apply(this, args);
      };
    }
  } catch (e) {
    window.__instrumentError = String(e && e.message ? e.message : e);
  }
});

const page = await context.newPage();
const consoleErrors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

// ---------- 1. 浏览器内自检 ----------
await page.goto(`${BASE}/?selftest=1`, { waitUntil: 'networkidle' });
await page.waitForFunction(() => document.documentElement.dataset.selftest === 'pass', null, {
  timeout: 20000,
});
const selfTest = await page.evaluate(() => ({
  passed: document.querySelector('.selftest-panel')?.dataset.passed,
  total: document.querySelector('.selftest-panel')?.dataset.total,
  failed: (window.__SELFTEST_RESULTS__ ?? []).filter((r) => !r.ok).map((r) => r.name),
}));
check('浏览器内全部时序自检通过', selfTest.failed.length === 0, `${selfTest.passed}/${selfTest.total}`);
if (selfTest.failed.length) console.log('   failed:', selfTest.failed);

// ---------- 2. 固定节奏声源数 ----------
await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('#playBtn');

// 等默认节奏（2s / A3 / B2）整小节缓冲离线渲染完成，保证随后声源同步创建。
await page.evaluate(() =>
  window.__polyrhythm.output.prefetchPattern({ barDuration: 2, beats: [3, 2] }),
);
const offlineAfterPrefetch = await page.evaluate(
  () => window.__polyrhythm.output.offlineOscillatorCreatedCount,
);
check(
  '默认节奏离线渲染使用了与旧实现一致的振荡器数（A3=6 + B2=2 = 8，仅一次性）',
  offlineAfterPrefetch === 8,
  `offlineOsc=${offlineAfterPrefetch}`,
);

await page.click('#playBtn');
await page.waitForFunction(() => window.__polyrhythm.engine.isRunning() === true, null, {
  timeout: 5000,
});

/** 取一帧计数快照（getView 会驱动 sync，因此 bar 与计数在同一 JS 任务内一致）。 */
async function snapshot() {
  return page.evaluate(() => {
    const p = window.__polyrhythm;
    const view = p.engine.getView();
    const events = window.__srcEvents;
    const liveEvents = events.filter((e) => e.context === 'AudioContext');
    return {
      bar: view ? view.currentBarIndex : null,
      pattern: view ? { ...view.pattern, beats: [...view.pattern.beats] } : null,
      liveTotal: p.output.liveSourceCreatedCount,
      liveBuffer: p.output.liveBufferSourceCreatedCount,
      liveOsc: p.output.liveOscillatorCreatedCount,
      offlineOsc: p.output.offlineOscillatorCreatedCount,
      protoLiveTotal: liveEvents.length,
      protoLiveBuffer: liveEvents.filter((e) => e.method === 'createBufferSource').length,
      protoLiveOsc: liveEvents.filter((e) => e.method === 'createOscillator').length,
      protoOfflineOsc: events.filter(
        (e) => e.context === 'OfflineAudioContext' && e.method === 'createOscillator',
      ).length,
    };
  });
}

const first = await snapshot();
check(
  '开始时预排 3 个小节 → 实时声源恰好 6 个（每小节 2 个 BufferSource）',
  first.liveTotal === 6 && first.liveBuffer === 6 && first.liveOsc === 0,
  JSON.stringify(first),
);
check(
  '原型插桩与输出层计数一致（6 buffer / 0 osc）',
  first.protoLiveTotal === 6 && first.protoLiveBuffer === 6 && first.protoLiveOsc === 0,
  `proto total=${first.protoLiveTotal} buffer=${first.protoLiveBuffer} osc=${first.protoLiveOsc}`,
);

// 记录每个 currentBarIndex 第一次出现时的计数，相邻小节做差。
const firstSeen = new Map();
const deltas = [];
let lastBar = -1;
const deadline = Date.now() + 16000;
while (Date.now() < deadline) {
  const s = await snapshot();
  report.sourceTimeline.push(s);
  if (s.bar !== null && !firstSeen.has(s.bar)) {
    firstSeen.set(s.bar, s);
    if (lastBar >= 0) {
      const prev = firstSeen.get(lastBar);
      deltas.push({
        from: lastBar,
        to: s.bar,
        liveTotal: s.liveTotal - prev.liveTotal,
        liveBuffer: s.liveBuffer - prev.liveBuffer,
        liveOsc: s.liveOsc - prev.liveOsc,
        protoLiveTotal: s.protoLiveTotal - prev.protoLiveTotal,
      });
    }
    lastBar = s.bar;
    if (s.bar >= 4) break;
  }
  await page.waitForTimeout(100);
}

const fixedDeltas = deltas.filter((d) => d.to <= 4);
console.table(fixedDeltas);
report.fixedRhythmLessonDeltas = fixedDeltas;
check('观察到至少 4 次小节推进', fixedDeltas.length >= 4, `transitions=${fixedDeltas.length}`);
check(
  '固定节奏：每次“多排一个小节”实时声源恰好 +2（两声部合计上限）',
  fixedDeltas.length >= 4 &&
    fixedDeltas.every((d) => d.liveTotal === 2 && d.liveBuffer === 2 && d.liveOsc === 0),
  fixedDeltas.map((d) => `bar${d.to}:+${d.liveTotal}`).join(' '),
);
check(
  '原型插桩交叉验证：每小节实时声源同样 +2',
  fixedDeltas.every((d) => d.protoLiveTotal === 2),
  fixedDeltas.map((d) => `bar${d.to}:proto+${d.protoLiveTotal}`).join(' '),
);
const atBar4 = firstSeen.get(4);
check(
  '第 5 小节首拍时累计实时声源 = 2 × 已排程小节数(7) = 14',
  atBar4 && atBar4.liveTotal === 14,
  atBar4 ? `liveTotal=${atBar4.liveTotal}` : '未观察到 bar4',
);
check(
  '固定节奏期间离线振荡器数量不增长（缓冲按节奏型缓存）',
  atBar4 && atBar4.offlineOsc === offlineAfterPrefetch,
  `start=${offlineAfterPrefetch} now=${atBar4 && atBar4.offlineOsc}`,
);

await page.screenshot({ path: resolve(artifacts, 'source-count.png') });

// ---------- 3a. UI 换拍 1s / A5 / B4 ----------
await page.evaluate(() => {
  const range = document.querySelector('#durationRange');
  range.value = '1';
  range.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#beatsAGroup [data-n="5"]').click();
  document.querySelector('#beatsBGroup [data-n="4"]').click();
});
await page.click('#applyBtn');
const submitInfo = await page.evaluate(() => ({
  pending: window.__polyrhythm.engine.getView().pending.length,
  hint: document.querySelector('#leadHint').textContent,
}));
check('换拍提交后存在待生效记录', submitInfo.pending >= 1, submitInfo.hint);

await page.waitForFunction(
  () => {
    const p = window.__polyrhythm.engine.getView()?.pattern;
    return p && p.barDuration === 1 && p.beats[0] === 5 && p.beats[1] === 4;
  },
  null,
  { timeout: 8000 },
);
check('边界后节奏已换成 1s / A5 / B4', true);

// 新节奏稳定后，再观察 3 次小节推进，仍应每小节 +2。
const postDeltas = [];
let prevSnap = await snapshot();
let postTarget = prevSnap.bar + 3;
const postDeadline = Date.now() + 12000;
while (Date.now() < postDeadline) {
  const s = await snapshot();
  if (s.bar !== null && s.bar > prevSnap.bar) {
    postDeltas.push({
      to: s.bar,
      liveTotal: s.liveTotal - prevSnap.liveTotal,
      liveBuffer: s.liveBuffer - prevSnap.liveBuffer,
      liveOsc: s.liveOsc - prevSnap.liveOsc,
    });
    prevSnap = s;
    if (s.bar >= postTarget && postDeltas.length >= 3) break;
    postTarget = Math.max(postTarget, s.bar + 3);
  }
  await page.waitForTimeout(80);
}
const postThree = postDeltas.slice(0, 3);
check(
  '换拍后的固定节奏：每个新小节仍恰好 +2 声源',
  postThree.length >= 3 && postThree.every((d) => d.liveTotal === 2 && d.liveOsc === 0),
  postThree.map((d) => `bar${d.to}:+${d.liveTotal}`).join(' '),
);

// ---------- 3b. 静音 A：RMS≈0、相位继续；解除后恢复 ----------
await page.click('#muteA');
await page.waitForTimeout(180);
const muteProbe = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const beats = [];
      let a = 0;
      let b = 0;
      const t0 = performance.now();
      const id = setInterval(() => {
        beats.push(window.__polyrhythm.engine.getView()?.activeBeat?.[0]);
        a = Math.max(a, window.__polyrhythm.output.getVoiceRms(0));
        b = Math.max(b, window.__polyrhythm.output.getVoiceRms(1));
        if (performance.now() - t0 > 1000) {
          clearInterval(id);
          resolve({ a, b, phaseMoves: new Set(beats).size > 1 });
        }
      }, 40);
    }),
);
check('静音 A 后其 RMS≈0', muteProbe.a < 0.02, `rmsA=${muteProbe.a.toFixed(4)}`);
check('静音 A 时 B 仍发声', muteProbe.b > 0.03, `rmsB=${muteProbe.b.toFixed(3)}`);
check('静音中 A 内部拍位继续前进', muteProbe.phaseMoves);

await page.click('#muteA');
const unmuteProbe = await page.evaluate(
  () =>
    new Promise((resolve) => {
      let a = 0;
      const t0 = performance.now();
      const id = setInterval(() => {
        a = Math.max(a, window.__polyrhythm.output.getVoiceRms(0));
        if (performance.now() - t0 > 900) {
          clearInterval(id);
          resolve({ a });
        }
      }, 30);
    }),
);
check('解除 A 静音后恢复发声（接原拍点）', unmuteProbe.a > 0.03, `rmsA=${unmuteProbe.a.toFixed(3)}`);

// ---------- 3c. 停止后立即重开（真实快速连点 + 同任务极端重启） ----------
await page.click('#playBtn'); // 停止
await page.waitForFunction(() => window.__polyrhythm.engine.isRunning() === false, null, {
  timeout: 3000,
});
const stoppedState = await page.evaluate(() => ({
  activeSources: window.__polyrhythm.output.activeSources
    ? window.__polyrhythm.output.activeSources.size
    : null,
}));
check(
  '停止后输出层活动声源集合立即清空（旧一轮不残留）',
  stoppedState.activeSources === 0,
  `activeSources=${stoppedState.activeSources}`,
);
// 不等待，立刻再点开始。
await page.click('#playBtn');
await page.waitForFunction(() => window.__polyrhythm.engine.isRunning() === true, null, {
  timeout: 3000,
});
const rapidRestartLevels = await page.evaluate(
  () =>
    new Promise((resolve) => {
      let a = 0;
      let b = 0;
      const t0 = performance.now();
      const id = setInterval(() => {
        a = Math.max(a, window.__polyrhythm.output.getVoiceRms(0));
        b = Math.max(b, window.__polyrhythm.output.getVoiceRms(1));
        if (performance.now() - t0 > 1400) {
          clearInterval(id);
          resolve({ a, b });
        }
      }, 30);
    }),
);
check(
  '停止后立即重开：两声部都只随新一轮恢复发声',
  rapidRestartLevels.a > 0.03 && rapidRestartLevels.b > 0.03,
  JSON.stringify({ a: +rapidRestartLevels.a.toFixed(3), b: +rapidRestartLevels.b.toFixed(3) }),
);

// 极端：同一 JS 任务内 stop() 后立刻 start()，验证不抛错且状态干净。
const syncRestart = await page.evaluate(() => {
  try {
    const p = { barDuration: 1, beats: [2, 3] };
    window.__polyrhythm.engine.stop();
    window.__polyrhythm.engine.start(p);
    const v = window.__polyrhythm.engine.getView();
    return { ok: true, running: window.__polyrhythm.engine.isRunning(), bar: v?.currentBarIndex };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
});
check('同一时刻 stop()+start() 不抛错且进入新一轮', syncRestart.ok && syncRestart.running, JSON.stringify(syncRestart));
await page.waitForTimeout(500);
const syncRestartRms = await page.evaluate(
  () =>
    new Promise((resolve) => {
      let a = 0;
      const t0 = performance.now();
      const id = setInterval(() => {
        a = Math.max(a, window.__polyrhythm.output.getVoiceRms(0));
        if (performance.now() - t0 > 900) {
          clearInterval(id);
          resolve(a);
        }
      }, 30);
    }),
);
check('同步极端重启后仍能听到新一轮拍声', syncRestartRms > 0.03, `rmsA=${syncRestartRms.toFixed(3)}`);

await page.screenshot({ path: resolve(artifacts, 'source-count-final.png'), fullPage: false });

// 收尾：停止播放，检查控制台错误。
await page.evaluate(() => window.__polyrhythm.engine.stop());
const seriousErrors = consoleErrors.filter((m) => !/favicon|Download the React DevTools/i.test(m));
check('浏览器控制台无错误', seriousErrors.length === 0, seriousErrors.slice(0, 2).join(' || '));
report.consoleErrors = seriousErrors;

await browser.close();

report.finishedAt = new Date().toISOString();
report.allPassed = report.checks.every((c) => c.ok);
writeFileSync(resolve(artifacts, 'source-count.json'), JSON.stringify(report, null, 2));

console.log(`\n报告: ${resolve(artifacts, 'source-count.json')}`);
const failed = report.checks.filter((c) => !c.ok);
if (failed.length) {
  console.error(`\n${failed.length} 项失败: ${failed.map((f) => f.name).join('; ')}`);
  process.exit(1);
}
console.log('\n声源数实测与浏览器行为核查全部通过 ✅');
