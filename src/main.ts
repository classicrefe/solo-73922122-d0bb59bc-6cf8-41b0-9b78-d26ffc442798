import './style.css';
import { PolyrhythmEngine } from './core/engine';
import { WebAudioOutput } from './core/webAudioOutput';
import {
  BAR_STEP,
  COMMIT_LEAD_SECONDS,
  MAX_BAR_SECONDS,
  MAX_BEATS,
  MIN_BAR_SECONDS,
  MIN_BEATS,
  canSwitchAtNextBar,
  clampPattern,
  type Pattern,
  type VoiceId,
} from './core/pattern';

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
  <div class="page">
    <header class="page-header">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <span></span><span></span>
        </div>
        <div>
          <h1>复节奏练习室</h1>
          <p class="subtitle">Polyrhythm Trainer · 双声部 2–5 连音 · 小节 1–4 秒</p>
        </div>
      </div>
      <a class="selftest-link" href="/?selftest=1">运行内置自检</a>
    </header>

    <section class="transport card">
      <button id="playBtn" class="play-btn" type="button" aria-label="开始或停止">
        <span class="play-icon" aria-hidden="true"></span>
        <span id="playLabel">开始</span>
      </button>
      <div class="transport-main">
        <div class="transport-row">
          <span id="statusPill" class="status-pill is-idle">就绪</span>
          <span id="barLabel" class="bar-label">第 — 小节</span>
          <span id="nextLabel" class="next-label"></span>
        </div>
        <div class="bar-track" aria-hidden="true">
          <div id="barFill" class="bar-fill"></div>
        </div>
      </div>
    </section>

    <section class="voices">
      <article class="voice-card voice-a" id="cardA">
        <header class="voice-header">
          <div class="voice-title">
            <span class="voice-swatch"></span>
            <div>
              <h2>声部 A</h2>
              <p>高音梆 · 明亮短促</p>
            </div>
          </div>
          <button id="muteA" class="mute-btn" type="button" aria-pressed="false">
            <span class="mute-icon" aria-hidden="true"></span><span class="mute-label">静音</span>
          </button>
        </header>
        <div class="stage" id="stageA">
          <div class="playhead" id="headA"></div>
          <div class="dots-layer" id="dotsA"></div>
        </div>
      </article>

      <article class="voice-card voice-b" id="cardB">
        <header class="voice-header">
          <div class="voice-title">
            <span class="voice-swatch"></span>
            <div>
              <h2>声部 B</h2>
              <p>低音鼓 · 沉稳厚重</p>
            </div>
          </div>
          <button id="muteB" class="mute-btn" type="button" aria-pressed="false">
            <span class="mute-icon" aria-hidden="true"></span><span class="mute-label">静音</span>
          </button>
        </header>
        <div class="stage" id="stageB">
          <div class="playhead" id="headB"></div>
          <div class="dots-layer" id="dotsB"></div>
        </div>
      </article>
    </section>

    <section class="editor card">
      <h2 class="editor-title">节奏设置</h2>

      <div class="controls-grid">
        <div class="control duration-control">
          <div class="control-label">
            <label for="durationRange">小节时长</label>
            <output id="durationValue" class="value-badge">2.0 s</output>
          </div>
          <input
            id="durationRange"
            type="range"
            min="${MIN_BAR_SECONDS}"
            max="${MAX_BAR_SECONDS}"
            step="${BAR_STEP}"
            value="2"
          />
          <div class="range-ends"><span>1s</span><span>4s</span></div>
        </div>

        <div class="control">
          <div class="control-label"><span id="labelBeatsA">A 拍数</span>
            <output class="value-badge voice-a-text" id="beatsAValue">3 拍</output>
          </div>
          <div class="segmented" id="beatsAGroup" role="group" aria-labelledby="labelBeatsA"></div>
        </div>

        <div class="control">
          <div class="control-label"><span id="labelBeatsB">B 拍数</span>
            <output class="value-badge voice-b-text" id="beatsBValue">2 拍</output>
          </div>
          <div class="segmented" id="beatsBGroup" role="group" aria-labelledby="labelBeatsB"></div>
        </div>
      </div>

      <div class="actions">
        <button id="applyBtn" class="apply-btn" type="button">
          <span class="apply-dot" aria-hidden="true"></span>
          <span id="applyLabel">提交更改</span>
        </button>
        <p id="leadHint" class="lead-hint" aria-live="polite"></p>
      </div>
      <p id="submitResult" class="submit-result" aria-live="polite"></p>

      <div id="pendingChips" class="pending-chips" aria-live="polite"></div>

      <p class="rule-note">
        换拍规则：两声部每小节首拍同时起拍，各响 2～5 个等距拍。循环中提交改动时，距下一小节首拍
        <strong>至少 100ms</strong> 就从那一拍换；不足 100ms 则再等一小节。多组改动若定在同一小节，
        <strong>以最后提交的一组为准</strong>。静音只关闭该声部音量，拍点继续进行，解除后直接接回它原来的下一拍。
      </p>
      <p id="errorBanner" class="error-banner" hidden></p>
    </section>

    <footer class="page-footer">
      <span>Web Audio 时钟排程 · 每声部每小节 1 个预渲染声源（每小节合计 ≤2）· 边界重排杜绝漏拍 / 多响</span>
    </footer>

    <div id="selftest-root"></div>
  </div>
`;

// ---- 核心对象 ---------------------------------------------------------

const output = new WebAudioOutput();
const engine = new PolyrhythmEngine(output);
// 暴露给无头浏览器冒烟脚本 / 控制台核查。
declare global {
  interface Window {
    __polyrhythm?: { engine: PolyrhythmEngine; output: WebAudioOutput; getDraft: () => Pattern };
  }
}
window.__polyrhythm = { engine, output, getDraft: () => ({ ...draft, beats: [...draft.beats] as [number, number] }) };

const draft: Pattern = { barDuration: 2, beats: [3, 2] };
let lastSubmitted: Pattern = { ...draft, beats: [...draft.beats] };

// 页面空闲时就离线渲染默认节奏的整小节缓冲（OfflineAudioContext 无需手势），
// 这样点击开始时前几个小节的声源可以同步创建、首拍时刻最稳。
output.prefetchPattern?.(draft);

// 停止态拖动滑块时，防抖预热“最新草稿”的缓冲；播放中的提交会立即预热，
// 这里只负责让“下一次开始”更快。
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleDraftPrefetch(): void {
  if (prefetchTimer !== null) clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null;
    output.prefetchPattern?.(clampPattern(draft));
  }, 80);
}

// ---- DOM 引用 ---------------------------------------------------------

const playBtn = document.querySelector<HTMLButtonElement>('#playBtn')!;
const playLabel = document.querySelector<HTMLSpanElement>('#playLabel')!;
const statusPill = document.querySelector<HTMLSpanElement>('#statusPill')!;
const barLabel = document.querySelector<HTMLSpanElement>('#barLabel')!;
const nextLabel = document.querySelector<HTMLSpanElement>('#nextLabel')!;
const barFill = document.querySelector<HTMLDivElement>('#barFill')!;
const applyBtn = document.querySelector<HTMLButtonElement>('#applyBtn')!;
const applyLabel = document.querySelector<HTMLSpanElement>('#applyLabel')!;
const leadHint = document.querySelector<HTMLParagraphElement>('#leadHint')!;
const submitResult = document.querySelector<HTMLParagraphElement>('#submitResult')!;
const pendingChips = document.querySelector<HTMLDivElement>('#pendingChips')!;
const errorBanner = document.querySelector<HTMLParagraphElement>('#errorBanner')!;
const durationRange = document.querySelector<HTMLInputElement>('#durationRange')!;
const durationValue = document.querySelector<HTMLOutputElement>('#durationValue')!;
const beatsAValue = document.querySelector<HTMLOutputElement>('#beatsAValue')!;
const beatsBValue = document.querySelector<HTMLOutputElement>('#beatsBValue')!;

const dotsLayers = [
  document.querySelector<HTMLDivElement>('#dotsA')!,
  document.querySelector<HTMLDivElement>('#dotsB')!,
];
const heads = [
  document.querySelector<HTMLDivElement>('#headA')!,
  document.querySelector<HTMLDivElement>('#headB')!,
];
const cards = [
  document.querySelector<HTMLElement>('#cardA')!,
  document.querySelector<HTMLElement>('#cardB')!,
];
const muteBtns = [
  document.querySelector<HTMLButtonElement>('#muteA')!,
  document.querySelector<HTMLButtonElement>('#muteB')!,
];

// ---- 拍数分段选择器 ---------------------------------------------------

function buildSegmented(groupId: string, voice: VoiceId): void {
  const group = document.querySelector<HTMLDivElement>(`#${groupId}`)!;
  for (let n = MIN_BEATS; n <= MAX_BEATS; n++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seg-btn';
    btn.textContent = String(n);
    btn.dataset.n = String(n);
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => {
      draft.beats[voice] = n;
      syncControlUI();
      onDraftChange();
      // 播放中点选拍数即作为一整组参数自动提交（仍可用按钮显式提交）。
      if (engine.isRunning()) commitDraft();
    });
    group.appendChild(btn);
  }
}
buildSegmented('beatsAGroup', 0);
buildSegmented('beatsBGroup', 1);

function syncSegmented(groupId: string, value: number): void {
  const group = document.querySelector<HTMLDivElement>(`#${groupId}`)!;
  group.querySelectorAll<HTMLButtonElement>('.seg-btn').forEach((btn) => {
    const active = Number(btn.dataset.n) === value;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function patternEqual(a: Pattern, b: Pattern): boolean {
  return a.barDuration === b.barDuration && a.beats[0] === b.beats[0] && a.beats[1] === b.beats[1];
}

function onDraftChange(): void {
  draft.barDuration = clampPattern(draft).barDuration;
  if (!engine.isRunning()) {
    // 停止状态下所见即开始节奏。
    lastSubmitted = { ...draft, beats: [...draft.beats] };
    scheduleDraftPrefetch();
  }
  syncControlUI();
}

function syncControlUI(): void {
  durationRange.value = String(draft.barDuration);
  durationValue.textContent = `${draft.barDuration.toFixed(1)} s`;
  beatsAValue.textContent = `${draft.beats[0]} 拍`;
  beatsBValue.textContent = `${draft.beats[1]} 拍`;
  syncSegmented('beatsAGroup', draft.beats[0]);
  syncSegmented('beatsBGroup', draft.beats[1]);

  const dirty = engine.isRunning() && !patternEqual(draft, lastSubmitted);
  applyBtn.classList.toggle('is-dirty', dirty);
  applyLabel.textContent = dirty ? '提交更改（有未提交修改）' : '提交更改';
}

durationRange.addEventListener('input', () => {
  draft.barDuration = Number(durationRange.value);
  onDraftChange();
  // 拖动过程中的每次变化都是一组完整参数（时长 + 当前两个拍数），
  // 若多组都定在同一小节，引擎按“最后提交者胜”处理。
  if (engine.isRunning()) commitDraft();
});

// ---- 开始 / 停止 ------------------------------------------------------

function showError(message: string): void {
  errorBanner.hidden = false;
  errorBanner.textContent = message;
}

playBtn.addEventListener('click', () => {
  if (engine.isRunning()) {
    engine.stop();
    playBtn.classList.remove('is-playing');
    playLabel.textContent = '开始';
    statusPill.className = 'status-pill is-idle';
    statusPill.textContent = '已停止';
    barLabel.textContent = '第 — 小节';
    nextLabel.textContent = '';
    pendingChips.innerHTML = '';
    barFill.style.transform = 'scaleX(0)';
    heads.forEach((h) => (h.style.opacity = '0'));
  } else {
    try {
      output.unlock();
      errorBanner.hidden = true;
    } catch (e) {
      showError(e instanceof Error ? e.message : 'Web Audio 初始化失败');
      return;
    }
    const p = clampPattern(draft);
    draft.barDuration = p.barDuration;
    draft.beats = [...p.beats] as [number, number];
    engine.start(p);
    lastSubmitted = { ...p, beats: [...p.beats] };
    playBtn.classList.add('is-playing');
    playLabel.textContent = '停止';
    statusPill.className = 'status-pill is-live';
    statusPill.textContent = '播放中';
    heads.forEach((h) => (h.style.opacity = '1'));
    submitResult.dataset.tone = 'ok';
    submitResult.textContent = `已开始：第 1 小节为 ${p.barDuration.toFixed(1)}s，A ${p.beats[0]} 拍 / B ${p.beats[1]} 拍。`;
    syncControlUI();
  }
});

// ---- 静音 -------------------------------------------------------------

function syncMuteUI(voice: VoiceId): void {
  const muted = engine.muted[voice];
  const btn = muteBtns[voice];
  btn.classList.toggle('is-muted', muted);
  btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
  btn.querySelector('.mute-label')!.textContent = muted ? '解除静音' : '静音';
  cards[voice].classList.toggle('is-muted', muted);
}

muteBtns.forEach((btn, voice) => {
  btn.addEventListener('click', () => {
    engine.toggleMute(voice as VoiceId);
    syncMuteUI(voice as VoiceId);
  });
});

// ---- 提交更改 ---------------------------------------------------------

function commitDraft(): void {
  const p = clampPattern(draft);
  draft.barDuration = p.barDuration;
  draft.beats = [...p.beats] as [number, number];
  // 立即开始离线渲染目标节奏的整小节缓冲（与随后排程共用同一个 Promise）。
  output.prefetchPattern?.(p);

  if (!engine.isRunning()) {
    // 停止时参数本来就会用于下一次开始。
    lastSubmitted = { ...p, beats: [...p.beats] };
    syncControlUI();
    submitResult.dataset.tone = 'ok';
    submitResult.textContent = '当前设置即开始节奏，点击「开始」从第 1 小节演奏。';
    return;
  }

  const result = engine.submit(p);
  if (!result) return;
  lastSubmitted = { ...result.pattern, beats: [...result.pattern.beats] };
  syncControlUI();

  const target = `第 ${result.targetBarIndex + 1} 小节`;
  const leadMs = (result.leadToNext * 1000).toFixed(0);
  submitResult.dataset.tone = result.deferred ? 'wait' : 'ok';
  submitResult.textContent = result.deferred
    ? `提交于 ${leadMs}ms 余量时（< 100ms）：本组将再等一小节，定在 ${target} 生效；若有其他组也定在该小节，以最后提交者为准。`
    : `已提交：余量 ${leadMs}ms ≥ 100ms，从 ${target} 首拍换拍（同小节多组以最后提交者为准）。`;
}

applyBtn.addEventListener('click', commitDraft);

// 空格快捷开始 / 停止（焦点在按钮 / 输入控件上时不拦截，避免重复触发）。
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space') return;
  const el = e.target as HTMLElement | null;
  if (el && ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'A'].includes(el.tagName)) return;
  e.preventDefault();
  playBtn.click();
});

// ---- 拍点渲染 ---------------------------------------------------------

const dotSignatures = ['', ''];
const activeBeats: [number, number] = [-2, -2];

function ensureDots(voice: VoiceId, count: number): void {
  const sig = `${voice}:${count}`;
  if (dotSignatures[voice] === sig) return;
  dotSignatures[voice] = sig;
  const layer = dotsLayers[voice];
  layer.innerHTML = '';
  for (let j = 0; j < count; j++) {
    const dot = document.createElement('div');
    dot.className = 'dot';
    dot.style.left = `${(j / count) * 100}%`;
    if (j === 0) dot.classList.add('is-downbeat');
    const core = document.createElement('span');
    core.className = 'dot-core';
    const num = document.createElement('span');
    num.className = 'dot-num';
    num.textContent = String(j + 1);
    dot.append(core, num);
    layer.appendChild(dot);
  }
  activeBeats[voice] = -2; // 强制刷新高亮
}

function setActiveDot(voice: VoiceId, beat: number): void {
  if (activeBeats[voice] === beat) return;
  activeBeats[voice] = beat;
  const dots = dotsLayers[voice].querySelectorAll<HTMLDivElement>('.dot');
  dots.forEach((dot, j) => dot.classList.toggle('is-active', j === beat));
}

// ---- 待生效更改 chips --------------------------------------------------

let pendingSignature = '';
function renderPending(view: NonNullable<ReturnType<PolyrhythmEngine['getView']>>): void {
  const sig = view.pending
    .map((p) => `${p.targetBarIndex}:${p.pattern.barDuration}:${p.pattern.beats.join('/')}`)
    .join('|');
  if (sig === pendingSignature) return;
  pendingSignature = sig;

  if (view.pending.length === 0) {
    pendingChips.innerHTML = '';
    return;
  }
  pendingChips.innerHTML = view.pending
    .map(
      (p) => `
      <span class="chip" data-target="${p.targetBarIndex}">
        待生效 · 第 ${p.targetBarIndex + 1} 小节起：${p.pattern.barDuration.toFixed(1)}s ·
        A${p.pattern.beats[0]} · B${p.pattern.beats[1]}
      </span>`,
    )
    .join('');
}

// ---- 主动画循环 -------------------------------------------------------

function frame(): void {
  const view = engine.getView();

  if (!view) {
    // 停止态：显示 draft 拍点，无高亮，拍头归零。
    ensureDots(0, draft.beats[0]);
    ensureDots(1, draft.beats[1]);
    setActiveDot(0, -1);
    setActiveDot(1, -1);
    heads[0].style.left = '0%';
    heads[1].style.left = '0%';
    barFill.style.transform = 'scaleX(0)';

    // 停止态下的引导提示。
    if (!leadHint.dataset.tone) {
      leadHint.textContent = '设置好时长与拍数后点击「开始」；播放中可随时提交改动。';
    }
  } else {
    ensureDots(0, view.pattern.beats[0]);
    ensureDots(1, view.pattern.beats[1]);
    setActiveDot(0, view.activeBeat[0]);
    setActiveDot(1, view.activeBeat[1]);

    const pct = `${view.barProgress * 100}%`;
    heads[0].style.left = pct;
    heads[1].style.left = pct;
    barFill.style.transform = `scaleX(${view.barProgress})`;

    barLabel.textContent = `第 ${view.currentBarIndex + 1} 小节`;
    nextLabel.textContent = `下一小节还有 ${Math.max(0, view.nextBarLead * 1000).toFixed(0)} ms`;

    // 实时预览“如果现在提交会怎样”。
    const lead = view.nextBarLead;
    const nextDisplay = view.currentBarIndex + 2; // 1-based 下一小节
    if (canSwitchAtNextBar(lead)) {
      leadHint.textContent = `现在提交 → 第 ${nextDisplay} 小节首拍即换（余量 ${(lead * 1000).toFixed(0)}ms ≥ ${COMMIT_LEAD_SECONDS * 1000}ms）。`;
      leadHint.dataset.tone = 'ok';
    } else {
      leadHint.textContent = `距下一小节首拍仅剩 ${(lead * 1000).toFixed(0)}ms < ${COMMIT_LEAD_SECONDS * 1000}ms，现在提交将排到第 ${nextDisplay + 1} 小节。`;
      leadHint.dataset.tone = 'wait';
    }

    renderPending(view);
  }

  requestAnimationFrame(frame);
}

// ---- 初始化 -----------------------------------------------------------

syncControlUI();
syncMuteUI(0);
syncMuteUI(1);
leadHint.textContent = '设置好时长与拍数后点击「开始」；播放中可随时提交改动。';
requestAnimationFrame(frame);

// ?selftest=1 时挂载浏览器内自检面板（动态分包，不影响主演示页）。
if (new URLSearchParams(window.location.search).has('selftest')) {
  void import('./ui/selftestPanel').then((m) => m.mountSelfTest());
}
