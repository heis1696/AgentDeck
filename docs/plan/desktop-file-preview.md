# 桌面级全类型文件预览与编译运行系统方案

> 分支：`feat/desktop-file-preview`（基于 `origin/main` v0.43.0 `75c5ab3` 独立开发）
> 视觉基准：`docs/preview/desktop-file-preview-v1.html`

## 1. 目标与能力矩阵

将 v0.42.0 的「只读代码 + 4 种位图 + 独立 HTTP 窗口」升级为完整桌面软件级全类型文件预览体验，默认统一落位在**右侧分屏（`SideDock`）**，放宽拖拽宽度上限（最高约窗口宽度的 72%），并支持**一键全屏展开**、**一键弹出独立窗口**、**系统默认应用打开**与**在文件管理器中定位**。

| 类别 | 支持格式 | 默认呈现 | 双模 / 桌面交互能力 |
|---|---|---|---|
| **网页 / 静态 HTML** | `.html` `.htm` | 实时渲染网页（隔离沙箱 iframe） | 预览 / 源码切换、刷新、桌面/平板/手机视口切换、实时 JS 控制台报错条、弹出独立网页窗、外部浏览器打开、相对路径 CSS/JS/图片与 ES Module 完整支持 |
| **前端工程编译运行** | 任意含 `package.json` 的 Vite / Next / Nuxt / Astro / CRA / Webpack 等项目 | 显式确认启动 Dev Server 后实时内嵌预览 | 自动探测项目脚本、用户显式确认启动（绝不静默执行）、实时日志面板、stdout 自动嗅探 `http://localhost:xxxx`、重启/停止/弹出独立窗、应用退出自动清理进程树 |
| **单文件组件沙箱** | 独立 `.jsx` / `.tsx` 文件、聊天中 `html` / `svg` / `jsx` / `tsx` / `markdown` / `csv` / `json` 代码块 | 沙箱编译运行 / 渲染预览 | 渲染层懒加载 `sucrase` 离线转译 TS/JSX + 内置离线 React 18 UMD 运行时（零外网依赖）、ErrorBoundary + 控制台捕获、支持 Tailwind/基础主题样式 |
| **富文档 · Markdown** | `.md` `.markdown` `.mdx` | 阅读模式 | 阅读 / 源码双切、GFM 表格 / Callout / 代码高亮、本地相对路径图片走本地预览服务直出、自动提取标题大纲（TOC）跳转 |
| **富文档 · PDF** | `.pdf` | Chromium 原生 PDF 阅读器 | 经本地 HTTP 服务流式直出（不走 base64 IPC，最高支持 50 MiB），原生支持缩放、分页、目录、搜索、打印 |
| **结构化数据 · 表格** | `.csv` `.tsv` | 交互表格视图 | 表格 / 源码双切、RFC 4180 解析、固定表头、列排序、全文筛选、行号计数、单击复制单元格、大表分页 |
| **结构化数据 · JSON** | `.json` `.jsonl` | 可折叠结构树 | 结构树 / 源码双切、一键全部展开/折叠、键值过滤搜索、节点路径与值复制、JSONL 按行记录展示 |
| **Office 文档** | `.docx` `.xlsx` | 应用内只读渲染 | 渲染层懒加载 `mammoth/mammoth.browser`（经严格 DOM 白名单清洗防 XSS）与 `read-excel-file/browser`（多工作表切换 + 筛选排序表格）；`.pptx` / `.xls` / `.doc` 走桌面文件信息卡 + 系统默认应用打开 |
| **多媒体 · 图片** | `.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg` `.bmp` `.ico` `.avif` | 桌面级看图画布 | 滚轮缩放、拖拽平移、90° 左右旋转、透明棋盘格 / 浅底 / 深底切换、适应/100%原图、同目录上一张/下一张切换；`.svg` 安全 `<img>` 渲染（禁脚本）+ 源码双切 |
| **多媒体 · 音视频** | `.mp4` `.webm` `.mov` `.ogv` `.mkv` / `.mp3` `.wav` `.ogg` `.flac` `.m4a` `.aac` | Chromium 原生播放器 | 主进程本地静态服务支持 `HTTP Range (206 Partial Content)` 字节流分片，自由拖动进度条、倍速、音量、画中画，零内存拷贝 |
| **代码与通用文件** | 全编程语言 / 配置文件 / 日志 / 未知二进制 | Shiki 语法高亮 / 桌面信息卡 | 保留查找、跳行、换行、复制；未知二进制展示类型徽章、大小、修改时间、路径 + 「系统默认应用打开」+「在文件夹中定位」；支持文件改动提示刷新 |

## 2. 架构与安全设计

### 2.1 主进程（严格零运行时 npm 依赖，纯 `node:*` + `electron`）

1. **`src/main/preview-server.ts`（`PreviewStaticServer`）**
   - 懒启动监听 `127.0.0.1:0`（仅回环、随机临时端口），`before-quit` 自动 `dispose()`。
   - **工作区文件路由** `GET /w/<token>/<relPath>`：
     - 每个 `workdir` 绑定 128-bit 随机不可预测 token；
     - 严格拒绝 NUL、`..`、绝对路径、反斜杠，经 `fs.realpathSync` 双重 containment 校验防符号链接逃逸；
     - 完整 MIME 表 + `Accept-Ranges: bytes` + `206 Partial Content` 分片流式读取（支持大视频/音频/PDF）；
     - 仅当 `.html/.htm` 且携带 `?__ad_bridge=1&ch=<nonce>` 时，在 `<head>` 内注入轻量错误/console 转发脚本，通过 `postMessage` 上报运行期报错给预览工具栏。
   - **单文件沙箱路由** `GET /s/<sandboxId>` & `GET /v/<vendorToken>/<file>`：
     - 内存 LRU（上限 32 项，单条 2 MiB）托管独立 HTML/JSX 沙箱文档；
     - 独立回环源 `http://127.0.0.1:<port>` 与主渲染器（`file://` 或 `localhost:5173`）**天然跨源**，沙箱 `<iframe>` 彻底无法访问 `window.parent` 或 `window.agentdeck` IPC 桥；
     - `/v/<vendorToken>/react.js` 与 `react-dom.js` 缓存离线 React 18 UMD 运行时，供 JSX/TSX 沙箱 100% 离线执行。

2. **`src/main/dev-server-manager.ts`（`DevServerManager`）**
   - `detect(workdir)`：只读解析 `package.json`（及锁文件推断 `pnpm`/`yarn`/`npm`），识别 `dev`/`start`/`preview` 脚本与框架标签（Vite / Next.js / Nuxt / Astro / Electron-Vite / Webpack / CRA 等）。
   - `start(workdir, scriptName)`：**仅接受用户显式点击发起的 IPC 调用**，按 `workdir` 复用/互斥管理受管子进程（`spawn`），环形缓冲保存最近 200 行输出（去除 ANSI 控制符），正则提取 `http://localhost:<port>` / `http://127.0.0.1:<port>` 实测地址并推送状态事件 `workspace:dev-server-updated`。
   - `stop(workdir)` / `dispose()`：Windows 下用 `taskkill /T /F /PID`、POSIX 下用进程组 SIGTERM/SIGKILL 完整回收整个进程树，杜绝孤儿 dev server。

3. **`src/main/workspace-listing.ts` 与 `src/main/ipc/workspace.ts`**
   - 保留现有 `readWorkspaceFile` 签名与全部向后兼容契约（确保既有 `smoke-workspace-preview.mjs` 100% 通过）。
   - 新增 `statWorkspaceFile(baseDir, relative)`（返回 `{ ok, path, name, ext, size, mtimeMs, category, mime, isBinary, siblingImages? }`）与 `revealWorkspaceFile` / `openWorkspaceFileExternal`（经 `realpath` 锁定在 `workdir` 内，对可执行脚本扩展名做安全拦截后才调 `shell.openPath` / `shell.showItemInFolder`）。
   - 新增 IPC：
     - `workspace:previewMeta(dir, file)` → 文件元数据 + 预览分类 + 本地预览 HTTP URL（`url`）+ 同目录图片列表（供看图器上下张切换）
     - `workspace:previewWatch(dir, file)` / `workspace:previewUnwatch(watchId)` → 轻量 `fs.watch` 监听正在预览的文件变更（防抖 250ms 广播 `workspace:file-changed`）
     - `workspace:registerSandbox(input)` → 注册单文件沙箱 HTML（及按需缓存 React 运行时）返回隔离 `http://127.0.0.1:<port>/s/<id>`
     - `workspace:revealFile(dir, file)` / `workspace:openExternalFile(dir, file)`
     - `workspace:devServerDetect(dir)` / `workspace:devServerStart(dir, script)` / `workspace:devServerStop(dir)` / `workspace:devServerStatus(dir)`

### 2.2 渲染层（模块拆分 + 懒加载 + 100% 设计令牌）

- `src/shared/preview.ts`：共享预览分类器、文件类型元信息、Dev Server 状态与 IPC 契约类型。
- `src/renderer/src/ui/preview/`：
  - `PreviewHeader.tsx`：统一桌面工具条（文件类型徽章、路径面包屑、模式分段切换器、刷新、外部打开/定位、全屏展开、弹出独立窗、Dev Server 入口）。
  - `WebPreviewPane.tsx`：HTML/网页/沙箱/Dev Server 渲染面板（视口切换：自适应/桌面/平板/手机、地址栏、重新加载、实时运行报错控制台抽屉、Dev Server 启停与日志抽屉）。
  - `ImageLightbox.tsx`：桌面级看图器（PNG/JPG/GIF/WebP/SVG/BMP/ICO/AVIF，滚轮缩放、鼠标拖拽平移、90° 旋转、棋盘格/浅/深底色切换、同目录上一张/下一张、SVG 源码切换）。
  - `MarkdownPreviewPane.tsx`：Markdown 阅读器（相对图片自动重写至预览服务 URL、自动生成可折叠目录 TOC、阅读/源码切换）。
  - `MediaPreviewPane.tsx`：音视频流式播放器（`<video>` / `<audio>` 原生控件 + 倍速切换 + 元信息状态栏）与 PDF 嵌入式阅读器（`<iframe src="...#toolbar=1">`）。
  - `DataPreviewPane.tsx`：CSV/TSV 交互表格（RFC 4180 纯 TS 解析、列排序、搜索、分页、单元格复制）与 JSON/JSONL 交互树（折叠/展开、路径复制、筛选）。
  - `OfficePreviewPane.tsx`：懒加载 `mammoth/mammoth.browser`（Word `.docx`，经严格 DOM 白名单清洗）与 `read-excel-file/browser`（Excel `.xlsx` 多工作表切换 + 表格搜索排序）。
  - `BinaryInfoPane.tsx`：未知二进制 / `.pptx` 桌面级文件信息卡（图标、格式、大小、更新时间、快捷操作）。
  - `sandboxCompiler.ts`：懒加载 `sucrase` + 离线 React 18 UMD 运行时，将独立 HTML / SVG / JSX / TSX 源码编译成完整自包含沙箱页并注册到主进程 `PreviewStaticServer`。
- `src/renderer/src/ui/WorkspacePreview.tsx`：作为统一调度壳，依据 `previewMeta` 调度对应渲染器，并向后兼容旧 `workspaceReadFile` 测试夹具（当 preload 无新接口时优雅回退到既有 `workspaceReadFile` 模式）。
- `src/renderer/src/ui/SideDock.tsx`：
  - 放宽拖拽上限至 `Math.max(720, Math.floor(window.innerWidth * 0.72))`；
  - 支持 `kind: 'web'`（聊天点开 HTTP(S) URL 也支持默认进右侧分屏，同时保留一键弹出独立网页窗！）与 `kind: 'snippet'`（代码块支持渲染预览 + 源码切换！）；
  - 增加全屏展开（覆盖层）模式切换（`Escape` 退出）。
- `src/renderer/src/utils/chatResource.ts` & `ChatResources.tsx`：
  - 扩展 `sourceFile` 正则覆盖 `.pdf` `.docx` `.xlsx` `.pptx` `.tsv` `.bmp` `.ico` `.avif` `.mp4` `.webm` `.mov` `.mkv` `.ogv` `.mp3` `.wav` `.ogg` `.flac` `.m4a` `.aac` `.htm` `.html` `.svg` 等全部桌面常见文件类型；
  - 聊天点击 HTTP(S) URL 默认在右侧分屏内嵌预览（`Ctrl/⌘` 点击走系统浏览器，分屏工具栏可一键「弹出独立网页窗」）；
  - `SplitCode` 对 `html` / `svg` / `jsx` / `tsx` / `markdown` / `csv` / `json` 代码块支持直接打开交互预览（默认预览，可切源码）！

## 3. 验证策略

- 保留并回归既有冒烟：`smoke:workspace-preview`、`smoke:workspace-preview-ui`、`smoke:web-preview`、`smoke:chat-studio`。
- 新增专项冒烟：
  - `scripts/smoke-preview-server.mjs`：验证 `PreviewStaticServer`（MIME、realpath 防逃逸、token 隔离、HTTP `Range 206` 分片流式读取、HTML bridge 注入、Sandbox LRU 托管）与 `DevServerManager`（package.json 脚本探测、真实子进程启动、stdout URL 嗅探、日志缓冲、进程树彻底清理）。
  - `scripts/smoke-desktop-preview-ui.mjs`：真实 Electron 渲染测试，覆盖 HTML 渲染+源码切换、JSX/TSX 离线沙箱编译运行、Markdown 本地图片+TOC、CSV 表格排序筛选、JSON 树、SVG/图片缩放旋转、音频/视频、PDF、Office（真实最小 `.docx`/`.xlsx` zip 构造验证！）、未知二进制信息卡、右侧分屏全屏展开与弹窗切换。
- 全量门禁：`npm run typecheck`、`npm run build`、`npm run check:architecture`、`npm run check:design -- --check-baseline`、`npm run smoke:stage6`、`npm run smoke:ui`。
