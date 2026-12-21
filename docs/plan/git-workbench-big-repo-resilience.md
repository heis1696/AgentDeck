# Git 工作台大仓韧性与拉取中断防护方案

> 文档日期：2026-12-21  
> 状态：**已实施（阶段 A / B / C 全部落地并验收）**  
> 关联基准：`docs/plan/git-workbench.md`、`docs/WORKTREE-BIG-REPO-PERF.md`  
> 适用范围：`src/main/git-ui/*`、`src/shared/git-ui.ts`、`src/main/ipc/git-ui.ts`、`src/renderer/src/components/git/*`  
> 硬约束：零新增运行时 npm 依赖（保持纯热更能力）；**不改动 `src/main/git.ts` 冻结导出面**；严守目录所有权三态、SHA 版本绑定与 fail-closed 安全模型。

---

## 1. 背景与事故复盘

### 1.1 实机事故现场（89 GiB Unity 大仓）

在某 89 GiB / 106,144 文件的 Unity 项目上，使用 Git 工作台默认「手动合并（`manual-merge`）」策略执行拉取（落后远端 21 commits、467 文件变化，含单个 470 MB 的 `.unity` 场景文件）时，发生中途中断，导致仓库进入“死锁 + 半成品工作区”状态，无法继续拉取：

| 时间 / 物证 | 现场观测结果 | 对应的 AgentDeck 源码位置 |
| --- | --- | --- |
| 触发命令 | `git pull --progress --no-rebase --ff --no-squash --no-commit --no-autostash` | `src/main/git-ui/sync.ts:249` |
| `17:50:51` | `FETCH_HEAD` / `ORIG_HEAD` 已更新，远端 711 个 Git 对象（420 个 blob）**100% 下载到本地**，无对象缺失 | `src/main/git-ui/sync.ts:352-367` |
| `17:50:52` | 进入本地 fast-forward checkout，创建 `.git/index.lock`，开始写入工作区文件 | `src/main/git-ui/exec.ts:39, 148, 327-330` |
| `17:50:53` | 写到第 ~376 个文件（470 MB 场景）时被**强杀中断**：留下 0 字节 `.git/index.lock`、2 个 0 字节 `.unity` 文件、261 个被识别为 `??` 的新文件、20 个未写回的 `D` 文件；后台 Unity 编辑器顺手删了对应 20 个 `.meta` 并新生成 6 个冲突 GUID `.meta` | `src/main/git-ui/exec.ts:108`（`taskkill /PID <pid> /T /F`） |
| 二次拉取失败 | 既卡在 `.git/index.lock`，又触发 `untracked working tree files would be overwritten by merge`；UI 提示点击「贮藏」，但「贮藏」弹窗默认未勾选 `-u` | `src/main/git-ui/sync.ts:35-37`、`src/renderer/src/components/git/useRepoCommands.tsx:69` |

### 1.2 核心根因归结

AgentDeck 主工程 `src/main/git.ts` 早已针对大仓实现了「进度推进延期 + 无进度停滞超时（`GitProgressWatchOptions`）+ 规模自适应超时（`planGitOpTimeout`）+ 路径容器校验陈锁清理」，但 **Git 工作台（`src/main/git-ui/`）另起炉灶实现执行层，未继承这些大仓韧性能力**：

1. **`pull` 将网络与本地写盘绑在同一进程**：`fetch` 耗掉绝大部分时间后，一进入写工作区瞬间撞超时，直接把正在写盘持锁的 `git.exe` 用 `/F` 掐死。
2. **固定 120s 墙钟硬超时**：只要总耗时超过 `DEFAULT_TIMEOUT_MS = 120_000`，即使每秒都在高速传输或写盘也会被杀。
3. **缺少中断后自检与恢复闭环**：不识别陈旧 `index.lock`；未跟踪文件覆盖报错提示与贮藏 `-u` 默认值矛盾；大批量丢弃未跟踪文件存在 `2N` 次串行 `git ls-files` 性能炸弹。
4. **进度输出未折叠且会挤爆日志/错误缓冲**：`--progress` 既未反馈到 UI 进度条，又会把 32 KB 日志和 4 MB 缓冲占满导致末尾真正报错被截断。

---

## 2. 改进总览与优先级矩阵

| 编号 | 优先级 | 主题 | 主要涉及文件 | 核心收益 |
| --- | --- | --- | --- | --- |
| **G1** | **P0** | `pull` 拆分为「网络 `fetch` + 本地 `merge/rebase`」两阶段 | `src/main/git-ui/sync.ts`、`src/shared/git-ui.ts` | 网络超时/取消永不污染工作区与 `.git/index` |
| **G2** | **P0** | `git-ui/exec.ts` 支持进度推进延期 + 停滞超时 + 操作分档 | `src/main/git-ui/exec.ts`、`src/main/git-ui/progress.ts`（新）、`sync.ts`、`refs.ts`、`log.ts` | 大仓拉取/切分支/重置不再被 120s 墙钟一刀斩 |
| **G3** | **P0** | 取消操作与关闭应用时的本地写盘保护 | `src/main/git-ui/exec.ts`、`src/main/git-ui/index.ts`、`GitWorkbenchView.tsx` | 防止用户误取消或关软件把写盘中的 `git` 杀成死锁 |
| **G4** | **P1** | `.git/index.lock` 陈锁检测、锁重试修正与安全清理入口 | `src/main/git-ui/guard.ts`、`exec.ts`、`index.ts`、`ipc/git-ui.ts`、`GitWorkbenchView.tsx` | 遇残留死锁可见、可定位、可安全一键恢复 |
| **G5** | **P1** | `would be overwritten` 细分引导、贮藏 `-u` 联动与中断残留诊断 | `src/main/git-ui/sync.ts`、`useRepoCommands.tsx`、`GitWorkbenchView.tsx` | 消除误导文案；可一眼识别上次拉取中断残留 |
| **G6** | **P1** | `discardFiles` 消除每文件两次 `git ls-files` 的 `2N` 性能炸弹 | `src/main/git-ui/commit.ts` | 批量丢弃数百个未跟踪文件从分钟级/超时降至秒级 |
| **G7** | **P2** | `\r` 进度折叠、首尾保留日志/错误缓冲、`publish()` 节流 | `src/main/git-ui/exec.ts`、`src/main/git-ui/output.ts` | 不再丢末尾报错与超时原因；大幅降低拉取时主进程 CPU/IPC 抖动 |
| **G8** | **P2** | 顶部进度条展示 `--progress` 实时阶段 + 超时/内网代理诊断提示 | `src/shared/git-ui.ts`、`GitWorkbenchView.tsx`、`sync.ts` | 用户实时看清下载/写盘进度；内网走本地代理断连可一键排查 |

---

## 3. P0 详细设计（根因消除）

### G1：`pull` 两阶段解耦（网络 `fetch` → 本地 `merge / rebase`）

#### 目标
把 `src/main/git-ui/sync.ts:244-275` 中的单条 `git pull` 拆成严格隔离的两阶段：
- **阶段 1（网络阶段，零工作区写入，可随时取消）**：执行 `git fetch --progress --no-recurse-submodules ...`，仅把远端对象与跟踪引用更新到 `.git/objects` 和 `refs/remotes/*`（或 `FETCH_HEAD`）。
- **阶段 2（本地应用阶段，零网络 I/O，独立超时预算）**：基于阶段 1 落地的目标 SHA 执行本地合并/变基。

#### 目标解析与命令映射

进入阶段 1 前先做轻量的只读目标解析（复用当前 `resolveRemoteTarget` 与 `branch.<name>.*` 配置）：

1. **带 `pushToken` 的自动拉取（`input.op === 'pull' && input.pushToken`）**：
   - 保持既有 `pushArgs` 校验与 `canAutoPull` / `pushToken` 一致性核验；
   - 阶段 1：`git fetch --progress --no-recurse-submodules -- <remote> <target>`（将 `<target>` 拉到 `FETCH_HEAD`，若 `<remote>` 存在标准 refspec 也可同步更新远端跟踪分支，保证状态栏 `behind` 准确）；
   - 阶段 2 目标：`FETCH_HEAD`。
2. **常规 `pull`（无 `pushToken`）**：
   - 检查 `HEAD` 非游离、且存在上游跟踪（`rev-parse --abbrev-ref --symbolic-full-name @{upstream}`，或 `branch.<name>.remote` + `branch.<name>.merge`）；若无上游跟踪配置，直接返回清晰中文报错（与原生 `git pull` 一致，无需白跑网络请求）；
   - 阶段 1：`git fetch --progress --no-recurse-submodules -- <remote>`（更新远端跟踪分支与 `FETCH_HEAD`）；
   - 阶段 2 前复核：
     - 用 `rev-parse --verify @{upstream}` 取得最新远端提交 `upstreamSha`；
     - 若 `merge-base --is-ancestor upstreamSha HEAD` 为真，直接返回「已是最新，无需更新」，**跳过阶段 2**（不碰工作区与 index）。

#### 四种 `pullMode` 的阶段 2 命令映射

| `pullMode` | 阶段 2 本地命令 | 备注 / 兼容要点 |
| --- | --- | --- |
| `ff-only` | `git merge --ff-only --progress -- <upstreamSha>` | 分叉时直接报 `not possible to fast-forward`，零工作区修改 |
| `merge` | `git merge --no-edit --autostash --progress -- <upstreamSha>` | 需在启动或首次调用时确认本机 Git ≥ 2.27（支持 `merge --autostash`）；旧版 Git 降级为「检测脏工作区时手动 `stash push` → `merge` → `stash pop`」 |
| `manual-merge` | 先保留既有 `diff --cached --quiet` 预检；再执行 `git merge --ff --no-squash --no-commit --no-autostash --progress -- <upstreamSha>` | 能快进时直接快进（无 `MERGE_HEAD`）；分叉时保留暂存结果与 `MERGE_HEAD`，触发既有 `mergePending: true` 流程 |
| `rebase` | `git rebase --autostash --progress -- <upstreamSha>` | 保持与原 `pull --rebase --autostash` 完全一致 |

#### 并发与安全不变量
- 阶段 1 与阶段 2 仍在同一个 `withRepoWriteLock` 内串行执行；
- 阶段 1 结束、进入阶段 2 前，若 `signal?.aborted` 为真，立即返回 `cancelled`（此时远端对象已缓存，下次再拉会秒级完成，工作区 0 污染）；
- 阶段 1 结束、进入阶段 2 前，若传入了 `expectedHeadSha` / `expectedBranch`，再复核一次 `HEAD`，防止外部编辑器（IDE/终端）在长耗时 fetch 期间切分支或提交。

---

### G2：`git-ui/exec.ts` 进度推进延期 + 停滞超时 + 分档预算

#### 现状缺陷
- `exec.ts:39` 硬编码 `DEFAULT_TIMEOUT_MS = 120_000`；
- `exec.ts:148, 327-330` 使用固定 `deadline = started + timeoutMs`，不看 `stderr` 进度输出；
- `sync.ts`、`refs.ts`、`log.ts`、`commit.ts` 大多数写命令都没有按操作类型区分超时。

#### 设计方案

1. **新增纯函数进度解析模块 `src/main/git-ui/progress.ts`**（零外部依赖，不触碰 `src/main/git.ts` 冻结导出面）：
   - 解析 `git` 常见 `--progress` 阶段行（按 `\r` 与 `\n` 切片）：
     - `Enumerating objects` / `Counting objects` / `Compressing objects`
     - `Receiving objects: XX% (done/total), size | speed`
     - `Resolving deltas: XX% (done/total)`
     - `Writing objects: XX% (done/total), size | speed`
     - `Updating files: XX% (done/total)` / `Checking out files: XX% (done/total)`
     - `Filtering content: XX% (done/total)`（兼容 Git LFS smudge 场景）
   - 判定**单调推进**：当阶段切换、`percent` 递增、`done` 递增或已接收字节数递增时，视为有效进度推进（避免服务器空心跳或重复行无限续命）。

2. **扩展 `GitStreamOptions`（`src/main/git-ui/exec.ts`）**：
   ```ts
   export interface GitProgressPolicy {
     /** 基础超时（无进度输出或小仓默认上限） */
     baseTimeoutMs: number
     /** 超过基础超时后，连续多久无单调进度推进即判卡死并终止 */
     stallTimeoutMs: number
     /** 有持续进度时的绝对兜底上限，防止无限挂起 */
     maxTimeoutMs: number
     /** 可选进度回调（供 UI 进度条展示当前阶段/百分比/速率） */
     onProgress?: (progress: GitOpProgress) => void
   }
   ```
   - 未传 `progressPolicy` 时保持原有 `timeoutMs ?? DEFAULT_TIMEOUT_MS` 行为，保证既有调用方与 smoke 脚本 100% 兼容。
   - 传入 `progressPolicy` 时：
     - 初始定时器设为 `baseTimeoutMs`（或 `min(baseTimeoutMs, stallTimeoutMs)` 进入监测）；
     - 每次 `progress.ts` 观测到单调推进时，将下次停滞检测重设为 `min(now + stallTimeoutMs, started + maxTimeoutMs)`；
     - 超时触发时，把最后一次观测到的阶段与进度写入诊断消息（例如 `Git 命令在「Receiving objects: 64%」停滞超过 90 秒后超时`）。

3. **建议超时分档表**：

   | 操作类别 | 涉及位置 | `baseTimeoutMs` | `stallTimeoutMs` | `maxTimeoutMs` |
   | --- | --- | --- | --- | --- |
   | 网络同步（`fetch` / `push`，非交互） | `sync.ts`、`index.ts:fetchAll` | `120_000` (2m) | `90_000` (1.5m) | `1_800_000` (30m) |
   | 网络同步（交互式 2FA/GCM 登录） | `sync.ts` | `300_000` (5m) | `120_000` (2m) | `1_800_000` (30m) |
   | 大型工作区写入（`merge` / `rebase` / `switch` / `checkout` / `reset` / `stash push/apply/pop`） | `sync.ts`、`refs.ts`、`log.ts` | `180_000` (3m) | `90_000` (1.5m) | `900_000` (15m) |
   | 常规索引写操作（`add` / `restore` / `commit` / `tag`） | `commit.ts`、`refs.ts` | `120_000` (2m) | —（固定） | `120_000` |
   | 只读探针（`status` / `diff` / `log` / `refs`） | `status.ts`、`diff.ts`、`log.ts` | `120_000` (2m) | —（固定） | `120_000` |

   > 说明：对 `branchOp`（`switch` / `merge` / `rebase`）与 `commitOp`（`reset --hard` / `checkout`）可显式附加 `--progress`，让 `progress.ts` 同样能在大仓切分支/重置写盘期间捕捉到 `Updating files` 单调推进并自动延期。

---

### G3：取消操作与应用退出时的本地写盘保护

#### 现状缺陷
- `exec.ts:108`：Windows 取消或超时直接 `taskkill /PID <pid> /T /F`，没有区分「网络阶段」与「本地写工作区/写 index 阶段」；
- `index.ts:75-82`：`dispose()` 在退出 Electron 时无条件 `controller.abort()`，直接强杀正在写盘的 Git 进程；
- `GitWorkbenchView.tsx:167-189`：`OperationProgressBar` 在整个 `pull` 期间始终开放红色「取消操作」按钮，用户以为还在联网就点取消，实则掐死了本地写盘。

#### 设计方案
1. **写盘不可安全中断标记（`cancellable` 阶段状态）**：
   - 在 `sync` 中：阶段 1（`fetch`）标记 `phase: 'network', cancellable: true`；进入阶段 2（本地 `merge / rebase`）切换为 `phase: 'writing', cancellable: false`（或 `cancelWarning: true`）。
   - `OperationProgressBar` 根据阶段展示不同状态：
     - 网络阶段：正常显示「取消操作」；
     - 本地写盘阶段：将按钮切换为禁用态「正在写入工作区，请稍候…」（悬停提示“强制中断本地写盘可能导致 `.git/index.lock` 死锁与文件残缺”），仅在超过一定时长（如 60 秒无进展）后才显示带危险二次确认的「强制中止」。
2. **应用关闭 `dispose()` 宽限**：
   - `GitWorkbenchService` 追踪当前是否有处于 `writing` 阶段的活跃操作；
   - `dispose()` 触发时，对网络阶段立即 `abort()`；对正在落盘的本地写操作等待短暂宽限（如 `3_000ms` ~ `5_000ms`）让其自然释放 `index.lock`，超宽限才强杀并记录警告日志。
3. **中断写盘显式留痕**：
   - 在 `GitStreamResult` 与 `GitUiResult` 失败返回中补充可选标记 `interruptedWrite?: boolean`（当 `readOnly === false` 且因 `timedOut` 或 `cancelled` 触发 `killTree` 时置为 `true`），前端 `ErrorBanner` 据此弹出专项提醒：告知用户本次中断发生在写入阶段，建议检查工作区与锁文件状态。

---

## 4. P1 详细设计（故障自检、恢复引导与性能排雷）

### G4：`.git/index.lock` 陈锁识别、重试修正与安全清理入口

#### 现状缺陷
1. `guard.ts:21-38` 的 `detectConflict()` 不检查 `.git/index.lock`；
2. `exec.ts:288-292` 的 `LOCK_CONFLICT` 自动重试要求 `!stdout.length`，一旦命令先输出了部分 stdout 再撞锁，重试直接被跳过；
3. 遇到残留死锁时没有用户可见的诊断信息，也没有安全清理手段。

#### 设计方案
1. **只读陈锁探测（`src/main/git-ui/guard.ts` + `status.ts`）**：
   - 在 `guardDirectory` / `getStatus` 中新增只读检测 `detectStaleLock(gitDir)`：
     - 目标路径：`path.join(gitDir, 'index.lock')`（通过 `realpath` / 容器边界校验确认严格位于 `gitDir` 内部）；
     - 若文件存在，读取 `lstat`（获取 `size`、`mtimeMs`、距今时长 `ageMs`）；
     - 仅当存在时附带到 `GitWorkbenchStatus` 的可选字段：
       ```ts
       indexLock?: {
         path: string
         size: number
         ageMs: number
         /** true = 文件已陈旧（如 >10s）且未检测到活跃占用句柄/无本仓 git 写进程 */
         likelyStale: boolean
       }
       ```
     - Windows 上可尝试以只读探测或检查本机活跃 `git.exe` 进程（注意不干扰活锁）辅助判断 `likelyStale`；若无法确认无占用，一律保守标为 `likelyStale: false`（提示“疑似有其他 Git 进程正在运行，请稍候或关闭相关客户端后再试”）。
2. **修正 `exec.ts` 锁重试与报错分类**：
   - `exec.ts:288-292`：对于幂等前置未落盘即撞锁的情况，结合 `LOCK_CONFLICT.test(stderrText)` 判断，不再单纯用 `!stdout.length` 一刀切；但**若 `index.lock` 已经陈旧超过 30 秒且重试 2 次仍失败**，提前停止无意义退避并返回明确错误码（如 `code: 'git-failed'` + `staleLockDetected: true` 或独立友好中文报错），不必让用户干等全部 5 轮。
3. **显式「清理陈旧锁文件」IPC（`git-ui:clear-stale-lock`）**：
   - **严禁自动静默删除主工作区 `.git/index.lock`**（遵循 `git.ts:853` 的安全铁律：主仓锁可能属于外部 IDE / 终端的真实 `git` 进程）；
   - 仅当用户在前端锁告警横幅中**主动点击「清除死锁」并二次确认**后触发：
     1. 走 `withRepoWriteLock` + `requireWritable` + `requireKnownRepo`；
     2. 解析 `rev-parse --git-path index.lock` 并用干净 env 复核 `--absolute-git-dir` 容器归属（防 symlink / `..` / `GIT_DIR` 逃逸）；
     3. 再次核验 `lstat` 为普通文件（非符号链接）、`ageMs >= 10_000`、且本机无正在写该仓库的 `git.exe` 进程（Windows 下可探测独占打开句柄确认未被进程锁定）；
     4. 全部通过后执行 `unlink`，刷新仓库状态。

---

### G5：`would be overwritten by merge` 细分提示、贮藏 `-u` 联动与中断残留诊断

#### 现状缺陷
- `sync.ts:35-37` 把已跟踪文件冲突与未跟踪文件冲突混成同一句文案，指引用户点「贮藏」；
- `useRepoCommands.tsx:69` 仅在 `!staged.length && !unstaged.length && untracked.length > 0` 时默认勾选 `-u`，混合状态（既有 `M` 又有 `??`）下默认不勾 `-u`，导致用户按指引贮藏完仍拉不下来。

#### 设计方案
1. **精细化解析 Git 覆盖报错（`src/main/git-ui/sync.ts`）**：
   - 区分匹配两类报错：
     - `/untracked working tree files would be overwritten by (?:merge|checkout)/i`：
       提示：`拉取失败：工作区存在与远端同名的未跟踪新文件。若为你新建的文件，请点击「贮藏」并勾选「包含未跟踪文件 (-u)」后再拉取；若上次拉取曾中途中断，这些文件可能是上次写到一半的残留。`
     - `/local changes to the following files would be overwritten by (?:merge|checkout)/i`：
       保留既有提示：`拉取失败：本地有未提交改动与远端改动冲突，请先提交或点击「贮藏」暂存后再拉取。`
2. **贮藏弹窗联动**：
   - `GitErrorNotice` 若为未跟踪覆盖错误，横幅上可直接提供「贮藏全部（含未跟踪）」快捷按钮，打开 `GitInputDialog(kind='stash')` 时强制把 `defaultIncludeUntracked` 设为 `true`；
   - 日常打开贮藏弹窗时，只要 `untracked.length > 0` 就在复选框旁醒目提示当前有 `N` 个未跟踪文件（避免用户遗漏）。
3. **只读「中断残留诊断」辅助（可选增强）**：
   - 当拉取因 `untracked working tree files would be overwritten` 失败，且当前满足：
     - `HEAD` 是 `@{upstream}` 的严格祖先（纯 fast-forward 未分叉），且
     - 存在 `ORIG_HEAD` / `FETCH_HEAD` 近期更新记录，或报错列出的未跟踪文件全部在 `HEAD..@{upstream}` 的新增清单中；
   - 可运行只读比对（抽样或批量 `git hash-object --stdin-paths` 对比 `@{upstream}` tree），向用户报告诊断结论：
     - 例：“检测到工作区 X 个改动/新增文件中有 Y 个与远端完全一致（疑似上次拉取中断残留），其余 Z 个为本地改动/空文件”；
     - 若确认 **0 个独立本地业务改动**，提示用户可选择安全「重置对齐到远端分支」（走显式确认 + 写锁执行 `git reset --hard @{upstream}`）；若有独立本地改动，仅列出清单提醒用户备份，绝不自动覆盖。

---

### G6：修复 `discardFiles` 大批量删除未跟踪文件的 `2N` 串行子进程瓶颈

#### 现状缺陷
`src/main/git-ui/commit.ts:212-238` 在逐文件移入回收站的循环内：
```ts
for (const file of [...added, ...untracked]) {
  if ((await indexEntries(ctx, [file])).has(file)) throw ...
  ...
  if ((await indexEntries(ctx, [file])).has(file)) throw ...
}
```
每个文件串行 spawn 2 次 `git ls-files --stage`（每次全量读取 `.git/index`）。在 10 万文件仓库中丢弃 261 个未跟踪文件 = **522 次串行 `git.exe` 启动**，直接触发超时。

#### 设计方案
在不削弱任何安全不变量（防误删已暂存文件、防 symlink/硬链接 TOCTOU 替换）的前提下消除 `2N` 次 spawn：
1. 进入循环前已经做过一次全量 `indexEntries(ctx, files)`，且整个 `discardFiles` 运行在 `withRepoWriteLock` 内；
2. 针对外部进程在循环期间意外 `git add` 的并发防护：
   - 记录循环开始前 `.git/index` 的 `mtimeMs + size`（只读 `stat`，微秒级）；
   - 将所有待删文件按批次（如每批 100 个）先移入独立 `quarantineDir` 并校验 `ino/dev/nlink`；
   - **仅当 `.git/index` 的 `mtimeMs` 或 `size` 相对批次开始前发生变化时**，才对当前批次做一次**批量** `indexEntries(ctx, batchFiles)` 复核（1 次子进程替代 200 次）；若 `.git/index` 未变化则跳过重复 `git ls-files`；
   - 核验通过后再移入系统回收站（`trashFile`）或 `unlink`，异常时仍保留原有硬链接回滚与隔离目录留存兜底。
3. 预期效果：261 个未跟踪文件的丢弃从 522 次 `git.exe` 降至 **1~3 次**，耗时从 >120s 降至数秒内。

---

## 5. P2 详细设计（日志截断修复、实时进度与内网代理提示）

### G7：`\r` 进度折叠、首尾保留缓冲区与 `publish()` 节流

#### 现状缺陷
1. `exec.ts:132-138` `appendLog` 达到 `MAX_LOG_BYTES = 32 KB` 后直接停写，导致带 `--progress` 的命令前 32 KB 全是早期进度刷屏，**结尾的报错与完成统计全部丢失**；
2. `exec.ts:244-254, 279-283` `stdout + stderr` 共用 `DEFAULT_MAX_BYTES = 4 MB`，一旦被 `--progress` 刷满，`diagnostics`（如 `Git command timed out after ...`）会因 `maxBytes - captured === 0` 被静默吞掉；
3. `exec.ts:253` 每个 `data` chunk 同步触发 `publish()` → `output.ts:62-79` 对整段 32 KB 字符串反复做多次正则 `sanitizeLog` 并推 IPC，高频进度流下主进程与渲染层抖动明显。

#### 设计方案
1. **进度行 `\r` 折叠（写入日志前预处理）**：
   - 在 `stderr` 缓冲中维护当前未换行行，遇到 `\r`（非 `\r\n`）直接覆写当前行而非追加，仅在遇到 `\n` 或阶段名变化时定格一行；
   - 一次 487 文件拉取的 `stderr` 体积可从数 MB 压缩到 **< 4 KB**，从根源避免撑爆 32 KB 日志与 4 MB 缓冲。
2. **首尾保留截断策略（Head + Tail Window）**：
   - `GitOutput` 32 KB 展示日志改为「保留前 8 KB + 中间省略标记 `... (omitted N bytes) ...` + 保留最后 24 KB」，确保命令开头上下文和末尾 `fatal:` / 统计汇总永远可见；
   - `exec.ts:279-283` 的 `diagnostics`（超时、进程树终止失败、spawn 错误）**不受 `maxBytes` 配额扣减**，始终保证附加到最终 `stderrText`。
3. **`publish()` 节流**：
   - 运行中 `accept()` 触发的 `publish()` 增加 `200ms` 节流（trailing edge），命令结束 `finish()` 时立即 flush 最终状态。

---

### G8：实时进度条展示 & 超时 / 内网代理诊断提示

#### 1. 顶部 `OperationProgressBar` 接入实时阶段进度
- 在 `GitOutputEntry`（或轻量的 `git-ui:op-progress` 推送事件，向后兼容旧 preload）增加可选字段：
  ```ts
  progress?: {
    phase: 'fetch' | 'checkout' | 'merge' | 'rebase' | 'push' | 'other'
    label: string       // 如 "接收对象 68% (128/188) · 210 MiB | 8.5 MiB/s"
    percent?: number    // 0..100
    cancellable: boolean
  }
  ```
- `OperationProgressBar`（`GitWorkbenchView.tsx:167-189`）在有 `progress.label` 时实时展示当前阶段、百分比进度条与传输速率，并根据 `cancellable` 切换取消按钮状态（配合 G3）。

#### 2. `ErrorBanner` 专项引导（超时 + 内网代理检测）
- 当 `failure.code === 'timeout'` 或 `failure.interruptedWrite` 时，`ErrorBanner`（`GitWorkbenchView.tsx:191-225`）展开可读建议：
  - 若为 `interruptedWrite`：提示「操作在写入工作区期间中断，请点击刷新检查是否有残留锁文件或半写入文件」；
  - 若为网络阶段超时或连接断开（`Failed to connect` / `Connection reset` / `HTTP 502/503` / `timeout`）：
    - 主进程在 `commandFailure` 前可做一次轻量只读检查（`git config --get http.proxy` / `http.<origin>.proxy`，不发起网络请求）；
    - 当 `remoteOrigin` 指向内网地址（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`127.0.0.1`、`localhost`）且命中了非空全局 `http.proxy`（例如 `http://127.0.0.1:7892`）时，在报错详情给出明确诊断与一键可复制命令：
      ```powershell
      git config --global http.<remoteOrigin>.proxy ""
      ```

---

## 6. 分阶段实施路线与 Smoke 验收清单

建议按 3 个独立可交付的阶段推进（每阶段均可单独热更验证，不相互阻塞）：

### 阶段 A（P0 核心韧性：G1 + G2 + G3）
- **改动范围**：`src/main/git-ui/progress.ts`（新）、`src/main/git-ui/exec.ts`、`src/main/git-ui/sync.ts`、`src/main/git-ui/refs.ts`、`src/main/git-ui/log.ts`、`src/main/git-ui/index.ts`、`src/shared/git-ui.ts`、`src/renderer/src/components/git/GitWorkbenchView.tsx`
- **验收用例**（扩展 `scripts/smoke-git-errors.mjs` 与新增 `scripts/smoke-git-resilience.mjs`）：
  1. `pull` 四种模式（`ff-only` / `merge` / `manual-merge` / `rebase`）与 `pushToken` 自动拉取均先完成 `fetch` 再执行本地 `merge/rebase`；
  2. 阶段 1 `fetch` 中途取消/断网后，工作区 `git status` 保持 100% 干净且无 `.git/index.lock`；
  3. 模拟持续输出 `--progress` 单调推进超过 `baseTimeoutMs` 时自动顺延直至完成；模拟停止推进超过 `stallTimeoutMs` 时精准超时终止且诊断文案保留最后进度；
  4. 阶段 2 本地写盘期间 `dispose()` 等待宽限落盘，不粗暴制造 `.git/index.lock`；若确实强杀，结果携带 `interruptedWrite: true`。

### 阶段 B（P1 自愈与性能排雷：G4 + G5 + G6）
- **改动范围**：`src/main/git-ui/guard.ts`、`src/main/git-ui/status.ts`、`src/main/git-ui/exec.ts`、`src/main/git-ui/sync.ts`、`src/main/git-ui/commit.ts`、`src/main/git-ui/index.ts`、`src/main/ipc/git-ui.ts`、`src/shared/git-ui.ts`、`src/renderer/src/components/git/GitWorkbenchView.tsx`、`src/renderer/src/components/git/useRepoCommands.tsx`
- **验收用例**：
  1. 人为放置陈旧 `.git/index.lock`：`status` 返回 `indexLock.likelyStale = true`；调用 `clearStaleLock` 成功清除；
  2. 安全负例：符号链接 `index.lock`、越出 `gitDir` 路径、刚创建的活锁（`< 10s`）或被占用句柄均被 `clearStaleLock` 严格拒绝（fail-closed）；
  3. 模拟 `untracked working tree files would be overwritten by merge` 返回区分后的中文提示，快捷贮藏入口默认勾选 `-u`；
  4. 模拟 300 个未跟踪文件调用 `discardFiles`：断言 `git ls-files` 调用次数从 `O(2N)` 降至 `O(1)` 级别且耗时远低于阈值，同时保留外部并发 `git add` 拦截单测通过。

### 阶段 C（P2 日志、进度与体验打磨：G7 + G8）
- **改动范围**：`src/main/git-ui/exec.ts`、`src/main/git-ui/output.ts`、`src/main/git-ui/sync.ts`、`src/shared/git-ui.ts`、`src/renderer/src/components/git/GitWorkbenchView.tsx`
- **验收用例**：
  1. 灌入 5 MB 含 `\r` 的高频 `--progress` + 末尾 `fatal:` 输出：验证折叠后日志体积显著缩小、末尾 `fatal:` 与超时 `diagnostics` 均 100% 完整保留；
  2. 验证 `publish()` 在高频 chunk 下触发节流、结束时必 flush 完整结果；
  3. 模拟内网远端 `http://192.168.x.x:9080/...` + 全局 `http.proxy` 超时失败，验证错误提示包含跳过内网代理指引；
  4. 全量回归现有 `smoke-git-*`（`smoke-git-ui-core` / `smoke-git-errors` / `smoke-git-ui-log-graph` / `smoke-git-ui-patch` / `smoke-ui-git-workbench`）与 `typecheck` / `build` 全部通过。
