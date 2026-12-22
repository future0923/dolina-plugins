# iOS 排障

- 按问题选择检查项。iOS 检查 Workspace、Project、Scheme 和 Debug 目标，用可用的 XcodeBuildMCP、xcodebuild -list、-showBuildSettings、-showdestinations 交叉验证。查看 app_prepare_status 的 evidence、首个错误与复验记录。核对 Podfile.lock、Pods/Manifest.lock、缺失模块及仓库是否包含依赖。分析 EXCLUDED_ARCHS、lipo 的架构和 otool 的平台，arm64 不代表兼容模拟器。按证据验证其他可用 Scheme 或目标。My Mac (Designed for iPhone) 只在被列出时作为独立候选，能编译、能启动和能跑移动自动化分别核实。真机核对开发团队、签名身份和私钥是否匹配、描述文件有效期、App ID 及设备覆盖，仅反馈状态。

- iOS 先看 xcodeBuildMCP。available 时服务自动用它解析 Scheme。optional 时首次提示用户可在设置 → 插件 → Test Lab → 环境检查中选择安装，跳过后继续使用 xcodebuild。安装该可选项需要设置页按钮触发，不要重复添加 MCP。

- 用户明确选择真机后，优先探索其已装应用。用户已明确授权该真机构建安装时直接调用 iphone_prepare，按宿主审批结果继续。签名失败先核实缺私钥、开发团队、描述文件或设备注册，只有需要本人授权时才交用户操作。用户给出密码并要求代做时直接使用。My Mac 目标不等于模拟器。不要修改业务工程签名或架构，不把编译通过当成真机启动通过。
