# 禅道插件开发

从本目录运行下列命令，Rust 依赖需已缓存。核对 `src`、`ui/src` 和 `plugin/dolina-plugin.json`。Agent 需要补充信息时使用 `dolina_input` 的 `dolina_ask_user`，写回仍须逐次确认。

- 运行 `bash script/check-sources.sh`，覆盖本地模拟登录、读取、写回逐次确认、撤权及无 Node 环境。
- 回归旧 Worker 兼容性时运行 `bash script/check-worker.sh`。历史样本仅用于测试。

## Windows 原生复验

使用 Windows 自带的 curl、Node 24 或更高版本和已缓存的 Rust 工具链。在插件目录执行 `cargo test --locked --offline`、`cargo test --locked --offline --manifest-path ui/Cargo.toml` 和 `cargo build --locked --offline --manifest-path tests/host/Cargo.toml`。构建含 Worker 的测试程序时，沿用宿主构建的 `DOLINA_WINDOWS_NODE_RECEIPT`，把匹配的随包 runtime 目录放在 task-contract.exe 旁边。

在已登录的 Windows 桌面会话运行 `task-contract.exe read <端口>` 和 `task-contract.exe contract <端口>`。每轮用新临时目录、目录内带 isolated-test 标记的 DOLINA_DATA_DIR、DOLINA_NO_KEYCHAIN=1 和独立的 `node tests/legacy-worker/mock-server.mjs 0`，端口取服务首行输出。无 Node 场景单独用不带 runtime 的测试程序，在客户端 PATH 移除 Node 后运行 `task-contract.exe no-node <端口>`。每轮结束后关闭模拟服务，清理本轮临时数据。

SSH 后台会话可能无法初始化 Worker。旧 Worker 在 AppContainer 内访问本机回环服务也可能超时。这两种情况要与原生适配器结果分开记录。
