# 无痕浏览器模块：开源选型与集成方案

状态：**外部窗口版与内嵌侧栏均已实现并完成安全审查，未提交、未发版**。用户决定见 §6。星数与版本取自 GitHub API，取数时各仓库最近推送为 2026-12-31。

## 1. 结论

1. **不自研内核，自研外壳。** AgentDeck 负责会话创建、启动参数、代理、销毁和残留核验；网页由独立进程里的新版 Chromium 渲染。
2. **不用内置 Electron 当无痕浏览器。** 它是 Chromium 130，主线已到 159，拿来开任意网站有已公开漏洞的风险，还会自报 `Electron/33.4.11`。
3. **推荐内核是 ungoogled-chromium**（28.6k 星，BSD-3，159 版已有 Windows 包），按需下载并锁定哈希；本机的 Edge / Chrome / Brave 作为免下载备选。
4. **“绝对无痕”做不到，任何浏览器都做不到。** 能承诺并用测试证明的是：关闭后，本模块的会话目录里不留浏览数据。边界见 §4。

## 2. 开源项目盘点

### 2.1 隐私 / 无痕浏览器

| 项目 | 星数 | 许可 | 特点 | 对我们的用处 |
|---|---:|---|---|---|
| zen-browser/desktop | 46.7k | MPL-2.0 | Firefox 系，重在界面体验 | 参考交互，不作内核 |
| **ungoogled-software/ungoogled-chromium** | 28.6k | BSD-3 | 去掉 Google 服务集成 | **首选内核** |
| brave/brave-browser | 24.7k | MPL-2.0 | 自带拦截与指纹随机化 | 本机已装时可选用 |
| imputnet/helium | 24.5k | GPL-3.0 | 轻量隐私 Chromium | 备选，GPL 不适合捆绑 |
| arkenfox/user.js | 13.1k | MIT | Firefox 加固配置 | 参考加固清单 |
| uazo/cromite | 8.7k | GPL-3.0 | Bromite 的后继，带拦截 | 参考补丁思路 |
| mullvad/mullvad-browser | 2.8k | API 未标明 | 与 Tor 项目合作，所有用户指纹尽量一致 | 匿名性要求最高时外部调用 |

### 2.2 指纹浏览器

| 项目 | 星数 | 许可 | 需要注意 |
|---|---:|---|---|
| CloakHQ/CloakBrowser | 36.5k | 外壳 MIT，**二进制专有** | 每次启动要许可证密钥，免费版需邮箱且限 1 个并发会话。**不符合“自己可控”，排除** |
| daijro/camoucat | 15.4k | MPL-2.0 | Firefox 系，引擎层改指纹，源码完整；主要面向自动化 |
| donutbrowser/donutbrowser | 5.2k | AGPL-3.0 | 多配置管理器，指纹由 Wayfern 的引擎提供；AGPL 不能直接并入代码 |
| **adryfish/fingerprint-chromium** | 3.4k | BSD-3 | 基于 ungoogled-chromium，用 `--fingerprint=种子` 控制。**源码晚一版公开**：158 只有二进制，有源码的最新版是 150 |
| Virtual-Browser/VirtualBrowser | 3.4k | BSD-3 | 中文多配置管理器，可参考界面 |
| botswin/BotBrowser | 2.7k | 仓库 MIT，**核心不公开** | 排除 |

### 2.3 检测工具（用来验收）

- fingerprintjs/fingerprintjs（29.1k，MIT）：看同一台机器的两次会话是否得到同一个标识。
- abrahamjuliot/creepjs（2.6k，MIT）：查指纹伪装是否自相矛盾。
- jason5ng32/MyIP（12.7k，AGPL-3.0）：查 IP、DNS、WebRTC 泄露，只访问、不并入代码。

browser-use、obscura、patchright、undetected-chromedriver 等也很高星，但它们是自动化或爬虫框架，不是给人用的无痕浏览器，未列入候选。

## 3. 本机实测

方法：打开写入标记串的本地页面（Cookie、localStorage、缓存；Electron 另含 IndexedDB 与 CacheStorage），再全量扫描配置目录里的标记。前几行 Edge 用例为无头模式，有窗口模式的结果单列。

| 场景 | 结果 |
|---|---|
| Electron 内存会话 | 磁盘 0 处命中；但关窗后 Cookie 仍在内存，调用 `clearStorageData()` 后归零 |
| Electron 持久会话（对照组） | 4 处命中，说明扫描方法有效 |
| Edge 159，临时目录，普通模式 | 5 处命中：缓存、历史、localStorage、会话文件 ×2 |
| Edge 159，临时目录 + `--inprivate` | 0 处命中；目录仍有 281 个普通文件，退出后一次删净 |
| WebRTC，Electron 默认 | **泄露全部内网 IP**；设 `disable_non_proxied_udp` 后为空 |
| 有窗口模式，Edge 与 ungoogled-chromium 159 | 运行中和退出后均 0 处命中，目录删净，网页拿不到内网 IP |
| 强杀宿主进程 | 浏览器随之退出，目录留到下次启动清扫；不随宿主退出的浏览器，清扫会跳过，关闭后才删 |
| WebRTC，Edge `--webrtc-ip-handling-policy=disable_non_proxied_udp` | 候选地址为空，有效 |
| 指定代理（两种内核） | 网址解析没有走本地 DNS；本机地址默认绕过代理，加 `--proxy-bypass-list=<-loopback>` 后不再绕过 |
| Edge 无痕窗口的账号请求 | 默认会用 Windows 的微软账号请求资料；加 `--disable-features=msImplicitSignin` 后消失，`--allow-browser-signin=false` 无效 |
| WebRTC，Edge `--force-webrtc-ip-handling-policy=...` | **无效**，仍产生候选；网上常见写法，不要用 |

顺带发现：现有网页预览 `src/main/web-preview.ts` 原本没有设置 WebRTC 策略，被预览的网页能读到内网 IP；已修复，并在 `scripts/smoke-web-preview.mjs` 加了断言。

## 4. 能保证什么

| 痕迹 | 能否处理 | 做法 |
|---|---|---|
| 历史、Cookie、缓存、站点存储 | 能，可测试 | 无痕模式 + 一次性目录 + 退出删除 + 残留扫描 |
| AgentDeck 自身日志 | 能，可测试 | 不记录网址、标题、代理密码 |
| WebRTC 泄露内网 IP | 能，可测试 | 启动参数，见 §3 |
| 浏览器厂商回传 | 取决于内核 | ungoogled-chromium 实测空闲 20 秒无外连；Edge 会连接微软，并把访问的网址送 SmartScreen 检查；Chrome / Brave 未测 |
| 程序崩溃后的残留 | 基本能 | 下次启动时清扫；期间磁盘上可能有临时文件 |
| 用户主动下载的文件 | 不自动删 | 关闭时提示 |
| 浏览器指纹 | 只能减弱 | 见 §5.3 |
| 公网 IP | 本模块不能 | 需要用户自己的代理；网站和代理商仍能看到各自那一段 |
| 系统 DNS 缓存、Prefetch、页面文件、SSD 已删数据 | 不能保证 | 需要系统级措施，如全盘加密或一次性虚拟机 |
| 登录账号后的行为 | 不能 | 网站凭账号就能识别 |

界面文案统一写“关闭后清除本次浏览数据”，不写“绝对无痕”。

## 5. 集成设计

### 5.1 流程

选择内核和代理 → 创建一次性目录 → 启动独立进程 → 用户浏览 → 进程全部退出 → 删除目录 → 核验并显示结果。

### 5.2 模块划分

| 文件 | 职责 |
|---|---|
| `src/shared/private-browser.ts` | 类型、状态与 IPC 契约 |
| `src/main/private-browser/service.ts` | 组合内核与会话管理，对 IPC 提供快照和动作 |
| `src/main/private-browser/engines.ts`、`local-engines.ts`、`managed-engine.ts` | 发现本机内核；下载、校验、安装托管内核 |
| `src/main/private-browser/launch.ts`、`input.ts`、`policies.ts` | 启动参数（纯函数）；入参校验；启动前检查冲突的系统策略 |
| `src/main/private-browser/sessions.ts` | 会话生命周期、退出收尾、遗留清扫 |
| `src/main/private-browser/cleanup.ts` | 残留进程核对与安全删除 |
| `src/main/ipc/private-browser.ts`、`src/main/index/private-browser.ts` | IPC；创建服务并启动清扫 |
| `src/renderer/src/components/PrivateBrowserView.tsx` | 页面 |

全部使用 Node 内置能力，不增加运行时 npm 依赖，也不触及 `bootstrap.ts` 等壳内文件，可走热更。

### 5.3 安全约束

- **人工浏览时不开调试端口。** 调试端口能让本机其他程序读取整个会话。
- **不关闭 Chromium 沙箱和站点隔离**，禁止传入 `--no-sandbox`、`--disable-web-security`；不提供任意启动参数输入框。
- 只删除自己创建的目录：路径必须在专用根目录下且带会话标记，不跟随目录联接。清扫前核对命令行里的会话标记，查不到结果就不删。
- 系统策略会覆盖数据目录、无痕模式或代理设置时，拒绝启动。启动后还要确认浏览器确实在用会话目录（存在 `lockfile`），否则关闭并报失败。
- 代理失败时不回退直连。Chromium 的 `--proxy-server` 不支持内嵌账号密码，首版只支持免认证代理或本机代理端口。
- 托管内核不会自动更新，界面显示版本，更新仍走锁定哈希。
- **指纹默认“少暴露”，不默认“随机伪装”。** 随机组合容易自相矛盾，反而更显眼。首版不提供伪装。
- 定位是隐私保护，不做验证码绕过、批量注册和反风控。

### 5.4 验证与维护

- 测试：`npm run smoke:private-browser`（已接入 `smoke:all:serial`），含真实 Edge 有窗口用例。
- 目录：`%LOCALAPPDATA%\AgentDeck-PrivateBrowser\<实例标识>\` 下的 `sessions` 和 `engines`。实例标识由 userData 路径得出，开发版和正式版各用一份。
- **升级托管内核**：改 `managed-engine.ts` 的版本、标签、大小和 SHA-256（GitHub 发布页提供哈希，下载后需自行复算），随 AgentDeck 发版。Chromium 安全更新频繁，应定期跟进。
- 未做：版本落后提醒、arm64 与 Chrome / Brave 真机验证、macOS / Linux 支持。
- 已知残余风险：能以同一用户身份运行的恶意程序可以替换内核文件或会话目录，本模块不防御；磁盘读写卡死时会一直显示“正在清除”。

## 6. 用户决定

1. 只给人用，不开调试端口，不提供 agent 调用。
2. 本机浏览器与托管 ungoogled-chromium 都支持。
3. 指纹只做防泄露，不做伪装。

## 7. 内嵌侧栏（无痕侧栏）

用户决定：先升级 Electron 再做内嵌；侧栏是全局的，任何页面都能打开；可弹成独立窗口再收回。§1 第 2 条针对的是旧内核，升级后内核为 Chromium 156，仍在维护。外部窗口方式保留，对隐私要求高时用它。

### 7.1 Electron 升级（33.4.11 → 45.8.3）

- 需要适配的只有三处：剪贴板写入变为异步；`getBitmap` 改用 `toBitmap`；文件对话框不再记住上次目录，由 `src/main/file-dialog.ts` 补上。
- 全量回归通过；打包版能启动；同一份代码在 Electron 33 旧壳上也能运行。
- 旧安装包收到热更后，内核仍是旧的，侧栏按 `PRIVATE_TABS_MIN_ELECTRON` 显示“需要新版安装包”。发布时必须带 `--with-shell`。

### 7.2 实测依据（Electron 45）

- 视图在两个窗口间来回移动，页面不重新加载。
- Cookie、localStorage、IndexedDB、CacheStorage、WebGL 着色器写入标记后，运行中、退出时、退出后磁盘均 0 命中。
- 清理后 Cookie 与 localStorage 为空；User-Agent 可去掉 AgentDeck 与 Electron 字样。

### 7.3 约束

- 每次会话用全新的内存 partition；关闭最后一个标签时销毁视图并清除，完成前不能打开新网页。
- 网页视图永远盖在界面之上：有浮层打开时先截图垫底再隐藏视图，通知移到侧栏左边。
- 全部权限默认拒绝；只允许 http 与 https；下载必须由用户选择保存位置。
- 收起侧栏不清除；主窗口重新加载时先隐藏视图，界面就绪后恢复。
- 界面原型：`docs/preview/private-tabs-v1.html`。

### 7.4 验证与已知限制

- 测试：`npm run smoke:private-tabs`（已接入 `smoke:all:serial`）。真实应用与打包版的端到端流程已手动走通，退出后数据目录 0 命中。
- 安全审查没有发现网页能触及 AgentDeck 界面、IPC 或本地文件的路径。
- 网页的 alert / confirm / prompt 被禁用，confirm 一律返回“取消”，依赖它的网站操作会没有反应。
- 弹窗会变成新标签，网页拿不到弹窗句柄，部分弹窗登录不可用；网页全屏被拒绝；地址栏不带搜索。
- 下载时，用户选择保存位置之前，内容会先以随机文件名写入系统“下载”文件夹，取消或正常退出后删除；程序崩溃时可能留下 `.tmp` 文件。
- WebGL 着色器缓存的扫描没有有效对照，不能据此证明这一类没有留痕。
- 剪贴板写入与普通浏览器一致：只有获得焦点的网页能写，读取一律拒绝。
- 未验证：真实 GPU 差异、多显示器与高缩放、多个网页同时下载。
