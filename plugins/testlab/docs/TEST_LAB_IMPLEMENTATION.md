# Dolina Test Lab 实施规格

异常判断、局部继续、运行中协助和用例完善按[专项实施路线](TEST_LAB_RECOVERY_PLAN.md)接续。进度以工作包的验收记录为准。

2026-12-12 · [Test Lab 清单](../packages/plugin/dolina-plugin.json)使用 `testlab.mobile`、声明式 API `^1.6`，为安装和工具授权提供身份。插件目录 `plugins/testlab` 包含 GPUI 页面、测试服务、套件和可选的团队服务。宿主提供[公共 SDK](../../../../Dolina/docs/PLUGIN_NATIVE_SDK.md)，产品边界见[总体设计](TEST_LAB_DESIGN.md)。

### 安装与升级

- **用户安装。** 使用包含 Test Lab 原生界面和配套服务的成品客户端。打开「设置 → 插件 → 市场 → Dolina 随包插件」，选择 Test Lab，点「安装」并核对权限。启用后，在授权项目里打开「测试」。用户无需编辑、编译或打包插件。移动端测试仍需相应的设备和平台环境。[移动驱动](TEST_LAB_DEVICE.md)按需准备，Agent 经执行审批调用 `agent_device_prepare`，纯接口测试直接跳过。
- **用户升级。** 对 0.2.2 用户，先升级客户端再更新插件。旧宿主会拒绝带 `runtime` 的清单。在「设置 → 插件 → 我安装的 → Test Lab → ··· → 检查更新」查看来源、版本及权限。原生页面随新版客户端交付，安装新版并重新启动后，仍需检查已安装的服务快照，按提示审核更新。插件升级不自动交接项目数据库。完整规则见[安装、更新与回退](../../../../Dolina/docs/PLUGIN_DISTRIBUTION.md)。
- **发布方。** 在组合入口登记受信任的 `testlab_ui::SURFACE`，提供与该客户端匹配的[服务包](../README.md#本地服务包)和运行环境。单独安装服务包能提供工具，未链接视图的客户端没有整套测试页面。已切换写入进程的项目需要完整包内的 `bin/testlab-writer`。

### 现状与验收依据

[运行协议](../packages/plugin/dist/protocol.mjs)、[技能](../packages/plugin/skills/testlab/SKILL.md)和[定时任务适配器](../packages/plugin/dist/jobs.mjs)以所安装版本为准。测试服务在本机执行和保存结果，计划无需调用模型。管理员可按对话项目启用 [MySQL 团队共享](TEST_LAB_MYSQL.md)，发布用例、规则、编排与代码，并同步结构化报告。原始附件与完整记录留在本机。

§1、§3、§4 和 §10 区分已交付模块与后续任务。§2 是[兼容性实测](TEST_LAB_SPIKE.md)的操作手册，§5–§8 保留业务算法、示例技能与事件设计，§9 是历史夹具，§11–§12 保留原始验收依据。旧 SQL、候选协议及演示命令不能直接用于升级。桌面场景是否实际走通过，以[界面验收记录](TEST_LAB_UI_ACCEPTANCE.md)和[宿主集成记录](../../../../Dolina/docs/PLUGIN_INTEGRATION_REVIEW.md)中标注的组合、环境和测试方式为准。

本文跨仓库链接按 `dolina-plugins` 和 `Dolina` 并列放置。统一原型与本机 `target/testlab-acceptance/` 证据保留在宿主目录。历史验收还引用同级的 `demo-shop` 和 `demo-shop-tests`。只取本仓库或清理宿主构建目录后，部分历史链接将不可用。

| 章节 | 内容 | 对应总体设计 |
|---|---|---|
| 1 | 工作分解与依赖 | 第 15 节 |
| 2 | 第 0 步兼容性实测操作手册 | 第 6、16 节 |
| 3 | Dolina 宿主扩展接口 | 第 12 节 |
| 4 | `testlabd` 内部设计 | 第 8、10 节 |
| 5 | 探索实现 | 第 7.2 节 |
| 6 | 测试套件 API | 第 5 节 |
| 7 | 运行器事件协议 | 第 8、9 节 |
| 8 | 技能正文 | 第 4 节 |
| 9 | Demo Shop 历史夹具说明，原生迁移期间保持只读 | 第 3 节 |
| 10 | 界面原型清单 | 第 14 节 |
| 11 | 验收用例清单 | 第 15 节 |
| 12 | 实测后回填的参数 | 全文 |

## 1. 工作分解与依赖

### 1.1 交付结构

| 插件目录中的当前路径 | 用途 |
|---|---|
| [crates/testlab-ui](../crates/testlab-ui/src/lib.rs)、[desktop](../desktop/src/main.rs) | 原生 GPUI 视图和桌面组合入口。双插件组合入口在同仓库的[禅道目录](../../zentao/tests/combined/src/main.rs) |
| [crates/testlab-plugin](../crates/testlab-plugin/src/lib.rs)、[crates/testlab-storage](../crates/testlab-storage/README.md) | 无窗口宿主接口、读取与回放、写入进程和交接工具 |
| [packages/plugin](../packages/plugin/)、[packages/plugin/templates/project/kit](../packages/plugin/templates/project/kit/index.ts) | 服务清单、技能、模板、Node 执行器与 TypeScript 套件 |
| [team](../team/desktop.mjs) | 桌面端直连团队 MySQL 的驱动、建表和成员管理 |
| [tests/native-host](../tests/native-host/)、[script](../script/) | 宿主联测、服务包校验及离线回归 |

专用的 Rust 执行服务和各平台适配器仍属后续拆分。交接工具已在隔离库实测，未自动切换用户的正式数据库。

### 1.2 可以逐项交付的任务

| ID | 前置 | 修改与完成条件 | 停止或退回条件 |
|---|---|---|---|
| L0 基线 | N0 | 固化插件身份、清单、两个项目、同名对话、报告、事件和附件样本。记录当前端到端证据、数据摘要和库版本 | 缺少旧记录就先补夹具，禁止用空库代表迁移 |
| L1 只读工作台 | N1、N2、L0 | 提取 GPUI 运行列表、筛选、空态及加载态。读旧快照或隔离副本，按稳定键更新，同一位置只显示一个入口 | 计数或历史顺序不同则切回旧模板 |
| L2 报告和对比 | L1、N2 | 树、断言、设备证据、规则、两次对比和返回栈。独立解析两侧资源，宽窄布局保持不变 | 跳错步骤、截图、运行或引用则禁用新路由 |
| L3 对话入口 | L2、N3 | 接入三类卡片、来源跳转、双引用、工具折叠和底栏。重放不执行，停用保留摘要 | 旧引用解析失败则继续用旧解析器 |
| L4 执行与设备 | L3 | 对话、按钮、计划共用请求与进度，补项目选择、设备租约、构建、安装、环境修复及取消。先在隔离库使用 Rust 服务 | 无法确认执行归属或资源释放则禁止切正式项目 |
| L5 写者交接 | L4、§4 回放通过 | 每项目停写、备份、校验、切换、重连。验证过去和新增报告，注入崩溃验证恢复 | 未接新写入切回旧服务，已有新数据按 §4.3 处理 |
| L6 产品验收 | L5 | 原生插件走 §10 的 27 个场景和 §11 的跨端链路。历史报告、全新运行和停用回退都可用 | 任一关键路径缺证据均不能删除对应兼容实现 |
| L7 清理 | L6、N5 | 将旧协议转换留在插件，核心清除专用页面与分派，执行空组合及两个插件同时启用测试 | 空组合依赖业务路径或旧记录打不开则阻止发布 |

### 1.3 N2 只读接口与已接入的 GPUI 页面

已实现的接口和测试见[本轮验收记录](../../../../Dolina/docs/PLUGIN_INTEGRATION_REVIEW.md#2026-12-12-n2-第一批只读接口)。读取器位于本仓库，通用接口由相邻的 Dolina 工作区提供。下列验证针对 Rust 只读快照。组合版桌面目前通过服务视图查看在线运行，读取器的联测不能替代实际页面验收。

1. `testlab-plugin/src/source.rs` 使用对话项目的 `projects.roots()` 和 `git.inspect`。非 Git 测试目录不会遮住附加仓库。每个角色显式指定版本。相同仓库和选择只解析一次，任一仓库找不到指定版本时整批失败，不自动选 HEAD。此策略仅在 Rust 路径生效。旧 Node 多仓库策略继续兼容已有运行。
2. `dashboard()` 通过宿主 `storage.read_snapshot` 读 `runs.sqlite`。`ReportReader` 只开独立只读副本，拒绝 WAL、SHM 和回滚日志，核对 `project_info.root`。按插入顺序取最近 100 条，之后才筛选和分页。趋势按其中最近 14 次完成的记录计算，切换「有失败」或「进行中」时不跟着改变。每条用例按最后一次尝试计数，保留首次出现的顺序。
3. `testlab-plugin/src/evidence.rs` 按运行、用例、从零开始的尝试和步骤解析旧引用。旧路径只能和宿主提供的根目录比较。新引用由宿主写入插件和项目身份，定位串只含四个键。双引用在同一份快照上按传入顺序解析，两侧分别校验，不从另一侧补缺。
4. `testlab-storage/src/step.rs` 用 `step.end.evidence` 与 `evidenceStepId` 查断言。只从当前步骤或同一尝试中最近带图的祖先读取 PNG/JPEG，按运行和附件 ID 再查一次。清理、到期、无图分别返回。单图最多 2 MiB，一步最多 8 MiB 图像和 16 MiB 事件正文。这里核对类型、长度和文件头，实际图像解码与展示交给视图。

**界面已经单独交付到 [testlab-ui](../crates/testlab-ui/README.md)。** 发行组合包链接 `testlab_ui::SURFACE`。运行列表、报告、对比、设备、卡片和设置通过 [SDK 服务接口](../../../../Dolina/docs/PLUGIN_NATIVE_SDK.md#11-给已安装的服务提供原生视图) 连接现有服务。快照读取与在线写入分开。后续已经验证[双端定时回归](TEST_LAB_UI_ACCEPTANCE.md#2026-12-12-后台调度与前台接管)。

### 1.4 写入进程交接现状

- 新服务清单使用声明式 API `^1.6`。受信任的 Test Lab GPUI 视图从[插件内的页面定义](../crates/testlab-ui/src/test-reports.json)读取平台、工具映射和引用协议。运行、取消和重跑成功后通过 `notifyChanges` 通知观察者。工具清单与原生视图共同声明 `userAction` 按钮，项目列表、忘记项目和绑定目录标为 `uiOnly`。计划和对话卡片共用 `run_start`、`run_status` 的进度。旧版 `testReports` 仅用于兼容已安装包。
- 由 Test Lab 在每个项目的数据目录保存交接标记。`testlab-handoff` 使用和旧服务相同的项目锁，通过 `drain → verify → activate` 完成备份、核对与切换。命令接收项目真实目录及其对应的数据目录。没有状态文件且 SQLite 版本兼容的旧项目仍走原服务。命令和恢复条件见[交接说明](../crates/testlab-storage/README.md)。
- 切换后，本地服务只启动已审核安装目录里的 `bin/testlab-writer`。使用[本机服务包](../README.md#本地服务包)，通过声明式 API `^1.6` 的 `executables` 保留执行权限。启动时检查包内路径、文件摘要和执行权限。协议 2 在接收变更前双向核对代次和操作表 SHA-256。旧环境变量覆盖已停用。Rust 持有写连接。它启动 Node 执行器，通过私有标准流接收操作名、代次与参数。SQL 来源固定在 `writes.json` 中，写入进程构建时嵌入。执行器保留只读查询、MCP、设备和 Playwright 调度。写入结果不明时终止旧连接，不自动重发写操作。
- 已验证未切换旧项目、新数据写入、两个调度实例交接、旧报告和新报告同库、写入进程失效后断线重连。失败回退只在证明未产生新数据时允许。交接后写入过新记录的库受只读保护，仍需验证逆向迁移，不能用历史快照覆盖。

### 1.5 团队副本与计划

1. 团队模式下，`project_inspect.tests` 指向成员的私有工作副本。登录时自动取回团队最新版本，之后由用户在测试页点「更新」合并新版本。Agent 用 `team_history` 和 `team_preview` 查看版本和源码，不自动运行代码。
2. 取回已有版本后自动准备依赖。准备失败时先核对 `team_status.localDigest` 与已审阅版本的摘要，经授权用 `project_init` 传入该 `digest` 重试。空白项目初始化、取回文件、准备依赖和运行是不同动作，安装插件无需用户执行这些开发命令。
3. [计划适配器](../packages/plugin/dist/jobs.mjs)从有效编排和环境生成预设。选择编排时输入包含 `projects`、`environment` 和 `flow`，筛选、重复和重试沿用编排。启动前重新核对授权范围和预设。用户更新团队套件后须复核受影响的定时计划。
4. 运行结果和套件版本分开同步。结构化报告在运行结束后排队，代码和规则由用户在测试页点「发布…」确认后发布。同步失败不能改写本机判定或重复运行。冲突处理见[团队说明](TEST_LAB_MYSQL.md#更新发布和冲突)。

<details>
<summary>历史方案 · 原仓库设想与 37 项任务，保留旧编号供证据查阅</summary>

### 原仓库布局

| 位置 | 内容 | 语言 |
|---|---|---|
| Dolina 仓库 `crates/dolina/src/plugins/service.rs` 等 | 宿主扩展（第 3 节） | Rust |
| Dolina 仓库 `sdk/typescript/` | SDK 增加服务协议、组件类型、`serveService` | TypeScript |
| 新仓库 `dolina-testlab/` | 插件和 npm 包的 monorepo | TypeScript |
| 新仓库 `demo-shop/` | Demo Shop 的 iOS、Android、后端 | Swift、Kotlin、TypeScript |

```text
dolina-testlab/
├── package.json                    # npm workspaces
├── packages/
│   ├── core/                       # @dolina/testlab-core 运行核心
│   │   └── src/
│   │       ├── config/             # 配置加载与校验
│   │       ├── devices/            # simctl、avdmanager、adb、设备登记
│   │       ├── agent-device.mjs    # agent-device 安装、进程、会话
│   │       ├── builds/             # xcodebuild、Gradle、缓存键
│   │       ├── runs/               # 运行编排、状态机、Playwright 进程
│   │       ├── explore/            # 快照、动作、轨迹、代码导出
│   │       ├── store/              # SQLite、附件、保留策略
│   │       └── redact/             # 脱敏
│   ├── testlab/                    # @dolina/testlab 测试套件、报告器、CLI
│   │   └── src/
│   │       ├── config.ts           # defineTestLab
│   │       ├── fixtures/           # lab、app、api、data、db、env
│   │       ├── screen.ts           # defineScreen 与页面对象
│   │       ├── factory.ts          # defineFactory
│   │       ├── rules.ts            # 规则文件解析
│   │       ├── reporter.ts         # Playwright 报告器
│   │       └── cli.ts              # testlab 命令
│   ├── daemon/                     # testlabd：服务进程和 stdio 中继
│   │   └── src/
│   │       ├── relay.ts            # 宿主启动的 stdio 入口
│   │       ├── server.ts           # 套接字 JSON-RPC
│   │       ├── tools/              # 每个工具一个文件
│   │       ├── views/              # 报告页、卡片、状态栏
│   │       └── health.ts           # doctor
│   └── plugin/                     # 插件打包：清单、技能、模板、compat.json
└── test/
    ├── unit/
    ├── integration/                # 需要模拟器的测试
    └── fixtures/                   # 页面树样本、结果目录样本
```

### 原任务表

编号前缀：S 是实测，H 是宿主，C 是运行核心，K 是测试套件，D 是服务，X 是探索，P 是插件包与技能，M 是 Demo Shop，U 是界面，V 是验收。

| 编号 | 任务 | 依赖 | 产物 | 估算 |
|---|---|---|---|---|
| S0 | 兼容性实测（第 2 节） | 无 | 实测记录、`compat.json` 初稿、第 12 节回填 | 1–2 天 |
| H1 | 服务扩展点与进程托管 | 无 | `plugins/service.rs`、清单 schema、SDK `serveService` | 5 天 |
| H2 | 服务工具接入工具桥 | H1 | `Transport::Service`、`_meta.dolina`、`${PLUGIN_ROOT}` | 4 天 |
| H3 | 按类别授权 | H2 | `Library.plugin_category_grants`、审批弹窗选项、设置页列表 | 5 天 |
| H8 | 服务健康检查接入插件卡片 | H1 | `health.check` 方法、卡片渲染 | 2 天 |
| M1 | Demo Shop 后端 | 无 | 第 9.3 节接口、缺陷开关 | 3 天 |
| M2 | Demo Shop iOS | M1 | SwiftUI App | 3 天 |
| M3 | Demo Shop Android | M1 | Compose 和 View 页面 | 3 天 |
| C1 | 配置加载与校验 | 无 | `defineTestLab` 类型、校验错误带文件行号 | 2 天 |
| C2 | SQLite 与附件存储 | 无 | 第 4.4 节 DDL、迁移、保留策略 | 3 天 |
| C3 | agent-device 管理 | S0 | 安装、会话、进程、清理 | 3 天 |
| C4 | iOS 设备与构建 | S0、C3 | simctl、xcodebuild、缓存 | 4 天 |
| C5 | 运行编排 | C1、C2、K4 | 状态机、队列、Playwright 进程、取消、恢复 | 5 天 |
| K1 | `defineScreen` 与页面对象 | C3 | 第 6.3 节 | 3 天 |
| K2 | `lab` 夹具 | 无 | 步骤、观察值、断言、关联键、规则 | 3 天 |
| K3 | `api`、`data`、`db`、`env` 夹具 | K2 | 第 6.5–6.8 节 | 3 天 |
| K4 | 报告器与 CLI | K2、C2 | 第 7 节事件、`testlab run` | 3 天 |
| D1 | 服务进程、中继、套接字 | H1 | 第 4.1 节 | 3 天 |
| D2 | 工具实现 | D1、C5 | 第 7 节工具，项目隔离 | 5 天 |
| X1 | 快照归一化 | S0、C3 | 第 5.1–5.4 节 | 4 天 |
| X2 | 动作与结果判定 | X1 | 第 5.5 节 | 3 天 |
| X3 | 轨迹导出为代码 | X2、K1 | 第 5.6 节 | 3 天 |
| P1 | 技能与工程模板 | K1–K4 | 第 8 节、`project_init` 模板 | 3 天 |
| V1 | C 阶段验收 | 以上 | 第 11 节 V-C 组 | 3 天 |
| C6 | Android 设备与构建 | S0、C3 | avdmanager、emulator、adb、Gradle | 4 天 |
| K5 | Android 页面对象差异与 WebView 上下文 | C6、K1 | 第 6.3 节平台分支 | 2 天 |
| K6 | OpenAPI 客户端生成 | K3 | `testlab gen api` | 3 天 |
| V2 | D 阶段验收 | 以上 | 第 11 节 V-D 组 | 3 天 |
| U1 | 原型设计与审核 | 无 | 统一原型中的第 10 节页面 | 5 天 |
| H4a | 节点 id、布局与交互组件 | U1、H1 | 第 3.5.1 节 `grid` 到 `button` | 5 天 |
| H4b | 数据展示组件 | H4a | 第 3.5.1 节 `ring` 到 `progress` | 3 天 |
| H4c | 图片与胶片条 | H4a | 第 3.5.1 节 `image`、`gallery` | 4 天 |
| H4d | 步骤、对比、表格、代码、日志、接口 | H4a | 第 3.5.1 节 `steps` 到 `link` | 6 天 |
| H4e | 局部刷新、动效与性能实测 | H4a | 第 3.5.3 节 | 3 天 |
| H5 | 工具结果卡片 | H4a–H4e | 第 3.6 节 | 4 天 |
| H6 | 引用追问 | H4a | 第 3.7 节 | 2 天 |
| D3 | 报告页、卡片、状态栏实现 | H4a–H4e、H5 | 按原型实现 | 6 天 |
| H7 | 通用插件任务与定时回归 | H1、宿主任务协议 | 第 3.8 节 | 按通用任务方案重新估算 |
| C7 | CI 导出与导入、真机、远程设备 | C5 | 第 8.6 节总体设计 | 6 天 |

```mermaid
flowchart LR
    S0 --> C3 --> C4 --> C5
    H1 --> H2 --> H3
    H1 --> D1 --> D2
    C5 --> D2
    C3 --> K1 --> X3
    S0 --> X1 --> X2 --> X3
    K2 --> K3
    K2 --> K4 --> C5
    M1 --> M2
    M1 --> M3
    D2 --> V1
    X3 --> V1
    H3 --> V1
    M2 --> V1
    U1 --> H4a --> H4b & H4c & H4d & H4e --> H5 --> D3
```

关键路径是 S0 → C3 → C4 → C5 → D2 → V1。宿主扩展（H1–H3）、Demo Shop（M1–M3）、界面原型（U1）都可以和关键路径并行。

</details>

## 2. 第 0 步兼容性实测

[双端验收](TEST_LAB_SPIKE.md)使用与探索、回归相同的设备 SDK。安装、工程依赖、隔离和复现方式见[移动测试](TEST_LAB_DEVICE.md)。

## 3. Dolina 宿主扩展接口

### 3.1 挂载与路由

组合入口按 `testlab.mobile` 和服务名 `testlab` 配对。插件持有 GPUI 实体和局部状态，宿主校验安装、项目与权限，转交用户操作和导航。下表中迁出的模块位于本仓库的 [crates/testlab-ui/src/](../crates/testlab-ui/src/)，不依赖 `Context<Workspace>`。

| 旧代码（`crates/dolina/src/` 下） | 插件接收模块 | 只向宿主请求 |
|---|---|---|
| `workspace/test_dashboard.rs`、`test_report_menu.rs` | `dashboard.rs`、`report_menu.rs` | 当前项目、目录授权、路由、任务 |
| `workspace/test_reports.rs`、`test_evidence.rs`、`test_artifacts.rs` | `lib.rs`、`evidence.rs`、`artifacts.rs` | 资源引用、图像解码、文件定位、剪贴板 |
| `workspace/test_comparison.rs` | `comparison.rs` | 返回栈、草稿和引用 |
| `workspace/test_fleet.rs` | `fleet.rs` | 用户操作、权限、异步任务 |
| `workspace/test_project_card.rs`、`test_run_card.rs`、`test_explore_card.rs` | `project_card.rs`、`run_card.rs`、`explore_card.rs` | 消息、来源对话、订阅与生命周期 |
| `workspace/test_status.rs` | `status.rs` | 状态栏位置与激活命令 |
| `extensions/settings/test_environment.rs`、`test_projects.rs` | `projects.rs` 与宿主通用 `service_environment.rs` | 设置页、目录选择、授权、修复任务 |

### 3.2 项目到构建的时序

1. 从宿主调用上下文获取对话项目。页面切换项目只影响当前页面，不能重写原对话或计划的项目。缺少项目时提示选择，禁止从测试服务进程的 cwd 推断。
2. 以主目录和附加目录为候选，去重后询问宿主 Git 接口。插件只在获准目录检查 Playwright 配置、Xcode 工程、Gradle 应用模块和接口工程。没有 Git 时保留本地测试能力，指定版本构建明确说明无法解析。
3. 优先复用已存在的测试工程和记忆绑定。非空业务目录且没有测试配置时，建议独立 `testlab/` 子目录。初始化及安装依赖须单独批准。分仓只要求用户选一次源码目录。选择取消不能产生映射，项目忘记只删关联与展示摘要。
4. 平台候选唯一时自动绑定。多个候选由项目卡片选择。保存项目、角色、仓库标识及相对工程目录。路径失效、目录被替换、越出授权范围时清除该选择并提示。不得跨项目复用同名目录。
5. 交互运行先展开每个仓库的策略，再解析完整提交。一个标签只覆盖部分仓库时展示未匹配的角色并明确其版本。无人值守必须事先批准各仓库策略，缺少任何必需映射直接阻止。记录测试工程版本与未提交内容摘要。
6. 每个不同的仓库与提交使用隔离检出，禁止改用户工作树或拉起 Xcode 界面。制品缓存键覆盖平台、代码、锁文件、构建命令、工具链、架构和构建配置。核对设备上实际安装的制品与本次回执，无法确认则标未知，不能冒用上次结果。

### 3.3 报告定位与消息

每个资源写入项目、运行 ID、平台、逻辑用例键、尝试、步骤与附件 ID。平台和用例构成配对键，重试默认展示最终尝试并提供历史。旧记录先使用稳定元数据，只有唯一匹配才按兼容规则配对。基准和本次各自解析，不共享索引。记录提交、制品摘要、设备、计时来源、金额单位和脱敏证据。

- 差异行先按稳定规则键定位对应断言。时间入口先找该侧失败或阻塞步骤，通过侧按匹配断言、相关业务步骤、用例摘要依次降级。无法确认时不给出伪造定位。
- 点击「问 Agent 这一步」时冻结当前选择，来源对话按 ID 寻址。两次对比产生两个独立引用，分别可点击和鉴权。发送前只改草稿，历史重放不自动请求解释。
- 同一运行的可覆盖状态查询并到原卡片。错误、审批、取消、其他运行以及用户主动展开的明细都可追溯。终态停止轮询，等待模型继续与业务执行状态分开。

<details>
<summary>历史方案 · H1–H9 的候选协议，不用于生成新的 Rust 注册表</summary>

### 3.1 H1 服务扩展点

#### 清单

[宿主清单 Schema](../../../../Dolina/docs/schemas/dolina-plugin-v1.json) 的 `execution` 增加 `"service"`，`contributes` 增加：

```json
"services": {
  "type": "array",
  "maxItems": 1,
  "items": {
    "type": "object",
    "additionalProperties": false,
    "required": ["id", "runtime", "main"],
    "properties": {
      "id": { "$ref": "#/$defs/resourceId" },
      "runtime": { "enum": ["node"] },
      "main": { "$ref": "#/$defs/path" },
      "start": { "enum": ["onDemand", "always"], "default": "onDemand" },
      "background": { "type": "boolean", "default": false },
      "stopTimeoutSeconds": { "type": "integer", "minimum": 1, "maximum": 60, "default": 10 }
    }
  }
}
```

- 每个插件最多一个服务。`main` 在安装快照目录内解析，规范化后越出快照目录就拒绝安装。
- `background: true` 表示服务允许在退出 Dolina 后继续运行未完成的工作。安装审核页单独列出这一项。
- 服务插件可以同时贡献 `skills`、`views`、`messageBlocks`、`statusBarItems`、`slashCommands`。页面和卡片的渲染请求发给服务，代替 Worker。

#### 进程

| 项目 | 规格 |
|---|---|
| 启动命令 | `<检测到的 node> <快照>/<main>`，工作目录为插件数据目录 |
| 环境变量 | 沿用 `Process::spawn_clean` 白名单，另加 `DOLINA_PLUGIN_ROOT`（快照目录）、`DOLINA_PLUGIN_DATA`（插件数据目录）、`DOLINA_PROTOCOL=service/1` |
| 传输 | stdio 逐行 JSON-RPC 2.0，与 Worker 相同，单帧 8 MiB |
| 并发 | 宿主到服务的请求可以并发，最多 32 个未完成请求 |
| 空闲停止 | 宿主侧连接没有未完成请求、没有打开的页面、10 分钟无调用时关闭 stdio。服务收到 EOF 后自行决定退出时机 |
| 崩溃 | 退出码非零或协议错误时，按 1、5、30 秒退避后在下次使用时重启。10 分钟内连续 3 次失败标为“出错”，卡片提供“重试” |
| 停止 | 停用、卸载、更新、撤回项目授权时发送 `lifecycle.stop`，等待 `stopTimeoutSeconds` 后结束进程组 |

#### 协议方法

| 方向 | 方法 | 参数 | 结果 |
|---|---|---|---|
| 宿主 → 服务 | `initialize` | `{ protocolVersion: 1, host: { version, api }, plugin: { id, version }, capabilities: string[] }` | `{ ok: true, tools: true, views: string[] }` |
| 宿主 → 服务 | `tools.list` | `{}` | `{ tools: McpTool[] }`，格式同 MCP `tools/list`，每个工具必须带 `annotations.dolina.category` |
| 宿主 → 服务 | `tools.call` | `{ name, arguments, meta: CallMeta }` | MCP `CallToolResult` |
| 宿主 → 服务 | `tools.cancel` | `{ callId }` | `{}` |
| 宿主 → 服务 | `ui.render`、`ui.action`、`status.render`、`message.render` | 同 Worker，增加 `meta: ViewMeta` | 同 Worker |
| 宿主 → 服务 | `health.check` | `{}` | `{ items: HealthItem[] }` |
| 宿主 → 插件 | [任务协议（提案）](../../../../Dolina/docs/PLUGIN_JOBS.md) | 启动、找回、进度、取消、取结果 | 句柄、游标、摘要、报告引用 |
| 宿主 → 服务 | `project.revoked` | `{ projectId }` | `{}` |
| 宿主 → 服务 | `lifecycle.stop` | `{ reason: "disable" \| "uninstall" \| "update" \| "hostExit" }` | `{}` |
| 服务 → 宿主 | `view.invalidate` | `{ targets: Array<{ kind: "view" \| "card" \| "status"; id: string; ref?: string }> }` | 无 |
| 服务 → 宿主 | `notifications.show`、`storage.*`、`settings.get`、`secrets.get`、`secrets.set` | 同 Worker 宿主 API，按能力检查 | 同 Worker |
| 服务 → 宿主 | `sessions.create` | `{ projectId, agent?: string, prompt: string, references: Reference[] }` | `{ sessionId }`，需要 `agent:launch` 能力 |

```ts
interface CallMeta {
  callId: string;
  projectId: string;          // 宿主给项目的稳定 ID
  projectPath: string;        // 项目目录，服务据此读测试仓库
  sessionId: string;
  turnId: string;
  agent: "codex" | "claude" | "pi" | "opencode" | "gemini";
  grant: { scope: "once" | "session" | "project" | "lease" | "auto"; lease?: string };
}
```

`hostExit` 时服务决定是否继续。`background: false` 的服务必须在超时内退出，否则宿主结束进程组。`background: true` 的服务可以不退出，其处理方式见第 4.1 节。

#### 代码落点

- `plugins/manifest.rs`：解析 `services` 和 `execution: "service"`，路径校验。
- 新增 `plugins/service.rs`：进程托管、退避、停止，复用 `plugins/worker.rs` 的帧读写和宿主 API 分发。
- `plugins/registry.rs`：注册和反注册顺序。
- `sdk/typescript/index.mjs`：新增 `serveService({ tools, views, statusBarItems, messageBlocks, health, automation, lifecycle })`。
- `sdk/typescript/index.d.ts` 和 schema 由 `dolina --plugin-worker-types` 生成，保持现有一致性检查。

#### 测试

离线测试用一个 Node 夹具服务覆盖：启动握手、协议版本不符、崩溃退避、连续失败标为出错、停用时 `lifecycle.stop` 与超时结束、更新替换快照、`main` 越界拒绝、宿主 API 能力拒绝。

### 3.2 H2 服务工具接入工具桥

| 项目 | 规格 |
|---|---|
| 传输 | `extensions::Transport` 增加 `Service { plugin: String }`。工具桥对它调用 `tools.list` 和 `tools.call`，其余流程（项目过滤、停止检查、工具配置变化检查）与 stdio 相同 |
| 工具名 | 对 Agent 暴露为 `<插件服务名>__<工具名>`，与现有 MCP 命名一致 |
| 调用身份 | 宿主生成 `CallMeta`，服务以 `projectId` 作数据隔离 |
| 取消 | 对话点“停止”时，宿主对所有未完成调用发 `tools.cancel`，并拒绝该会话后续调用 |
| 图片结果 | 服务结果中的 `image` 块走 `extensions/images.rs` 的大小处理，不支持图片的 Agent 收到占位文字和附件 ID |
| 包内变量 | 原生清单 `mcpServers` 和 Claude `.mcp.json` 的 `command` 和 `args` 允许 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}`，Claude 格式同时接受 `${CLAUDE_PLUGIN_ROOT}`、`${CLAUDE_PLUGIN_DATA}`。安装生成快照时替换为绝对路径，替换后的路径必须在快照或数据目录内。其他 `${…}` 仍然拒绝 |
| 代码 | `extensions/mod.rs`、`extensions/bridge.rs`、`extensions/catalog.rs` 的 `mcp_transport`、`plugins/manifest.rs` 第 147 行附近的变量检查 |

测试覆盖：跨项目调用拿不到其他项目数据（由夹具服务按 `projectId` 返回）、停用后调用被拒绝、服务重启期间的调用返回可重试错误、变量替换和越界拒绝、`${HOME}` 等其他变量仍被拒绝。

### 3.3 H3 按类别授权

#### 数据

授权和现有 `mcp_write_rules` 一样存在 `Library` 里，新增字段：

```rust
pub(crate) struct CategoryGrant {
    pub project: PathBuf,
    pub plugin: String,
    pub plugin_major: u32,
    pub category: String,          // device / execute / external
    pub qualifier: Option<String>, // external 类别的环境名
    pub tools_fingerprint: String, // 该类别下工具名与输入 schema 的哈希
    pub approved_at: u64,
    pub uses: u64,
}
```

会话级授权只放在内存里的审批状态（`approval::Shared`），会话结束即失效。租约授权也放内存，键为 `(会话, 插件, 类别, 租约 ID)`。

#### 判定顺序

1. 工具类别为 `read`，直接放行。
2. 类别为 `destructive`，每次询问，弹窗只提供“允许这一次”和“拒绝”。
3. 有匹配的租约授权（调用参数里的 `sessionId` 或 `leaseId` 属于一个已放行的租约），放行。
4. 有匹配的会话授权，放行。
5. 有匹配的项目授权，且 `plugin_major` 和 `tools_fingerprint` 与当前一致，放行并计数。
6. 其余情况弹窗，选项为“仅这一次”“本次会话允许”“本项目始终允许”“拒绝”。

服务在结果里返回 `_meta.dolina.grantLease = { id, category }` 时，宿主为当前会话建立租约授权，直到服务推送 `view.invalidate` 中带 `leaseEnded` 或会话结束。`external` 类别按调用参数中的 `environment` 字段作 `qualifier`。

#### 界面

审批弹窗新增两个选项，设置页的“项目批准”列表增加插件类别授权，显示插件、类别、环境、使用次数和撤回按钮。两处都要先改统一原型。

#### 代码与测试

代码在 `extensions/approval.rs`、`extensions/mcp_rules.rs`（或新建 `extensions/category_grants.rs`）、`extensions/bridge.rs` 的 `call`、设置界面。离线测试覆盖每个判定分支、插件主版本升级后重新询问、工具输入 schema 变化后重新询问、撤回立即生效、停止后拒绝、租约结束后重新询问。

### 3.4 H8 健康检查

```ts
interface HealthItem {
  id: string;                         // "xcode"、"agent-device" ...
  title: string;
  state: "ok" | "warning" | "missing" | "unknown";
  detail?: string;
  fix?: { kind: "task"; task: string; title: string } | { kind: "url"; url: string; title: string };
}
```

插件卡片打开时在后台线程调用 `health.check`，结果缓存 30 秒（沿用 `plugins::CHECK_EVERY`）。`task` 类修复调用服务的 `tools.call`，按 `execute` 类别审批。

### 3.5 H4 组件与实时刷新

现有组件树（`dolina_plugin_api/src/ui.rs` 的 `Node`）只有 12 种基础节点，没有输入框，节点也没有 ID。原型里的报告页、运行卡片和设备面板需要以下扩展。GPUI 侧需要的绘制能力应用里都已有实现，H4 主要是把它们做成插件可用的通用组件。

#### 3.5.1 节点

```ts
// 所有节点（含现有 12 种）增加可选 id，同一棵树内唯一。
// 宿主按 id 保留展开、选中、焦点、滚动和动画状态。
interface Keyed { id?: string }

type Tone = "neutral" | "info" | "ok" | "warn" | "bad" | "accent";
type RunState = "pending" | "running" | "passed" | "failed" | "skipped" | "cancelled";
interface StepItem {
  id: string; title: string; state: RunState;
  detail?: string; duration?: string; badge?: string; action?: string;
  children?: StepItem[];              // 平台 → 用例 → 步骤，最多三层
}

type ViewNode = Keyed & (
  | /* 现有 12 种节点 */
  // 布局与交互
  | { type: "grid"; columns: Array<number | "auto" | "fill">; gap?: number; collapseBelow?: number; children: ViewNode[] }
  | { type: "split"; start: ViewNode; end: ViewNode; ratio?: number; collapseBelow?: number; backLabel: string }
  | { type: "card"; tone?: Tone; selected?: boolean; action?: string; children: ViewNode[] }
  | { type: "tabs"; selected: string; tabs: Array<{ id: string; title: string; badge?: string; tone?: Tone; action: string }>; body: ViewNode }
  | { type: "segmented"; selected: string; items: Array<{ id: string; title: string; badge?: string; tone?: Tone; action: string }> }
  | { type: "input"; name: string; value: string; placeholder?: string; submit: string; change?: string; hint?: string }
  | { type: "icon"; name: string; tone?: Tone }
  | { type: "button"; text: string; action: string; icon?: string; variant?: "primary" | "plain"; menu?: Array<{ text: string; action: string; tone?: Tone }> }
  // 数据展示
  | { type: "ring"; passed: number; failed: number; total: number; caption?: string }
  | { type: "segments"; label?: string; detail?: string; count?: string; tone?: Tone; items: Array<{ state: RunState; title?: string }> }
  | { type: "bars"; items: Array<{ id: string; passed: number; failed: number; title: string; current?: boolean; action?: string }> }
  | { type: "stat"; label: string; value: string; detail?: string; action?: string }
  | { type: "timer"; until: string; total: number; warnBelow?: number; endedText: string }
  | { type: "progress"; value?: number; max?: number; label?: string; tone?: Tone }
  // 内容
  | { type: "image"; artifact: string; alt: string; width?: number; frame?: "phone" | "none";
      marks?: Array<{ x: number; y: number; w: number; h: number; tone: Tone; label?: string }>; tap?: { x: number; y: number };
      gallery?: string }
  | { type: "gallery"; items: Array<{ id: string; artifact: string; title: string; caption?: string }>; selected: string; action: string }
  | { type: "steps"; items: StepItem[]; selected?: string; expanded?: string[] }
  | { type: "compare"; label: string; expected: string; actual: string; expectedSource?: string; actualSource?: string; passed: boolean }
  | { type: "table"; columns: Array<{ key: string; title: string; width?: number; align?: "start" | "end" }>;
      rows: Array<{ id: string; cells: Record<string, string | ViewNode>; tone?: Tone; action?: string }> }
  | { type: "code"; language: string; text: string; startLine?: number; highlight?: number[]; source?: { path: string; line: number } }
  | { type: "log"; artifact: string; startLine?: number; search?: string; selected?: number }
  | { type: "http"; method: string; url: string; status: number; duration: string; request?: string; response?: string;
      highlight?: string[]; open?: boolean; action?: string }
  | { type: "link"; text: string; target: { kind: "file"; path: string; line?: number } | { kind: "url"; url: string } | { kind: "view"; view: string; ref?: string } }
);
```

| 规格 | 内容 |
|---|---|
| 未知节点 | 沿用现有规则，显示为 `Unsupported`，旧版宿主打开新插件不会崩溃 |
| `split` | 宽于 `collapseBelow` 时左右并排，窄窗时先显示左侧，选中后显示右侧并给出 `backLabel` 返回 |
| `input` | 宿主持有输入内容，回车触发 `submit`，`change` 节流 200 毫秒。日志搜索的下一处由宿主本地跳转，不回服务 |
| `timer` | 倒计时由宿主本地每秒走一次，服务只在续期或结束时刷新 |
| `image` | `marks` 和 `tap` 用截图像素坐标，宿主按显示尺寸换算。`gallery` 相同的图片可以放大，用 ←→ 翻页，Esc 关闭并把焦点还给原图 |
| `steps` | 宿主处理 ↑↓ 移动、←→ 收起和展开、回车触发 `action` |
| `compare` | 宿主逐字符比较期望和实际，只高亮不同的字符 |
| `http` | `request` 和 `response` 是 JSON 文本，宿主格式化，`highlight` 用 JSON 路径标出字段 |
| 附件 | `image`、`gallery` 和 `log` 用附件 ID，宿主调用服务方法 `artifact.read({ id, range?, maxEdge? })` 取数据，按滚动懒加载 |
| 刷新 | 服务发 `view.invalidate { target, ids? }`，宿主合并后最多每 250 毫秒重新取一次目标的树 |
| 长动作 | `ui.action` 可以返回 `{ pending: { id, label } }`，宿主显示进行中，服务完成后通过 `view.invalidate` 刷新 |
| 限制 | 单棵树 2000 个节点、512 KiB（现有上限 256 KiB 需上调），`table` 最多 500 行，超出时服务分页 |

#### 3.5.2 原型到实现的对照

| 原型里的元素 | 实现 | 复用的现有代码 |
|---|---|---|
| 侧栏「测试」入口、页头和按钮 | 现有 `views` 入口和页面框架，`button` 加 `icon`、`variant` | `plugins/worker_pages.rs` |
| 运行、规则、设备标签，全部、有失败筛选 | `segmented` | 设置页的分段选择 |
| 通过率等四格统计、最近 14 次走势 | `stat`、`bars` | `canvas` 加 `paint_quad` |
| 运行列表的每一行 | `card`、`badge`、`segments` | — |
| 报告的进度环 | `ring` | `pane.rs` 的 `progress_ring`，移到 `widgets.rs` 共用 |
| 三个平台的进度条 | `segments` | — |
| Agent 诊断 | `callout`、`link` | 现有 `Callout` |
| 步骤树和键盘操作 | `steps` | `timeline.rs` 的 `todo_list` 样式 |
| 证据的四个标签 | `tabs` | — |
| 期望和实际的并排对比，不同的数字标红 | `compare` | `StyledText` 高亮 |
| 核对项表格 | `table` | — |
| 代码片段和失败行 | `code` | `review.rs` 的代码行样式 |
| 截图、元素框、点击位置 | `image` 的 `frame`、`marks`、`tap` | `attachments.rs` 的图片解码和缓存，叠加层用 `canvas` |
| 截图胶片条、放大查看 | `gallery` | `attachments.rs` 的图片预览 |
| 接口请求的展开和字段高亮 | `http` | — |
| 日志搜索、高亮、下一处 | `log`、`input` | `uniform_list`、`InputState` |
| 「问 Agent 这一步」 | `button` 的动作返回引用 | 第 3.7 节 H6 |
| 两次对比、规则矩阵 | `grid`、`table`（单元格可放节点）、`segments` | — |
| 设备卡片 | `card`、`image`（`frame: "phone"`）、`progress` | — |
| 加载中 | 宿主在取树期间显示骨架 | — |
| 空状态、附件已清理 | 现有 `EmptyState`、`Callout` | — |
| 窄窗 | `split` 和 `grid` 的 `collapseBelow` | — |
| 运行卡片的各个状态 | 第 3.6 节卡片里用 `segments`、`timer`，运行中那行用扫光 | `running_feedback.rs` 的 `running_line` |
| 探索卡片和租约倒计时 | `image`、`list`、`timer` | — |
| 插件停用时的文字结果 | 第 3.6 节文字回退 | — |
| 按类别审批的四个选项 | 宿主原生，第 3.3 节 H3 | 现有 MCP 审批卡 |
| 状态栏 | 现有 `statusBarItems` | — |
| 安装审核 | 现有安装清单弹窗，加服务和工具类别 | `extensions/settings.rs` |
| 插件卡片的环境检查、修复进度、后台运行、项目授权 | 宿主原生，第 3.4 节 H8、第 3.3 节 H3 | `extensions/settings.rs` |
| 入场、变色、脉动等动效 | 宿主按节点 `id` 处理，见第 3.5.3 节 | `with_animation` |

原型里的手机画面是用 HTML 画的。应用里显示真实截图。

- 报告的截图来自 agent-device 每一步截的图。
- 元素框来自元素的位置和大小（`getElementRect`）。
- 点击位置来自动作记录。
- 设备卡片显示设备状态变化时截的最后一张图，iOS 用 `simctl io screenshot`，Android 用 `adb exec-out screencap -p`，不做实时画面。

#### 3.5.3 性能要求

原型里出现过一个问题，修复进度每次更新都重绘整个设置页，页面一直抖。实现时按以下规则避免。

| 规则 | 内容 |
|---|---|
| 按 id 保留状态 | 节点 `id` 不变就保留它的展开、选中、焦点、滚动和动画进度。只有新出现的 `id` 播放入场动画，已有节点更新时只做过渡，例如色块变色、进度条变宽 |
| 局部刷新 | `view.invalidate` 带 `ids` 时，宿主只重新取并替换对应子树。运行卡片推进一步，只刷新这张卡 |
| 不为走秒刷新 | 倒计时和耗时用 `timer`，由宿主本地走秒。页面内容没变时，服务不发 `view.invalidate` |
| 长内容虚拟化 | 日志和超过 100 行的表格用虚拟列表，只渲染可见行，并按范围向服务读取 |
| 图片 | 按显示尺寸用 `maxEdge` 取图，按附件 ID 缓存解码结果，胶片条只解码缩略图 |
| 指标初值 | M 系列 Mac、release 构建下，报告页一次重绘不超过 8 毫秒。运行卡片持续更新时，Dolina 进程 CPU 占用不超过 5%。页面空闲时不重绘。D3 验收时实测记录，达不到的再调 |

### 3.6 H5 工具结果卡片

- 工具结果带 `_meta.dolina.card = { block: "run", ref: "run-104" }` 时，时间线在该工具调用的位置插入卡片。
- 宿主调用 `message.render({ block, ref, meta })` 获取树，并订阅 `view.invalidate` 中 `kind: "card"` 且 `ref` 相同的刷新。
- 卡片的纯文字回退保存在会话记录里，服务不可用或插件停用时显示文字回退。
- 代码在 `message_blocks.rs`、`timeline.rs`，渲染复用 `plugins/worker_pages.rs`。

### 3.7 H6 引用追问

```ts
interface Reference { title: string; ref: string; summary: string; plugin: string }
```

`ui.action` 返回 `{ composeReference: Reference }` 时，宿主在当前项目的输入框里插入一个引用块（复用 `mention.rs` 的提及样式）。发送时引用展开为：

```text
[Test Lab 引用] 运行 run-104 · iOS · 步骤“按规则核对”
ref: testlab://run-104/case/c9a1/step/s7
摘要: COUPON-001 结算页展示期望 ¥10.00，实际 ¥9.00
```

技能会告诉 Agent 遇到 `testlab://` 引用时用 `run_report` 和 `artifact_get` 读取详情。

### 3.8 H7 定时运行插件任务（提案）

清单、权限和验收见[插件任务方案](../../../../Dolina/docs/PLUGIN_JOBS.md)。宿主保留旧的只读 Agent 计划及 Worker 触发器和完成回调。新计划选择插件任务作为执行主体，按项目保存授权，执行时不创建模型会话。

Test Lab 插件声明 `jobs` 中的 `run`，在插件内适配 `run_start`、`run_status`、`run_cancel` 和 `run_report`，补充按 `requestId` 找回运行。宿主保存计划运行和报告引用。测试服务保存详细证据，记录发起计划和各仓库实际提交。诊断开关由宿主管理。

### 3.9 H9 多 Agent 兼容检查

用已配置的真实模型，每种 Agent 执行同一个脚本化对话：加载技能、调用 `doctor`、调用 `explore_snapshot`（返回带图片的结果）、调用 `run_status` 并等待 30 秒、读取一个 `testlab://` 引用。每一项记录结果、模型名和版本。不支持图片的 Agent 由服务改返回页面树和截图文字描述，服务根据 `CallMeta.agent` 判断。

</details>

## 4. `testlabd` 内部设计

### 4.1 运行服务与执行边界

宿主分配请求键并保存来源，插件验证冻结输入，在事务内登记请求和待执行记录，返回运行 ID。重复请求须核对参数摘要。服务依次做版本解析、构建、租用设备、安装验证、运行、采证、清理和终态提交。纯接口项目跳过移动端环节。两端允许独立失败，报告保留各自的结果。外部命令使用明确的可执行文件、参数数组和受限工作目录，设置截止时间并区分取消、超时与非零退出。

| 事件 | 处理顺序 | 可观察结果 |
|---|---|---|
| 报告器接入 | 核验协议版本、运行令牌、进程归属 | 错误令牌不能写入事件或读取其他运行 |
| 收到步骤 | 按运行与序号事务追加，投影更新后通知 | 重复事件幂等，缺口补读，界面不跳回旧进度 |
| 写入截图 | 校验运行、步骤、大小、类型和脱敏要求，再登记附件 | 失败保留断言，附件单独标缺失 |
| 请求取消 | 持久化意图，停分配，通知子进程，超时只结束本次持有的进程 | 释放设备、收尾并记录取消结果 |
| 重启接管 | 复核请求、进程身份、任务游标、租约与结束事件 | PID 复用不能错杀，未确认的任务不能重发 |

设备锁跨项目按物理标识唯一，持有者区分运行和探索。锁含租约 ID、所有者、到期时间和单调代次。续期、操作和释放都核对代次。超时交接必须先核实旧会话和设备状态。无足够历史时不猜预计释放时间。设备占用卡保留来源入口，结束后显示真实状态。

### 4.2 现有库的迁移映射

基线来自当前插件 `dist/location.mjs`、`dist/runs.mjs` 和 `dist/server.mjs`。项目目录使用实际项目根路径的 SHA-256 定位，库名为 `runs.sqlite`。旧项目搬迁需先显式关联原项目，禁止仅靠文件夹名称合库。

| 旧表或键 | 必须保留 | 验证 |
|---|---|---|
| `runs.id`、`runs.request` | 原运行 ID、唯一请求键、参数、状态与起止时间 | 请求重复不新增运行，旧链接能读 |
| `events(run,seq)` | 顺序、事件体、步骤、尝试与原始断言 | 重建报告后统计、失败定位、耗时一致 |
| `artifacts` | ID、运行、类型、到期时间、可空 BLOB | 有内容核对摘要，空值不恢复，错误与过期分开 |
| `rule_snapshots`、`diagnoses` | 规则内容及摘要、历史诊断和证据归属 | 变更规则不修改旧报告 |
| `run_origins`、`plan_origins` | 对话及计划归属 | 两条同名对话能分别返回，计划不伪造对话 |
| `source_binding`、`platform_sources`、`project_info`、`project_summary` | 项目、目录、角色与工程选择 | 多仓不串项目，失效绑定需重新选择 |
| `devices`、`explorations`、`runtime_options` | 已登记设备、探索历史、运行选项 | 硬件状态重新探测，旧租约不得直接复活 |

### 4.3 切换步骤

1. 对隔离副本先运行模式探测和一致性检查。记录原始表计数、最大事件序号、键集合、抽样报告与每个可读附件的摘要。分类缺失、过期和损坏。只读打开禁止触发旧服务初始化、过期清理或故障恢复。
2. 持久化项目切换状态 `legacy → draining → verified → native`。旧入口冻结新请求。等待活跃运行、探索与清理结束，停旧写者，取得原写锁或等效排他锁。其他窗口读同一状态。锁冲突退出，不能删除活动端点。
3. 在锁内捕获最终增量，执行一致性备份与只读回放。第一版 Rust 兼容旧表和 BLOB。新增结构用独立迁移记录，禁止按旧提案直接重建库。全部校验通过才发布新代次。
4. 交接时注入进程退出，恢复时检查状态、锁与写入水位。未发生新写入时可退回旧快照。已有新写入时先反向验证或补齐增量，无法无损复原时挂只读并保留现场。旧备份不能直接覆盖新记录。
5. 未来服务端数据库通过仓储替换。先将只读影子查询与本地校验，再选择单一写入端。主键加入配置档及项目范围，保留原业务 ID。历史列表用开始时间和运行 ID 组成游标，跨页不重复。此轮不引入生产数据库或双写。

<details>
<summary>历史方案 · Node 中继、旧 SQL 与调度草案，迁移依据是现存库结构和实测样本</summary>

### 4.1 进程结构

```mermaid
flowchart LR
    H["Dolina"] -->|"stdio JSON-RPC"| R["relay.mjs<br/>宿主启动的服务入口"]
    R -->|"Unix 套接字"| S["testlabd 主进程"]
    S -->|"子进程"| P["Playwright Test"]
    P -->|"Unix 套接字 + 运行令牌"| S
    S -->|"子进程"| A["agent-device 服务（每次运行或探索一个）"]
```

- 宿主启动的是中继 `relay.mjs`。它尝试获取 `<数据目录>/testlabd.lock`。拿到锁就在同一进程里启动主服务。拿不到说明已有主进程（例如退出 Dolina 后仍在完成运行的实例），中继就连接 `<数据目录>/testlabd.sock`，原样转发 JSON-RPC。
- 主进程版本号写在锁文件里。中继版本与主进程不同时，中继先发 `lifecycle.stop({ reason: "update" })` 给旧主进程，等它退出后再自己启动主服务。
- 宿主关闭 stdio（Dolina 退出或空闲停止）后，主进程在没有活动运行、没有探索会话、10 分钟无请求时退出。有活动运行就继续，运行结束后再按同样条件退出。
- 停用、卸载、撤回授权时，宿主经中继发 `lifecycle.stop` 或 `project.revoked`，主进程取消相关运行和探索后退出或继续服务其他项目。

### 4.2 套接字协议

- 套接字文件权限 `0600`，位于插件数据目录。
- 中继连接后先发 `hello { role: "relay", version }`。
- 运行器（Playwright 报告器和夹具）连接后发 `hello { role: "runner", runId, token }`，令牌由主进程在启动 Playwright 时通过环境变量 `TESTLAB_RUN_TOKEN` 传入，单次运行有效。
- 帧格式与 stdio 相同，逐行 JSON-RPC。

### 4.3 模块职责

| 模块 | 主要接口 |
|---|---|
| `store` | `openStore(dir)`、`appendEvent(runId, event)`（先写库后返回）、`putArtifact(runId, stepId, kind, stream)`、`purgeExpired()` |
| `devices` | `listDevices()`、`ensureDevice(profile)`、`acquire(deviceId, holder, ttl)`、`release(leaseId)`、`reset(deviceId)` |
| agent-device | prepareDevice、deviceStatus、deviceModule、startRuntime、openDevice |
| `builds` | `cacheKey(appConfig, platform)`、`build(appConfig, platform, onLog)` 返回 `{ buildId, artifactPath }` |
| `runs` | `startRun(input, meta)`、`cancelRun(runId)`、`recover()`、内部状态机 |
| `explore` | 第 5 节 |
| `redact` | `redactHeaders`、`redactJson`、`redactText`，规则来自配置加内置规则 |

### 4.4 SQLite 表

使用 Node 内置 `node:sqlite`。本次已在 Node 26.14.0 实测内存库查询通过；数据库事务、迁移和恢复仍由 C 阶段验证。数据库开启 WAL，主进程是唯一写入者。

```sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY, path TEXT NOT NULL, config_hash TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  state TEXT NOT NULL, trigger TEXT NOT NULL, commit_sha TEXT, dirty INTEGER NOT NULL DEFAULT 0,
  environment TEXT NOT NULL, baseline_run_id TEXT, pid INTEGER, heartbeat_at INTEGER,
  started_at INTEGER NOT NULL, ended_at INTEGER, error_stage TEXT, error_message TEXT,
  UNIQUE (project_id, request_id)
);
CREATE TABLE run_builds (run_id TEXT NOT NULL, app TEXT NOT NULL, platform TEXT NOT NULL, build_id TEXT NOT NULL, source_hash TEXT NOT NULL);
CREATE TABLE run_devices (run_id TEXT NOT NULL, device_id TEXT NOT NULL, platform TEXT NOT NULL, model TEXT, os TEXT);
CREATE TABLE cases (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, file TEXT NOT NULL, title TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]', rules TEXT NOT NULL DEFAULT '[]', screens TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE attempts (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, case_id TEXT NOT NULL, project TEXT NOT NULL,
  attempt_no INTEGER NOT NULL, result TEXT, duration_ms INTEGER, failure_kind TEXT
);
CREATE TABLE steps (
  id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, parent_id TEXT, seq INTEGER NOT NULL, title TEXT NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL, started_at INTEGER, ended_at INTEGER, error TEXT,
  source_file TEXT, source_line INTEGER
);
CREATE TABLE checks (
  id TEXT PRIMARY KEY, step_id TEXT NOT NULL, rule_id TEXT, rule_hash TEXT, label TEXT NOT NULL,
  expected_json TEXT, actual_json TEXT, unit TEXT, passed INTEGER NOT NULL
);
CREATE TABLE observations (id TEXT PRIMARY KEY, step_id TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT, source TEXT NOT NULL);
CREATE TABLE correlations (attempt_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);
CREATE TABLE cleanups (attempt_id TEXT NOT NULL, resource TEXT NOT NULL, state TEXT NOT NULL, error TEXT);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT, step_id TEXT, explore_id TEXT,
  kind TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER, purged INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (run_id, seq));
CREATE TABLE devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, kind TEXT NOT NULL,
  native_id TEXT NOT NULL, owned INTEGER NOT NULL, model TEXT, os TEXT, registered_at INTEGER NOT NULL
);
CREATE TABLE leases (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL UNIQUE, holder_kind TEXT NOT NULL, holder_id TEXT NOT NULL,
  project_id TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE explore_sessions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_ref TEXT NOT NULL, lease_id TEXT, app TEXT NOT NULL,
  platform TEXT NOT NULL, build_id TEXT, state TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE TABLE explore_steps (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_before TEXT, action_json TEXT NOT NULL,
  target_json TEXT, outcome TEXT NOT NULL, wait_json TEXT, note TEXT, snapshot_after TEXT, at INTEGER NOT NULL
);
CREATE TABLE diagnoses (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, case_id TEXT, category TEXT NOT NULL,
  verified_json TEXT NOT NULL, inferred_json TEXT NOT NULL, missing_json TEXT NOT NULL, agent TEXT, session_ref TEXT, at INTEGER NOT NULL
);
CREATE TABLE audit (at INTEGER NOT NULL, project_id TEXT, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT);
CREATE TABLE schema_version (version INTEGER NOT NULL);
```

`leases.device_id` 的唯一约束保证一台设备只有一个租约。`runs` 的 `(project_id, request_id)` 唯一约束配合 `request_hash` 实现去重和参数冲突判断。

诊断由 `diagnosis_save` 写入 `diagnoses` 表。该工具属于“执行”类，只写 Test Lab 自己的记录，已加入总体设计第 7.1 节。

### 4.5 调度

- 队列按创建时间排序。一次运行需要的设备按平台项目确定，例如 `ios` 项目需要一台 `ios-sim`。
- 调度器每次有事件（新运行、租约释放、设备就绪）时扫描队列，为排在最前面且所需设备都可租用的运行一次性租下全部设备，避免两个运行各拿一半设备互相等待。
- `api` 项目不需要设备，运行可以和设备运行并行。全局并发上限默认等于 CPU 核数的一半。
- 探索租约和运行租约在同一张表里竞争。探索会话占着设备时，运行在 `queued` 状态的事件里写“等待探索会话 <ID> 释放 iPhone 模拟器”。

### 4.6 构建缓存键

```text
sha256(
  "v1",
  git ls-files -s 的输出,                    # 跟踪文件的对象哈希
  git diff HEAD 的输出,                      # 未提交改动
  未跟踪且未忽略文件的路径与内容哈希,
  依赖锁文件内容（Package.resolved、Podfile.lock、gradle 锁文件、libs.versions.toml）,
  工具链（xcodebuild -version 或 Gradle 与 JDK 版本）,
  构建参数（scheme、configuration、gradleTask、目标平台）
)
```

App 源码目录不是 Git 仓库时，退回对源码目录下全部文件（排除构建输出目录）计算内容哈希。产物放在 `cache/builds/<缓存键前 16 位>/`，保留最近 5 个。

### 4.7 运行启动步骤

1. 校验输入，查 `(project_id, request_id)`。已存在且 `request_hash` 相同，返回原 runId 并标 `deduplicated: true`。哈希不同，返回 `REQUEST_CONFLICT`。
2. 写 `runs` 行，状态 `queued`，记录 commit 和 dirty。
3. 调度器租到设备后进入 `building`。按缓存键查找构建，未命中就构建，日志写附件。
4. 进入 `preparing`。启动或复用设备，安装构建，准备 agent-device SDK 和隔离会话。
5. 进入 `running`。启动 `npx playwright test`，参数包括项目、选择条件、`--reporter=@dolina/testlab/reporter`。环境变量传 TESTLAB_RUN_ID、TESTLAB_DEVICE_SDK、TESTLAB_DEVICE_STATE_DIR 和目标设备标识。
6. Playwright 退出后进入 `collecting`。切取设备日志、停止录屏、按通过与否决定保留哪些附件，生成汇总。
7. 写终态，释放租约，推送卡片刷新。

### 4.8 取消与恢复

- 取消：设置 `cancelling`，对 Playwright 进程组发 `SIGINT`，30 秒后仍未退出就发 `SIGKILL`。数据工厂的清理在 Playwright 的夹具拆卸阶段执行，`SIGKILL` 时清理未完成的资源在 `cleanups` 中记为 `skipped`，报告列出。
- 主进程每 5 秒更新活动运行的 `heartbeat_at`。
- 主进程启动时，对状态在 `building`、`preparing`、`running`、`collecting` 的运行：检查 `pid` 是否存在且命令行匹配。存在就重新接收该运行的套接字连接（报告器断线后每秒重连，最多 60 秒）。不存在就标 `interrupted`，释放租约。

</details>

## 5. 探索实现

### 5.1 流程

```mermaid
sequenceDiagram
    participant AG as Agent
    participant D as testlabd
    participant AP as agent-device
    AG->>D: explore_start
    D->>D: 租设备、准备构建
    D->>AP: 建立会话
    D->>AP: capture.snapshot + 截图
    D-->>AG: 快照 s1
    AG->>D: explore_act(s1, tap e12)
    D->>AP: 用 e12 的最佳定位器查找并点按
    D->>AP: 等待页面稳定，取新页面树
    D-->>AG: outcome + 快照 s2
    AG->>D: explore_export
    D-->>AG: 代码草稿
    AG->>D: explore_control(end)
```

### 5.2 页面树、定位与回放

直接消费 agent-device 的结构化快照。过滤系统栏、隐藏元素与无效尺寸。对可见元素统计 identifier、label 和 text，保留唯一定位结果，每次最多返回 200 项。输入控件只使用稳定标识。下一步操作前用最新快照重新解析，歧义时返回新快照。租约、动作预算、不确定写入和草稿导出规则见[移动测试](TEST_LAB_DEVICE.md)。

## 6. 测试套件 API

### 6.1 包入口

| 入口 | 导出 |
|---|---|
| `@dolina/testlab` | `test`、`expect`、`defineScreen`、`defineFactory`、`defineFlow` |
| `@dolina/testlab/config` | `defineTestLab` |
| `@dolina/testlab/reporter` | 默认导出 Playwright 报告器 |
| `testlab` 命令 | `run`、`doctor`、`gen api`、`import`、`list` |

### 6.2 配置类型

```ts
interface TestLabConfig {
  apps: Record<string, {
    ios?: { source?: string; artifact?: string; build?: { project?: string; workspace?: string; scheme: string; configuration?: string };
            bundleId: string; launchArgs?: string[] };
    android?: { source?: string; artifact?: string; build?: { gradleTask: string; output: string };
                appPackage: string; appActivity: string; launchArgs?: Record<string, string> };
  }>;
  environments: Record<string, {
    baseURL: string;
    allowWrites: boolean;
    headers?: Record<string, string>;
    secrets?: Record<string, `secret:${string}`>;
    databases?: Record<string, { driver: "mysql" | "postgres"; url: `secret:${string}` }>;
    logs?: { splunkIndex?: string };
  }>;
  devices: Record<string, {
    platform: "ios" | "android";
    kind: "simulator" | "emulator" | "real" | "remote";
    model?: string; os?: string; avd?: string; udid?: string; serial?: string;
    remote?: { url: string; capabilities?: Record<string, unknown> };
  }>;
  projects: Array<{ name: string; testDir: string; testIgnore?: string | string[]; app?: string; device?: string; timeout?: number; retries?: number }>;
  evidence?: { screenshot?: "every-step" | "on-failure" | "off"; pageSource?: "on-failure" | "every-step" | "off";
               video?: "retain-on-failure" | "off"; deviceLog?: "on-failure" | "always" | "off" };
  redact?: { headers?: string[]; fields?: string[]; patterns?: string[] };
  defaults?: { waitTimeout?: number; pollInterval?: number; appLaunch?: "relaunch" | "reset" | "reuse" };
}
```

`artifact` 指向现成的 `.app` 或 `.apk`，提供时跳过构建。`defaults` 的初值为 `waitTimeout: 10000`、`pollInterval: 250`、`appLaunch: "relaunch"`，S0 样本支持沿用该等待预算，详见第 12 节。

### 6.3 页面对象

```ts
type Locator = string | { ios?: string; android?: string };
declare function defineScreen<K extends string>(name: string, elements: Record<K, Locator>): ScreenDef<K>;

interface Screen<K extends string> {
  tap(key: K, options?: { timeout?: number }): Promise<void>;
  longPress(key: K, options?: { durationMs?: number }): Promise<void>;
  type(key: K, text: string, options?: { clear?: boolean; submit?: boolean; secret?: boolean }): Promise<void>;
  read(key: K, options?: { timeout?: number; attribute?: "label" | "value" | "text" }): Promise<string>;
  waitFor(key: K, options?: { state?: "visible" | "gone" | "enabled"; timeout?: number }): Promise<void>;
  isVisible(key: K): Promise<boolean>;
  scrollTo(key: K, options?: { direction?: "up" | "down"; maxSwipes?: number }): Promise<void>;
  count(key: K): Promise<number>;
  element(key: K): Promise<Awaited<ReturnType<Device['waitFor']>>>;
}
```

- 每个方法先按 `waitTimeout` 等待元素出现，失败时抛 `LocatorError`，报告器据此把失败归为 `locator`，并附当前页面树和按 5.4 节算出的相似候选元素。
- `type` 的 `secret: true` 让报告只记录“已输入 N 个字符”。
- 当前平台没有定位器时，方法抛错并提示补全页面定义。

### 6.4 `app` 夹具

```ts
interface AppFixture {
  platform: "ios" | "android";
  launch(options?: { deepLink?: string; reset?: boolean }): Promise<void>;
  relaunch(): Promise<void>;
  background(seconds: number): Promise<void>;
  openDeepLink(url: string): Promise<void>;
  acceptAlert(buttonText?: string): Promise<void>;
  dismissAlert(buttonText?: string): Promise<void>;
  screen<K extends string>(def: ScreenDef<K>): Screen<K>;
  webview<T>(fn: () => Promise<T>): Promise<T>;   // 切到 WebView 上下文执行后切回
  screenshot(name?: string): Promise<void>;
  driver: Device;
}
```

会话按 worker 复用。每个测试开始时按 `defaults.appLaunch` 处理：`relaunch` 结束并重启 App，`reset` 清除 App 数据后启动，`reuse` 保持现状。

### 6.5 `lab` 夹具

```ts
interface LabFixture {
  step<T>(title: string, fn: () => Promise<T> | T): Promise<T>;
  observe<T>(label: string, value: T, options: { source: "ui" | "api" | "db" | "log"; unit?: string }): T;
  check(input: { rule?: string; label: string; expected: unknown; actual: unknown; unit?: string;
                 compare?: "equal" | "contains" | "approx" | ((expected: unknown, actual: unknown) => boolean) }): boolean;
  correlate(key: string, value: string): string;
  rule(id: string): { title: string; status: "confirmed" | "pending"; hash: string;
                      examples(filter?: Record<string, string>): Array<Record<string, string>> };
  attach(name: string, body: string | Buffer, contentType: string): Promise<void>;
  id(stableId: string): void;
  runId: string;
}
```

- `step` 包装 Playwright 的 `test.step`，同时发送第 7 节的步骤事件，记录源码位置。
- `check` 是软断言。失败时记录并让测试最终失败，后续代码照常执行。返回值是是否通过。
- 规则状态为 `pending` 时，`check` 的失败在报告里标“期望待确认”，测试结果仍记为失败。
- `correlate` 的值进入报告和事件，Agent 用来查日志和数据库。

### 6.6 `api` 夹具

- 类型是 Playwright `APIRequestContext`，`baseURL`、`headers` 和认证来自当前环境。
- 包装层记录每次请求的接口事件，按 `redact` 规则脱敏，响应体超过 64 KiB 时只存摘要和附件。
- 环境 `allowWrites: false` 时，`POST`、`PUT`、`PATCH`、`DELETE` 直接抛 `ENV_WRITE_FORBIDDEN`。
- 自动读取响应头 `x-trace-id`、`traceparent` 作为关联键 `traceId`，头名可配置。
- `api.clients.<名称>` 是 `testlab gen api` 生成的类型化客户端，底层用同一个上下文。

### 6.7 `data` 夹具与 `defineFactory`

```ts
declare function defineFactory<Args, Resource>(def: {
  name: string;
  create(ctx: { api: ApiFixture; db: DbFixture; lab: LabFixture; env: EnvFixture }, args: Args): Promise<Resource>;
  find?(ctx: { api: ApiFixture; lab: LabFixture }, args: Args, correlation: Record<string, string>): Promise<Resource | null>;
  cleanup?(ctx: { api: ApiFixture; lab: LabFixture }, resource: Resource): Promise<void>;
}): Factory<Args, Resource>;

interface DataFixture {
  create<Args, Resource>(factory: Factory<Args, Resource>, args: Args): Promise<Resource>;
}
```

- `create` 超时或网络错误时，如果工厂提供了 `find`，先用已记录的关联键查找，找到就当作已创建，找不到再重试一次。
- 创建成功的资源登记到当前测试，测试结束按创建的逆序调用 `cleanup`，每项结果发清理事件。清理失败不改变测试结论。

### 6.8 `db` 与 `env` 夹具

- `db.query(name, sql, params)` 使用环境中的数据库配置，连接以只读会话打开（MySQL `SET SESSION TRANSACTION READ ONLY`，Postgres `default_transaction_read_only = on`），语句以 `SELECT` 或 `WITH` 开头才执行。
- `env.name`、`env.baseURL`、`env.secret(name)`。密钥值不进入报告。

### 6.9 CLI

| 命令 | 作用 |
|---|---|
| `testlab run [--project p] [--grep g] [--tag t] [--env e] [--out dir] [--repeat n]` | 不依赖 `testlabd` 运行，输出结果目录，退出码 0、1、2 |
| `testlab doctor` | 与服务的 `doctor` 相同的检查 |
| `testlab gen api --from api/openapi/orders.yaml --name orders` | 生成 `api/clients/orders.ts` |
| `testlab list [--json]` | 列出用例、标签、规则引用 |
| `testlab import <dir>` | 校验 CI 结果目录格式，供 `run_import` 使用 |

## 7. 运行器事件协议

报告器和夹具通过套接字向 `testlabd` 发送事件。CI 模式写入结果目录的 `events.jsonl`，格式相同。每条事件带 `runId`、`seq`（发送方递增）、`at`。

| 事件 | 主要字段 |
|---|---|
| `run.begin` | `projects`、`totalCases`、`playwrightVersion`、`kitVersion` |
| `case.begin` | `caseId`、`title`、`file`、`line`、`project`、`attempt`、`tags`、`rules` |
| `step.begin` | `stepId`、`parentId`、`title`、`kind`（`lab`、`screen`、`api`、`data`、`hook`）、`file`、`line` |
| `step.end` | `stepId`、`state`、`error`（消息、栈、分类） |
| `observe` | `stepId`、`label`、`value`、`source`、`unit` |
| `check` | `stepId`、`rule`、`ruleHash`、`label`、`expected`、`actual`、`unit`、`passed` |
| `correlate` | `key`、`value` |
| `api.call` | `stepId`、`method`、`url`（脱敏）、`status`、`durationMs`、`requestSummary`、`responseSummary`、`artifactId` |
| `artifact` | `stepId`、`kind`、`name`、`path`（相对运行目录）、`contentType`、`bytes` |
| `cleanup` | `resource`、`state`、`error` |
| `case.end` | `caseId`、`attempt`、`result`、`durationMs`、`failureKind` |
| `run.end` | `status`（Playwright 汇总）、`durationMs` |

失败分类规则：

| 分类 | 判定 |
|---|---|
| `assertion` | `check` 失败或 `expect` 失败 |
| `locator` | `LocatorError` |
| `timeout` | 等待超时、测试超时 |
| `appCrash` | 会话报告 App 不在前台且设备日志出现该 App 的崩溃记录 |
| `setup` | 数据工厂、登录等 `hook` 或 `data` 步骤失败 |
| `infrastructure` | agent-device 会话断开、设备掉线、套件内部错误 |

附件文件由夹具直接写到运行目录，事件只带路径，主进程收到后校验路径在运行目录内，计算哈希并入库。

## 8. 技能正文

### 8.1 `SKILL.md`

下方为早期测试工程写作样本。实际运行需按安装版本的技能和工具发现结果调用。新版本只允许使用 [工具清单](TEST_LAB_DESIGN.md#71-工具清单) 中已开放的工具。业务源码默认只读。

```md
---
name: testlab
description: 用 Test Lab 为移动 App、接口和跨系统流程设计、编写、运行和诊断自动化测试。用户要求测试某个需求、补用例、跑回归、分析测试失败或搭建测试工程时使用。
---

# Test Lab

## 开始之前
1. 调用 `testlab__project_inspect`。返回 `SETUP_REQUIRED` 时按结果里的修复动作处理，缺 agent-device 等组件时调用 `testlab__doctor`。
2. 当前项目没有 `testlab.config.ts` 时，读 `references/project-setup.md`，用 `testlab__project_init` 搭工程。
3. 用户给出 `testlab://` 引用时，先用 `testlab__run_report` 和 `testlab__artifact_get` 读取。

## 设计测试
1. 找依据：需求、禅道条目、接口文档、App 源码。期望写进 `rules/`，标明来源。依据冲突且影响期望时，只问用户这一个问题。
2. 选层级：计算和边界用接口测试，展示和交互用 UI 测试，跨端一致性用少量完整流程。在回复里说明选择。
3. 已有页面定义时直接写代码。陌生页面先探索，读 `references/exploring.md`。

## 写代码
读 `references/writing-tests.md`。断言用 `lab.check` 并引用规则。造数用 `defineFactory` 并实现清理。每个用户可见的阶段包一层 `lab.step`。

## 运行
1. 用 `testlab__run_start`，`requestId` 用本次任务的描述加序号，重试同一请求时保持不变。
2. 按启动或重跑回执中的 `nextForResult` 调用工具。活动运行传 `waitFor: "completion"`，30 秒后仍在运行就沿用相同参数等待。按步骤分析中间事件时使用事件游标。
3. 运行结束后用 `testlab__run_report` 读失败。

## 诊断
读 `references/triage.md`。结论分成已验证、推断、缺少的证据，用 `testlab__diagnosis_save` 保存。

## 禁止
- 为了通过测试修改规则期望，除非用户给出新依据。
- 把一次重试通过说成稳定。
- 未经用户确认写禅道或修改共享环境。
- 在 `allowWrites: false` 的环境发写请求。
- 直接用其他工具操作 Test Lab 已租用的设备。
```

### 8.2 参考文档要点

| 文件 | 必须包含 |
|---|---|
| `project-setup.md` | 从 Xcode 工程读 bundle id 和 scheme 的方法，从 Gradle 读 applicationId、变体、启动 Activity 的方法，`project_init` 后的检查清单，可测性修改规范（SwiftUI `.accessibilityIdentifier`、UIKit `accessibilityIdentifier`、Compose `Modifier.testTag` 加根部 `testTagsAsResourceId`、View `android:id` 或 `contentDescription`），标识命名规则 `<页面>.<元素>` |
| `writing-tests.md` | 套件 API 速查、定位器优先级、等待规则（禁止固定 sleep）、平台差异写法、数据工厂与清理、规则引用、一个完整示例 |
| `exploring.md` | 快照字段含义、引用只在本快照有效、`stale` 和 `unknown` 的处理、`needsTestId` 的处理、预算、导出后需要补的内容 |
| `api-and-flows.md` | OpenAPI 生成客户端、传输层和业务层分开断言、`expect.poll` 写法、跨系统流程模板、数据库只读核对 |
| `triage.md` | 按失败分类的排查顺序，Splunk 查询模板（索引、时间窗口取步骤时间前后 2 分钟、traceId），QueryCraft 查询模板，Bug 草稿模板（标题、环境、构建、步骤、期望、实际、证据、运行链接），写外部系统前的确认话术 |

## 9. Demo Shop 需求说明

历史夹具定义。本轮直接使用已有源码和报告，禁止通过修改业务逻辑让插件验收通过。

### 9.1 用途

Test Lab 自身的验收夹具，覆盖登录、列表、详情、购物车、结算、订单、系统弹窗、WebView、Compose 和 View 混合页面，后端可以注入缺陷。

### 9.2 页面

| 页面 | iOS（SwiftUI） | Android | 关键元素标识 |
|---|---|---|---|
| 登录 | 手机号、验证码（固定 `000000`）、登录按钮 | Compose | `login.phone`、`login.code`、`login.submit` |
| 首页商品列表 | 30 个商品的列表 | View（RecyclerView） | `home.list`、`product.cell.<sku>` |
| 商品详情 | 价格、加购按钮 | Compose | `product.price`、`product.addToCart` |
| 购物车 | 商品行、数量加减、去结算 | View | `cart.item.<sku>`、`cart.plus.<sku>`、`cart.checkout` |
| 结算 | 商品金额、优惠、应付、提交 | Compose | `checkout.subtotal`、`checkout.discount`、`checkout.payable`、`checkout.submit` |
| 订单结果 | 订单号、实付 | Compose | `order.number`、`order.paid` |
| 活动规则 | WebView 打开后端的 H5 页面 | WebView | 网页内 `#rule-title` |
| 通知权限 | 首次进入首页请求通知权限 | 系统弹窗 | 系统控件 |

深链：`demoshop://product/<sku>`、`demoshop://cart`、`demoshop://checkout`。

### 9.3 后端接口

后端用 Node 实现，内存存储，`npm start` 在 4010 端口启动，附 OpenAPI 文档。

| 接口 | 说明 |
|---|---|
| `POST /auth/login` | 手机号加验证码，返回令牌 |
| `GET /products`、`GET /products/{sku}` | 商品 |
| `GET /cart`、`PUT /cart/items/{sku}` | 购物车 |
| `POST /orders/quote` | 结算试算，返回商品金额、优惠、应付，单位分 |
| `POST /orders` | 下单，返回订单号 |
| `GET /orders/{orderNo}` | 订单详情，含 `discountCents`、`status` |
| `POST /test-support/users` | 造用户，`type` 为 `new` 或 `returning` |
| `PUT /test-support/users/{id}/cart` | 直接设置购物车金额 |
| `DELETE /test-support/users/{id}` | 清理用户及其订单 |
| `PUT /test-support/faults` | 设置缺陷开关 |

所有响应带 `x-trace-id`，后端把请求日志写到 `logs/app.log`，每行含 traceId，模拟 Splunk 的查询对象。

### 9.4 业务规则

- `COUPON-001`：新用户首单，商品金额满 5000 分，抵扣 1000 分。
- `COUPON-002`：老用户没有首单券。
- `PRICE-001`：应付等于商品金额减优惠，不低于 1 分。

### 9.5 缺陷开关

| 开关 | 效果 | 用于验证 |
|---|---|---|
| `iosDiscountFormat` | 后端返回字段让 iOS 客户端按错误小数位展示，显示 ¥9.00 | UI 与接口不一致的诊断 |
| `thresholdOffByOne` | 门槛判断写成大于 5000 | 接口边界用例 |
| `slowQuote` | 试算接口延迟 4 秒 | 等待与超时 |
| `orderTimeoutButCreated` | 下单请求超时但订单已生成 | 结果未知时的核实逻辑 |
| `renameSubmit` | 客户端把提交按钮标识改成 `checkout.pay`（通过启动参数） | 定位失效与修复建议 |

iOS 和 Android 客户端在启动参数 `-faults <列表>` 或 Intent extra `faults` 中读取客户端侧开关。

### 9.6 仓库与构建

```text
demo-shop/
├── backend/          # npm start
├── ios/              # DemoShop.xcodeproj，scheme DemoShop，最低 iOS 18
└── android/          # Gradle，变体 qaDebug，最低 API 28，Compose 页面开启 testTagsAsResourceId
```

## 10. 界面原型清单

以 [统一原型](../../../../Dolina/design/dolina-prototype.html) 的 `TL_SCENES` 为准，当前共 27 项。表格列出每项的完整验收条件。已完成的独立原生界面验收范围见[集成核对](../../../../Dolina/docs/PLUGIN_INTEGRATION_REVIEW.md#2026-12-12-服务配套的原生界面)，离屏模拟验收不能证明真实设备或服务商行为。[已有记录](TEST_LAB_UI_ACCEPTANCE.md) 可作回归参照，不能代替新版原生插件的验收。

### 10.1 每项的共同要求

- 只用一个隔离的 Dolina 验收实例。逐一打开原型链接，先操作出动态状态，再在实际应用中复现。同窗至少走 1440 × 900 和 780 × 760，另测分屏、内容区阈值两侧、浅深色和减少动效。
- 检查边距、字号、颜色、图标、内容截断和对齐。覆盖鼠标、键盘、悬停、焦点、加载、错误、取消、重试和返回。新菜单或弹窗不预选操作，未明确选择时 Enter 不执行。关闭后焦点返回来源。
- 动画录屏或连续帧核对起止、方向和缓动。原型 `--ease` 为 `cubic-bezier(.2,.8,.2,1)`，进度宽度 450 ms，分组箭头 200 ms，折叠 240 ms，证据入场 180 ms ease-out。探索卡按内容容器 620 px、项目目录行按容器 560 px 检查两侧，不能仅按窗口宽度判断。
- 每行记录构建摘要、项目、数据来源、模型方式、两种窗口尺寸、键盘及动画证据、结论和复验链接。结论允许通过、差异、阻塞、未测。离线页面测试可定位问题，不能替代桌面操作。

### 10.2 原型逐项对照

| 序号 | 原型入口 | 操作与通过条件 |
|---|---|---|
| 01 | [报告 · 失败步骤](../../../../Dolina/design/dolina-prototype.html?testlab=report#testlab-report) | 展开平台和用例，方向键移动，切换对比、截图、接口和日志。失败标记、实际值与当前步骤一致。 |
| 02 | [运行列表](../../../../Dolina/design/dolina-prototype.html?testlab=runs#testlab-runs) | 切换筛选，打开历史运行并返回，检查活动行进度、列表滚动和当前筛选。刷新不重播整张图。 |
| 03 | [还没有运行](../../../../Dolina/design/dolina-prototype.html?testlab=empty#testlab-empty) | 在空项目分别点写用例和看设备。前者仅生成草稿，后者进入设备页，计数为零。 |
| 04 | [加载中](../../../../Dolina/design/dolina-prototype.html?testlab=loading#testlab-loading) | 延迟快照并切换项目。骨架占位稳定，旧响应不能替换新项目，隐藏后停止动画。 |
| 05 | [两次对比](../../../../Dolina/design/dolina-prototype.html?testlab=compare#testlab-compare) | 展开不变、失败转通过和金额差异。分别点两侧耗时、看当次证据并返回。保持展开、焦点和滚动。 |
| 06 | [按规则](../../../../Dolina/design/dolina-prototype.html?testlab=rules#testlab-rules) | 切换规则，检查各平台结果和趋势。失败单元跳到关联运行，缺数据不当作通过。 |
| 07 | [附件已清理](../../../../Dolina/design/dolina-prototype.html?testlab=purged#testlab-purged) | 在附件已清理的步骤打开截图再回对比。显示保留说明，原断言和诊断仍可查。 |
| 08 | [窄窗](../../../../Dolina/design/dolina-prototype.html?testlab=narrow#testlab-narrow) | 宽窗选中步骤后收窄，进入证据再返回列表，放宽仍是同一步。键盘操作和滚动无跳变。 |
| 09 | [设备](../../../../Dolina/design/dolina-prototype.html?testlab=devices#testlab-devices) | 检查占用、空闲、启动、离线和添加菜单。运行和探索各点回真实来源，结束后恢复空闲。 |
| 10 | [重置确认](../../../../Dolina/design/dolina-prototype.html?testlab=reset#testlab-reset) | 仅用隔离的受管模拟器。打开后 Enter 不执行，Esc 取消，再确认一次。使用中和未受管设备拒绝重置。 |
| 11 | [运行卡片 · 实时](../../../../Dolina/design/dolina-prototype.html?testlab=run#testlab-run) | 用真实运行事件推进多平台进度。卡片原位更新，点击取消并核对资源释放，结束后不再轮询。 |
| 12 | [运行卡片 · 各状态](../../../../Dolina/design/dolina-prototype.html?testlab=cards#testlab-cards) | 逐个观察排队、构建、运行、取消、完成、失败、出错和中断。报告和重跑按钮只对可用状态生效。 |
| 13 | [探索](../../../../Dolina/design/dolina-prototype.html?testlab=explore#testlab-explore) | 执行点击、输入和读取。坐标映射跟随截图方向，横竖屏等比，敏感输入脱敏，步骤耗时随真实事件更新。 |
| 14 | [探索快到期](../../../../Dolina/design/dolina-prototype.html?testlab=expiring#testlab-expiring) | 用可控时钟跨过预警点，检查提示、倒计时与续期。旧租约回调不能改新会话。 |
| 15 | [探索已结束](../../../../Dolina/design/dolina-prototype.html?testlab=explored#testlab-explored) | 结束后释放设备，检查轨迹、代码草稿和重新导出。零动作时不捏造成功步骤或输出调试文本。 |
| 16 | [审批 · 执行](../../../../Dolina/design/dolina-prototype.html?testlab=approve#testlab-approve) | 核对项目、工具、命令与参数，分别拒绝和仅允许一次。修改参数后必须重验。 |
| 17 | [审批 · 外部](../../../../Dolina/design/dolina-prototype.html?testlab=approve-ext#testlab-approve-ext) | 使用模拟服务检查目标环境、请求方法和脱敏参数，拒绝后模拟服务收到零次请求。 |
| 18 | [审批 · 破坏](../../../../Dolina/design/dolina-prototype.html?testlab=approve-destroy#testlab-approve-destroy) | 检查删除对象和影响范围，不提供永久允许。取消、Enter 与确认三条路径分别核对。 |
| 19 | [从步骤追问](../../../../Dolina/design/dolina-prototype.html?testlab=ask#testlab-ask) | 分别从单步和对比页追问。保留原草稿、绑定来源对话，双引用顺序正确，不自动发送。 |
| 20 | [引用已发送](../../../../Dolina/design/dolina-prototype.html?testlab=sent#testlab-sent) | 发送后分别点回两份历史断言，验证跳到各自运行、尝试和截图，停用后能阅读摘要。 |
| 21 | [首次在项目里测试](../../../../Dolina/design/dolina-prototype.html?testlab=project#testlab-project) | 从项目对话首次检查，确认目录、工程与平台正确。全局聊天不自动选择最近项目。 |
| 22 | [分仓 · 关联源码](../../../../Dolina/design/dolina-prototype.html?testlab=source#testlab-source) | 分仓时打开目录选择器，取消无变化，选中后重开复用。忘记映射不删除运行历史。 |
| 23 | [多目录项目](../../../../Dolina/design/dolina-prototype.html?testlab=multi#testlab-multi) | 在多目录项目核对分支、提交、标签和普通目录。切换会话不沿用别的项目选择。 |
| 24 | [多目录 · 选工程](../../../../Dolina/design/dolina-prototype.html?testlab=multi-pick#testlab-multi-pick) | 同一平台有两个候选时先阻止执行。明确选择后重开、验证制品来源，目录失效后重新选择。 |
| 25 | [安装审核](../../../../Dolina/design/dolina-prototype.html?testlab=install#testlab-install) | 旧包安装与更新核对项目、会话、代码和权限。原生版复核随宿主交付的身份与授权，不显示虚假独立安装过程。 |
| 26 | [插件卡片与授权](../../../../Dolina/design/dolina-prototype.html?testlab=plugin#testlab-plugin) | 检查插件开关、环境、后台授权和记住的项目。撤权后旧句柄失效，重新启用不自动扩大权限。 |
| 27 | [环境修复中](../../../../Dolina/design/dolina-prototype.html?testlab=fixing#testlab-fixing) | 分别执行取消、修复失败和成功复查。只更新对应行，滚动与焦点保持，未完成的产物不能标为就绪。 |

### 10.3 跨场景状态补测

| 界面 | 必须包含的状态 |
|---|---|
| 插件安装审核 | 旧包复核服务及工具类别。原生版复核构建来源、启停、权限与后台运行说明 |
| 审批弹窗 | 四个选项、破坏类只有两个选项、外部类显示环境名 |
| 设置中的项目授权 | 类别授权列表、撤回 |
| 插件卡片 | 环境检查的通过、警告、缺失、修复进行中 |
| 运行卡片 | 排队（显示在等谁）、构建中、运行中、全部通过、有失败、出错、取消中、已取消、中断、服务不可用时的文字回退 |
| 探索卡片 | 进行中（截图、动作列表、租约剩余时间）、快到期提醒、已结束 |
| 报告工作区 | 运行列表、空状态、加载、单次报告（步骤树、对比、截图放大、接口记录、日志搜索）、两次运行对比、按规则视图、附件已清理、窄窗布局 |
| 设备面板 | 空闲、使用中（持有者）、启动中、离线、重置确认 |
| 状态栏 | 无任务时隐藏、运行中计数、有失败 |
| 引用块 | 输入框中的引用、发送后在消息里的样式 |

每个界面同时给出键盘操作、焦点顺序和动效（卡片进度更新、步骤展开收起）。新打开的弹窗和面板初始焦点放在容器上。

## 11. 验收用例清单

模型方式：离线指不调用模型，模拟指用模拟模型或模拟服务，真实指已配置的真实模型。每条记录写明环境、设备、后端是否为 Demo Shop 真实运行。

### 原生迁移专测（待执行）

| 场景 | 方法 | 核对点 |
|---|---|---|
| L0 旧库回放 | 离线，隔离库 | 同一数据分别经旧读取器和 Rust 读取器，比较状态、键、事件、附图、来源和清理结果 |
| L1 无运行环境 | 离线，不提供 Node 或 agent-device | 历史列表与对比可开，运行时才提示环境缺失。测冷启动、进程和 60 秒静止页 |
| L2 证据定位 | 离线回放两份原报告 | iOS 两次通过，基准 29.0s、本次 21.8s。Android 21.2s 登录超时，9.5s 结算通过。分别核对截图、优惠 10 元、应付 40 元。数字仅用于指定历史夹具 |
| L3 追问 | 隔离对话，真实模型最小验证 | 发送双引用后能分别回跳，模型仅凭授权的两份证据解释差异，日志无状态查询刷屏 |
| L4 自动分层 | 真实模型发起，真实 Playwright、接口、iOS 和 Android 模拟器 | 用总体设计 §3.2 的自然语言指令。核对接口返回、两张提交前截图、订单号与最终金额，测试执行期间不调用模型 |
| L4 版本与调度 | 本机临时仓库、真实构建和执行，无模型 | 固定标签与 HEAD 各一次，核对各端提交、安装制品和对比页。再断开模型做一次真实到点回归，只有一份运行 |
| L5 故障恢复 | 离线或模拟 | 在写入、迁移、回执和取消边界注入中断，重启找回原任务。过期附件不复活，未核实写入不重发 |
| L6 原型 | 实际 Dolina | 检查 §10 全部路径。保存逐项结果，修复后重验受影响行 |
| L7 无插件 | 离线构建 | 不检出业务插件仍能构建启动，旧引用有摘要，停用不产生后台调用 |

以下 V-A 至 V-F 为早期测试集，继续复用适用场景，旧的服务实现和工程位置以本轮目标替换。

### V-A 宿主基础

| 编号 | 用例 | 方式 |
|---|---|---|
| V-A1 | 夹具服务插件安装、启动、调用工具、停用后调用被拒绝 | 离线 |
| V-A2 | 服务崩溃三次后标为出错，点重试恢复 | 离线 |
| V-A3 | 授权四个选项各自生效，撤回立即生效，插件主版本升级后重新询问 | 离线 |
| V-A4 | 租约授权在租约结束后失效 | 离线 |
| V-A5 | `${PLUGIN_ROOT}` 替换和越界拒绝 | 离线 |
| V-A6 | 五种 Agent 能看到并调用服务工具 | 真实 |

### V-C iOS 核心

| 编号 | 用例 | 方式 |
|---|---|---|
| V-C1 | 空目录中从自然语言搭建测试工程，`project_inspect` 无缺项 | 真实 |
| V-C2 | 探索 Demo Shop 从登录到结算，导出代码，Agent 补成首单券用例 | 真实 |
| V-C3 | 无模型回放用例一次通过 | 离线 |
| V-C4 | 打开 `iosDiscountFormat` 后回放失败，报告含期望、实际、源码行、截图、订单号、traceId | 离线 |
| V-C5 | Agent 从 V-C4 报告诊断出“接口正确、iOS 展示错误”，保存诊断 | 真实 |
| V-C6 | 打开 `renameSubmit`，失败归为 `locator`，附候选元素，Agent 给出定位器修改 | 离线 + 真实 |
| V-C7 | 运行中取消，设备可继续租用，清理状态正确 | 离线 |
| V-C8 | 同一 `requestId` 重复提交返回原运行，参数不同返回冲突 | 离线 |
| V-C9 | 运行中结束 `testlabd` 主进程，重启后运行被接回或标为中断 | 离线 |
| V-C10 | 探索会话占设备时启动运行，运行排队并说明在等谁 | 离线 |
| V-C11 | 快照节点数和上下文大小在第 12 节记录的范围内 | 离线 |

### V-D Android、接口、流程

| 编号 | 用例 | 方式 |
|---|---|---|
| V-D1 | 同一首单券用例在 Android 通过，Compose 和 View 页面定位都用标识 | 离线 |
| V-D2 | 双端对比报告显示 iOS 失败、Android 通过 | 离线 |
| V-D3 | 从 OpenAPI 生成客户端，Agent 写 `thresholdOffByOne` 边界用例并在无设备环境发现缺陷 | 真实 |
| V-D4 | `orderTimeoutButCreated` 下工厂按关联键找到已有订单，没有重复下单 | 离线 |
| V-D5 | `slowQuote` 下 `expect.poll` 等到结果，报告保留最后观察值 | 离线 |
| V-D6 | 清理失败时测试结论不变，清理状态单列 | 离线 |
| V-D7 | WebView 活动规则页能切换上下文读取标题 | 离线 |
| V-D8 | 数据库核对使用只读连接，写语句被拒绝 | 离线 |

### V-E 界面

每个第 10 节的界面和状态在运行中的 Dolina 里逐项对照原型，包括键盘、焦点、窄窗和动效。另测长运行期间卡片刷新、取消、服务重启、重开旧对话、从步骤追问在五种 Agent 中可读。

### V-F 团队与持续运行

| 编号 | 用例 | 方式 |
|---|---|---|
| V-F1 | `testlab run` 在没有 Dolina 的环境运行，产出结果目录，退出码正确 | 离线 |
| V-F2 | 导入 CI 结果目录，用例 ID 与本地一致，Agent 能分析 | 离线 + 真实 |
| V-F3 | 夜间定时回归无模型运行，失败诊断关闭时不创建会话，开启后验证报告引用 | 离线 + 模拟 + 真实 |
| V-F4 | 真机 iOS（开发签名）和 Android 真机各跑一次冒烟 | 离线，真机单独记录 |
| V-F5 | 禅道 Bug 草稿生成，确认前不写入 | 真实 |

### 历史记录说明

以下记录保留当时的测试环境和数据。Appium 与 WDA 相关参数仅适用于历史验收。当前移动测试使用 [agent-device](TEST_LAB_DEVICE.md)，结果见[交付台账](TEST_LAB_DELIVERY.md#autonomy-plan)。

### 设备占用卡实测（2026-12-11）

在隔离的 Dolina 验收实例里，真实 Codex 模型 GPT-6.2-Astra 从两条同名的「测试设置导航」对话分别调用 `testlab.run_start`。Playwright 通过 Appium/XCUITest 在 iPhone 18 Pro 模拟器（iOS 27.2）打开系统设置，进入「通用」并检查「关于本机」可见，两次各通过 1 个用例。

第二次运行 `fa4d3198-3123-4358-9a2a-8e159eee4c23` 的来源是 `9e73c01c-286d-4129-ad0e-487345966e9b`。先打开另一条同名对话，再进入设备页点击来源，回到了含本次请求及完整运行编号的对话。用 Tab 聚焦链接再按 Enter，也回到了同一条对话。

释放时间取当前项目最近最多五次相同运行参数的成功耗时中位数。本次依据 83.4 秒和 89.5 秒两条记录，估计 86.5 秒，实际 74.9 秒。实测卡片从「约 1 分钟后释放」更新到「约 27 秒后释放」，来源保持在第二行。结束后页面自动变为空闲，来源和预计时间随占用一起清除。首次缺少同条件记录时显示「释放时间待估」。


### iOS 首单券端到端验收（2026-12-11）

真实 Codex CLI 通过 Test Lab 的 stdio MCP，从空的 `demo-shop-tests` 目录初始化工程，在专用 iPhone 17 / iOS 27.2 模拟器上探索原生 Demo Shop 的登录、商品详情、购物车和结算，结束探索并导出 [TypeScript 轨迹](../../../../demo-shop-tests/exploration/first-order.replay.ts)。它根据观察到的控件写出了[首单券用例](../../../../demo-shop-tests/tests/mobile/first-order-coupon.spec.ts)，第一次执行通过。该次使用真实模型、Appium/XCUITest 和独立的本机 HTTP 后端。设备为模拟器。此次验收通过 CLI 连接插件，未从桌面聊天入口重跑此业务链路。

回放前将生成代码中的固定模拟器 ID 改为从本次运行环境读取，后端地址和 Appium 端口均可覆盖。以下四次运行使用同一份测试代码，无模型参与。每次由数据接口创建新用户，检查其尚无订单，最后删除该用户。两次故障运行都在提交订单前命中断言。缺陷由隔离后端的 `iosDiscountFormat` 开关控制。

| 模拟器上的运行 | iOS 首单优惠 | 后端试算 | 结果 |
|---|---|---|---|
| 正常版本 | ¥10.00 | 商品 5000 分，优惠 1000 分，应付 4000 分 | 通过，另核对订单号与实付 ¥40.00 |
| 开启展示缺陷 | ¥9.00 | 与正常版本相同 | 优惠显示断言失败 |
| 保持开关再次运行 | ¥9.00 | 与正常版本相同 | 同一断言再次失败 |
| 关闭开关再次运行 | ¥10.00 | 与正常版本相同 | 恢复通过 |

故障报告里的试算 traceId 为 `80233ea3-8f17-44d7-b756-418b9de9fd63`，已在后端日志中核对。另起真实 Codex 会话读取失败报告并保存诊断。再将该运行的截图从插件导出，连同报告交给视觉模型核对。截图中的商品 ¥50.00、优惠 ¥9.00、应付 ¥40.00，说明界面上优惠一行与已验证的试算金额不一致。故障运行没有提交订单，因此无法据此推断实际扣款。

[正常运行报告](../../../../Dolina/target/testlab-acceptance/ios-first-order/baseline-html/index.html) · [失败运行报告](../../../../Dolina/target/testlab-acceptance/ios-first-order/fault-html/index.html) · [失败现场](../../../../Dolina/target/testlab-acceptance/ios-first-order/fault.png) · [已保存的诊断](../../../../Dolina/target/testlab-acceptance/ios-first-order/diagnosis.md) · [运行编号与测试源码哈希](../../../../Dolina/target/testlab-acceptance/ios-first-order/replay.json)

### 桌面对话发起首单券与状态等待（2026-12-11）

使用隔离安装的 Dolina 原生应用，工程内已有上述首单券用例。两次均在新对话输入「验证 iOS 新用户首单满 50 元减 10 元。」并批准本次对话的执行类操作。真实 Codex 调用项目插件，Playwright 在专用 iOS 27.2 模拟器回放。项目说明指定使用 Test Lab 运行、读取报告。

- 开启展示缺陷时，运行 `0fa3b9ba-1b8c-4781-b360-ccc4e5fa66f7` 失败。原事件等待方式在 23.8 秒内返回了 10 次状态。重新打开同一对话，[运行卡](../../../../Dolina/target/testlab-acceptance/ios-first-order/desktop/status-in-card.png)显示失败步骤，历史中的 10 次查询也没有逐条占行。真实报告读取与保存诊断的工具记录可见。
- 从卡片打开[失败报告](../../../../Dolina/target/testlab-acceptance/ios-first-order/desktop/failed-assertion.png)会直接选中包含 ¥10.00 / ¥9.00 不匹配的断言。此前外层有 HTTP 证据也被标记失败，会优先选中外层，导致对比栏为空。点击「问 Agent 这一步」，[原对话草稿](../../../../Dolina/target/testlab-acceptance/ios-first-order/desktop/ask-in-origin.png)含正确步骤引用和期望、实际值。
- 关闭缺陷后，运行 `faf54147-531d-40d2-ba3d-dd29153ca41e` 用时 23.0 秒。Codex 调用一次 `run_status(waitFor: "completion")`，等待约 19.8 秒。原生卡片在等待期间[显示当前步骤](../../../../Dolina/target/testlab-acceptance/ios-first-order/desktop/completion-wait-active.png)，随后[原地切换到 1/1 通过](../../../../Dolina/target/testlab-acceptance/ios-first-order/desktop/completion-wait-passed.png)。两次会话底层实际调用次数见[调用记录](../../../../Dolina/target/testlab-acceptance/ios-first-order/desktop/status-calls.txt)。

## 12. 实测后回填的参数

| 参数 | 初值 | 依据 |
|---|---|---|
| 快照节点上限 | 200 | S0 四个页面原始节点 75–167，业务列表待 V-C11 校验 |
| 快照目标大小 | 不超过 12 KB 文本 | S0 原始 XML 为 33,105–51,723 字节，归一化后的实际大小待 X1 和 V-C11 测量 |
| 截图最长边 | 1024 像素 | V-A6 中各 Agent 的图片限制 |
| 稳定判定 | 250 毫秒间隔，连续两次相同，最长 5 秒 | S0 点击至目标可见为 0.793–3.077 秒，结构哈希周期与慢页面仍待 X2 验证 |
| 默认等待超时 | 10 秒 | S0 所有目标元素在此预算内可见，保留初值 |
| 探索租约空闲回收 | 10 分钟 | V-C2 实际节奏 |
| WDA 预构建 | 优先复用，允许驱动现场构建 | I4 首次预构建 71.40 秒；I5–I6 连续通过；I7 独立构建会话 55.322 秒通过 |
| 会话启动超时 | iOS 120 秒、Android 90 秒 | S0 预构建 iOS 20.241–58.156 秒，Android 2.569–7.765 秒。设备冷启动、独立 WDA 预热另计 |
| 全局并发 | CPU 核数一半 | V-C 阶段压测 |
| 附件保留 | 按总体设计第 9.2 节 | 团队使用反馈 |

### Android 首单券与 iOS 历史失败对照（2026-12-11）

在隔离的 Dolina 项目对话中，真实 Codex 通过 Test Lab 启动 Android 运行 `15e76808-e9cc-458f-a6a4-d272c42138c5`。Appium 的 UiAutomator2 驱动操作 Android 模拟器上的 Demo Shop QA 客户端。两端共用 `tests/mobile/first-order-coupon.spec.ts` 的业务步骤与断言，保留原用例名用于匹配历史记录。后端为本地 Demo Shop，开启与历史 iOS 失败时相同的 `iosDiscountFormat` 开关。

| COUPON-001 | Android 本次 | iOS 历史失败 0fa3b9ba |
| --- | --- | --- |
| 后端试算（商品 / 优惠 / 应付） | ¥50 / ¥10 / ¥40 | ¥50 / ¥10 / ¥40 |
| 结算页优惠 | ¥10.00，通过 | ¥9.00，期望 ¥10.00 |
| 订单 | 提交成功，实付 ¥40.00，接口回查 paid | 优惠断言失败，未提交 |

实际在对话中读两份报告并生成了[逐项对照](../../../../Dolina/target/testlab-acceptance/android-first-order/chat.png)。从 Android 运行卡打开报告，手动选择失败的 iOS 运行作为基准。[修正前的原生对比页](../../../../Dolina/target/testlab-acceptance/android-first-order/comparison.png)按平台和用例标识匹配，分别列为新增、移除。原始结算截图见 [Android](../../../../Dolina/target/testlab-acceptance/android-first-order/android-checkout.png) 和 [iOS](../../../../Dolina/target/testlab-acceptance/android-first-order/ios-checkout.png)。

随后在隔离验收窗口离线重放上述两份真实报告。[宽窗](../../../../Dolina/target/testlab-acceptance/android-first-order/native-pair-wide.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/android-first-order/native-pair-narrow.png)均显示一行「iOS 失败 → Android 通过」与首单优惠「¥9.00 → ¥10.00」，计入「状态变化」。在窄窗点击差异行可打开本次 Android 用例。匹配范围为两份报告各含一个移动平台、文件路径与用例标题在两侧都唯一的情形。同平台继续按原用例 ID 对比。

金额支持分别跳到各自报告中的断言。使用上述两份真实报告离线验收，点击 ¥9.00 打开 iOS 失败断言，点击 ¥10.00 打开 Android 通过断言。两份报告都将结算截图保存在该断言的父步骤，跳转后自动打开「截图」。在「对比」中可核对期望与实际金额。同一隔离窗口的四次点击记录如下。

| 窗口 | iOS 失败 | Android 通过 |
| --- | --- | --- |
| 1440 × 900 | [断言与截图](../../../../Dolina/target/testlab-acceptance/android-first-order/assertion-ios-wide.png) | [断言与截图](../../../../Dolina/target/testlab-acceptance/android-first-order/assertion-android-wide.png) |
| 960 × 780 | [断言与截图](../../../../Dolina/target/testlab-acceptance/android-first-order/assertion-ios-narrow.png) | [断言与截图](../../../../Dolina/target/testlab-acceptance/android-first-order/assertion-android-narrow.png) |

从 iOS 失败断言点击「问 Agent 这一步」，[草稿](../../../../Dolina/target/testlab-acceptance/android-first-order/ask-agent-origin-draft.png)回到来源对话 `8bae046b-be0d-480f-af02-29b956282e48`。核对发送记录，真实 Codex 续用原会话，收到首次尝试、第 37 步的引用及期望 ¥10.00、实际 ¥9.00。验收时在提问中指定历史 Android 运行 ID。Agent 读取两份运行报告，并查看报告目录中的 iOS 结算图、Android 结算图和 Android 订单图。三张图的内容摘要与原报告附件逐一匹配。[原对话答复](../../../../Dolina/target/testlab-acceptance/android-first-order/ask-agent-origin-answer.png)区分了优惠展示、应付和已提交订单实付；诊断已保存到 iOS 报告。本轮只读回放已有测试。macOS 限制隔离应用直接读取源工程，Agent 的结论止于截图和报告；另在开发工作区核实了 DemoShop.swift 的优惠展示分支。

在「两次对比」选择 iOS 的 ¥9.00 后点击「问 Agent 这一步」，[实际草稿](../../../../Dolina/target/testlab-acceptance/android-first-order/comparison-ask-draft.png)回到发起 iOS 失败运行的原对话。直接发送预填问题，真实 Codex 在原线程收到两个平台各自第 37 步的断言引用，以及对应结算页的两个图像输入。[发送记录摘要](../../../../Dolina/target/testlab-acceptance/android-first-order/comparison-ask-input.json)保留了引用、图片尺寸和摘要。问题正文无需填写运行 ID。[实际答复](../../../../Dolina/target/testlab-acceptance/android-first-order/comparison-ask-answer.png)逐项对照了两端页面和断言，本轮没有调用工具或重跑测试。

#### 在首单券原对话中修复 Demo Shop 并复测 iOS

在上述来源对话中接入 Demo Shop 的隔离源码副本。真实 Codex 读取并修改了 `ios/DemoShop/DemoShop.swift` 的结算页优惠行。后端返回的优惠是 1000 分，原展示分支在 `iosDiscountFormat` 开启时又扣了 100 分。修复后该行直接使用 `quote.discountCents`。[Agent 修改记录](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/agent-fix.png)和[同步回源仓库的补丁](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/ios-fix.patch)可供复核。

命令行构建修复版本并安装至专用 iOS 27.2 模拟器，保持原故障开关开启。使用原对话的 Test Lab 工具在 local 运行 `IOS-COUPON-001`，只跑 iOS 一次，重试次数为零。用例与规则文件的校验值在修改前后相同。

| 同一条断言与后续步骤 | 修复前 0fa3b9ba | 修复后 59be0647 |
| --- | --- | --- |
| 后端商品金额 / 首单优惠 / 应付 | ¥50 / ¥10 / ¥40 | ¥50 / ¥10 / ¥40 |
| 第 37 步核对结算页优惠 | [¥9.00，失败](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/before-checkout.png) | [¥10.00，通过](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/after-checkout.png) |
| 提交本地测试订单 | 优惠断言失败，未提交 | [订单页实付 ¥40.00](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/after-receipt.png)，接口回查为 paid |

从实际 Dolina 窗口的运行卡打开报告，在「对比」中选原 iOS 失败运行为基准。[两次对比](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/native-comparison.png)将同一 iOS 用例列为「失败 → 通过」，修复 1 项。[报告证据摘要](../../../../Dolina/target/testlab-acceptance/ios-first-order/source-repair/before-after.json)记录了两份报告的完整 ID、来源对话、断言、附件和运行参数。

#### 双平台首单券对比中的不变项

在隔离的 Dolina 实际窗口中离线读取两份已有报告，基准为 `0f5079db-e349-4011-a21d-42365de9c413`，本次为 `24eb18c0-4880-4ebe-baa4-10ac60b12ad8`。本轮 UI 验收未调用模型或重跑移动端用例。

在同一窗口的[宽窗 1440 × 900](../../../../Dolina/target/testlab-acceptance/dual-first-order/unchanged-expanded-wide.png)和[窄窗 960 × 780](../../../../Dolina/target/testlab-acceptance/dual-first-order/unchanged-expanded-narrow.png)分别点击顶部「不变 1」，原位展开 iOS 首单券用例，显示「通过 → 通过」及「基准 29.0s → 本次 21.8s」。Android 在「修复」组中显示「失败 → 通过」，用时 21.2s → 9.5s。两种尺寸均验证了底部「不变 1 项」收起、Enter 展开及空格收起。

在上述同一对报告中，展开「不变 1」后可分别点「基准 29.0s」和「本次 21.8s」。验收在同一个 Dolina 原生窗口离线读取原始报告，未调用模型或重跑用例。以下四次均从对比页的耗时入口进入，落在各自 iOS 用例第 37 步「iOS 结算首单优惠」的「截图」标签。两次断言的期望与实际均为 ¥10.00。

| 窗口 | 基准 0f5079db | 本次 24eb18c0 |
| --- | --- | --- |
| 1440 × 900 | [29.0s，结算截图 19:18](../../../../Dolina/target/testlab-acceptance/dual-first-order/time-baseline-wide.png) | [21.8s，结算截图 19:19](../../../../Dolina/target/testlab-acceptance/dual-first-order/time-current-wide.png) |
| 960 × 780 | [29.0s，结算截图 19:18](../../../../Dolina/target/testlab-acceptance/dual-first-order/time-baseline-narrow.png) | [21.8s，结算截图 19:19](../../../../Dolina/target/testlab-acceptance/dual-first-order/time-current-narrow.png) |

断言从各自父步骤继承结算截图。基准附件 ID 为 `ac64bdb8-3f30-4e81-b54a-8196243211d1`，本次为 `88e98d1f-ab49-4b2e-8b48-6ba3e5ad95e4`。已核对报告原图与四张运行窗口截图中的时间。每次点击「两次对比」都回到[同一对报告和已展开的 iOS 明细](../../../../Dolina/target/testlab-acceptance/dual-first-order/time-return-expanded.png)。

#### Android 由失败到通过的耗时跳转

沿用上节两份历史报告，在同一隔离 Dolina 原生窗口中离线验收，未调用模型或重跑设备测试。分别从「修复」行点击两个耗时，每次均返回同一对报告。

| 窗口 | 基准 21.2s · 0f5079db | 本次 9.5s · 24eb18c0 |
| --- | --- | --- |
| 1440 × 900 | [登录步骤与 15000ms 超时](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-time-baseline-wide.png) | [本次结算截图](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-time-current-wide.png) · [期望和实际金额](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-time-checks-wide.png) |
| 960 × 780 | [窄窗登录超时](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-time-baseline-narrow.png) | [窄窗结算截图](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-time-current-narrow.png) · [优惠与应付断言](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-time-checks-narrow.png) |

基准选中 Android 第 89 步，新账号登录等待 `login.phone` 超时，该步未记录截图。本次选中 Android 第 90 步「核对结算页与后端试算」，默认打开该步骤自己的「Android 结算页」附件。切到同一步的「对比」，其子步骤报告的优惠 ¥10.00、应付 ¥40.00 都通过。宽窗同时显示期望和实际，窄窗保留状态和实际值。通用选择逻辑另用库存断言测试覆盖。宽窗回点 iOS「基准 29.0s」，也仍定位到该次结算优惠断言和 19:18 的截图。

在同一对历史报告的实际「修复」行，点击 Android「失败 → 通过」，切到结算步骤的「对比」，再点「问 Agent 这一步」。[原对话草稿](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-ask-draft.png)自动带入两个步骤引用与本次 Android 结算图片。点击发送，核对[真实 Codex 轮次输入](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-ask-input.json)，确认沿用两份报告的来源对话和同一提供方线程。输入标明基准第 89 步等待登录控件 15000ms 超时、无截图，本次第 90 步带直接子步骤的结构化断言和一张结算图。运行 ID 与步骤 ID 均由报告填充。[实际回复](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-ask-answer.png)区分了登录阻塞与优惠规则，解释了本次的页面优惠和应付金额。本轮未调用工具或重跑设备测试。

重启隔离 Dolina 后，在上述原对话已发送的同一条消息中分别点击两个步骤引用。基准打开 Android 第 89 步，[登录步骤](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-sent-baseline.png)显示等待 `login.phone` 超过 15000ms。本次打开 Android 第 90 步，[结算核对表](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-sent-checks.png)显示优惠与应付的期望和实际分别均为 ¥10.00 和 ¥40.00。切到[步骤截图](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-sent-screenshot.png)并[放大原图](../../../../Dolina/target/testlab-acceptance/dual-first-order/android-sent-zoom.png)，确认订单页的商品 ¥50.00、优惠 ¥10.00、应付 ¥40.00 对应本次运行。这轮使用本地历史报告和已发送引用，未调用模型。

#### 首单券接口边界与订单超时查回（2026-12-11）

从 Dolina 隔离对话调用真实 Codex，修改 Demo Shop 的接口用例并通过 Test Lab 运行。以下四份报告均使用 local、api、执行一次、零重试。Playwright 运行不调用模型。用例保存在 [checkout.spec.ts](../../../../demo-shop-tests/tests/api/checkout.spec.ts) 与 [order-recovery.spec.ts](../../../../demo-shop-tests/tests/api/order-recovery.spec.ts)。

| 首单券阶段 | 运行 | 结果 |
| --- | --- | --- |
| 正常基线 | [9dd6fbf3](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/normal.json) | 4/4 通过。新用户 ¥49.99、¥50.00、¥50.01 与老用户 ¥50.00 的订单实付分别为 ¥49.99、¥40.00、¥40.01、¥50.00。 |
| 开启 thresholdOffByOne | [6b085b18](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/fault.json) | 3 过 1 败。仅新用户等于门槛时试算返回优惠 0 分，期望 1000 分。请求 HTTP 200，失败后用户清理成功。 |
| 恢复正常条件 | [0e26ff39](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/restored.json) | 同一组四条全部通过，优惠和订单实付均与基线一致。 |

在运行卡打开[原生失败步骤](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/failure-step.png)，点击「问 Agent 这一步」。[步骤引用](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/ask-draft.png)自动回到发起对话。真实 Agent 使用报告中的试算响应、traceId、其他三个对照结果及后端源码，定位到 quote 中决定选用严格大于或大于等于的门槛分支。报告只记录接口行为，故障开关由验收进程在专用后端控制。[原对话诊断](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/agent-diagnosis.png)

[订单流程 5b8041ff](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/timeout.json) 单独启动同一 Demo Shop 服务实现并注入延迟应答。为无历史订单的新用户提交一次，客户端实际等待 802ms 后超时。用该用户查询订单列表只得到一笔，再用返回的订单号查询详情，结果为 paid，商品 5000 分、优惠 1000 分、实付 4000 分。服务端对 POST /orders 的独立计数为 1。这覆盖提交结果未知后的查询恢复；重复提交时的服务端幂等性需独立用例验证。[Dolina 对话中的验收结果](../../../../Dolina/target/testlab-acceptance/api-boundary-flow/completed-in-chat.png)

#### 重复提交的订单号回放基线（2026-12-11）

真实 Codex 在 Dolina 隔离对话中编写[两条 API 用例](../../../../demo-shop-tests/tests/api/order-duplicate.spec.ts)，通过 Test Lab 启动 local/api 运行 `77a0fbff-f921-457c-9551-da20c3ea7c60`，框架重试为零。每条用例独占 Demo Shop 后端实例、新用户和一份 ¥50.00 购物车。两次提交使用同一用户，期间没有补充购物车；并发场景同时发起 A 和 B。两份后端源码执行前后的 SHA-256 均为 `baf2ef4a5da880888133a0ce0c91c790bdce7427fc22503b2f535f9e6b50811e`。

| 场景 | 客户端 A | 客户端 B | 服务端收到提交 / 最终订单 | 查单返回订单号 |
| --- | --- | --- | --- | --- |
| [首次超时后重试](../../../../Dolina/target/testlab-acceptance/duplicate-order/retry-responses.png) | 802ms 超时，未收到 HTTP 状态或响应体 | 1ms，HTTP 400，购物车为空，无订单号 | [2 次 / 1 笔，paid，实付 ¥40.00](../../../../Dolina/target/testlab-acceptance/duplicate-order/retry-count.png) | 389c4604-4e12-4220-a654-710025a16ca2 |
| [并发提交](../../../../Dolina/target/testlab-acceptance/duplicate-order/concurrent-responses.png) | 2ms，HTTP 201，返回右侧订单号和实付 ¥40.00 | 2ms，HTTP 400，购物车为空，无订单号 | [2 次 / 1 笔，paid，实付 ¥40.00](../../../../Dolina/target/testlab-acceptance/duplicate-order/concurrent-count.png) | b2054546-3daa-46f6-b4f8-f709036c86c1 |

两个用例的提交次数、最终笔数、状态和实付均符合预期。超时场景的 B 和并发场景的 B 都没有返回已创建订单的编号，因此两条回放断言均保留失败。已从原生报告逐项打开「两次提交」和「按用户查单」核对。[完整结构化证据](../../../../Dolina/target/testlab-acceptance/duplicate-order/run.json)

#### Demo Shop 下单幂等键与验收

**为什么两条用例都只生成了一单。** 修复前，`POST /orders` 先从购物车试算，再检查金额。第一笔成功时，后端同步写订单、关联用户、清空购物车，之后才可能延迟发送响应。第二个请求重新读取购物车，因金额为零返回 HTTP 400。这个分支没有查找已创建订单的依据。上述计数与源码解释了本次观察到的行为；历史红色报告作为修复前对照保留。[后端下单入口](../../../../demo-shop/backend/server.mjs)

**一次购买如何标识。** `POST /orders/quote` 的响应提供服务端生成的结算版本 `checkoutRevision`，绑定已登录用户及其当前购物车；购物车变动使版本失效。iOS 和 Android 在一次购买首次发出提交前生成 UUID，将键、用户和结算版本保存到本地。并发点击、网络超时、同一用户重开应用继续确认时，提交相同的 `Idempotency-Key` 请求头和含原版本的请求体。确认拿到订单号后结束这次提交；新一笔购买重新试算并使用新键，即使商品与金额完全相同。旧购买结果仍未知时保留其键与原版本，以便单独查询。iOS 以原子文件保存待确认订单，Android 使用私有 SharedPreferences，在提交前确认写盘成功。同一账号下次登录时先恢复原订单。[Swift 实现](../../../../demo-shop/ios/DemoShop/DemoShop.swift) · [Kotlin 实现](../../../../demo-shop/android/app/src/main/java/com/dolina/demoshop/ShopApi.kt)

**服务端处理顺序。**

1. 认证用户，校验参数，以「用户、下单操作、幂等键」查记录。对已完成记录，用请求中的原结算版本及影响订单的请求参数核对是否为同一购买。同键同请求返回首次成功的 HTTP 201、订单号和金额；每次 HTTP 请求仍有自己的 traceId。同键但载荷不同返回 HTTP 409。
2. 未命中时才核对当前购物车、结算版本和价格。版本已失效返回 HTTP 409，请客户端重新确认。对有效请求，在一个提交单元内保存订单、用户关联、回放记录并消费购物车；再发送 HTTP 响应。延迟或丢失响应不影响已提交的回放记录。同键的并发请求须等首次提交完成后复用结果。
3. Demo Shop 当前是单进程内存服务，可将检查、写入和清空放在同一个无异步间断的临界区，回放记录随订单保留并随测试用户清理。重启或多实例可用性另需持久存储，以唯一约束和事务同时提交订单及回放记录。保留现有无键调用方式，旧客户端继续走原流程；新版客户端和新回归用例显式传键。

**验收条件。** 下表给出各用例的判定条件，实测结果见后文。

| 场景 | 报告应证明什么 |
| --- | --- |
| 首次超时后按原键重试 | A 只记录客户端超时。B 返回 HTTP 201 和原订单号，匹配独立查单结果；两次请求、一笔 paid 订单。 |
| 同键并发提交 | A、B 均返回 HTTP 201、相同订单号与 ¥40 实付，两个独立 traceId；后端收两次请求，订单总数为一。 |
| 迟到重试与下一笔购买 | 第一单完成后重新加入相同商品，用旧键和原版本重试，得到第一单号，新的购物车仍在。随后用新键、新版本提交，应得到不同订单号，总数为二。 |
| 键使用错误或跨用户 | 同一用户同键更改结算版本应返回 409，订单数不变；另一独立用户使用同一字符串键时，结果只属于其账户。 |

验收继续记录每个请求的客户端结果、HTTP 状态与业务响应、订单号、服务端提交次数、最终列表和订单实付。每条用例用新的隔离用户，关闭框架和 HTTP 客户端自动重试。

**接口实测（2026-12-11）。** 在原隔离对话中，真实 Codex 通过 Test Lab 运行 6 条接口契约，单次执行，框架重试为零。用例所测的第二次请求由用例显式发送。修复前报告保留了未带幂等键时的实际响应。[修复前记录](../../../../Dolina/target/testlab-acceptance/duplicate-order/run.json) · [修复后报告 e21e320d](../../../../Dolina/target/testlab-acceptance/order-idempotency/api/index.html) · [接口结构化证据](../../../../Dolina/target/testlab-acceptance/order-idempotency/api.json)

| 场景 | A 请求 | B 请求 | 独立按用户查单 |
| --- | --- | --- | --- |
| 超时后重试 | 803 ms 后超时，未收到 HTTP 响应 | 2 ms，HTTP 201，原单号 `989de00e-6970-45a8-b6bf-be3e77f24e5e` | 同一单号，1 笔 paid，¥40.00 |
| 并发提交 | 3 ms，HTTP 201 | 7 ms，HTTP 201，双方均返回 `8bb0ed7d-a4c5-42c9-9949-f51599ed2c38` | 同一单号，1 笔 paid，¥40.00 |

两种场景后端各收到两次提交，各有独立 traceId。迟到的旧请求保留新购物车，再次购买相同商品得到不同单号，第二单实付 ¥50.00。旧键换版本、陌生键用过期版本分别返回 409。两个用户用同一键各得一笔独立订单。用例均通过。

**双端客户端实测（2026-12-11）。** 同一隔离对话发起 iOS 和 Android 模拟器联合运行。两个原生应用均从修改后的源码构建。每个平台执行普通首单和提交后重开两条用例，零框架重试，最终 4/4 通过。恢复用例仅为本用例用户延迟响应，在后端查到订单后终止应用，重新加入同一商品，再启动应用并用同一账号登录。两端均直接进入原订单结果页，实付 ¥40.00，查单仅一笔，新购物车保有 SKU-1 × 1。报告附有每次的结算页、订单结果截图、恢复前后的订单号断言与独立查询结果。[双端报告 440677d3](../../../../Dolina/target/testlab-acceptance/order-idempotency/mobile/index.html) · [结构化断言](../../../../Dolina/target/testlab-acceptance/order-idempotency/mobile.json) · [原对话中的结果](../../../../Dolina/target/testlab-acceptance/order-idempotency/mobile-in-chat.png)

| 平台 | 普通提交订单号 | 中断后恢复的原订单号 |
| --- | --- | --- |
| iOS | 8420892c-e8dd-4792-ad48-c6fd4b906e8f | 336003c1-02f9-4074-835b-23aab4e55dda |
| Android | 3062ed23-0f17-480b-bc7a-00e98b047ab4 | dd17d66e-0433-43d4-888e-2774d2595a33 |

前两次双端验收分别暴露了 Appium 进程缺少 Android SDK 环境变量，以及模拟器启动中安装失败、设备仍使用旧 APK。修正环境并从设备拉回 APK，与新构建逐字节比对一致后，完成上述最终联合运行。另在独立测试目录以 Playwright 对最终源码执行整个 api 项目，11/11 通过，包含旧版无键下单和订单查询。真实 Codex 参与用例编写、发起运行和解读报告；所有回归均执行测试代码。[客户端用例](../../../../demo-shop-tests/tests/mobile/first-order-coupon.spec.ts) · [接口用例](../../../../demo-shop-tests/tests/api/order-duplicate.spec.ts)

本轮恢复覆盖应用进程退出、后端持续运行。Demo Shop 的订单和回放记录都在单个后端进程的内存中，后端重启会清空两者。

### 2026-12-12 指定 Git 版本构建、安装及原生报告验收

真实 Codex 从隔离 Dolina 对话发起源码运行。验收在独立的本地 Git 仓库使用已有双端应用源码快照。标签 `qa-source-v1` 指向 `61b0bb9a`，仓库 HEAD 为后续提交 `4238a54c`。服务在入队时固定完整提交；Xcode 命令行构建 iOS 模拟器应用，Gradle 构建 Android QA APK。服务分别校验模拟器内的可执行文件及 Info.plist、从 Android 设备拉回的 APK，然后才启动 Playwright。

第一轮 `b7416613` 成功安装，验收后端未监听本地端口，两端在准备测试用户时失败。恢复后端后，同一对话以相同提交成功复测。最终插件经宿主安装流程更新后，从同一对话重新发起的运行 `9cc29354` 耗时 49.0 秒。iOS 和 Android 各 1 项通过，安装版本均为 1.0 (1)。在原生报告宽、窄窗分别核对了 App、标签和短提交号，并从 HTML 报告验证完整提交、安装版本与二进制 SHA-256。[宽窗](../../../../Dolina/target/testlab-acceptance/source-build-9cc29354/wide.png) · [窄窗](../../../../Dolina/target/testlab-acceptance/source-build-9cc29354/narrow.png) · [安装回执](../../../../Dolina/target/testlab-acceptance/source-build-9cc29354/receipt.json) · [HTML 报告](../../../../Dolina/target/testlab-acceptance/source-build-9cc29354/report/index.html)

离线回归覆盖标签移动后重复请求与失败重跑仍用原提交、无效版本不入队、构建失败不会启动用例、构建期间取消会等当前子进程退出并清理临时检出目录。[插件测试](../../../../Dolina/target/testlab-acceptance/source-build-9cc29354/plugin-tests.log) · [宿主测试](../../../../Dolina/target/testlab-acceptance/source-build-9cc29354/host-tests.log)

在同一原对话将版本改为 `HEAD` 后，Agent 从 `4238a54c` 重新构建安装并执行双端测试。原生「两次对比」选 `9cc29354`（`qa-source-v1`，`61b0bb9a`）为基准，`c09d51d0` 为本次。展开「不变 2」后，iOS 为通过 18.6 秒 → 通过 19.4 秒，Android 为通过 7.6 秒 → 通过 9.2 秒。修复前环境差异栏只显示 local；修复后用两份报告的逐平台安装回执显示 Git 引用及提交。宽窗、窄窗均在同一实际窗口核验。[宽窗对比](../../../../Dolina/target/testlab-acceptance/compare-head-c09d51d0/wide.png) · [窄窗对比](../../../../Dolina/target/testlab-acceptance/compare-head-c09d51d0/narrow.png) · [两次安装回执及用例耗时](../../../../Dolina/target/testlab-acceptance/compare-head-c09d51d0/comparison.json)
