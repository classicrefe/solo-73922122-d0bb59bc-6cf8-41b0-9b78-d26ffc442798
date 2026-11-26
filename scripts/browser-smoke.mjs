/**
 * 真实浏览器冒烟 + 试奏脚本（Playwright + Chromium）。
 * 前置：npm run preview 已在 http://localhost:4173 提供构建产物。
 *
 * 验证：
 *  A. /?selftest=1 中跑通全部核心时序场景（含换拍 / 临界 / 静音 / 模糊校验）；
 *  B. 主演示页：开始 → 拍点随时间推进 → 提交换拍在小节边界生效 →
 *     静音 / 解除 → 停止，全程无页面报错；
 *  C. 截图到 artifacts/ 供人工查看。
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

const BASE = process.env.DEMO_URL ?? 'http://127.0.0.1:4173';
const failures = [];
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures.push(name);
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_BIN || undefined,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
  ],
});
const context = await browser.newContext({ viewport: { width: 1180, height: 980 } });
const page = await context.newPage();

const consoleErrors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

// ---------- A. 浏览器内自检 ----------
await page.goto(`${BASE}/?selftest=1`, { waitUntil: 'networkidle' });
await page.waitForFunction(() => document.documentElement.dataset.selftest === 'pass', null, {
  timeout: 15000,
});
const selfTest = await page.evaluate(() => ({
  results: window.__SELFTEST_RESULTS__ ?? [],
  passed: document.querySelector('.selftest-panel')?.dataset.passed,
  total: document.querySelector('.selftest-panel')?.dataset.total,
}));
check(
  '浏览器内核心自检全部通过',
  selfTest.results.length > 0 && selfTest.results.every((r) => r.ok),
  `${selfTest.passed}/${selfTest.total}`,
);
for (const r of selfTest.results.filter((x) => !x.ok)) {
  console.log('   ✗', r.name, '\n    ', r.detail.split('\n')[0]);
}
await page.screenshot({ path: resolve(artifacts, 'selftest.png'), fullPage: true });

// ---------- B. 主演示页 ----------
await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('#playBtn');

const initialDots = await page.evaluate(() => ({
  a: document.querySelectorAll('#dotsA .dot').length,
  b: document.querySelectorAll('#dotsB .dot').length,
}));
check('初始拍点为 A3 / B2', initialDots.a === 3 && initialDots.b === 2, JSON.stringify(initialDots));

// 开始（真实点击 = 用户手势，允许 AudioContext resume）
await page.click('#playBtn');
await page.waitForFunction(() => window.__polyrhythm?.engine.isRunning() === true, null, {
  timeout: 5000,
});
const audioState = await page.evaluate(() => window.__polyrhythm.output.context?.state);
check('AudioContext 已进入 running', audioState === 'running', `state=${audioState}`);

await page.waitForTimeout(500);
const view1 = await page.evaluate(() => window.__polyrhythm.engine.getView());
check('播放后能取到时序视图', !!view1 && view1.currentBarIndex === 0);
check(
  '两个声部都有激活拍',
  view1.activeBeat[0] >= 0 && view1.activeBeat[1] >= 0,
  JSON.stringify(view1.activeBeat),
);

// 真实音频能量：开始后的窗口内两声部都应检测到击拍声。
const liveLevels = await page.evaluate(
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
check('A 声部确实发出声音 (RMS peak>0.03)', liveLevels.a > 0.03, `rms=${liveLevels.a.toFixed(3)}`);
check('B 声部确实发出声音 (RMS peak>0.03)', liveLevels.b > 0.03, `rms=${liveLevels.b.toFixed(3)}`);

// 采样激活拍，证明拍点确实随节奏推进
const samples = [];
for (let i = 0; i < 14; i++) {
  await page.waitForTimeout(120);
  samples.push(await page.evaluate(() => window.__polyrhythm.engine.getView()?.activeBeat));
}
const aMoved = new Set(samples.map((s) => s?.[0])).size > 1;
const bMoved = new Set(samples.map((s) => s?.[1])).size > 1;
check('A 行拍点高亮随时间变化', aMoved);
check('B 行拍点高亮随时间变化', bMoved);

await page.screenshot({ path: resolve(artifacts, 'playing.png') });

// ---------- 提交换拍：时长 1s，A5 B4，应在下一小节生效 ----------
await page.evaluate(() => {
  const range = document.querySelector('#durationRange');
  range.value = '1';
  range.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#beatsAGroup [data-n="5"]').click();
  document.querySelector('#beatsBGroup [data-n="4"]').click();
});
const draft = await page.evaluate(() => window.__polyrhythm.getDraft());
check('草稿更新为 1s / A5 / B4', draft.barDuration === 1 && draft.beats[0] === 5 && draft.beats[1] === 4, JSON.stringify(draft));

await page.click('#applyBtn');
const submitInfo = await page.evaluate(() => {
  const v = window.__polyrhythm.engine.getView();
  return { pending: v.pending, leadHint: document.querySelector('#leadHint').textContent };
});
check('提交后出现待生效记录', submitInfo.pending.length >= 1, JSON.stringify(submitInfo.pending));
console.log('   hint:', submitInfo.leadHint);

// 等过边界（1s 小节 + 起拍提前量，留足余量）
await page.waitForFunction(
  () => {
    const p = window.__polyrhythm.engine.getView()?.pattern;
    return p && p.barDuration === 1 && p.beats[0] === 5 && p.beats[1] === 4;
  },
  null,
  { timeout: 6000 },
);
check('边界后实际节奏已换成 1s / A5 / B4', true);

await page.waitForTimeout(250);
const dotsAfter = await page.evaluate(() => ({
  a: document.querySelectorAll('#dotsA .dot').length,
  b: document.querySelectorAll('#dotsB .dot').length,
}));
check('拍点行重建为 A5 / B4', dotsAfter.a === 5 && dotsAfter.b === 4, JSON.stringify(dotsAfter));

// ---------- 静音 A：状态 / UI；A 真的无声但相位不停，B 照常发声 ----------
await page.click('#muteA');
const muteState = await page.evaluate(() => ({
  muted: window.__polyrhythm.engine.muted[0],
  cardMuted: document.querySelector('#cardA').classList.contains('is-muted'),
  pressed: document.querySelector('#muteA').getAttribute('aria-pressed'),
}));
check('A 静音状态与样式生效', muteState.muted && muteState.cardMuted && muteState.pressed === 'true', JSON.stringify(muteState));

await page.waitForTimeout(160); // 越过增益淡出 + 分析窗残留
const muteProbe = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const beats = [];
      let aRms = 0;
      let bRms = 0;
      const t0 = performance.now();
      const id = setInterval(() => {
        const view = window.__polyrhythm.engine.getView();
        beats.push(view?.activeBeat?.[0]);
        aRms = Math.max(aRms, window.__polyrhythm.output.getVoiceRms(0));
        bRms = Math.max(bRms, window.__polyrhythm.output.getVoiceRms(1));
        if (performance.now() - t0 > 1000) {
          clearInterval(id);
          resolve({ beats, aRms, bRms });
        }
      }, 40);
    }),
);
const aPhaseMoved = new Set(muteProbe.beats).size > 1;
check('静音中 A 的内部拍位仍继续前进（相位不中断）', aPhaseMoved, `序列 ${muteProbe.beats.join(',')}`);
check('静音后 A 输出能量接近 0', muteProbe.aRms < 0.02, `rms=${muteProbe.aRms.toFixed(4)}`);
check('静音 A 时 B 声部仍在发声', muteProbe.bRms > 0.03, `rms=${muteProbe.bRms.toFixed(3)}`);

await page.screenshot({ path: resolve(artifacts, 'muted-a.png') });

await page.click('#muteA');
const unmuteState = await page.evaluate(() => window.__polyrhythm.engine.muted[0] === false);
check('解除 A 静音', unmuteState);

// 解除后 A 的能量应在一小段时间内恢复（接回原网格的下一拍）。
const unmuteProbe = await page.evaluate(
  () =>
    new Promise((resolve) => {
      let aRms = 0;
      let beat = -1;
      const t0 = performance.now();
      const id = setInterval(() => {
        aRms = Math.max(aRms, window.__polyrhythm.output.getVoiceRms(0));
        beat = window.__polyrhythm.engine.getView()?.activeBeat?.[0] ?? -1;
        if (performance.now() - t0 > 900) {
          clearInterval(id);
          resolve({ aRms, beat });
        }
      }, 30);
    }),
);
check('解除后 A 接回当前拍位且恢复发声', unmuteProbe.beat >= 0 && unmuteProbe.aRms > 0.03, `beat=${unmuteProbe.beat} rms=${unmuteProbe.aRms.toFixed(3)}`);

// ---------- 停止 ----------
await page.click('#playBtn');
await page.waitForFunction(() => window.__polyrhythm.engine.isRunning() === false, null, {
  timeout: 3000,
});
const stopUi = await page.evaluate(() => document.querySelector('#playLabel').textContent);
check('停止后按钮恢复为「开始」', stopUi === '开始', stopUi);

// 再启动一次：验证 stop 的总线淡出之后，start 能恢复声音。
await page.click('#playBtn');
await page.waitForFunction(() => window.__polyrhythm.engine.isRunning() === true, null, {
  timeout: 3000,
});
await page.waitForTimeout(200);
const restartLevels = await page.evaluate(
  () =>
    new Promise((resolve) => {
      let a = 0;
      let b = 0;
      const t0 = performance.now();
      const id = setInterval(() => {
        a = Math.max(a, window.__polyrhythm.output.getVoiceRms(0));
        b = Math.max(b, window.__polyrhythm.output.getVoiceRms(1));
        if (performance.now() - t0 > 1200) {
          clearInterval(id);
          resolve({ a, b });
        }
      }, 30);
    }),
);
check('停止后再次开始，两声部恢复发声', restartLevels.a > 0.03 && restartLevels.b > 0.03, JSON.stringify(restartLevels));
await page.click('#playBtn');
await page.waitForFunction(() => window.__polyrhythm.engine.isRunning() === false, null, {
  timeout: 3000,
});

// 允许 favicon 404 之类，但不应有脚本 / 音频错误
const seriousErrors = consoleErrors.filter((m) => !/favicon|Download the React DevTools/i.test(m));
check('浏览器控制台无错误', seriousErrors.length === 0, seriousErrors.slice(0, 3).join(' || '));

await browser.close();

console.log(`\n截图目录: ${artifacts}`);
if (failures.length) {
  console.error(`\n${failures.length} 项失败: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\n全部浏览器冒烟检查通过 ✅');
