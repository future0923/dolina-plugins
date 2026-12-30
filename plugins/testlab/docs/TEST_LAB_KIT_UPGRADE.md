# Test Lab 工程工具包升级

## 日用版和工程分开核对

插件更新包含新工程模板。已有工程运行时可能加载项目的 `kit`、指向它的链接或独立安装的 `node_modules/@dolina/testlab`。开发期不递增版本号，检查完整文件内容。对本地 `file:./kit` 工程，`project_inspect` 在 `preflight.kitReview` 提供差异。新的智能体移动运行在占用设备前核对差异。有差异且尚未核实时返回 `started:false`，不会消耗一次正式运行。桌面按钮、团队管理的工程、已有请求回读、原操作核验恢复和固定批次续跑保留原有流程。

1. 整套已知旧模板返回 `upgrade`。获得工程维护授权且工程空闲时，智能体可在原会话用执行类工具 `project_init` 提交 `upgradeKit:true` 和当次 `digest`。在工程锁内重新核对目录、内容和运行状态。只更新模板文件，链接随项目生效，独立副本同时核验和更新。另加的文件保持原样，缺失依赖仍需准备。失败尝试回退，进程中断后遇到混合内容会阻止继续执行，先查现场和同目录备份。
2. `review` 可能有定制、混合来源或异常路径。按文件核对实际导入和项目调用，保留定制并按需合并。复查后沿用原目标刷新目录键。确认保留的差异可用时才能将当次摘要传给 `run_start.reviewedKit`。摘要不代替审批、身份绑定或原运行的恢复核验。
3. 安装后执行 `node script/check-installed.mjs <装配目录> <宿主启用目录> --project <本地测试目录>`。退出码 1 表示安装文件不一致或检查异常，2 表示插件一致但工具包仍需复查或缺少安装依赖。0 仅证明被检查的文件一致。继续核对服务进程实际加载目录、用例调用和正式复验记录。测试停止后不自动重跑。

## 维护可信摘要

历史清单只保留审核过的整套模板文件名和 SHA-256。首批来自已核对发行公钥签名、包摘要、插件标识和依赖声明的历史包。后续改动经审核后在插件根运行 `node script/record-kit-baseline.mjs --record`，只读取仓库模板。升级存在兼容性断点时先移除不兼容的来源或补充迁移验证，不允许未知工程反向登记。`script/stage-native.mjs` 装配前只检查，不补录。用 `test/kit-update.test.mjs` 和 `test/kit-preflight.test.mjs` 覆盖升级、复查、回退、权限和安装目录。

## 在隔离工程里验证迁移

插件安装不会替换已有工程的 `kit`。需要验证旧工程能否使用新能力时，在插件开发目录用 Node 24–26 运行 [upgrade-kit.mjs](../script/upgrade-kit.mjs)。脚本只读取代码并写出全新的测试套件，不执行配置、安装依赖、连接设备或改动来源工程。

## 找准三个输入

1. 用 `project_inspect` 核实目标测试目录和 `preflight.authoring.kit`。标为 `review` 只说明文件内容有差异。先查工程实际导入的 `@dolina/testlab` 是否指向本地 `kit`，安装副本里的独立修改也要先核实。
2. 从工程初始化时的可信插件快照或备份找到旧模板。开发阶段多个模板可能共用版本号，按文件内容和来源核实。找不到可靠基线时，在隔离副本里人工对照，不用当前工程充当原始模板。
3. 新模板默认采用插件源码中的 [templates/project](../packages/plugin/templates/project)。验收签名包或安装版时，用第四个参数指向对应快照里的 `templates/project`。两个模板路径都应指向包含示例用例和 `kit` 的工程根目录。

## 生成候选

从 `dolina-plugins/plugins/testlab` 执行，替换为本机路径。输出目录必须不存在，父目录应已存在并位于全部输入目录之外。

```sh
node script/upgrade-kit.mjs "../isolated/testlab" "../old-plugin/templates/project" "../isolated/candidate" "../new-plugin/templates/project"
```

按相对路径逐文件比对。工程仍与旧模板一致的文件随新版更新。只有工程改过的文件和项目新增的扩展原样保留。双方改成相同内容时无需再改。其他双改、同名新增冲突和项目单方删除会以 `KIT_CONFLICT` 停止，先在隔离副本核对具体差异。遇到 `KIT_INCOMPLETE` 或 `KIT_UNTRACKED` 时，核对缺失的入口、包配置及被忽略的扩展目录。不要为通过检查删除项目文件。

候选沿用 [套件文件规则](../packages/plugin/dist/team-files.mjs)，保留允许范围内的业务用例、断言、公共方法和流程，模板示例不加入工程。仅处理可隔离的 UTF-8 源文件，存在不支持的配置、符号链接、疑似凭据或超限内容时停止。依赖、锁文件、运行产物及本机状态等不在复制范围内，原工程另行保留。输出的 `changed` 和 `retained` 分别列出模板更新和保留的定制路径，`sourceDigest` 与 `candidateDigest` 对应两份套件内容。遇到输入或输出变化时丢弃本轮候选，重新核对后再生成。

## 验证与回退

在专用测试环境中为候选独立准备依赖，保留来源工程所用的依赖版本。检查实际导入位置，避免候选沿用旧工程的依赖目录。使用 `file:./kit` 时可在候选目录运行以下只读检查。

```sh
node -p "require.resolve('@dolina/testlab')"
```

确认加载候选的实现后，用原公共方法和相同业务断言分别运行正常样本与故障反例。对照 `attempts[].code.state`、实际方法命中、原始断言的期望及实测值。缺少实际加载证据时保留 `unknown`，不得把预检中的 `current` 当成验证成功。证据不充分或复验失败时继续使用原工程及原依赖。通过后只在任务授权范围内合并已核实的文件，重新检查源文件和安装副本，复跑受影响的用例。保存原始报告和差异，回退时恢复匹配的 kit 与依赖，在相同范围复验。

[隔离测试](../test/kit-upgrade.test.mjs) 使用本机 Playwright 和合成数据，无模型、真机或业务系统调用。

```sh
node --test test/kit-upgrade.test.mjs
```

默认用去掉加载记录的模板模拟旧版。可设置 `TESTLAB_LEGACY_TEMPLATE` 为可信旧插件的 `templates/project` 路径，使用仍支持 `lab.check` 且缺少加载记录的旧版。可同时设置 `TESTLAB_STAGED_PLUGIN` 为待验插件根目录。测试只把旧模板的 kit 放入临时工程，额外构造定制文件、公共方法和业务断言，结束后清理临时目录。macOS、Windows、Linux 共用 Node 文件操作，Windows 测试使用目录联接。macOS 已实测，Windows 与 Linux 尚未实机验证。

## 新旧服务和 kit 交叉验收

`TESTLAB_LEGACY_PLUGIN` 指向可信、可运行的旧服务根目录，`TESTLAB_STAGED_PLUGIN` 指向本轮装配包。下列测试会在隔离目录真实启动两个来源的 MCP 服务，使用旧版也支持的 completion 调用。不要传业务工程或项目数据目录。

```sh
node --test --test-name-pattern="kit interoperability" test/run.test.mjs
```

本轮选用缺少加载记录、支持 `lab.check` 的旧版。每种组合运行正确值、错误值并重复同一请求号。4 组均按原业务断言判定，重复启动返回原编号。旧服务没有代码身份字段或 resume 参数。新服务配旧 kit 标 unknown，新服务配新 kit 标 matched，均提供 resume 查询。此测试不覆盖旧宿主引擎的权限与桥接兼容性。
