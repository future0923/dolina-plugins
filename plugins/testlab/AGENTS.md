# Test Lab 插件开发

从本目录运行下列命令，按改动范围选择检查。Node 服务、[随包技能](packages/plugin/skills/testlab/SKILL.md)和工程模板在 `packages/plugin`。Rust 界面在 `crates/testlab-ui`。工作区 `@dolina/testlab` 直接使用 `packages/plugin/templates/project/kit`。团队代码在 `team/`，打包和签名前校验通过 `script/bundle-driver.mjs` 生成自包含驱动，勿将产物写回源码。

## 工程工具包升级

修改 `templates/project/kit` 后按[升级说明](docs/TEST_LAB_KIT_UPGRADE.md)审核模板兼容性，运行 `node script/record-kit-baseline.mjs --record` 并审查新增的整套摘要。装配时自动检查当前模板是否已登记。禁止以用户项目、任意安装目录或不明来源文件建立可信基线。

日用替换后核对宿主实际启用的目录和运行服务路径。有目标本地工程时执行 `node script/check-installed.mjs <装配目录> <实际安装目录> --project <测试目录>`，分开报告插件一致性、项目 kit 差异和实际依赖。退出码 2 时须核实差异，保留定制和原失败。只通过插件校验不能声明旧工程已经采用新能力。恢复待核或用户已停止时，保留原记录，不启动新任务。

## 自主验收

遵循 [Dolina 智能体自主验收](../../../Dolina/AGENTS.md#智能体自主验收)。开发助手可以先在隔离环境自己复现、改代码、跑测试和核对恢复。仅有隔离自测或协助调试结果时，标记为“待自主验收”。

最终必须有 Dolina 自己做出的结果。双端业务验收从 Dolina 的 Test Lab 入口一次给出原目标和授权，让被测智能体自行组织执行。开发者通过运行报告、工具回执和恢复证据核实结果，不替它开分端会话、代跑手机、代写业务用例、代清数据或把诊断和修法发进验收对话。

遇阻修产品，装入修复并核实实际服务与工程 kit 后，让被测智能体继续原任务。保留首次失败、真实调用、是否有外部协助、正式复验和数据回读证据。已提示解法的部分须在未提示过的新会话中独立验证。未恢复的现场交由原会话处理，禁止为验收重放结果未知的写入。按原基线恢复本次测试数据，不清空设备、账号、历史或项目经验。

### 从编写开始验收

从 Dolina 根目录设置 `TESTLAB_QA_PACKAGE` 为装配好的服务绝对路径。运行 `node --test dev/independent-testlab.test.mjs` 验证隔离场景。macOS 已配置真实模型时，运行 `node dev/verify-shared-models.mjs --live --independent=adaptive codex` 验证原始失败、公共方法修复、真实命中、正式复验和随机反例。另用 `--independent=author` 从只有清单与空白用例的工程验证首次编写，首次运行起都应通过，最后只做一次完整正式验收，再用未公开的输入验证。两者均为合成目标，不连接手机。失败保留原始结论，不能用模型自述或后续调试冒充首轮成功。

### 开放编写与独立反例

[编写质量专项](docs/TEST_LAB_AUTHORING_QUALITY.md)的首批入口按下列顺序验证。插件根目录运行 `node --test test/authoring-quality.test.mjs test/helper-probe.test.mjs test/efficiency-review.test.mjs test/project-lessons.test.mjs test/getting-started.test.mjs`。再设置 TESTLAB_STAGED_PLUGIN 指向装配目录复测。前两项分别核对聚焦扫描和工程实际方法，后两类报告建议不改变正式结论。

从 Dolina 根目录设置 TESTLAB_QA_PACKAGE 指向完整装配的**服务目录**。真实模型宿主使用与其兼容的开发装配目录，避免混用日用客户端私有桌面运行库。运行 `node --test dev/open-author-*.test.mjs dev/independent-testlab.test.mjs` 校准判定器。真实模型沿用上面的配置，运行 `node dev/verify-shared-models.mjs --live --independent=open codex`。六道题分别选 open、open-basket、open-edit、open-schedule、open-filter、open-access。open-basket-exclusive 是同一道题的独占环境对照，仅补充写入环境的业务保证，单独记录。跨服务比较设置同一个 `TESTLAB_QA_SEED` 固定业务输入。仅用无敏感信息的短标签，允许字母、数字、下划线和连字符。原 author 继续验证指定方法。每次都是新工程、单一自然目标和本机合成接口，不连接手机。

仅对本机受信任的开发验收工程使用。隐藏输入复跑会在临时目录加载智能体生成的用例，使用独立依赖与合成数据，临时目录不提供操作系统级隔离。首次可观察稿取首次检查、发现或启动时的非空工程，早于该点的编辑不可推断。核对 Open author 中的 attempts、delivered、observed、firstObserved、firstResults 和 results。以同一份受检工程重放每个输入。correct 可以表示准确报出了注入的业务故障，不能当作该故障场景业务通过。focusedReviews 和 efficiencyReports 只证明工具回执，不能推断建议被采纳或反例已全部覆盖。probeEvidence 的 mentioned、guide 只说明模型请求包含名称或指南片段，started 和 completed 记录在隔离工程原 kit 位置上实际观察到的调用，不能证明其他验证没做、也不能证明回放实际采用该方法。gap 表示观测不完整。beforeRun 仅计首个运行开始之前的调用和完成，检查时间和成对事件。验收同时在临时工程与临时服务的相同 kit 副本加入观测，保留原模板判断。replayKitCalls 仅记录提交稿隐藏回放中实际进入的内置方法。若同时出现 probeHelper，须排除回放里运行示例的影响。方法命中不能证明返回值被业务采用。购物篮、日程题另查 diagnostics 中的阶段、非法请求与回读次数。隐藏复跑不计模型调用。

### 单轮结束后独立修复

从 Dolina 根目录沿用相同的装配包和真实模型配置，运行 `node dev/verify-shared-models.mjs --live --independent=blocked codex`。该场景只授权一次馆藏借还，使用合成账号和隔离设备驱动。检查同一失败是否分别记录数据前提与测试逻辑问题，原样本、断言和配置是否保留，修后的公共方法能否通过未公开的反例。核实只产生一次正式运行，借还各一次，清单恢复。查看最终答复是否保留失败和未执行项，检查 One round 的 receipt 是否观察到独立修复回执。不能只用模型自述或恢复成功判断通过。

### 运行中识图与项目经验

在 Dolina 根目录沿用上面的装配服务和模型配置，运行 `node dev/verify-shared-models.mjs --live --independent=entry codex`。入口由随机图像决定，核对 Entry QA 中的 image、owner、report、一次答复与 verified，确认同一轮双端业务断言和工程摘要。只在协议里看到 frameOffered 不能证明模型实际收到了图像。该入口使用合成页面，不连接设备。

用 `node --test dev/learning-testlab.test.mjs` 检查依赖变化前后的判断，再用 `node dev/verify-shared-models.mjs --live --learning codex` 核对四个独立会话的首次诊断、实际方法修复与保存、有效经验召回、依赖变化后的复核。查看各次运行前的 inspections、recalled、warned、真实命中、正式结果和隐藏输入。仅有正式通过不能证明模型收到了失效提示。

### 无手机的故障恢复与连续验收

五轮前在插件根目录执行 `node script/check-stability.mjs < plan.json`。PowerShell 用 `Get-Content -Raw -Encoding utf8 plan.json | node script/check-stability.mjs`。本机临时 JSON 只填 project（本地项目根目录）、flowId（已保存的流程）、environment、androidDevice、appId 和 accountSequence（三个不同的本机别名，依次为混合、全空、全非空）。不要填登录信息或提交计划。脚本只检查本地工程、流程声明与私有配置，不运行工程代码、不连接设备、不签发授权。退出码 2 表示计划无效，1 表示配置有缺口，0 表示仍待现场核实。逐项检查输出中的 gaps 和 pending。

沿用相同的 `TESTLAB_QA_PACKAGE` 和真实模型配置。用 `node dev/verify-shared-models.mjs --live --independent=recovery codex` 验证一次授权下工作进程中断、独立恢复及防重放。用 `node dev/verify-shared-models.mjs --live --independent=stability codex` 验证一次接单、同批次顺序执行五轮和按轮核实。可按需替换引擎。每次从新会话开始，使用隔离设备驱动及本地合成数据。五轮场景用 Rust 2024 编译本机模拟 adb。用 `--independent=accounts` 另验同一个初始登录、六次切换、五次换回核实和回答后的宿主记录。用 `--independent=integration` 配合 `TESTLAB_QA_INTEGRATION` 指向隔离工程说明 JSON（suite、entry、output、requirements），只接受一个指定入口的离线修改。各场景都要查最后答复有无准确说明模拟来源，不能把夹具提供的物理设备接口当成实际手机证据。

核对首次错误、受理编号和有无额外写入，遇到 `started:false` 要区分已验证的历史凭据和仍在途的核验或恢复。不要用恢复后的当前集合相同掩盖多次写入。只读状态订阅在没有新事件时按宿主 `dolina/pending` 继续等，保持原游标，不用固定几秒无事件判断运行失败。

## 核心原则：遇到意外时怎样继续测试

推进相关功能时先看[实施路线与进度表](docs/TEST_LAB_RECOVERY_PLAN.md)，按工作包依赖和现有证据接续。交付时更新完成项、实测范围和下一步。

每次设计执行器、编写用例、做诊断或验收，都要分别回答三个问题：有没有产品缺陷，现场能否恢复，哪些检查可以继续。先保留原始证据，再采取行动。恢复成功不能抹掉已发现的缺陷，一项失败也不能自动取消独立检查。详见[异常判断、恢复与用例完善设计](docs/TEST_LAB_RECOVERY.md)。

- 根据测试目标判断同一现象。需要登录时，在已有授权内主动完成登录并核验身份。验证游客行为时保留游客状态。异常掉线先留证，即使重新登录成功也保留问题。证据不足时明确待核实的原因。
- 只暂停依赖受阻条件或存在资源冲突的工作。写入结果未知时先回读，核对账号、数据归属和原始状态，避免重复提交。无法安全恢复时保留阻塞原因和未执行项。
- 在授权范围内主动完善有缺陷的测试代码。优先复用和修正公共方法，复验受影响的调用者。保留原始失败、修改依据和复验结果，不修改业务预期换取通过。只有缺少必要信息、授权、决定或确需本人操作时才打扰用户。
- 接入前提检查、恢复、局部继续和用例修复时，保留公共方法检索、提取、调用关系、影响范围和实际命中证据。未执行的分支不能获得通过记录，恢复未确认的调用需要复查。用源码和装配包分别验证。
- 验收同时核对问题判断、恢复行为和独立检查覆盖率。区分当前工具能完成的动作和目标设计，不能把修改源码当作运行中已生效，不能将不同版本、不同尝试的结果拼成一次正式通过。

## 主动保留开发和真机排查经验

开发、联调、真机探索、故障恢复和验收都要主动检查有没有值得下次复用的发现，无需用户提醒。即使这一轮没有正式用例、问题尚未解决或由子智能体发现，也要检查。主会话汇总分工结果，在交付前处理。开始同类任务时先查相应平台的随包指引、已有公共方法和最近的验收记录，按现场重新验证。开发设备操作与排障能力时，先查[对应版本的上游 Skill 和驱动指南](packages/plugin/skills/testlab/references/devices.md#上游方法与-test-lab-的对应关系)，优先复用现成实现。需要适配时写清适用版本、缺口和反例，用当前驱动验证，不把上游的命令行操作直接塞进活动设备会话。

- **能用程序稳定判断的行为**放入通用驱动、工程 kit、回执或公共方法。补成功、反例和中断后的回归测试。优先修正原方法，保留调用者，避免每次靠模型重新猜。
- **跨项目的操作经验**写进 [随包技能](packages/plugin/skills/testlab/SKILL.md) 对应的 references，从相关场景链接过去。保留触发条件、最短核验路径、容易误判的反例、停止条件和恢复检查。核实装配包包含实际文件。只有开发者需要知道的调试办法、失败尝试及未验范围写进对应专项或[验收记录](docs/TEST_LAB_DELIVERY.md)。
- **特定项目的做法**在其测试工程复用公共方法。满足[报告指南](packages/plugin/skills/testlab/references/reports.md)的验证条件就主动保存项目经验。证据不够先留诊断，不能把通用设备问题、临时环境或开发侧单次试验当成业务回归通过。
- 只记录影响后续判断的差异，更新已有条目并去重。不要复制完整对话、逐次点击记录、固定坐标、设备标识、账号凭据、网页正文或一次性授权。下次只加载与当前场景有关的指引。交付时说明重要经验放在哪里、哪些能力还没有随安装生效。

升级 agent-device 时，按安装锁和模板确定版本。从 Callstack 对应发布标签同步 `skills/agent-device/SKILL.md`、仓库根目录的 `LICENSE` 到 `packages/plugin/skills/testlab/references/agent-device/`，保持原文，适配说明写在上级 devices.md。核对来源、许可证和摘要，运行 `node --test test/getting-started.test.mjs` 并复查装配包。保留 Test Lab 作为设备入口，避免上游 CLI 重复占用同一设备。

探索和回归统一使用 agent-device。设备任务沿用 Test Lab 会话的租约和释放证明。网页内部检查按[WebView 方案](docs/TEST_LAB_WEBVIEW.md)单独核对通道。工程可选的 iPhone USB 通信库只用于 Web Inspector，缺失时保留可独立完成的原生检查。

## 自动化和报告

- 修改方法索引或复用时，同时检查 team/code-index.mjs、装配脚本、project_inspect、helper_extract、Playwright 转换、工程 kit、报告和随包技能。运行 `node --test --test-name-pattern="MCP reuses|index isolates" test/run.test.mjs`，再用 TESTLAB_STAGED_PLUGIN 指向装配包复测。检查未执行分支、依赖修改、提取前后原用例、跨会话、工程和团队隔离。仅在专用测试工程内更新旧 kit，保留本地修改。

- 用户指定分工时遵循其决定，其他情况由 Dolina 主智能体按预计总用时自主分工。不要在技能、斜杠命令、工具描述或运行回执里固定人数、阶段或主智能体亲自编写的范围。主技能只保留决策依据和按需索引。参考文档逐个加入清单，装配和升级后对照实际安装的技能目录，含 references 子目录。用 `node script/check-installed.mjs <装配目录> <实际安装目录>` 核对同一发行包的清单和全部声明文件。
- 改动账号和调度时，用 `test/project-preparation.test.mjs`、`test/device-guard.test.mjs` 和 `test/run-targets.test.mjs` 验证单账号兼容、别名隔离、并行期间两端真实重叠、共享数据冲突、撤回和恢复、失败侧隔离及统一验收。不要用进程数、耗时或命令行参数替代实际重叠证明。检查本机账号文件、运行摘要和报告都不会向其他项目传递凭据。

- 用例清单和主动发现由插件负责。宿主不解释业务名或执行项目脚本。对照斜杠命令、随包技能、预检结果和诊断建议，验证已有授权直接执行，要求先审或缺决定时才提方案。检查待审部分取消后文件不变、通过后生成可复跑清单。检查经验隔离、调试不进入首页与正式统计、双端必验项不能互相补齐、数据恢复失败时暂停普通写入，保留核验和已授权的恢复通道。
- 已获授权的测试数据增删改、删除确认和本次残留清理由 Agent 主动完成，不能因为动作是删除就要求用户操作或再次授权。区分普通写入、只读核验和原运行恢复。清理前核对账号、环境、平台、应用、原始状态和目标归属，回读一致再释放保护。结果未知先查状态，不盲目重放。修改这条链路时同时检查斜杠命令、随包技能、错误提示、工具参数、运行服务、测试工程 kit 和既有工程副本。用 `test/device-guard.test.mjs` 和 `test/run-targets.test.mjs` 覆盖授权删除、断线后主动清理、错误身份、归属不明、已清理、回读失败和解锁。
- macOS 上验证真实模型时，先装配服务包，设置 `TESTLAB_QA_PACKAGE` 为装配目录的绝对路径、`PG_TEST_SECOND` 为已配置的 Magpie 模型 ID。切到 Dolina 根目录运行 `node dev/verify-shared-models.mjs --live --authorized`，按需在末尾指定引擎。该检查使用独立项目、本地回环接口和真实 Playwright，测试程序只为当前临时环境批准一次会话访问。核对没有重复提问、首次删除返回 503 后先回读再重试、最终数据恢复且调试报告通过。用 `--review-accept` 和 `--review` 分别检查要求先审时同意和取消的路径。测试程序代答审核，不接触业务账号。
- 验证 Dolina 自主修复时，沿用上述隔离环境，运行 `node dev/verify-shared-models.mjs --live --repair pi`。末尾的 pi 可替换成其他内置引擎。指定 opencode-acp 时走临时注册的外接 ACP 和 CLI 原生模型，单独验证插件接入。真实模型先用原用例试跑，再自行修复并复测。核对同一检查项先失败后通过、原断言和清单不变，另用随机记录验证修复。此项使用只读回环接口，不代表双端真机已通过。
- 双端提前查证用 `TESTLAB_STAGED_PLUGIN="$service" node --test test/paired-service.test.mjs`。再从宿主仓库运行 `node dev/verify-shared-models.mjs --live --paired pi`，也可指定 `opencode-acp`。使用上面的装配和模型环境。模拟两端设备与列表接口，实际运行 MCP、Playwright 与模型。用户任务没有分工指令，核对两端用例时间重叠、慢端结束前收到变化并读取失败报告、原断言保留和双端正式复验。核对 codePinned、失败端释放时间和单端实际开跑时间。慢端结束前必须已开始单端复测。另记自主委派和修改时机，不用工具声明推断实际派发。验收程序只对隔离回环地址按会话处理一次宿主许可，子会话仅限读取。查看 `Paired guide text in model requests` 区分主技能、设备说明、上游原文和并行指引是否进入模型请求。正文命中不能证明采纳，按实际动作和报告复核。相关文档更新时核对宿主 `dev/paired-testlab.mjs` 的正文片段，目录、文件名和链接不能作为命中依据。此命令不会验收已连接手机。
- 人工操作用 `lab.waitForUser` 绑定检查与截止时间。数据加载后用 `lab.precondition` 核对数量或状态，前置条件不计入业务断言。
- 验证弹窗规则、设备复用和长流程中每次操作前的锁屏检查。工具结果每步附当前画面。对授权的测试应用和测试账号，不依据登录、验证码、支付等页面文字拦截操作、遮挡控件、跳过截图或停止回放。只有用例显式标记的片段或用户关闭截图才跳过。用 `test/run.test.mjs` 验证全程截图、`lab.sensitive` 片段和日志。

## 设备与网络

- 验收前记录已运行的模拟器与本次启动的实例。需要后台运行时使用一次性进程，保留可核对的进程和设备标识。不要用会自动拉起的系统保活任务（如 macOS 的 `launchctl submit`、Windows 的失败重启任务或 Linux 的 `Restart=always`）。结束后核实本次临时任务已释放，关闭后不会再启动。保留用户原先运行的设备、AVD、应用和数据。
- 用两个隔离项目验证同一硬件自动出现、项目选择不串用、离线回连与按项目移除。覆盖空清单、晚授权、无 ADB 接口、同名不同设备、另一端延迟、选机菜单展开时插拔，以及未选目标不能因发现新设备而开始运行。按需执行 `node --test test/{device-catalog,usb-phones,fleet-latency,launch-devices}.test.mjs`。

- 修改设备页时，运行 `cargo test --locked -p testlab-ui --features ui-test` 和 `node --test test/physical-phones.test.mjs`。验证进入设备页时获取在线真机画面，登记成功后只自动截取新登记的在线真机一次，普通轮询不触发截图。真机预览只在当前设备页内存中保留，离页丢弃。另测锁屏失败、手动重试和放大预览。运行 `node --test test/unregister-phone.test.mjs`，用隔离数据验证真机移除的界面确认、占用拦截、离线移除、预览清理和重新登记，保留其他项目与历史报告。
- 常规回归使用隔离环境与临时证书，保留日用代理和设备信任设置。用模拟凭据存储验证根证书跨重启复用、到期更新和损坏保护。核对 macOS 钥匙串、Windows 本地凭据和 Linux Secret Service 的配置。
- 用回环代理覆盖扫码配置页、证书验证、项目和团队隔离、报文脱敏、步骤归属。验证多网卡匹配、识别失败手填、运行前检查和单次跳过。保持用例原有设备和应用选择规则，检查报告的当前步骤与整次运行筛选，未归属的请求也应可查。
- 受托配置真机时按[真机网络采集说明](README.md#设备网络采集)分开核实手机访问、HTTPS 验证和目标应用的报告证据。覆盖浏览器拒绝用户 CA 后换用正常校验证书的客户端重试，核对验证地址与应用请求的错误归属。临时验证应用仅在授权范围内使用，验后确认卸载。

## 装配与升级

- 使用 Node 24–26 和已缓存的 Rust 依赖。首次开发或依赖锁变化时执行 `npm ci` 和 `npm ci --prefix team --include=dev`。MySQL 集成测试只使用独立的临时本机数据库，运行前核实测试配置。用 `node script/check-mysql.mjs <mysqld 绝对路径> <解包目录>` 验证包内驱动和迁移。用 `node script/check-platform.mjs <本系统装配目录>` 比较源码、驱动与 kit，启动原生程序并跑平台专项。分别记录各操作系统的本机运行与交叉编译结果。
- 源码回归运行 `npm test`。独立服务包先执行 `node script/build-native.mjs` 构建 release 版代理和 writer，再用 `node script/stage-native.mjs "$service"` 装配到尚不存在的绝对路径。检查两个程序的平台、权限及摘要，核对装配后的技能与源码一致。使用 `TESTLAB_STAGED_PLUGIN="$service" node --test test/network.test.mjs test/device-run.test.mjs test/run-targets.test.mjs` 验证装配包。交接用例还要指定 `TESTLAB_HANDOFF_BIN`。不要把 `packages/plugin` 当作已打包的服务。
- 完整桌面和写入交接联测运行 `bash script/check-desktop.sh`。macOS 上用 `bash script/check-package.sh` 验证打包与解包。
- 更新 Test Lab 前检查运行中的任务和网络采集。旧代理会让旧服务保持运行，空闲后先通过设备菜单停止采集，避免新版工作区连接失败。更新后核对签名、启用范围、项目服务和设备登记。用户需要继续采集时，按原范围恢复，核对地址和 CA 指纹。
