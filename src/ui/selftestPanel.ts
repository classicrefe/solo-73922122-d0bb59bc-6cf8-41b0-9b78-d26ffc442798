/**
 * 浏览器内自检面板（?selftest=1）。
 * 直接运行与 vitest 相同的一组场景，并把结果渲染到页面 / window，
 * 方便无头浏览器冒烟与人工核查。
 */
import { runSelfChecks, type CheckResult } from '../core/selfcheck';

declare global {
  interface Window {
    __SELFTEST_RESULTS__?: CheckResult[];
  }
}

export function mountSelfTest(): void {
  const results = runSelfChecks();
  window.__SELFTEST_RESULTS__ = results;

  const passed = results.filter((r) => r.ok).length;
  const allOk = passed === results.length;

  const root = document.querySelector<HTMLDivElement>('#selftest-root');
  if (!root) return;

  const panel = document.createElement('section');
  panel.className = `selftest-panel card ${allOk ? 'is-pass' : 'is-fail'}`;
  panel.dataset.allPass = String(allOk);
  panel.dataset.passed = String(passed);
  panel.dataset.total = String(results.length);

  panel.innerHTML = `
    <h2>内置自检结果：${passed}/${results.length} 通过 ${allOk ? '（全部通过）' : '（存在失败）'}</h2>
    <ul class="selftest-list">
      ${results
        .map(
          (r) => `
        <li class="${r.ok ? 'is-pass' : 'is-fail'}">
          <span class="selftest-mark">${r.ok ? '✓' : '✗'}</span>
          <span class="selftest-name">${r.name}</span>
          ${r.ok ? '' : `<pre class="selftest-detail">${escapeHtml(r.detail)}</pre>`}
        </li>`,
        )
        .join('')}
    </ul>
  `;
  root.appendChild(panel);
  // 供 Playwright / 控制台快速判断。
  document.documentElement.dataset.selftest = allOk ? 'pass' : 'fail';
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
