# Test Lab 桌面验收记录

以下是原验收记录。旧包中的 Appium 与 WDA 验收只描述当时的环境。当前移动测试使用 [agent-device](TEST_LAB_DEVICE.md)。跨仓库链接按 `dolina-plugins` 和 `Dolina` 并列放置。统一原型由宿主维护。截图、日志和回放页在原验收机的 `Dolina/target/testlab-acceptance/`，不随插件仓库分发，清理宿主构建目录后对应链接会失效。

## 2026-12-31 聊天运行卡片的核对进度

按用户要求直接沿用运行中的黄色。核对计划只有结果回执，不能从待核对推断某条断言已开始。在线执行时，连续通过部分之后的第一格黄色脉动，提示「用例执行中，此项待核对」。核对已全部通过但仍在恢复时保持全绿，只由现有设备和步骤转圈提示仍在运行。乱序或多项同时活动时也只提示整体进度。减少动态效果时改为静态提示。运行结束后取消提示。计数、结果和记录链接均使用原始回执。

旧版 macOS arm64 离线 Rust 界面测试 90 项通过。覆盖核对位置、乱序、断开活动状态、结束、跨刷新布局及查看已有证据。没有改动业务用例或发布新版本号。

日用版签名包 `e9c5c41a3c45`，Dolina 原对话，iPhone 真机正式通勤 `30434f0a`。核对 0/5 时第一格黄色，1/5 时第一格转绿、第二格黄色，运行完成 5/5 时五格全绿、无黄色。运行 204 秒，恢复 verified。该用例在恢复之后才核对最后两项。另一次通勤 `5cbcc28a` 环境阻塞后显示两绿三灰，黄色消失。此次未在日用版采到 12/12 后仍在恢复的动画画面。未在 Windows 或 Linux 桌面实测。

用户提供的 iOS 真机截图显示，旧版 12/12 后恢复时，黄色移动提示压在两段已通过的绿格上。按用户选择恢复统一原型中已通过格的纯绿色。核对计数、转圈、文案与链接不变，核对未齐时保留当前黄色提示。签名包 `468aa59e2f68`，macOS arm64 的 UI 测试 91 项通过，含从 11/12 切换至 12/12 而用例仍未结束的状态。待核对日用版运行画面。

## 2026-12-31 存储容量和清理反馈

用户审核了统一原型的[容量](../../../../Dolina/design/dolina-prototype.html#testlab-storage)和[清理中](../../../../Dolina/design/dolina-prototype.html?cleanup=busy#testlab-storage)状态。沿用 1024 进制，达到 1 GB 后保留一位小数。预览确认后，原按钮显示旋转图标和「清理中」，不在列表上方插入状态行，直到清理请求返回。应用没有人为延时。

macOS arm64，桌面 ABI `36c37f68987f`，签名包 `3a4d5dc9ff21`。使用日用客户端的独立验收副本、临时数据目录和两个合成任务。首次只登记了桌面插件，服务未启用，补齐隔离目录中的服务与技能注册后验证了实际加载的桌面模块 `eb5534adc069`。通过运行记录打开存储与清理，稀疏附件的逻辑大小合计 17412.5 MB，显示 17.0 GB。预览按回车未清理。确认后在处理 12000 个空文件及到期附件期间采样到原位转圈和「清理中」。结果显示清理一份报告和一组附件，释放 4.3 GB，剩余 12.7 GB，可清理 0 MB。文件回读仅保留未到期附件。以上是逻辑大小，未测等量实占空间的清理速度。未清理日用数据。

Rust UI 测试 88 项通过，含 520 像素窗口的待回执帧、按钮位置、二次点击与回车只产生一次清理调用、完成后返回设置。存储测试 9 项、装配平台专项 49 + 5 项通过。未调用模型，未在 Windows、Linux 验证。

## 2026-12-18 项目经验跨会话复用

使用 Pi、Codex、Claude、OpenCode 和 Gemini CLI 五个真实适配器，共用同一条 Magpie 模型路由。每次启动使用临时用户目录和全新会话，仅通过 Test Lab MCP 访问合成项目。测试程序负责运行 Playwright、提供验证结果，并将可用插件工具限制为项目检查和保存经验。读取方不知道公共方法名和随机批次号。

- 修复复验场景中，五个保存方各完成一次记录。首次交叉测试发现混合关键词会带回其他任务的做法。调整检索后，使用重新打包的插件和新隔离工程重跑。每个保存方分别交给五种 Agent，共 25 组，每组只返回对应的一条经验。生成的 25 条断言均在独立工程通过，无跳过、无重试。
- 首次直接通过的场景使用声明了命名断言的正式回归。五个保存方各交给另一个 Agent，5 条新断言全部通过。
- 五个普通编程会话都未调用 Test Lab。五个同项目无关测试任务都没有收到旧经验。上述对照使用独立会话，普通编程对照未加载 Test Lab 编写流程。
- 同一验收窗口使用合成页面数据，检查 1441 和 900 像素宽度下的分组、悬停、取消、逐条删除、清空与空状态。打开确认框后直接按 Enter 不执行。离线界面测试另覆盖 680 像素。通过实际插件服务确认单条删除、过期确认拒绝、清空后不再召回和 5 份通过报告均保留。
- 开发插件 Rust 测试 74 项通过，服务测试 136 项通过，3 项外部 MySQL 测试未配置。分发版相关服务测试 35 项通过。两份包均已通过宿主校验。Dolina 内置记忆和项目经验相关离线测试 10 项通过，未运行可选的模型提炼测试。

本轮未验证真机业务流程、不同模型的行为差异或日常安装配置下的端到端审批。没有在用户的日常配置中安装插件或续写已有会话。

## 2026-12-13 随包运行时和报告宽度

在同一隔离项目内通过已安装的 Test Lab 0.2.3 服务初始化空目录并准备驱动。在正常 Dolina 窗口点击「运行 → 全部回归」，两次分别创建并清理专用 iOS 27.2 模拟器和 Android 17 模拟器。预装 WDA，使用已缓存的 npm 依赖。本机接口模拟服务覆盖 4999 分和 5000 分两个门槛，双端通过真实 Appium 会话进入系统设置详情并保存设备截图。未调用模型，未接入线上请求、实体手机或业务 App。

| 运行 | 总结果 | iOS | Android | 接口 |
|---|---|---|---|---|
| `2119620d-2d5b-4ad3-afdf-3b27f2d396ad` | 4/4 | 104.238 秒 | 23.374 秒 | 2/2 |
| `635f3aa9-bf2a-49e9-8143-1aeddfa3df18` | 4/4 | 92.632 秒 | 22.653 秒 | 2/2 |

两轮均无重试。每轮两个 Appium 进程分别用独立端口，实际可执行文件为客户端的 Node 26.15.0。复用 Appium 4.1.0、XCUITest 13.9.1、UiAutomator2 10.7.1。设备退出后用最终 DMG 复开报告，附件字节和尺寸保留。最后一版仅改原生报告布局，服务包和运行时逐文件一致。

- 收起侧栏，900 × 798 窗口下原先滚动 3 像素就会令双栏变为单栏。报告为滚动条保留 10 像素，同一位置采集初始帧和七次正反滚动帧，8 帧 SHA-256 一致。窗口宽 906 和 907 时内容宽分别为 760 和 761，实际呈现单栏与双栏。
- 在双栏刚出现时，原先设备信息挤成竖排。按证据区域可用宽度复用原型的截图上下布局。宽 907 时两端的名称和尺寸均可读，宽 1067 和 1068 时分别上下、左右排列。宽 1441 可同时查看树、设备图和说明。
- 900 宽窗内切换 iOS、Android 步骤，打开截图并放大，Esc 退出。Android 退出后与放大前整窗截图逐字节一致。再切回宽窗仍选中同一步。31 项 testlab-ui 离线测试通过。证据随验收包提供在 evidence/ 目录。

## 2026-12-12 通用服务按钮与接口报告

[打开宽窄窗截图和圆环逐帧回放](../../../../Dolina/target/testlab-acceptance/n6/testlab-service/index.html)

在隔离配置档安装解包后的 macOS arm64 服务包，核实清单使用 `^1.6`、没有 `testReports`，独立 Test Lab 视图成功挂载。桌面双插件组合构建摘要前缀为 `756b505373`。本轮只使用本机临时 HTTP 服务和真实 Playwright 请求，无模型、无线上请求、无业务工程改动。测试工程在收到响应后等待 2.2 秒，再比对 HTTP 状态和 JSON 的 `state`，便于观察中途刷新。

| 同一窗口的操作 | 观察结果 |
|---|---|
| 1440 × 900，打开运行菜单，直接按 Enter，再用鼠标选择「只跑接口」 | Enter 没有执行操作。运行 `f42b9178` 完成后首次打开即有接口进度 1/1。自动选中「检查状态」，期望和实际均为 200。成功的框架钩子未占用默认选择 |
| 950 × 760，打开菜单，按 Enter 后用两次下方向键选择「只跑接口」，再按 Enter | 运行 `2f630026` 从 0 未执行、0/1 运行中到 1/1 通过。点击「接口返回内容」看到期望和实际均为 `ready`。拉宽同一窗口后选中项和结果保留 |
| 点击「问 Agent 这一步」，点击草稿引用 | 新建草稿带有当次断言。未发送。回跳仍定位到 `2f630026` 的「接口返回内容」 |
| 观察圆环入场 | 两次各采样约 6.1 秒。宽窗 251 帧，第 195 至 237 帧可见绿色圆弧变化。窄窗 288 帧，第 215 至 264 帧可见变化。等待首条结果时不提前运行动画。图集按实际帧间隔回放入场片段 |

退出验收实例后，`testlab-handoff audit` 核对代次 1 的隔离库。6 次运行均为通过，其中 1 次用于初始固定值测试，其余 5 次为本机 HTTP 请求。上述表格仅记录最终版本的两次。服务包 SHA-256 为 `079b1bd43abc729f1e9f6337f1df5713de4e10d4f28560cc3a0807f207eb1e64`。本轮未重跑移动端与 27 个场景，下文保留之前的验收范围。

## 2026-12-12 后台调度与前台接管

[打开定时回归的桌面截图、报告与原图](../../../../Dolina/target/testlab-acceptance/n4-ui/timer/index.html) · [每个时槽的事件与附件清单](../../../../Dolina/target/testlab-acceptance/n4-ui/timer/audit.json) · [后台与前台的运行 ID](../../../../Dolina/target/testlab-acceptance/n4-ui/timer/handoff.json)

本节采用两个隔离的 Dolina 配置档，复用同一隔离项目和启用了 Rust 写入的 SQLite 库。实际 Appium、Playwright、预编译应用、独立 iOS 和 Android 模拟器、本地测试后端。未使用模型、真机或线上订单，未修改业务源码。时间为北京时间。

| 触发 | 操作 | iOS | Android | 结果 |
|---|---|---|---|---|
| 19:34:26 | 对隔离计划副本预置授权。在拿到回执后终止调度进程并重启，保留执行进程 | 23.47 秒 | 12.40 秒 | [c73b736f](../../../../Dolina/target/testlab-acceptance/n4-ui/timer/recovery/scheduler.json) 仍是原来的运行，2/2 通过 |
| 19:44:00 | 用宿主工具生成未授权草稿，在实际窗口选择允许后台调度、保存、启用并退出。后台已启动之后重开，让前台接管 | 26.81 秒 | 14.05 秒 | [2d3c20ab](../../../../Dolina/target/testlab-acceptance/n4-ui/timer/desktop/scheduler.json) 仅此一条，2/2 通过，随后在窗口中暂停 |

- 在自动化历史点「打开报告」，验证顶部 2/2、iOS 1/1、Android 1/1。列表中新增的运行展示计划名，旧记录没有标题时显示计划编号。在 1440 × 900 和 950 × 760 的同一窗口分别查看 iOS 第 14 步、Android 第 49 步，宽窗打开原图再按 Esc 退出，窄窗通过「全部步骤」切换平台。两端截图均显示商品 ¥50.00、优惠 ¥10.00、应付 ¥40.00。第二轮两次创建均返回 201，按各自订单号回查均返回 200，状态均为 paid。
- 两轮各有 1 条运行、1 条计划来源、163 条序号连续的事件和 2 份 PNG。用 jobs.lookup、jobs.result、run_report 和 artifact_get 回读。图片字节与 SQLite 对应记录一致，4 张图片的 SHA-256 均与 Rust 审计清单一致。两轮临时设备及服务已清理，原有模拟器保持原状态。
- 独立故障测试在离线临时项目进行。在保留只读客户端的情况下终止 Rust 写入进程，确认客户端断开，重新连接后旧报告相同。用同一个计划请求键多次启动只产生一条新记录，发生新写入后回退被拒，保留当前库。整条跨进程测试额外重复 5 次均通过。此项没有在移动端运行中途终止数据库进程。
- 运行 `script/check-desktop.sh` 的独立插件工作区 Rust 测试 49 项、宿主契约及 Playwright 现场回放 4 项、Node 测试 10 项通过，插件工作区 Clippy 和组合桌面构建通过。另测宿主调度 6 项、隔离安装提供方联测 1 项。宿主仍有现有未使用代码警告和调试构建链接器告警。最新插件重新安装至独立验收配置档后，复查可打开 19:44 的报告和原图，没有自动启用计划。

## 2026-12-12 独立 GPUI 插件

[解锁后的桌面实测](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/index.html) 收录了实际运行的双端报告、导出附件、系统窗口连续帧和可见窗口中的原型核对。报告列表和画面来自隔离项目。页面标明了每组资料的来源。

[打开本机对照页](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html) 可按场景切换宽窄窗、查看交互过程和采样帧。左侧是 Ego 加载的[统一原型](../../../../Dolina/design/dolina-prototype.html)，右侧是 Dolina 窗口的 GPUI 渲染。每张图可打开原图。[图片校验清单](../../../../Dolina/target/testlab-acceptance/n4-ui/screenshots.sha256) 和日志放在本机构建目录，清理 target 会移除这份副本。

本仓库中的 [testlab-ui](../crates/testlab-ui/README.md) 持有页面、对话卡片、状态栏、项目设置及交互状态。`desktop/src/main.rs` 将其注册给 Dolina。[宿主](../../../../Dolina/crates/dolina/src/workspace/linked_surface.rs) 负责挂载和生命周期，[公开接口](../../../../Dolina/crates/dolina_gpui/src/surface.rs) 提供项目、服务、菜单、路由、卡片与设置挂载点。独立进程继续处理 MCP 服务。旧 `testReports` 声明与 `test_step` 引用仍可读取。

### 桌面前台与双端联测

- 在隔离目录由 Test Lab 的 stdio MCP 服务启动 Playwright 和 Appium，复用两端已构建的应用、已有测试用例和本地测试后端。没有调用模型、接入生产环境或修改业务源码。用普通桌面组合重新打开同一数据库的[当次报告](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/report.json)。安装目录中的清单和 30 个文件逐个与本地包比对一致。
- 运行 `249b26f8-0c39-494a-b40f-31459ff69e77` 两项通过，合计 52.2 秒。iOS 27.2 模拟器用时 32.22 秒，Android 17 模拟器用时 17.74 秒。报价返回商品 5000 分、优惠 1000 分、应付 4000 分。提交前的 [iOS 第 14 步](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/ios-checkout.png) 与 [Android 第 49 步](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/android-checkout.png) 分别显示 ¥50、¥10、¥40，提交后按各自的订单号查询，两个状态均为 `paid`。
- 普通桌面组合中用同一窗口切换 1440 × 900 和 950 × 760。分别点击两端金额断言，查看期望和实际值、打开截图、放大和退出。窄窗回到步骤树后保留选中项。通过 macOS 保存面板从宽窗导出 iOS 原图，从窄窗导出 Android 原图，分别与[步骤附件](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/verified-images.json)逐字节比对，[两份 SHA-256](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/saved-images.json) 均吻合。
- 真实报告暴露了样本未覆盖的证据格式。附件步骤优先使用证据名称，保留原始步骤标识。纯 HTTP 记录直接进入接口页。长请求标识在元数据列截断，保留请求标题宽度。结构化金额和订单结果在核对表中按行展示，标量保留原来的强调样式。已在真实报告宽窄窗复查。
- 另用普通桌面组合和隔离历史样本验证设备菜单定位、Enter 与方向键、重置初始焦点、系统文件选择器取消、四个对比耗时的跳转和返回。没有执行安装或重置。两次历史运行和登录超时属于对比样本，不计入本次双端运行结果。
- 双端联测前两次启动中止。首次 Appium 无界面启动向 DeviceHub 发出退出请求，随后发现原有的 Test Lab iPhone 17 模拟器停机。联测改用后台模拟器和预装的 WDA，限制启动图形应用。验收设备和服务已清理，原有模拟器已在后台恢复到 Booted，先前的前台画面未恢复。

### 解锁后的 27 个场景

按下表的顺序，用带测试驱动的 Dolina 可见窗口重新走过工作区 10 项、对话 14 项和设置 3 项。每批只开一个验收实例，在同一个窗口内切换 1440 × 900 和 950 × 760。使用临时数据目录、模拟服务、审批事件和历史对话，测试驱动通过 GPUI 派发操作。窗口在 macOS 上激活，系统交互另用上面的普通桌面组合验证。没有调用模型。

[前台对照页](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/index.html#37-wide) 中的 54 组场景与尺寸组合都能切换，含操作过程共 197 条[窗口状态记录](../../../../Dolina/target/testlab-acceptance/n4-ui/foreground/window-checks.json)。另用系统窗口采集记录普通组合的列表、设备、添加菜单、两次对比、展开不变和双端报告，合计 12 段、751 帧。可按采样时间播放或拖动逐帧查看。画面中的项目、设备、对话、时间和数据随样本变化，未证明逐像素和所有动画曲线一致。

运行卡分阶段收到排队、构建、运行、失败，两个尺寸各在终态后观察 4.5 秒，新增本次运行状态请求均为 0。另验九种状态、取消和重跑入口。历史双引用的第一次窄窗脚本点击了窗口下方的图片中心，复测时先滚动到可见区域，等待放大控件出现，退出后等待控件消失。两个尺寸下两条引用的附件、放大与退出都已核对。

### 初次离屏验收范围

- 取 `TL_SCENES` 的 10 个工作区、14 个对话、3 个设置场景，按 1440 × 900 和 950 × 760 逻辑像素各取一组。原型按 1 倍采集，原生按 2 倍采集。每个批次只运行一个验收进程，两档尺寸在同一个窗口切换。
- 本轮使用带测试驱动的原生桌面组合，离屏 NSWindow 通过 GPUI 和 Metal 实际绘制。向窗口分发点击、悬停、滚动和按键，记录控件、画面与变化。另单独构建普通桌面组合。系统处于锁屏状态时，无法覆盖前台系统焦点、系统文件选择器或保存原图的系统对话框。
- 离线验收，不调用模型。工作区使用隔离的本地 MCP 服务、样本数据库和附件，设备、环境检查和修复进度均为模拟。对话与审批重放隔离事件，运行状态由本地模拟服务推进。没有连接真实设备、执行真实重置、安装工具链或向外发送请求。测试用例、会话、项目数、标题栏和侧栏数据与原型有差异。逐项检查结果不代表逐像素相同。
- 已修复安装审核空格重复切换、取消后旧进度回跳、菜单对齐、截图放大越界和请求响应布局。保留真实安装工具数、设备状态和项目菜单，不添加原型中的固定业务用例。

### 场景与操作

| 序号 | 场景 | 宽窗和窄窗的操作或观察 |
|---|---|---|
| 1 | [工作区 · 报告 · 失败步骤](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#report) | 选中 Android 登录超时，切换只看失败、全部和日志。原型使用 iOS 金额不符样例。 |
| 2 | [工作区 · 运行列表](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#runs) | 悬停列表、切换三种筛选、展开运行菜单和项目菜单。菜单内容来自当前项目。 |
| 3 | [工作区 · 还没有运行](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#empty) | 检查引导文案，点击「看设备」进入设备页。 |
| 4 | [工作区 · 加载中](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#loading) | 延迟读取 3.1 秒，检查加载动画、错误与重试。 |
| 5 | [工作区 · 两次对比](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#compare) | 核对四个耗时跳转、当次证据、放大图和返回后的展开状态。本次样例为 Android 修复和 iOS 不变。 |
| 6 | [工作区 · 按规则](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#rules) | 切到规则页，检查平台结果列，方向键切换设备。 |
| 7 | [工作区 · 附件已清理](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#purged) | 已清理的附件只显示清理说明。左右键切回保留的断言和截图页。 |
| 8 | [工作区 · 窄窗](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#narrow) | 检查窄窗树与证据的单栏切换，返回后仍定位失败步骤。宽窗同时显示两栏。 |
| 9 | [工作区 · 设备](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#devices) | 检查占用、空闲、启动、离线和添加菜单。初次回车不触发，方向键导航后可按 Esc 退出。 |
| 10 | [工作区 · 重置确认](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#reset) | 确认框初始无操作按钮焦点，回车保持打开，按 Esc 退出。未执行重置。 |
| 11 | [对话 · 运行卡片 · 实时](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#run) | 同一卡片经历排队、构建、运行和失败。按服务状态逐步推进，终态后观察 4.5 秒，无新增本次运行的状态请求。 |
| 12 | [对话 · 运行卡片 · 各状态](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#cards) | 独立重放九种状态，检查取消、打开报告和重跑入口。 |
| 13 | [对话 · 探索](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#explore) | 核对步骤、设备预览和租约。设备画面使用已保存证据。 |
| 14 | [对话 · 探索快到期](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#expiring) | 点击延长租约，等待服务返回后核对续期，再点击结束。 |
| 15 | [对话 · 探索已结束](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#explored) | 设备已释放，点击打开代码草稿。 |
| 16 | [对话 · 审批 · 执行](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#approve) | 初次回车不授权。主动选择仅一次，确认模拟审批记录。 |
| 17 | [对话 · 审批 · 外部](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#approve-ext) | 核对凭据遮挡，回车不授权，主动拒绝。没有向外部发送请求。 |
| 18 | [对话 · 审批 · 破坏](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#approve-destroy) | 仅提供一次和拒绝。回车不执行，主动拒绝。 |
| 19 | [对话 · 从步骤追问](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#ask) | 从 Android 对比步骤进入未发送草稿，核对两份引用和一张可用截图。夹具没有来源会话，回退新对话。 |
| 20 | [对话 · 引用已发送](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#sent) | 从两条历史引用分别回到 iOS 和 Android 对应断言，查看当次截图及放大图。 |
| 21 | [对话 · 首次在项目里测试](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#project) | 核对项目、测试路径和代码版本。 |
| 22 | [对话 · 分仓 · 关联源码](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#source) | 分仓时显示目录选择入口，检查悬停。未实际选择本地目录。 |
| 23 | [对话 · 多目录项目](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#multi) | 多个子仓库按平台展示分支与提交。 |
| 24 | [对话 · 多目录 · 选工程](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#multi-pick) | 点击「用于 Android」，检查选定反馈及未选项弱化。 |
| 25 | [设置 · 安装审核](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#install) | 安装和更新均检查焦点、回车、Tab、空格与 Esc。没有覆盖已有安装。 |
| 26 | [设置 · 插件卡片与授权](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#plugin) | 打开插件设置和忘记项目确认框。回车不执行，Esc 退出。 |
| 27 | [设置 · 环境修复中](../../../../Dolina/target/testlab-acceptance/n4-ui/index.html#fixing) | 模拟修复进度 72%，显示当前检查项、进度和可用操作。没有启动环境安装程序。 |

### 动画与时序

[控件与绘制采样](../../../../Dolina/target/testlab-acceptance/n4-ui/final-verification.log) 记录宽窗 48 组、窄窗 50 组画面与控件。加载骨架、租约环、运行页和设备卡在连续采样中有变化，规则列表切入后保持稳定。设备首卡透明度单调递增，宽窗约 243 ms、窄窗约 242 ms 首次达到 0.999。对比切入、展开「不变」、设备与菜单、取消悬停、选择仓库、安装与更新审核可在对照页切换采样帧。采样时刻包含读图开销，不用于推断显示器帧率或所有缓动曲线精确一致。

重复试跑时，按固定时间截屏会遗漏短暂的构建阶段。改用[逐状态回执记录](../../../../Dolina/target/testlab-acceptance/n4-ui/controlled.log)，在窗口呈现当前阶段后推进服务，检查终态后有无新查询。清理附件场景单独用已过期数据库回放。浏览器原型的右下角场景切换器仅用于验收。

### 离线复验

- [宿主脚本](../../../../Dolina/script/test-native-plugins.sh) 检查独立构建、注册、通用服务挂载、菜单、授权、撤权与安装确认框。常规宿主 234 项通过、24 项默认忽略，GPUI SDK 6 项、进程 API 13 项、无窗口 SDK 2 项通过。额外单独执行的四项测试均通过。另用兼容脚本核对旧包。迁出后在本仓库根目录运行 `python3 script/test-plugin-compat.py packages/plugin`，只验证 Test Lab。
- 在 `plugins/testlab` 目录执行 [script/check-desktop.sh](../script/check-desktop.sh)。修复真实报告显示后重跑，Clippy 严格检查、工作区 40 项、宿主联测 3 项、Playwright 重试 1 项及 Node 服务 9 项通过，桌面组合构建成功。脚本不会驱动系统前台窗口。
- 本轮覆盖页面迁移、系统交互和双端模拟器。下方的旧记录单列，不能据此推断新组合已经验证真实模型续聊、实体设备或后台计划接管。

## 迁移前的桌面记录

早期验收使用当时 [统一原型](../../../../Dolina/design/dolina-prototype.html) 中的 23 个场景。表中每一行单独记录原生程序的证据。画面出现、局部行为通过和完成整项视觉验收是不同的结论。

本机原型截图和场景索引在 [reference](../../../../Dolina/target/testlab-acceptance/scenes/reference/)，原生窗口截图在 [native](../../../../Dolina/target/testlab-acceptance/scenes/native/)。这些是本地构建目录下的验收产物。窗口宽度按逻辑像素记录，桌面常规窗口为 1440 × 900，窄窗为 950 × 760。数据来自隔离的 `demo-shop-tests` 测试仓库。报告和附件由 Playwright 写入；引用场景用模拟 OpenCode ACP 发消息。设备占用卡另有真实 Codex 和 iOS Appium 验证，详见[实施规格](TEST_LAB_IMPLEMENTATION.md)。

| 场景 | 已操作或观察到的结果 | 交互及补充验收 |
|---|---|---|
| 工作区 · 报告失败步骤 | [失败报告](../../../../Dolina/target/testlab-acceptance/scenes/native/report-final.png)。自动选择失败步骤，显示实际断言。走过失败筛选和证据切换。 本地接口真实返回 200，核对值 900 对期望 1000。展开请求查看业务字段、状态和耗时，见[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/http-expanded-wide.png)及[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/http-expanded-narrow.png)。报告树折叠采到 [150 帧](../../../../Dolina/target/testlab-acceptance/scenes/motion/tree-fold/metrics.txt)，证据和页头采样区像素保持稳定。 点击 matrix-ui.spec.ts:3 后，[在当前 Dolina 窗口打开源码](../../../../Dolina/target/testlab-acceptance/scenes/native/report-source-in-app.png)，Esc 回到同一报告。 | [跳到第 74 行](../../../../Dolina/target/testlab-acceptance/scenes/native/close-source-line-74.png)，在应用内编辑器核对。构建日志已在原生应用中[打开](../../../../Dolina/target/testlab-acceptance/scenes/native/build-log-dialog.png)，导出的 JUnit XML 实含 3 个用例及 1 项失败。 |
| 工作区 · 运行列表 | [列表](../../../../Dolina/target/testlab-acceptance/scenes/native/runs.png)。鼠标打开实际运行，方向键切页。 [窄窗失败筛选](../../../../Dolina/target/testlab-acceptance/scenes/native/runs-fail-narrow-verified.png)和[进行中筛选](../../../../Dolina/target/testlab-acceptance/scenes/native/runs-active-narrow.png)。趋势图从下向上入场。打开动效时图表裁区连续变化，关闭时在切页瞬间切换。见[正常采样](../../../../Dolina/target/testlab-acceptance/scenes/motion/run-trend-final/metrics.txt)和[关闭动效](../../../../Dolina/target/testlab-acceptance/scenes/motion/trend-reduced-verified/metrics.txt)。 | 在「进行中」筛选保持打开时，一条实际 Playwright 运行从[1 条可见记录](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-filter-live-selected.png)变成[0 条和空态](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-filter-finished.png)。 |
| 工作区 · 还没有运行 | 零记录项目的[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/empty.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/empty-narrow.png)。 从运行标签用 Tab 和 Enter 分别打开[Agent 草稿](../../../../Dolina/target/testlab-acceptance/scenes/native/empty-agent-key.png)和[设备视图](../../../../Dolina/target/testlab-acceptance/scenes/native/empty-devices-key-narrow.png)。 | [径向光晕](../../../../Dolina/target/testlab-acceptance/scenes/native/close-empty-glow.png)及[同窗缩窄](../../../../Dolina/target/testlab-acceptance/scenes/native/close-empty-glow-narrow.png)均取过样。以烧瓶中心配准，在光晕内部 8 个点测得原生与原型的 sRGB 通道平均绝对差为 1、最大为 6（满量程 255）。[取样结果](../../../../Dolina/target/testlab-acceptance/scenes/reference/empty-glow-samples.txt)。 |
| 工作区 · 加载中 | [冷启动骨架](../../../../Dolina/target/testlab-acceptance/scenes/native/loading.png)。后台刷新保留快照。 | 同一个窗口缩至 950 × 760，记录到[连接中](../../../../Dolina/target/testlab-acceptance/scenes/motion/design-loading-narrow/0025.png)和[切换到运行列表](../../../../Dolina/target/testlab-acceptance/scenes/motion/design-loading-narrow/0090.png)。开启减弱动态效果时，[骨架采样区域](../../../../Dolina/target/testlab-acceptance/scenes/motion/close-cold-reduced/skeleton-region.txt)连续五个采样点内容相同，数据返回后[切入空态](../../../../Dolina/target/testlab-acceptance/scenes/motion/close-cold-reduced/0140.png)。 |
| 工作区 · 两次对比 | 同套真实运行的一条新失败，[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/compare.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/compare-narrow.png)。 [返回报告后按 Enter 再次进入对比](../../../../Dolina/target/testlab-acceptance/scenes/native/comparison-return-key.png)。[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/comparison-cases-narrow.png)显示新增、移除用例。 | [一次修复、一次变慢](../../../../Dolina/target/testlab-acceptance/scenes/native/close-compare-fixed-slow.png)。[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/close-compare-fixed-slow-narrow.png)里[换过基准](../../../../Dolina/target/testlab-acceptance/scenes/native/close-baseline-switched.png)。已点击变慢用例，[返回正确运行并选中耗时用例](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-compare-opens-case.png)。从原始对话打开报告后仍能[选择基准并生成差异](../../../../Dolina/target/testlab-acceptance/scenes/native/design-direct-open-compare.png)。关闭基准菜单后按 Tab [聚焦第一条 Android 差异](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-comparison-row-focus.png)，按 Enter [打开「应付不低于 1 分」的步骤证据](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-comparison-row-enter.png)。 |
| 工作区 · 按规则 | [规则视图](../../../../Dolina/target/testlab-acceptance/scenes/native/rules.png)，方向键切换。 原生[宽窗矩阵](../../../../Dolina/target/testlab-acceptance/scenes/native/rules-parity-wide.png)显示平台、用例数和历史。[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/rules-parity-narrow.png)保留规则及三个平台列。 用同一规则跑三个 Playwright 项目，固定断言输入覆盖两种结果。[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/matrix-three-wide.png)与[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/matrix-three-narrow.png)显示 iOS 失败、Android 和接口通过。点击失败格打开[对应报告](../../../../Dolina/target/testlab-acceptance/scenes/native/matrix-failure-open.png)。此项使用离线断言。 | 变更来源“验收需求 v2”在实际[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-rules-wide.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-rules-narrow.png)及[报告步骤](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-rule-evidence.png)均可见。 |
| 工作区 · 附件已清理 | [截图过期态](../../../../Dolina/target/testlab-acceptance/scenes/native/purged.png)。保留结构化结论，过期测试仅改隔离库的附件时间。 [实际确认手动清理](../../../../Dolina/target/testlab-acceptance/scenes/native/purge-confirmed.png)。同一步的两份日志中，第一份[显示已过期](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-sibling-expired.png)；用 Tab 和 Enter 切到另一份后，[显示实际内容 after](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-sibling-live-key.png)。 | 依照用户给出的完整设计核对[原生宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/design-purged-wide.png)、[窄窗步骤树](../../../../Dolina/target/testlab-acceptance/scenes/native/design-purged-narrow-tree.png)和[窄窗证据](../../../../Dolina/target/testlab-acceptance/scenes/native/design-purged-narrow.png)。具体数据与操作见下文。 |
| 工作区 · 窄窗 | [步骤树](../../../../Dolina/target/testlab-acceptance/scenes/native/narrow-tree.png)、[证据页](../../../../Dolina/target/testlab-acceptance/scenes/native/narrow-evidence.png)、[返回树](../../../../Dolina/target/testlab-acceptance/scenes/native/narrow-back-check.png)。 返回后按左键回到用例并[折叠父节点](../../../../Dolina/target/testlab-acceptance/scenes/native/narrow-parent-collapse.png)。 | 同一窗口在证据页底部从 [950](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-scroll-narrow.png) 调到 [1070](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-scroll-expanded.png) 再[缩回](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-scroll-returned.png)，所选步骤和追问入口保持可见，换行随宽度变化。 |
| 工作区 · 设备 | [添加设备菜单](../../../../Dolina/target/testlab-acceptance/scenes/native/device-menu-wide.png)显示选项说明和分隔线，初始按 Enter 保持打开。iOS 的「看探索」和 Android 的「来自对话」均实际返回来源。两台模拟器结束后均已在设备页见到空闲。 Android 测试占用时从[设备页](../../../../Dolina/target/testlab-acceptance/scenes/native/android-run-holder.png)回到[来源对话](../../../../Dolina/target/testlab-acceptance/scenes/native/android-run-source.png)，[运行通过](../../../../Dolina/target/testlab-acceptance/scenes/native/android-run-complete.png)后[设备恢复空闲](../../../../Dolina/target/testlab-acceptance/scenes/native/android-run-released.png)。 | 用 Tab [聚焦占用卡的来源](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-android-source-focus.png)，按 Enter [回到占用设备的 Android 探索对话](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-android-source-enter.png)。 |
| 工作区 · 重置确认 | [弹窗](../../../../Dolina/target/testlab-acceptance/scenes/native/reset.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/reset-narrow.png)。初始按 Enter 未执行；Esc 取消后可继续操作。 仅对本次验收创建的 iPad mini 实际确认重置。界面先显示[抹掉数据后重新启动](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-device-resetting.png)，再[恢复空闲](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-device-reset-done.png)。核对过模拟器内的验收标记文件已清除。 | 在隔离的 iPad 模拟器上再次确认重置。「正在重置」期间采集了 77 帧，[进度条起止像素](../../../../Dolina/target/testlab-acceptance/scenes/motion/isolated-reset/metrics.txt)随帧移动。 |
| 对话 · 实时运行卡 | [宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/run-wide.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/run-narrow.png)显示进行中的真实运行。点击取消后进入[已取消](../../../../Dolina/target/testlab-acceptance/scenes/native/cancelled.png)。 | 在[对话底部](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-active-footer.png)点击「测试 · 1 个运行中」，实际打开[相同运行编号的报告](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-footer-target.png)。实际发起一条包含三个 Playwright 项目的运行，[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-multi-live.png)与[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-multi-live-narrow.png)均显示三个进度栏。[最终报告](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-multi-result.png)为两项通过、一项失败；用例使用离线断言。 |
| 对话 · 运行卡各状态 | [通过和失败](../../../../Dolina/target/testlab-acceptance/scenes/native/cards.png)及[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/cards-narrow.png)读取已完成的真实报告。插件测试核对失败重跑范围和请求去重。 实际打包 APK 的[构建中](../../../../Dolina/target/testlab-acceptance/scenes/native/build-wide.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/build-narrow.png)、第二次运行的[排队中](../../../../Dolina/target/testlab-acceptance/scenes/native/queued-wide.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/queued-narrow.png)、第一次打包脚本报错的[错误态](../../../../Dolina/target/testlab-acceptance/scenes/native/run-error-wide.png)。两次有效运行最终通过。 专用进程在设备锁等待期间退出。重新打开运行库后显示[已中断](../../../../Dolina/target/testlab-acceptance/scenes/native/interrupted-narrow.png)。停用插件后显示[工具回执](../../../../Dolina/target/testlab-acceptance/scenes/native/disabled-narrow.png)，经卡片进入设置重新启用，[恢复中断结果](../../../../Dolina/target/testlab-acceptance/scenes/native/reenabled-card.png)。 | 用模拟 ACP 启动真实 Playwright 计时用例并取消，采到[正在取消](../../../../Dolina/target/testlab-acceptance/scenes/motion/isolated-cancel/0016.png)和[已取消](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-cancelled-return.png)。修正了中断用例被计入完成数的问题，重新进入对话显示「完成 0/1 后取消」，见[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-cancelled-correct-count.png)与[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-cancelled-return-narrow.png)。 |
| 对话 · 探索 | [iOS](../../../../Dolina/target/testlab-acceptance/scenes/native/explore.png)、[iOS 窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/explore-narrow.png)。Appium 实际读取设置并点入通用。Android 端从[设备占用卡](../../../../Dolina/target/testlab-acceptance/scenes/native/android-exploration-holder.png)回到该[窄窗会话](../../../../Dolina/target/testlab-acceptance/scenes/native/android-source-narrow.png)。 | [新版宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/exploration-live-final.png)和[同窗缩窄](../../../../Dolina/target/testlab-acceptance/scenes/native/exploration-live-narrow-final.png)。模拟 ACP 驱动真实 Appium。在设置 App 连续点击三次，轨迹显示启动、点击目标、页面名称、元素数及读取截图耗时。[展开工具调用](../../../../Dolina/target/testlab-acceptance/scenes/native/exploration-tool-open.png)后可以收起。Android 横屏实测原图 2400 × 1080，按真实宽高比显示；同一窗口缩窄后设备居中、动作在下方。在 Android 模拟器产生 9 个动作后[手动上翻到启动行](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-long-up.png)。同一轨迹增至 13 个动作后[首行位置保持](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-long-appended.png)，下翻可见[最新读取](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-long-last.png)。 |
| 对话 · 探索快到期 | [iOS 短租约](../../../../Dolina/target/testlab-acceptance/scenes/native/expiring.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/expiring-narrow.png)、[到期](../../../../Dolina/target/testlab-acceptance/scenes/native/lease-expired.png)。Android 的 1 分钟租约点击延长后，设备卡显示约 10 分钟后释放。 同一 Android 租约在原生卡片采集[第一帧](../../../../Dolina/target/testlab-acceptance/scenes/native/lease-tick-one.png)与[第二帧](../../../../Dolina/target/testlab-acceptance/scenes/native/lease-tick-two.png)，倒计时持续变化。 | 关闭动效后采集[第一帧](../../../../Dolina/target/testlab-acceptance/scenes/native/close-reduced-lease-a.png)和[第二帧](../../../../Dolina/target/testlab-acceptance/scenes/native/close-reduced-lease-b.png)。 |
| 对话 · 探索已结束 | 实际结束 iOS 和 Android 探索，设备页分别恢复[iOS 空闲](../../../../Dolina/target/testlab-acceptance/scenes/native/exploration-release.png)和[Android 空闲](../../../../Dolina/target/testlab-acceptance/scenes/native/android-released.png)。iOS [打开草稿](../../../../Dolina/target/testlab-acceptance/scenes/native/explore-draft.png)，可复制。 新版在 iOS 实际[结束探索](../../../../Dolina/target/testlab-acceptance/scenes/native/exploration-ended-final.png)并点击打开草稿，[Dolina 内置只读编辑器](../../../../Dolina/target/testlab-acceptance/scenes/native/exploration-draft-in-app.png)显示三个 waitForDisplayed/click，顺序和轨迹一致。Esc 关闭，未调用外部编辑器。 | Android 横屏从[活动卡片](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-android-live.png)实际点击、续租、结束，分别采集[结束卡](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-android-ended.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-android-ended-narrow.png)。点击底部按钮在[应用内打开草稿](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-android-export.png)，文件名和 7 行代码与卡片一致。模拟 ACP 调用真实 Android Appium，采集了[结束过渡的 85 帧](../../../../Dolina/target/testlab-acceptance/scenes/motion/flow-android-end-motion/frames.csv)。原型从首页逐步到结算，点击结束后焦点回到卡片，见[动态采样](../../../../Dolina/target/testlab-acceptance/scenes/reference/explore-transition.json)。在专用 Android 模拟器持有探索租约时排队一项同设备测试，再经 MCP 携带一条验收疑点结束探索。[宽窗](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-handoff-wide.png)与[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-handoff-narrow.png)均呈现疑点和交接的运行编号。核对过该编号的实际 Playwright 结果为通过。疑点由模拟 Agent 根据验收条件生成。 |
| 对话 · 审批执行 | 模拟 Agent 调用实际 broker。选择项目范围后真实运行启动。[审批](../../../../Dolina/target/testlab-acceptance/scenes/native/approve.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/approve-narrow.png)。 执行类项目授权从设置撤回，再次发起相同类别调用时出现[新审批](../../../../Dolina/target/testlab-acceptance/scenes/native/approval-after-revoke.png)，实际拒绝。 | [本次对话允许](../../../../Dolina/target/testlab-acceptance/scenes/native/close-approved-session.png)后在另一独立对话请求相同工具，[再次弹出审批](../../../../Dolina/target/testlab-acceptance/scenes/native/close-new-session-asks.png)。 |
| 对话 · 审批外部 | 实际打开[外部审批](../../../../Dolina/target/testlab-acceptance/scenes/native/approve-ext.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/approve-ext-narrow.png)，拒绝后结束。 | 已在两个独立回环地址核对。允许第一个地址后收到了请求，修改环境文件后出现[新审批](../../../../Dolina/target/testlab-acceptance/scenes/native/external-new-binding.png)，拒绝后第二个地址未收到请求。[缩窄后的审批摘要](../../../../Dolina/target/testlab-acceptance/scenes/native/close-external-wrap.png)已采集。 |
| 对话 · 审批破坏 | [设备重置审批](../../../../Dolina/target/testlab-acceptance/scenes/native/approve-destroy.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/approve-destroy-narrow.png)。初始 Enter 没有触发，点击拒绝。使用了未登记的测试编号。 | [再次请求时按 Enter 保持弹窗](../../../../Dolina/target/testlab-acceptance/scenes/native/close-destructive-enter.png)，[Tab 后出现焦点](../../../../Dolina/target/testlab-acceptance/scenes/native/close-destructive-focus.png)。 |
| 对话 · 从步骤追问 | [草稿](../../../../Dolina/target/testlab-acceptance/scenes/native/ask.png)含稳定步骤引用；手动发送。 在窄窗点击移除引用后直接输入“验收”，[输入焦点仍在原草稿，原有提问也保留](../../../../Dolina/target/testlab-acceptance/scenes/native/flow-ref-removed.png)。 | 在[窄窗草稿](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-long-reference-draft.png)观察长步骤标题截断，点击后[还原原始报告、步骤和完整标题](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-long-reference-return.png)。 |
| 对话 · 引用已发送 | [已发送](../../../../Dolina/target/testlab-acceptance/scenes/native/sent.png)、[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/sent-narrow.png)、[回到原步骤](../../../../Dolina/target/testlab-acceptance/scenes/native/sent-open-step.png)。 | 将生效范围改为「只在手动开启时」，点击已发送的引用[显示服务不可用](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-reference-revoked.png)。恢复项目范围后，再次点击[回到同一个步骤](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-reference-restored.png)。 |
| 设置 · 安装审核 | 从空插件库打开[首次安装](../../../../Dolina/target/testlab-acceptance/scenes/native/install-first.png)及[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/install-first-narrow.png)。未勾选时 Enter 和 ⌘Enter 保持审核页，Esc 取消。更新审核另见[更新](../../../../Dolina/target/testlab-acceptance/scenes/native/install-review-wide.png)。该次安装的清单有 23 个工具，随后增加了删除附件的破坏类工具。 [键盘焦点](../../../../Dolina/target/testlab-acceptance/scenes/native/install-first-keyboard.png)移入确认框，空格勾选，⌘Enter 成功安装。 | 同一窗口缩窄后，滚到[更新审核末尾](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-upgrade-last-line.png)，构建风险说明完整折为两行，确认框及提交按钮可用。 |
| 设置 · 插件卡与授权 | [实际六项检查](../../../../Dolina/target/testlab-acceptance/scenes/native/plugin.png)及[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/plugin-narrow.png)。 关闭后台运行，[复查后仍保持关闭](../../../../Dolina/target/testlab-acceptance/scenes/native/background-off-rechecked.png)，再次打开。[撤回弹窗](../../../../Dolina/target/testlab-acceptance/scenes/native/revoke-enter.png)初始 Enter 保持打开，Esc 取消，再次点击确认后[撤回授权](../../../../Dolina/target/testlab-acceptance/scenes/native/grant-revoked.png)。 | 项目持久授权曾授予[执行类操作](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-grant-before-upgrade.png)。隔离插件从 0.1.0 更新到 1.0.0 后，设置页[显示无项目授权](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-grant-after-upgrade.png)，下次执行[重新询问](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-upgrade-asks.png)。 |
| 设置 · 环境修复中 | [实际 WDA 编译](../../../../Dolina/target/testlab-acceptance/scenes/native/fixing.png)，成功后自动复查。 运行中实际缩至[窄窗](../../../../Dolina/target/testlab-acceptance/scenes/native/repair-narrow-indeterminate.png)并点击取消。此前采样的 [100 帧](../../../../Dolina/target/testlab-acceptance/scenes/motion/environment-repair/metrics.txt) 中，页头及两块检查文字区域稳定。 发现取消后仅有 .app 目录就被误判为已编译。修正后[正确识别缺失](../../../../Dolina/target/testlab-acceptance/scenes/native/repair-incomplete-detected.png)，再次[取消后可以重试](../../../../Dolina/target/testlab-acceptance/scenes/native/repair-cancelled-retry.png)，随后[编译成功并复查通过](../../../../Dolina/target/testlab-acceptance/scenes/native/repair-retry-finished.png)。 | 隔离 SDK 用模拟 sdkmanager 发出进度，实际应用安装按钮走插件修复流程。在窄窗看到[26%](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-image-26.png)、[63%](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-image-63.png)，生成验收标记后[自动复查全部通过](../../../../Dolina/target/testlab-acceptance/scenes/native/isolated-image-finished.png)。此项验证进度和复查，未下载系统镜像。 |

## 「附件已清理」完整报告

在独立验收实例中，模拟 OpenCode Agent 从「测试首单券」对话发起真实 Playwright 运行，并通过 `diagnosis_save` 保存诊断。iOS、Android 和接口各有 6 个用例，移动端金额使用固定输入，接口使用本机回环 HTTP。该样例验证报告从写入到展示的完整链路。移动端设备操作的实测另见上表「探索」。

- **诊断与来源。** 在报告里核对保存者、时间、诊断正文。点击[诊断来源](../../../../Dolina/target/testlab-acceptance/scenes/native/design-diagnosis-origin.png)打开保存诊断的对话。未保存诊断的报告直接展示步骤树。
- **步骤与证据。** 选中「按规则核对优惠」后，左栏标出失败、随后跳过的两步和已完成的清理。过期处理只调整隔离库内该截图的到期时间，附件由服务清理。在截图页按左方向键，[断言的期望 1000 和实际 900 仍可查看](../../../../Dolina/target/testlab-acceptance/scenes/native/design-retained-assertion.png)。按右方向键回到清理提示。
- **追问与窄窗。** 点击「问 Agent 这一步」，[步骤引用出现在发起运行的原对话草稿](../../../../Dolina/target/testlab-acceptance/scenes/native/design-ask-origin.png)，由用户决定何时发送。缩至 950 × 760 时先显示树，选择步骤后进入证据页，可从「全部步骤」返回。宽窗同时呈现树和证据。

## 实时卡片等待结果与运行器提前退出（2026-12-11）

核对了统一原型 23 个场景与本页 23 行记录，表内证据链接在本机均可打开。本轮在运行中的应用复验「实时运行卡」与「运行卡各状态」。隔离工程 card-check 仅有一个持续产生步骤的 Playwright 用例。真实 Codex 通过 Dolina 发起测试，回归本身不调用模型。

- **等待最终结果。** 既有对话的三次运行分别产生 22、62、58 次按事件游标查询。更新后的启动与重跑回执给出带本次 runId 的下一次结果查询参数。新隔离对话中，用户只要求运行并等待结果。Agent 沿用回执参数：38 个采样步骤共生成 87 条事件，两次完成等待分别用时 30.07 秒与 2.31 秒，最后读取一次报告。运行用时 38.4 秒，1/1 通过。[实际 MCP 调用](../../../../Dolina/target/testlab-acceptance/card-wait/status-calls.json)
- **卡片显示。** 在同一个原生窗口内从 1440 × 900 调到 950 × 760，卡片显示当前采样步骤。运行结束后，原卡片切换为全部通过。分别核对了[宽窗运行中](../../../../Dolina/target/testlab-acceptance/card-wait/active-wide.png)、[窄窗运行中](../../../../Dolina/target/testlab-acceptance/card-wait/active-narrow.png)、[窄窗完成](../../../../Dolina/target/testlab-acceptance/card-wait/complete-narrow.png)和[宽窗完成](../../../../Dolina/target/testlab-acceptance/card-wait/complete-wide.png)。
- **提前退出。** 第一次搭建验收工程时，运行进程没有产生步骤，终止后报告错误详情为空。调整隔离工程的依赖位置并修复插件的退出记录后，通过另一个隔离配置主动给当前测试运行器发送 SIGTERM。在[原生卡片](../../../../Dolina/target/testlab-acceptance/card-wait/runner-exit-card.png)点击「打开报告」，[宽窗](../../../../Dolina/target/testlab-acceptance/card-wait/runner-exit-report.png)和[窄窗](../../../../Dolina/target/testlab-acceptance/card-wait/runner-exit-report-narrow.png)均显示收到 SIGTERM 和缺少结束事件。本次有零个用例进入执行。[结构化记录](../../../../Dolina/target/testlab-acceptance/card-wait/runner-exit.json)

## 2026-12-11 逐场景复验

实际窗口使用隔离的 Dolina 验收实例，宽窗为 1440 × 900，窄窗为 950 × 760。Ego 打开当前统一原型，在相同视口分别取图。表中的「原型」是浏览器画面，「应用」是原生窗口。测试记录、设备名称和对话内容随本次输入变化。每行列出实际执行的操作。

本轮覆盖 10 个工作区场景、10 个对话场景和 3 个设置场景。探索使用已登记的 iOS 模拟器及预编译 WDA。审批、引用和卡片回放使用模拟 OpenCode 对话及实际插件服务。运行卡的计时与取消使用真实 Playwright 进程。Demo Shop 产品源码没有变更。

| 场景 | 原型 | 应用 | 已执行的核对 |
| --- | --- | --- | --- |
| 工作区 · 报告 · 失败步骤 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/report.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/report.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/report-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/report-narrow.png) | 从规则矩阵进入 iOS 失败步骤，切换「全部／只看失败」。宽窗并排显示步骤和证据，报告摘要显示设备名、运行来源及失败数。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/report-fail-filter.png) |
| 工作区 · 运行列表 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/runs.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/runs.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/runs-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/runs-narrow.png) | 切换「有失败」和「进行中」，核对记录数、筛选结果及返回后的列表。宽窗展示三项统计，窄窗有滚动条时收为通过率和平均用时两项，拉宽后恢复。展示范围见下方记录。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/runs-filter-narrow.png) |
| 工作区 · 还没有运行 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/empty.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/empty.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/empty-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/empty-narrow.png) | 用空库打开测试页，从空态分别进入设备页和 Agent 草稿。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/empty-draft.png) |
| 工作区 · 加载中 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/loading.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/loading.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/loading-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/loading-narrow.png) | 重新启动隔离实例，从侧栏首次进测试页。两种尺寸都采到服务连接提示和骨架，再分别落到空态或运行列表。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/final-history-loading/frames.csv) |
| 工作区 · 两次对比 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/compare.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/compare.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/compare-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/compare-narrow.png) | 从报告打开两次对比，核对两侧运行日期、编号、用例差异，窄窗打开基准选择菜单并进入用例。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/compare-baseline-narrow.png) |
| 工作区 · 按规则 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/rules.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/rules.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/rules-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/rules-narrow.png) | 宽窗核对用例数和最近记录。窄窗保留三个平台的结果列。点击 COUPON-001 的 iOS 失败结果打开对应报告。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/wide-rule-to-report/frames.csv) |
| 工作区 · 附件已清理 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/purged.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/purged.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/purged-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/purged-narrow.png) | 切到失败步骤的截图标签，显示到期提示。切回对比仍有原断言，追问草稿也保留期望和实际值。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/final-evidence-tab/frames.csv) |
| 工作区 · 窄窗 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/narrow.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/narrow.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/narrow-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/narrow-narrow.png) | 同一报告缩窄后点树中的失败步骤，进入单栏证据页。点击「全部步骤」返回，再拉宽核对双栏。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/narrow-return.png) |
| 工作区 · 设备 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/devices.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/devices.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/devices-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/devices-narrow.png) | 核对空闲和关机设备及预览。在两个尺寸中打开添加菜单。初始 Enter 保持菜单，窄窗靠近底部时菜单向上展开。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/devices-menu-narrow.png) |
| 工作区 · 重置确认 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/reset.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/reset.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reset-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reset-narrow.png) | 点空闲 iPhone 的「重置」。初始 Enter 后确认框仍在，窄窗点取消回到设备卡。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/reset-open/frames.csv) |
| 对话 · 实时运行卡 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/run.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/run.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/run-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/run-narrow.png) | 通过 Dolina 对话和真实插件启动隔离计时用例。运行中缩窄窗口，点取消后原卡显示已取消。实际完成并转绿的记录见上方实时卡章节。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/run-cancelled-narrow.png) |
| 对话 · 运行卡各状态 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/cards.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/cards.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/cards-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/cards-narrow.png) | 隔离库回放九态，在宽、窄窗滚动检查至已中断。停用插件后历史卡出现保存的工具回执，随后恢复插件。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/cards-fallback-narrow.png) |
| 对话 · 探索 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/explore.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/explore.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/explore-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/explore-narrow.png) | 模拟 Agent 通过 Appium 操作 iOS 设置，读取页面树、截图并执行三个点击。宽窗左右排列，窄窗截图和步骤上下排列。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/active-trace/frames.csv) |
| 对话 · 探索快到期 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/expiring.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/expiring.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/expiring-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/expiring-narrow.png) | 一分钟租约显示预警，窄窗点「延长 10 分钟」，预警消失，倒计时回到约十分钟。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/renewed-wide.png) |
| 对话 · 探索已结束 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/explored.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/explored.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/explored-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/explored-narrow.png) | 结束探索后显示三个动作、设备释放、13 行代码草稿。另在零动作的结束卡打开了代码草稿。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/explored-code.png) |
| 对话 · 审批 · 执行 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/approve.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/approve.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/approve-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/approve-narrow.png) | 真实 broker 发起执行审批，显示项目、筛选条件和环境。初始 Enter 保持待审批。窄窗点拒绝；另一次显式授予项目权限后实际启动计时用例。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/final-approve/frames.csv) |
| 对话 · 审批 · 外部 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/approve-ext.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/approve-ext.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/approve-ext-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/approve-ext-narrow.png) | 核对 GET 和隔离环境的回环目标地址。宽窗打开，窄窗拒绝。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/final-approve-ext/frames.csv) |
| 对话 · 审批 · 破坏 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/approve-destroy.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/approve-destroy.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/approve-destroy-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/approve-destroy-narrow.png) | 核对目标平台、设备编号与抹除范围。使用验收专用无效编号，初始 Enter 保持待审批，窄窗拒绝。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/motion/final-approve-destroy/frames.csv) |
| 对话 · 从步骤追问 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/ask.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/ask.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/ask-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/ask-narrow.png) | 从失败断言回到「测试首单券」草稿，首次进入时保留引用和可编辑提问，等待手动发送。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/ask-narrow.png) |
| 对话 · 引用已发送 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/sent.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/sent.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/sent-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/sent-narrow.png) | 手动发送后点已发送的引用，在宽、窄窗分别核对原报告与「按规则核对优惠」的定位。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/sent-link-narrow.png) |
| 设置 · 安装审核 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/install.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/install.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/install-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/install-narrow.png) | 在隔离插件库首次安装。未勾选时 Enter 保持审核，勾选后提交。另在窄窗滚动更新审核到底部，确认风险提示和按钮可达。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/install-update-end.png) |
| 设置 · 插件卡与授权 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/plugin.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/plugin.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/plugin-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/plugin-narrow.png) | 核对六项环境检查、后台运行开关及重新检查。撤回执行类项目授权后再发起调用，再次出现审批。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/grant-revoked.png) |
| 设置 · 环境修复中 | [宽](../../../../Dolina/target/testlab-acceptance/review-21/reference/wide/fixing.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/reference/narrow/fixing.png) | [宽](../../../../Dolina/target/testlab-acceptance/review-21/fixing-wide.png) · [窄](../../../../Dolina/target/testlab-acceptance/review-21/fixing-narrow.png) | 点击缺少镜像的安装按钮，看见卡头切到「正在修复环境」；窄窗滚到镜像行看见 26%，完成后自动复查，卡头显示「服务运行中」。 [操作记录](../../../../Dolina/target/testlab-acceptance/review-21/fixing-active-narrow.png) |

**动效与稳定区域。** 在原生窗口记录了趋势图载入、步骤切换、租约续期、结束探索、审批退出及环境修复。对环境修复的 91 帧、证据切换的 86 帧、打开报告的 102 帧和探索动作的 142 帧分别取固定区域，同一组内每个区域的像素摘要均只有一个值。这四项验证的是对应标题或侧栏的稳定性。完整的浏览器和原生渲染器逐像素等价性、每一个缓动参数的逐帧误差均不在这个结论内。[稳定区域采样](../../../../Dolina/target/testlab-acceptance/review-21/stable-regions.tsv) · [原型交互采样](../../../../Dolina/target/testlab-acceptance/review-21/reference/interactions.json)

**运行卡数据。** 九态中的排队、构建、运行、取消中使用单独回放库，其余取自已结束的运行。取消、权限撤回与停用插件通过应用操作。系统镜像修复使用只写临时 SDK 目录的模拟下载器；真实 WDA 编译、取消与重试见前面的环境修复记录。

**修复后回归。** 对比页首次调整时，基准选择器重复注册悬停样式，实机打开导致原生进程退出。移除重复注册后，重新构建并打开相同对比，在窄窗打开更换基准菜单并从用例进入报告。另修正了窄窗页头动作对齐、报告平台顺序和设备标签、三类审批摘要及插件环境状态。审批摘要遇到无法完整描述的新增参数会回退到原有的脱敏详情。

**自动化结果。** Dolina 可执行程序默认测试集 204 项通过，22 项按各自前置条件默认忽略。另用独立目录逐项启用了其中 3 项 Test Lab 集成测试，空工作区、已登记模拟器和只读失败报告均通过。插件的 2 项 Node 测试通过。[宿主](../../../../Dolina/target/testlab-acceptance/review-21/regression/host.log) · [插件](../../../../Dolina/target/testlab-acceptance/review-21/regression/plugin.log) · [空工作区](../../../../Dolina/target/testlab-acceptance/review-21/regression/empty.log) · [设备](../../../../Dolina/target/testlab-acceptance/review-21/regression/devices.log) · [报告](../../../../Dolina/target/testlab-acceptance/review-21/regression/report.log)

**运行历史。** 在[存储与清理](../../../../Dolina/design/dolina-prototype.html#testlab-storage)核对本机占用、设置、管理记录、预览、取消和确认。宽窗和窄窗都要能操作，初次按 Enter 不执行清理。调试、回归、附件默认分别保留 7、90、14 天。用隔离项目覆盖结束时间边界、跨日首次打开、重启、标记保留、附件先到期、运行中任务、未同步回归和超过最近 100 条的历史。清理范围变化时重新预览。旧对话保留结论并隐藏失效操作。详见[总体设计第 10 节](TEST_LAB_DESIGN.md#10-数据存储)。

## 2026-12-12 插件接口回归

本轮使用独立测试目录、测试对话 ID、本机模拟后端与真实 iOS 和 Android 模拟器，未调用模型。应用源码工作区保持干净。通过插件 MCP 直接发起构建、安装、执行和探索，报告由 Dolina 通过只读接口获取。没有修改现有用户对话或重新进行真实模型验收。

| 版本 | 提交 | 接口 | iOS | Android | 报告 |
|---|---|---|---|---|---|
| qa-source-v1 | `61b0bb9a` | 4/4 | 通过 18.481s | 通过 7.504s | [1ad59a91](../../../../Dolina/target/testlab-acceptance/worker19/qa-source-v1/index.html) |
| HEAD | `4238a54c` | 4/4 | 通过 17.345s | 通过 7.582s | [b4451d92](../../../../Dolina/target/testlab-acceptance/worker19/HEAD/index.html) |

首轮 Android 未配置到模拟后端的端口映射，登录失败，保留了[失败报告](../../../../Dolina/target/testlab-acceptance/worker19/android-port-failure/index.html)。仅对隔离设备配置映射后重跑。两次成功运行均核对接口边界、结算金额和提交后订单，分别解码查看四张提交前截图，商品 ¥50、优惠 ¥10、应付 ¥40。多 Git 项目的比较优先使用各平台安装回执中的仓库、版本和提交。见[运行及构建记录](../../../../Dolina/target/testlab-acceptance/worker19/receipts.json)。

**双端探索**  已在两个模拟器上执行登记、探索、确认设备占用与来源、拒绝其他对话结束租约、续租、拍快照、点击登录框、结束、检查空闲、导出代码并在新 Appium 会话回放。Android 裸 resource-id 的点击最初返回 stale，改为精确匹配属性，实时动作与导出共用定位逻辑，双端复测通过。未重置设备，未打开 Xcode 界面。Test Lab 的 Node 测试 6 项通过。服务和 Android 端口映射已清理。

**原型**  本次统一原型有 27 个场景。Ego 在 1830 和 780 像素宽度各保存 27 份页面记录。1440 和 780 像素下分别核对 25 个交互或状态变化和两个只读项目卡的已记住状态。记录包括焦点及采样时可见的动画，不构成逐帧一致性证明。见[逐场景索引](../../../../Dolina/target/testlab-acceptance/worker19/index.html)。

**宿主**  离线隔离安装验证空工作区、设备登记持久化、失败报告和双端报告。GPUI 测试窗口在 1440 × 950 和 780 × 950 下点击运行、规则、设备、添加设备菜单、Esc 关闭、列表筛选、报告、对比、不变计数与两端各两个耗时链接，确认图片加载和返回后展开状态。对应测试为 `dual_platform_report_window`，需启用 `ui-test` 和含双端报告的隔离目录。

## 2026-12-12 解锁后的原生窗口复核

[查看桌面验收记录、宽窄窗原图及连续帧](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html) · [逐项清单](../../../../Dolina/target/testlab-acceptance/worker19/native/checklist.json) · [最终测试日志](../../../../Dolina/target/testlab-acceptance/worker19/native/test-results.log)

以 [Dolina 统一原型](../../../../Dolina/design/dolina-prototype.html) 的 `TL_SCENES` 为清单。解锁后在 macOS 上运行独立 Dolina，逐项核对 27 个场景的两种布局。每次只开一个本轮验收实例，在同一窗口切换 1440 × 900 和 900 × 760。应用最小宽度为 900，本轮实测调整到 780 时系统仍返回 900。780 宽的补充检查由 Ego 原型和 GPUI 测试窗口完成。原型宽窗截图为 1830，安装和重置弹窗另取 1440，等进入动画结束后截图。截图来自各步骤的实测，修复后对受影响入口复测。点击详情可看原图，连续帧记录实际采样时间，包含等待服务响应的时间。共收录 67 段、4306 帧，覆盖主要操作，未对每个尺寸的所有动画逐帧做等价判定。

**测试边界**　使用独立数据目录、会话和安装副本。Agent 为模拟 OpenCode，实际使用宿主界面、插件工具和项目 Git 数据。探索使用本机 iOS 模拟器，运行卡含本地计时用例及历史记录回放。对比页读取此前真实双端运行报告。没有在本次 UI 回归中重新构建业务应用或接入真实模型。安装进度使用隔离的模拟 SDK 管理器，不改系统 SDK。外部访问、破坏性操作均拒绝，重置、忘记项目和删除附件只验证确认与取消。未启动 Xcode 图形界面。

**实测修正**　显式配置的分仓源码不再误报缺少，项目卡与页面摘要一致。审批显示实际工具名。报告标出期望值和实际值差异，进度段分次入场。失败卡突出规则和不一致的值，支持打开报告，步骤编号和报告树共用可见性判断。等待用例清单时避免显示 0/0。检查项支持声明修复图标，并区分缺失、建议和修复中。记住的项目对长路径显示省略号。忘记项目、重置和删除附件的确认面板支持 Esc 退出。

| 场景 | 实测路径 | 桌面记录 |
|---|---|---|
| 01 报告 · 失败步骤 | 按键移动焦点，回车切换断言。展开与收起用例，查看期望和实际值的差异高亮。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#report) |
| 02 运行列表 | 筛选失败与全部，观察统计条入场。重新识别已配置的分仓源码，页头显示分支和提交。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#runs) |
| 03 还没有运行 | 从空态进入设备页，检查主次按钮位置。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#empty) |
| 04 加载中 | 观察骨架屏和列表切换。窄窗取自实录第 19 帧。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#loading) |
| 05 两次对比 | 对比两个版本，展开和收起不变项，分别点基准与本次的耗时，返回后检查展开状态。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#compare) |
| 06 按规则 | 查看三平台结果，点 iOS 失败格打开报告。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#rules) |
| 07 附件已清理 | 切到截图页核对附件清理提示，再回到对比。另验删除弹窗 Esc 退出，未删除附件。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#purged) |
| 08 窄窗 | 在步骤列表与证据之间切换，返回步骤列表。宽窗同时显示树和详情。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#narrow) |
| 09 设备 | 检查三列和单列卡片、添加菜单、设备占用和返回原对话。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#devices) |
| 10 重置确认 | 打开重置确认并用 Esc 取消，两次检查设备仍空闲。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#reset) |
| 11 运行卡片 · 实时 | 在隔离会话中批准一次，执行本地计时用例，核对卡内进度，点取消并查看终态。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#run) |
| 12 运行卡片 · 各状态 | 回放排队、构建、运行、通过、失败、出错、取消中、已取消、中断。两种宽度的失败摘要均显示第 5 步，实点进入对应报告。回放中未结束记录的累计时间包含历史间隔。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#cards) |
| 13 探索 | 模拟 Agent 调用探索，连接真实 iOS 模拟器，检查预览、动作和租期。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#explore) |
| 14 探索快到期 | 设备租期不足一分钟时打开续租提示，操作续期并观察计时变化。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#expiring) |
| 15 探索已结束 | 结束探索，查看结束摘要与设备空闲状态。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#explored) |
| 16 审批 · 执行 | 检查工具名、范围和回车保护，另一次仅允许本次执行。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#approve) |
| 17 审批 · 外部 | 核对访问目标、方法及工具名，未选中时回车不批准，主动拒绝请求。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#approve-ext) |
| 18 审批 · 破坏 | 检查破坏性操作的目标、风险提示和回车保护，拒绝请求。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#approve-destroy) |
| 19 从步骤追问 | 从报告选择问 Agent 这一步，进入原测试对话，查看待发送引用。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#ask) |
| 20 引用已发送 | 在隔离对话发送，点已发引用回到对应断言。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#sent) |
| 21 首次在项目里测试 | 在同仓项目调用项目检查，核对 Git 信息、测试目录及记住状态。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#project) |
| 22 分仓 · 关联源码 | 打开系统目录选择器，选隔离 Git 仓库。新开对话检查沿用结果。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#source) |
| 23 多目录项目 | 核对多个 Git 子目录的平台归属、分支、普通目录和窄窗折行。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#multi) |
| 24 多目录 · 选工程 | 两个 Android 工程并存，在窄窗选择其中一个，检查其余选项变淡。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#multi-pick) |
| 25 安装审核 | 检查两项上下文权限、回车保护和勾选确认。在隔离目录安装插件。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#install) |
| 26 插件卡片与授权 | 核对环境、后台开关、授权和记住的项目。打开忘记项目确认，回车不提交，Esc 取消并保留关联。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#plugin) |
| 27 环境修复中 | 模拟 SDK 下载，观察进度条和取消，复检后恢复缺少标记。原型示例为预编译，实测用镜像下载。 | [宽窗与窄窗](../../../../Dolina/target/testlab-acceptance/worker19/native/index.html#fixing) |

**最终校验**　在 Dolina 根目录离线执行 `cargo test -p dolina -p dolina_plugin_api`，225 + 11 项通过，默认忽略 26 项。另以 `ui-test` 单独运行 `dual_platform_report_window` 通过。本仓库执行 `npm test`，6 项通过。`git diff --check` 通过。截图、连续帧和日志均在原验收机的 `Dolina/target/` 下，清理构建产物后链接失效。

## 2026-12-18 空工程、设备识别与失败截图

使用临时配置、独立测试目录和两台新建模拟器，运行原生计数器示例。未调用模型，未连接团队服务器。实测窗口使用同一份模拟器运行数据的隔离副本。

| 场景 | 验收结果 |
| --- | --- |
| 空工程与错误提示 | 在 Dolina 窗口切换用例、运行记录和损坏配置的项目。空用例页可进入写用例和设备，历史页仅提示正式运行，损坏配置显示检查提示。按回车不会触发操作。另用离线测试覆盖空团队草稿、已发布版本和无匹配搜索。 |
| Android 设备标识 | 用设备列表返回的 AVD 名称登记、检查应用、探索和运行。仅枚举与检查应用时仍停在锁屏。重名、连接复用和构建后目标变化由模拟 ADB 测试覆盖。 |
| 屏幕准备 | Android 17 无密码滑动锁下，探索及双端回归均可进入应用。熄屏后单端调试通过。带凭据、状态无法确认、取消及解除失败由模拟 ADB 测试覆盖。 |
| 运行和截图 | Android 与 iOS 分别验证初始值、两次加一和重置。双端 8 项断言全部通过，可读取 16 张图。特意令第二次加一的预期为 3，实际为 2，点击父步骤、子断言及放大图都能看见 2，切回前一步显示 1。恢复预期后重跑通过。 |
| 运行记录隔离 | 重开服务后 1 个用例、5 次正式运行（含 1 次故意失败），调试成功和调试失败各 1 次，均未出现在正式记录。临时模拟器已删除。 |

## 2026-12-18 用例方案、控件判断、重跑与插件更新

使用独立的 Dolina 配置、测试工程和设备数据。iOS 27.2 与 Android 17 模拟器运行各自的原生计数器应用。用例通过公开设备封装读取状态和点击按钮，全程不调用模型。

| 场景 | 验收结果 |
| --- | --- |
| 禁用与遮挡 | 初次打开、减到零和重置后，减号都显示为禁用。正数时恢复可用。另用快照测试确认明确遮挡的优先级。 |
| 同名文字 | 用按钮本身定位 iOS 上的加、减和重置，实际数值每次只变化一次。模拟快照另覆盖多子项、独立动作、边界不符和操作结果不明。 |
| 设备证据 | 从首页运行 Android + iOS。核对报告中的两个目标与实际模拟器相符，每端 11 项检查通过，共取回 34 张截图。未核实的源码版本保留未验证状态。 |
| 失败重跑 | 仅将 iOS 减法预期改为 99，实际是 1，Android 通过。恢复正确预期后分别用接口和报告的「重跑失败」操作复测。每次只有 iOS，标题不变，11 项检查通过、17 张截图可取，双端完整回归标记为否。 |
| 方案确认 | Pi 连接真实模型，测试程序分别模拟拒绝和同意。确认问题自身说明范围、步骤及预期，拒绝后没有落盘，同意后才写用例并进入目录。未调用业务接口。五种内置 Agent 的普通会话均使用模拟服务做回归。 |
| 安装和更新 | 长权限清单独立滚动，1440 × 900 和 900 × 560 的运行窗口中授权栏始终可见。未确认时回车不会安装，Tab 后可用空格切换授权。使用同版本不同安装目录的签名包，从应用更新后直接运行，核对新版服务路径和双端设备。 |

在更新时仍有活动客户端的场景中，独立服务测试同时连接新旧安装目录，确认未将业务请求交给旧服务。旧客户端释放后新服务能接手。宿主回归覆盖更新遇到请求取消、不同配置目录以及未变更的其他工具。

### 2026-12-18 报告对比页的无值记录

同一份旧报告在更新前会在「点击」和「等待元素」下显示多余的 `null`。更新后对比页保留两项业务核对，日志仍显示两次设备操作及耗时。仅等待控件的步骤显示「这一步没有核对项」。另一个步骤显式记录的 `null`、`0` 和 `false` 均可见。覆盖了 1440 × 900 双栏和 910 × 675 单栏窗口。

使用安装后的签名包，在隔离配置中从用例首页启动 iOS 和 Android 模拟器，各 11 项检查通过，可取回全部 34 张截图。两端共 26 条无值设备操作保留在报告数据中。此次未调用模型。

## 2026-12-31 项目经验紧凑列表

按统一原型改为一个列表，按已验证、待复核、排查记录排序，不再分组或折叠。顶部汇总三种状态的数量。每行显示平台、现象和一行做法，排查记录的做法前标「复核方法」。右侧状态按钮显示当前状态，已验证为绿色，待复核为强调色。点状态按钮打开菜单，用户可改成三种状态中的任意一种，改回自动判断的状态即取消手动设定。点行展开完整做法和状态原因，手动设定的显示「你手动设置的状态」。悬停时出现单条删除，右上角保留搜索和清空。

服务只调整页面浏览分支。待复核条目在页面上显示原做法和原因，Agent 查询时仍拿不到未复核的做法和公共方法，排查记录仍只给下一步核验。`node --test test/project-lessons.test.mjs test/engineering.test.mjs test/run.test.mjs` 共 106 项通过、1 项跳过，`cargo test --locked -p testlab-ui --features ui-test` 共 92 项通过。

签名包 `ccdae386f745` 从设置更新到日用版，`check-installed` 核对 104 个文件一致，工程 kit 仍是原有 4 个定制文件，依赖副本存在。在 1440 × 900 日用窗口用真实的 39 条本机经验核对默认状态、展开单行和悬停删除，未删除数据。排查记录展开、搜索和窄窗只在组件测试中覆盖，尚未在日用窗口逐项操作。Windows 和 Linux 未实测。此次未调用模型。

### 2026-12-31 项目经验不再限量和过期删除

做法和排查记录取消 32 条上限和 30 天删除，只有用户在页面删除或清空时移除。验证记录超过 30 天或被归档后，做法转为 `evidence_expired` 待复核，Agent 定向查询时仍拿到原做法并要求现场复核。页面列出全部已保存做法，原先被隐藏的诊断变更、后续失败等状态统一显示为待复核。Agent 每次最多取 8 条的规则不变，未复核的做法仍不作为已验证的做法交给 Agent。

运行分类改为每次查询内只算一次，较早证据的补读改为共享一次扫描。合成数据下 1000 条做法的页面数据从约 3.6 秒（600 条时）降到约 0.5 秒。界面组件测试中 1000 条做法每帧约 15 毫秒，2000 条全部展开并全部绘制时约 0.13 秒。相关 Node 测试 251 项通过、3 项跳过，界面 92 项通过。签名包 `47f0d1fd0fd7` 已更新到日用版，`check-installed` 核对 104 个文件一致，工程 kit 保留原有 4 个定制文件。日用页面从 7 条做法变为 8 条，新增显示的是此前因诊断变更被隐藏的一条。Windows 和 Linux 未实测。此次未调用模型。
