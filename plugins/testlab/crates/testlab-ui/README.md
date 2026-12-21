# Test Lab 原生界面

`testlab-ui` 用 Rust 和 GPUI 绘制工作区、报告、证据、设备、项目选择、探索和运行卡片，以及状态栏与设置页中的项目列表。宿主为多个插件共用同一套窗口、主题、菜单、路由和服务访问接口。发行版通过 [desktop-module.json](../../desktop-module.json) 直接依赖发布 SDK 中的 `dolina_gpui` 等公共类型。

## 加载方式

[发行脚本](../../script/package-desktop.sh)使用客户端对应的开发套件导出 `testlab_ui::SURFACE`，将本机原生界面与[运行服务](../../packages/plugin/dolina-plugin.json)一起签入 `.dolina` 包。安装并授权后，Dolina 按签名、共享运行库摘要、插件标识、服务名、项目范围和启用状态挂载界面。GPUI 代码与宿主共用一个进程，仅安装可信来源的签名包。

单独的 `packages/plugin` 目录只提供服务。[旧桌面入口](../../desktop/src/main.rs)保留用于静态组合兼容测试。

## 界面与数据

新版服务使用声明式 API `^1.6`。[页面定义](src/test-reports.json)由 `include_str!` 编入此 Rust 库，包含平台信息、引用协议、文案与工具映射。宿主只提供同一服务的工具和任务声明。[兼容检查](src/declaration.rs)核对页面所需的 18 个工具、授权分类、条件、按钮、可见性、通知和唯一的可调度运行任务。旧安装包仍可提供完整的 `testReports`。修改页面定义后，按当前 SDK 重建插件包并重新签发。

受信任的原生按钮须同时在 `SURFACE.user_actions` 与安装包的 `userAction` 中登记。仅供界面使用的项目操作设置 `uiOnly`。启动、取消、重跑成功时由服务通知当前项目。卡片和计划通过 `SURFACE.progress` 共享进度。直接打开运行时，报告从用例补全平台进度，默认定位到可见的业务步骤，用户手动选择后不会被后续进度覆盖。

| 模块 | 职责 |
| --- | --- |
| `lib.rs`、`declaration.rs` | 校验可接受的清单，挂载工作区，按当前项目读取运行、报告和来源对话 |
| `dashboard.rs`、`report_menu.rs`、`fleet.rs` | 运行列表、规则、设备和菜单。菜单动作通过宿主绑定到当前页面 |
| `comparison.rs`、`evidence.rs`、`artifacts.rs` | 两次对比、步骤选择、关联截图和对话引用 |
| `project_card.rs`、`projects.rs` | 对话中选择源码目录、使用指定平台的子仓库、查看和忘记已记录的项目 |
| `run_card.rs`、`explore_card.rs`、`status.rs` | 运行回执、探索轨迹、租约和状态栏。进度条与文本高光复用 SDK 实现 |

页面访问在线数据时通过 `surface::Tools` 请求已声明的工具。只读调用返回解包后的数据，显式操作走宿主的用户动作授权，返回 MCP 回执。宿主会复核项目、安装版本、可用工具和页面生命周期。现有服务仍由 Node 提供。历史 SQLite 快照的独立读接口位于 `testlab-storage` 和 `testlab-plugin`。

`card_policy` 决定是否合并同轮状态查询。宿主限定为当前服务和当前轮次，插件再匹配成功启动或重跑的运行编号。其他运行、无法解析的回执和工具报错仍显示独立记录。卡片发起导航时带上原项目和目标运行，宿主负责切换并校验来源。

## 离线回归

从 `dolina-plugins/plugins/testlab` 执行。`Dolina` 与 `dolina-plugins` 位于同一父目录，需要预先缓存 Cargo 依赖。

装好 Node 24 及以上版本、工作区 npm 依赖和 Clippy 后，运行 [script/check-desktop.sh](../../script/check-desktop.sh) 可以一次检查插件代码、GPUI 控件、宿主快照、Playwright 重试、服务契约和桌面构建。脚本用临时配置目录，不启动桌面应用。只跑 Rust 界面测试和构建可用下面两条命令。

```sh
cargo test --locked --offline -p testlab-ui --features ui-test
cargo build --locked --offline --manifest-path desktop/Cargo.toml
```

[契约和交互测试](src/contract_tests.rs) 读取 [冻结样本](../testlab-storage/tests/fixtures)，在内存中重放两个项目的同名对话、运行和已清理截图。GPUI 测试通过 SDK 挂载真实视图，使用模拟的服务和菜单接收器。它覆盖同窗宽窄切换、设备菜单请求、列表筛选、双端耗时跳转、截图解码、返回后保持展开、运行卡与状态栏跳转、多仓选择及探索租约。

这些测试不访问用户对话，不调用模型，不启动模拟器。原生桌面的菜单呈现、动效时序、真实工具授权以及 agent-device 联测仍应在独立配置档里分开验收。
