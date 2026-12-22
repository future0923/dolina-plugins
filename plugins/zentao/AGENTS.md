# 禅道插件开发

从本目录运行下列命令，Rust 依赖需已缓存。核对 `src`、`ui/src` 和 `plugin/dolina-plugin.json`。Agent 需要补充信息时使用 `dolina_input` 的 `dolina_ask_user`，写回仍须逐次确认。

- 运行 `bash script/check-sources.sh`，覆盖本地模拟登录、读取、写回逐次确认、撤权及无 Node 环境。
- 回归旧 Worker 兼容性时运行 `bash script/check-worker.sh`。历史样本仅用于测试。
