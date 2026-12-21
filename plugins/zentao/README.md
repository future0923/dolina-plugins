# 禅道事项插件

在 Dolina 的「设置 → 插件」中选择「安装插件」，通过「选择插件包或文件夹」打开 `ZenTao.dolina`，核对网络权限和事项入口。安装后按[连接说明](docs/CONNECTION.md)填写站点、账号和密码。**用户只接收一个插件包**，无需下载源码、编辑文件或编译插件。

本地包升级时将新版文件放回原路径，再从「我安装的 → 禅道 → ··· → 检查更新」核对变化。只要桌面 SDK 兼容，原生页面和事项适配器 都可随插件单独升级。

| 模块 | 职责 |
|---|---|
| [适配器](src/lib.rs) | 在通用事项 SDK 上注册受信任的来源、认证版本、登录路径和可接管的安装快照 |
| [会话](src/client.rs)、[事项](src/domain.rs)、[提交](src/writeback.rs) | 处理站点请求、响应、字段、历史和操作。通过宿主提供的 Transport 访问已授权目标 |
| [GPUI 界面](ui/src/lib.rs) | 连接表单布局、待办、行、详情及窄窗。密码输入、确认及对话导航归宿主 |
| [桌面模块](desktop-module.json) | 在同一原生模块中导出事项适配器与 GPUI 布局 |

## 使用条件

1. 禅道的登录、读取、写回和界面都由 Rust 完成。完整安装包仅含[原生任务清单](plugin/dolina-plugin.json)、Rust 模块和签名，运行禅道无需 Node.js。请先使用支持 `execution: "native"` 的客户端。
2. 客户端核对发行签名、SDK 和来源注册。更高版本的签名桌面包在发行方、授权、事项声明及认证协议均一致时可以继续使用原连接。回退、重新授权或缺少升级记录时需重新连接。
3. 连接仅填站点、账号和密码。卡片按次确认加备注、解决或激活。确认前仍可修改说明或选择先不写。若回执不明确，先在原系统核实。禁止自动补发。详见[认证和写回约定](docs/ZENTAO_PLUGIN_IMPLEMENTATION.md)。

0.9.3 保留禅道待办中仍指派给当前账号的已解决 Bug，便于验收。

## 离线复验

[旧版 Worker](tests/legacy-worker/) 仅用于协议对照和兼容性测试，禁止打入发行包。保留该目录的原始快照以验证旧版指纹。Node 用于运行本机模拟站点、旧版 Worker 及打包工具。

以下两组联测需要 macOS、Node、Rust、相邻的宿主仓库和本机已缓存的构建依赖。脚本默认复用 `../../../Dolina/target`，也可以通过 `CARGO_TARGET_DIR` 指定构建目录。每次使用隔离的临时配置和本机模拟服务，禁用系统钥匙串，不访问线上禅道，不调用模型。

```sh
script/check-worker.sh
script/check-sources.sh
```

- [Worker 联测](script/check-worker.sh)执行 Node 测试、安装包校验，并将 `tests/legacy-worker/` 绝对路径交给通用测试宿主。两个独立配置分别验证登录与凭据生命周期、单次确认与丢失回执。
- [原生联测](script/check-sources.sh)运行 Rust 单元测试、[协议回放](tests/worker_replay.rs)和界面组件测试。三个进程依次使用原生适配器、Worker、原生适配器，在同一隔离配置内验证切换后要重新连接。最后换新配置，检查并发刷新、[两个来源](tests/host/peer/dolina-plugin.json)之间的授权隔离、单次确认、丢失回执、撤权和断开。另在无 Node 的客户端进程验证纯原生清单安装、登录、三类事项读取和单次确认写回。界面组件测试不覆盖实际窗口的焦点和动效。

## 发行方独立打包

打包机需准备本仓库、目标客户端的开发套件、对应的 `Dolina.app` 和发行方认可的 Ed25519 私钥。使用 macOS、命令行工具、Node 24 以上，以及与 `sdk.json` 的 `compiler` 匹配的 Rust 工具链和目标架构。私钥保存在仓库外的发行环境。无需 Dolina 或其他插件的源码。

```sh
script/package-desktop.sh /path/to/sdk /Applications/Dolina.app \
  /secure/publisher.pem "$PWD/dist/ZenTao.dolina"
```

[打包脚本](script/package-desktop.sh)按[模块声明](desktop-module.json)构建本仓库的 Rust 适配器和 GPUI 布局，再由 SDK 的 `pack.mjs` 将原生模块与[原生声明](plugin/)一起签发。输出路径须为新文件。升级时若共享运行库摘要发生变化，发行方用新 SDK 重新构建插件。

可通过 `DOLINA_PLUGIN_BUILD_CACHE` 指定独立的私有依赖缓存。缓存齐备时可设 `CARGO_NET_OFFLINE=true`。本机验证默认使用临时签名，正式发行请设置 `DOLINA_CODESIGN_IDENTITY` 并完成对应签名和公证检查。

## 历史静态组合联测

[旧桌面入口](desktop/src/main.rs)和[双插件组合](tests/combined/src/main.rs)保留用于联测旧版宿主，依赖并列放置的源码仓库。独立发行使用上面的 `package-desktop.sh`。
