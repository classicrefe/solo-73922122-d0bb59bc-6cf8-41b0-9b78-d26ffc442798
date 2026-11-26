# 复节奏练习室 · Polyrhythm Trainer

给打击乐手练习复节奏（如 3 对 2、4 对 3、5 对 4）的网页。Vite + TypeScript 构建，
Web Audio API 合成两种不同的拍声（高音梆 / 低音鼓），无需任何音频素材。

## 功能

- **两声部同时起拍**：每小节首拍两声部对齐，每个声部每小节响 **2～5 个等距拍**
  （`j × 小节时长 / 拍数`，小节被等分为 N 份）。
- **小节时长 1～4 秒**，0.1s 步进可调。
- **循环中随时改参数**：时长、A/B 拍数既可用「提交更改」按钮成组提交，
  也会在拖动 / 点选时自动按整组参数提交。
- **100ms 换拍规则**：提交瞬间按 Web Audio 时钟计算距下一小节首拍的余量：
  - 余量 **≥ 100ms**：从下一小节首拍就换；
  - 余量 **< 100ms**：下一小节保持原样，**再等一小节**换新。
  页面上有实时提示，告诉你“现在提交”会落在哪一小节。
- **同小节多组改动，最后提交者胜**：排程层用 `小节号 → 参数组` 的提交表实现，
  同一小节号重复提交直接覆盖；目标小节已预排的拍点会被整段取消并按新参数重排，
  被取消的声音先断开音频节点，因此未静音声部**不漏拍、不残留旧拍 / 多响**。
- **分声部静音**：静音只把该声部的增益拉到 0，拍点排程与内部相位一刻不停；
  解除静音时直接接到“原来的下一拍”，另一声部完全不受影响。
- **两行拍点随节奏走**：每声部一行拍点（首拍加大），当前拍点亮起 + 弹跳，
  另有与小节进度同步的走带线和顶部进度条；静音行变灰但仍用空心脉冲显示相位。
- 开始 / 停止大按钮、空格键快捷启停、待生效更改标签、当前小节号与距下一小节毫秒数。
- 响应式布局，窄屏两行卡片纵向堆叠。

## 快速开始

### 方式一：Docker Compose（推荐用于演示）

```bash
docker compose up --build
```

然后打开 <http://localhost:8080>。容器内由 nginx 托管 `npm run build` 产物。

### 方式二：本地 Vite

```bash
npm install
npm run dev        # http://localhost:5173
```

生产构建与本地预览：

```bash
npm run build
npm run preview    # http://localhost:4173
```

## 测试与自检

```bash
npm test           # Vitest：12 个时序场景（含 5 个随机模糊种子）
```

核心时序逻辑与 Web Audio / DOM 完全解耦（`src/core/engine.ts` 只依赖
`AudioOutput` 接口），测试用虚拟时钟 + Mock 输出真实“试奏”：

- 基础等距网格与精确时间；
- 提前提交下一小节即换；
- **恰好 100ms 可换 / 95ms 推迟**的临界；
- 不足 100ms 再等一小节且下一小节不被改动；
- 同一小节连提多组时最后提交者胜；
- 静音期相位网格不中断、静音拍不可闻、解除后接回、B 声部照常；
- 停止后全部未响排程被取消；
- 确定性随机脚本（随机提交 + 随机静音）后，用独立预言机逐小节核对全部有效拍点，
  并检查无重复拍、被取消的未来拍绝不鸣响。

浏览器内可访问 `/?selftest=1` 运行同一套检查并看到报告面板。

无头浏览器端到端冒烟（可选；Playwright 未列入默认依赖，以免拉取浏览器）：

```bash
npm i -D playwright@1.65.1
npx playwright install chromium   # 缺系统库时按提示安装依赖
npm run preview &
CHROME_BIN=/path/to/chrome-headless-shell npm run smoke
```

它会验证 DOM 拍点数量、点击开始、拍点高亮随时间变化、提交后边界处拍数切换、
用 `AnalyserNode` 实测两声部确实发声、静音后该声部 RMS≈0 而另一声部仍 > 阈值、
解除后声音恢复，以及停止复位；截图输出到 `artifacts/`。

## 实现要点

```
src/core/pattern.ts          领域约束 / 等距拍时间 / 100ms 判定
src/core/output.ts           音频输出接口
src/core/engine.ts           小节时间线 + 提交表 + 预排 / 取消重排（不依赖 DOM）
src/core/webAudioOutput.ts   Web Audio 合成、分声部增益静音、RMS 分析器
src/core/mockOutput.ts       测试用虚拟输出
src/core/selfcheck.ts        与 vitest / 浏览器自检共用的场景
src/ui/selftestPanel.ts      /?selftest=1 报告
src/main.ts                  UI 与 requestAnimationFrame 渲染
```

排程策略：开始时以 `AudioContext.currentTime + 0.12s` 作为第 0 小节首拍，
每个小节的全部拍点一次性写入 Web Audio 时间轴（每小节最多 10 个振荡器，
并始终预排 2 个未来小节）。提交改动时只动目标小节及其后的未来排程，
目标首拍距当前至少 100ms（或约 1 秒后的下下小节），所以被取消的节点都还没鸣响。

## 浏览器要求

需要支持 Web Audio API 的现代浏览器（Chrome / Edge / Firefox / Safari 近期版本）。
声音在点击「开始」后由用户手势解锁 `AudioContext`。
