# 开屏动画升级方案 · 极光指挥甲板（Aurora Command Deck）

> 目标：将现有「裸 `<video>` + 静态文字 + 200ms 闪电掐断」的基础防白屏层，升级为**电影级视频基底 + 前端 60fps 矢量排印/光效/无缝揭幕转场**的双层合成开屏体验，与 AgentDeck `tokens.css` 的「Obsidian Studio 极光夜舱」设计体系高度统一。
>
> 关联互动预览原型：[`docs/preview/splash-aurora-deck-v1.html`](../preview/splash-aurora-deck-v1.html)（可直接拖入你新生成的 `.mp4` / `.webm` 视频实时预览合成效果与高潮卡点）。

---

## 一、现状诊断与工程约束

| 维度 | 现状（`index.html` / `splash.ts` / `App.tsx`） | 痛点 | 升级目标 |
|---|---|---|---|
| 播放时长 | `useTasks` `ready` 一到即 `dismissSplash()`（本地 ~150–400ms） | 5.17s 视频刚出首帧就被掐断，完全看不到高潮 | **状态机门控**：最短展示保护（`minDurationMs ≈ 2400ms` 覆盖核心高潮），数据慢加载则在高潮余韵期优雅等待；**随时点击 / `Esc` / `Space` 0ms 跳过** |
| 视觉表现 | 裸视频 + 两行静止 `<span>`（副标题仍为旧定位「本地任务看板」） | 视频与界面两张皮，无品牌徽标、无光效编排、无退场转场 | **双层合成**：视频层只管极致光影物理；前端 SVG/CSS 层负责无损矢量徽标激光描边、字距光学展露、真实冷启动遥测行、径向冲击波 + 镜头推进无缝揭幕 |
| 频次体验 | 每次启动无差别播放 | 高频重启/调试场景容易视觉疲劳 | `AppSettings.splashMode`：`'full'`（每次完整）/ `'daily'`（每日首次完整，当日后续极速 0.7s）/ `'off'`（仅极简静态过渡）；设置页附 **「预览开屏动画」** 按钮 |
| 分发与性能 | `src/renderer/public/splash.mp4`（1.65MB）随 `out/renderer/` 热更分发；`perf-runtime.mjs` 校验节点与解码器彻底销毁 | 视频过大拖慢热更 zip；动画结束后若残留 RAF/视频解码器会触发性能回归 | 成品视频 FFmpeg 压制控在 **2.0–3.5MB**（无音轨、faststart）；揭幕后立即停止 RAF、`video.pause()` + 清 `src` + `load()` + `remove()`；`?window=quota-widget` 悬浮小窗零加载 |

---

## 二、双层合成时序设计（Beat Map · 总长约 3.2s–4.5s）

```text
t = 0.00s        0.65s              1.65s            2.35s (Climax)     2.85s+
  |── 静谧觉醒 ────┼── 极光聚能 ───────┼── 核心蓄力 ─────┼── 脉冲点燃 ───────┼── 余韵稳态 / 揭幕退场 ──▶
  #070709 深空     矢量徽标激光描边    标题字距收敛      冲击波环扩散       若数据就绪：径向光幕
  微尘浮现         6 道极光丝向中心    光学扫光掠过      钴靛→青绿电弧闪耀   + scale(1.06) 推镜揭幕
                   黑曜石棱镜汇聚      遥测状态推进      棱镜核心点亮       若数据未就绪：平滑微呼吸
```

**关键协同原则：**
1. **视频里严禁任何文字、Logo、边框或 UI**：AI 视频生成文字极易变形且无法适配不同窗口纵横比；品牌徽标与排印全部由前端 SVG/CSS 60fps 矢量渲染，任意 DPI（100%/150%/200%）下永远锐利如刀。
2. **首帧必须落回 `#070709`（纯黑偏微冷曜石）**：与 Electron `BrowserWindow.backgroundColor` 及 `#splash` 背景完全同色，确保从窗口出现到视频首帧解码的 0–120ms 之间**零闪烁、零跳变**。
3. **尾段留白可平滑延展**：高潮（约 `2.3s–2.6s`）爆发后，`3.0s–4.5s` 保持克制平缓的极光微光晕，前端可在 `t >= minDurationMs && dataReady` 时精准触发揭幕转场。

---

## 三、多模型视频 Prompt 实战包（可直接复制使用）

> **通用生成规格建议**：画幅 `16:9`（1280×720 或 1920×1080）、时长 `4s–5s`、帧率 `24fps` 或 `30fps`、不生成音效（静音视频可显著减小热更包体）。

### 方案 A（强烈推荐 · 质感天花板）：两步法「先出首帧/高潮关键帧 → 图生视频 I2V」

相比直接文生视频，**先用生图模型定死色调与构图，再用视频模型（Seedance / 可灵 Kling / 海螺 MiniMax / Veo / Wan FLF2V）驱动运镜与能量爆发**，画面高级感与色彩契合度提升一个量级。

#### A1. 首帧静帧图 Prompt（起始态 · 极暗聚能前夕）

**English（推荐用于 Flux / Midjourney / Nano Banana / Veo / Seedance）：**
```text
Ultra-minimalist luxury tech title frame, obsidian dark void background (#070709), centered floating precision-cut matte black obsidian geometric prism crystal suspended in deep space, razor-sharp hairline metallic bevels catching faint cold cobalt-indigo (#748ffc) and subtle arc-teal (#2dd4bf) rim reflections, six ultra-fine luminous energy filaments emerging gently from the outer dark edges drifting toward the dark prism core, volumetric atmospheric depth, microscopic floating light dust, cinema-grade anamorphic optics, Apple keynote and Linear aesthetic, extreme restraint, vast negative space around center, 8k octane render, photorealistic dark glass and brushed titanium, no text, no letters, no logo, no watermark, no UI, no border --ar 16:9
```

**中文（推荐用于即梦 / 可灵画图 / 通义万相）：**
```text
极简旗舰级科技感片头画面，深邃纯黑曜石虚空背景（#070709），画面正中央悬浮一枚精密激光切割的哑光黑曜石几何棱镜核心，棱镜锋利的拉丝钛金属倒角折射出克制的钴靛蓝（#748ffc）与青绿电弧（#2dd4bf）冷光边缘；六道极细的极光能量光丝从画面暗色边缘柔和延伸并向中心棱镜缓慢汇聚，深邃体积光雾与微观星尘颗粒，电影级变形宽银幕镜头质感，克制高级、四周留白充足，8K 写实渲染，无任何文字、无字母、无Logo、无水印、无边框，16:9 宽屏
```

#### A2. 高潮关键帧图 Prompt（可选 · 仅用于支持「首尾帧」的视频模型，如可灵 / Seedance / 海螺 / Wan FLF2V）

**English：**
```text
Same centered matte black obsidian geometric prism floating in dark void (#070709), now ignited from within with a crisp, restrained luminous core transitioning from cobalt-indigo (#748ffc) to radiant arc-teal (#2dd4bf), a razor-thin circular shockwave aurora ring expanding cleanly outward into the dark void, soft translucent volumetric aurora veil glowing subtly behind the prism, crisp specular reflections on dark glass facets, cinematic shallow depth of field, high-contrast obsidian luxury tech aesthetic, vast dark edges fading smoothly to #070709, no text, no letters, no logo, no watermark, no clutter --ar 16:9
```

#### A3. 图生视频运镜 Prompt（I2V · 喂给你的视频模型）

**English（Veo / Seedance / Kling / Runway / Hailuo / Wan 通用）：**
```text
Cinematic slow camera push-in toward the floating obsidian geometric prism in pure dark void (#070709). From 0s to 2s, six silky cobalt-indigo (#748ffc) and arc-teal (#2dd4bf) aurora plasma filaments accelerate smoothly along graceful curved orbital arcs from the outer darkness and spiral inward into the prism facets. At the climax around 2.4s, the converging energy ignites the core with a sharp, controlled cobalt-to-teal arc flash, unleashing a sleek translucent circular shockwave ripple and soft volumetric aurora light rays expanding cleanly outward while dark crystal facets shimmer with crisp rim light. In the final second, the pulse settles into a calm, breathing dark-aurora halo floating in obsidian darkness. Smooth 24fps luxury motion design, crisp focus, high contrast, zero flicker, no text, no letters, no logo, no distortion.
```

**中文（可灵 / 即梦 Seedance / 海螺 MiniMax / Vidu 通用）：**
```text
电影级平滑缓慢推镜，镜头聚焦于深黑曜石虚空（#070709）中央悬浮的哑光黑曜石几何棱镜。前2秒，六道丝滑的钴靛蓝与青绿电弧极光能量丝从暗色边缘沿优雅引力弧线加速盘旋汇聚，注入棱镜切面；约2.4秒高潮瞬间，核心能量坍缩并爆发一道克制而锋利的钴靛至青绿电弧脉冲，一圈纤薄通透的环形极光冲击波向外优雅扩散，体积光束微微照亮暗黑玻璃切面；最后1秒光波渐隐，中心定格为沉静柔和的极光微呼吸晕影。顶级苹果发布会与旗舰开发工具片头质感，运镜丝滑稳定，画面干净无闪烁，绝对不要出现任何文字、字母、Logo或杂乱霓虹线条。
```

---

### 方案 B（一步法）：直接文生视频 T2V 精调 Prompt

如果你打算直接走文生视频，可直接复制以下版本（已强化起帧黑屏过渡与防杂乱约束）：

**English（T2V）：**
```text
Abstract luxury technology intro animation in an obsidian black void (#070709), 16:9 widescreen. Opening from near-total pitch darkness, delicate atmospheric mist reveals a sleek, dark translucent obsidian glass prism suspended in the center. Six slender beams of cobalt-indigo (#748ffc) and luminous arc-teal (#2dd4bf) aurora energy emerge from the dark periphery, curving gracefully along orbital trajectories to converge into the crystal core. Halfway through, the energy reaches critical resonance and erupts into a clean, razor-sharp radial aurora shockwave and refined volumetric light flare, illuminating subtle precision geometric ridges before gently subsiding into a calm, glowing dark-teal ambient halo. Minimalist, high-contrast Obsidian Studio aesthetic, cinema anamorphic lens, smooth slow-motion camera dolly-in, photorealistic dark glass physics, 4k, strictly no text, no typography, no logo, no watermark, no UI elements, no cluttered neon grids.
```

**中文（T2V）：**
```text
抽象极简旗舰级科技开场动画，16:9 宽屏，深邃纯黑曜石虚空（#070709）开场。镜头极缓慢向前推进，幽暗深空中浮现一枚暗黑磨砂玻璃与黑钛金属构成的几何棱镜核心。六道纤细丝滑的钴靛蓝（#748ffc）与青绿电弧（#2dd4bf）极光流丝从四周暗处沿优雅轨道曲线加速汇聚，注入棱镜中心；画面中段（约2.4秒）能量达到共振高潮，爆发出一圈锋利克制的青蓝环形冲击波与柔和体积光晕，勾勒出精密的几何折射冷光，随后余波优雅散逸，回归沉静深邃的暗夜极光微呼吸晕影。高端硬件与旗舰IDE片头美学，画面极致干净、层次深邃、高对比度，严禁出现任何文字、字母、数字、Logo、水印或杂乱赛博网格。
```

**通用 Negative Prompt（若模型支持负向词栏）：**
```text
text, typography, letters, words, numbers, logo, watermark, signature, border, frame, human, face, cluttered neon lines, cheesy cyberpunk, rainbow colors, bright white background, low contrast, muddy fog, flickering, compression artifacts, blurry, jittery camera
```

---

### 模型微调速查表

| 模型类别 | 推荐参数与技巧 |
|---|---|
| **可灵（Kling 1.6 / 2.x）** | 强烈推荐 **首尾帧模式（A1 + A2 + A3）**，时长 5s，运动幅度 `0.55–0.65`（偏稳防崩形），高品质模式 |
| **即梦 / Seedance** | 推荐 I2V（A1 + A3）或 T2V 英文版，时长 4s–5s，明确强调“慢推镜、高潮在 2.4 秒、纯黑底色” |
| **Veo 2 / 3** | 直接用英文 T2V 或 A1 + A3 效果极佳；关闭自动配音（或后续 FFmpeg `-an` 去音轨） |
| **海螺（MiniMax Hailuo）** | 推荐 I2V（A1 + A3），开运镜控制 `[Push in]`，色调保真度非常稳 |
| **本地 ComfyUI（Wan 2.1 / 2.2 / LTX）** | 推荐 `1280×720`、`24fps`、81–101 帧（约 3.4–4.2s）；若用 Wan FLF2V 首尾帧，A1 做首帧、A2 做尾帧控场最稳 |

---

## 四、视频成品交付与 FFmpeg 压制标准

当你生成满意的原始视频（例如 `raw-splash.mp4`）后，直接发给我（或放进仓库目录告诉我路径）。接入前会用下面这条标准命令压制为热更友好的成品：

```powershell
# 16:9 1280x720 30fps/24fps · 剥离无用音轨 · faststart 首帧秒播 · 控制在 ~2.0–3.5MB
ffmpeg -i raw-splash.mp4 -an -vf "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720" `
  -c:v libx264 -profile:v high -level 4.1 -pix_fmt yuv420p -crf 22 -preset slow `
  -movflags +faststart src/renderer/public/splash.mp4
```

*(如你后续希望保留或加入极轻的 50KB 科技启动音效，也可单独控制静音开关，默认静音以避免办公场景突兀出声。)*

---

## 五、Electron 落地接入契约（视频定稿后执行）

1. **静态首屏壳层（`src/renderer/index.html`）**：
   - `#splash` 保持零 JS bundle 依赖自包含，首帧零白屏；
   - 内嵌定制 SVG 品牌徽标、标题（`AgentDeck`）与升级后的副标题（`多智能体协同指挥台`）、实时启动遥测槽位与跳出提示；
   - 保留 `?window=quota-widget` 同步摘除逻辑，悬浮配额小窗永不触发开屏。
2. **时序控制与零泄漏释放（`src/renderer/src/splash.ts`）**：
   - 引入 `markSplashStage(stage)`（真实汇报：`引擎挂载` → `目录装载` → `甲板就绪`）与 `dismissSplash(opts?)`；
   - 核心保护：默认 `minDurationMs = 2400`（`daily` 模式当日非首次降至 `700ms`，`off` 模式 `0ms`）；支持用户点击/按任意键（`Esc` / `Space` / `Enter`）**瞬时打断并退场**；
   - 读取 `localStorage` 镜像的 `agentdeck:splash-mode`（与 `AppSettings.splashMode` 同步），确保 React 挂载前 `index.html` 解析期即可按用户偏好决策是否极速/关闭；
   - 退场完成后严格执行 `cancelAnimationFrame` + `video.pause()` + `removeAttribute('src')` + `video.load()` + `el.remove()`，保证 [`scripts/perf-runtime.mjs`](../../scripts/perf-runtime.mjs) 的 `splashRemoved` 探针 100% 通过。
3. **设置页联动（`src/shared/types.ts` + `src/renderer/src/components/SettingsView.tsx`）**：
   - 在「常规」设置中新增 **开屏动画策略**（完整 / 每日首次完整 / 关闭）与 **「预览开屏」** 按钮（在窗口内热重播一次完整开屏，方便用户随时鉴赏与检验新视频）。
