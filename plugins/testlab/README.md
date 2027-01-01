# Test Lab

[智能执行与持续学习总设计](docs/TEST_LAB_INTELLIGENT_EXECUTION.md)说明用例编写、运行中协助、失败恢复和跨会话复用如何配合。当前已验证范围与下一步见[实施与验收记录](docs/TEST_LAB_DELIVERY.md#autonomy-plan)。

新建或修改用例时，智能体可以按流程或公共方法[定向检查源码](packages/plugin/skills/testlab/references/authoring.md#定向复查本次改动)，用合成反例验证候选选择、集合增删、字段编辑和异常恢复。运行后可查[耗时与首次通过的项目经验提示](packages/plugin/skills/testlab/references/reports.md#先核对证据范围)。已有工程保留原 kit，使用 `probeHelper` 和 `planRecovery` 前先比对实际导出。后者用于判断何时核实、保留现场或撤销一次，仅返回建议。定向预检的 `preflight.probes` 提示适用类别和离线运行方法，预检本身不加载工程代码。以上检查不需要修改日用数据，合成通过也不代替业务验收。

集合用例每次从当前清单开始。用户明确决定保留现状时，智能体可以在原会话登记这一决定。对本地单账号无人值守运行，服务核实增删操作均已配对且有明确回执后，解除本次待办。它不会改设备数据，也不会把原失败记成已恢复或通过。仍有结果未知的操作时保留待办。

[无人值守回归](docs/TEST_LAB_UNATTENDED.md#自动换号与对话核验)支持在受信任的本地 Android 测试项目中自动切换三个已授权的账号。普通用例沿用当前登录。五轮验收先核实数据分布，每轮核对恢复，最终回答结束后再读报告可看到宿主对话核验结果。

在 Dolina 的「设置 → 插件」中选择「安装插件」，通过「选择插件包或文件夹」打开发行方提供的 `TestLab.dolina`，审核权限并启用。**一个包包含原生 GPUI 界面、运行服务和本机写入程序。** 用户无需下载源码、编译、打包或另装 Node。本机共享设备清单，应用与业务账号按项目准备。

本地文件安装会记住安装来源。升级时把新版文件放回原路径，在「我安装的 → Test Lab → ··· → 检查更新」核对变更。只要桌面 SDK 兼容，就可以单独更新插件界面和服务。如果提示版本不兼容，请使用与当前客户端匹配的插件包。

从 0.2.3 起使用 Dolina 统一管理的 Node。移动设备探索和回归统一使用 agent-device。Test Lab 随包提供与驱动匹配的 [agent-device 官方 Skill](packages/plugin/skills/testlab/references/agent-device/SKILL.md) 和 [MIT 许可证](packages/plugin/skills/testlab/references/agent-device/LICENSE)，设备任务按需读取，无需另外安装 Skill。首次使用经授权安装并复用，详见[移动测试](docs/TEST_LAB_DEVICE.md)。纯接口测试无需安装手机驱动。见[运行环境](docs/TEST_LAB_DESIGN.md#6-平台与驱动)。

本目录维护 Test Lab 的原生 GPUI 页面、运行服务和团队共享。项目默认只在本机，需要共用时在「测试」页的团队标签里连接一个专用 MySQL，管理员在同一处给成员开账号。成员在测试页更新、运行和发布用例，详见[团队说明](docs/TEST_LAB_MYSQL.md)。见[总体设计](docs/TEST_LAB_DESIGN.md)、[实施和验收](docs/TEST_LAB_IMPLEMENTATION.md)。

需要读取 iPhone 应用内网页时，按[WebView 指引](docs/TEST_LAB_WEBVIEW.md)核对 Web Inspector 和工程中的可选 USB 通信库。原生操作无需这项依赖。

新 kit 的[入口导航](packages/plugin/skills/testlab/references/authoring.md#入口导航和业务等待)可以识别安全旁页、执行一次可逆操作并核实目标。公共方法可在 `waitPage` 中声明 `intent: 'entry'` 和入口判断。页面稳定但本地无法选路时，已配置候选且开启协助的运行可以请原会话辨认一次。执行器重新核实后才操作。普通等待和业务断言不会因此自动点击。旧工程先比对实际 kit。

独立运行只执行本地脚本。从对话发起并由智能体跟进时，启动回执的 `execution` 说明协助是否开启、当前工程入口代码是否匹配模板。原会话可从 `run_report` 的 `executionReview` 查看有多少次请求附图、收到建议、复核前提，以及各次尝试的业务差异、阻塞和待回读动作。只收到建议不表示已经通过业务检查。单端正式运行收到提前失败通知时，可以先核查报告和用例，设备释放和结果核实前不要重新派发动作。

改动公共方法时按[影响清单](packages/plugin/skills/testlab/references/authoring.md#修复前后对照公共方法)核对调用、相似实现与修后命中。首个故障和数据恢复异常在[报告](packages/plugin/skills/testlab/references/reports.md#先核对证据范围)中分开查看。

## 编写和验收用例

双端共享业务目标和检查标准，分别读屏、定位和执行。智能体编写用例时设计不同起点的路径，正常运行由本地脚本[按当前状态选路](packages/plugin/skills/testlab/references/authoring.md#按当前状态选择路径)。例如查看指定记录时，已经在目标详情就直接核对，在列表里就定位后打开。新版工程可用 `lab.route`，未知页面先重读，仍不明确才可请原会话协助。写入结果不明时只回读。

普通功能使用当前数据，不要求清空历史或准备三个账号。空态、恢复能力和三账号稳定性专项分别验收。测试变更默认恢复。明确要求保留时，新版服务和工程 kit 支持在本地普通移动用例的运行授权和脚本中同时声明 [`keep-current`](packages/plugin/skills/testlab/references/data.md)，由 `verifyCurrent` 独立回读结果。保留现状、已恢复和待核实分别记录。

测试工程可以放在项目内自选的目录。在项目根目录创建 `testlab.workspace.json`，例如 `{"directory":"packages/商城/质量 验证/v2.1"}`。目录需已存在，使用相对路径和正斜杠。请选专用测试目录，避免选中业务代码目录。已有团队工作副本优先。未配置时沿用原有工程识别方式。配置无效时会停止使用该路径，修正后重新检查。切换工程后，接口环境取自新目录，编辑审批按当前权限模式执行。

需要向已有列表添加一个对象、从列表进入同一详情、移除并恢复原集合时，可复用 [lab.roundTrip](packages/plugin/skills/testlab/references/authoring.md)。项目提供身份、候选、可操作性、列表完整性和归属证据。正式验收单独检查版本、重启和操作记录。参见[无人值守回归设计与验证范围](docs/TEST_LAB_UNATTENDED.md)。

已有项目先对比升级工程 kit，保留业务定制。若能在进入详情前核实归属，可用 `locateOpened` 在同一详情再次确认对象并取消，省去重复进入。对明确的单次原生导航，可选用 [ensurePage 的 unchangedMs](packages/plugin/skills/testlab/references/devices.md) 提前发现页面没有跳转。两项都需项目主动接入。

严格无人值守的集合往返按实际业务进展计时。每组的基线、增删意图和回执、业务核验及最终回读首次登记时更新计时。连续 5 分钟没有进展，服务停止新增并留出收尾时间。收尾期间连续 2 分钟没有新进展，服务发起停止。重复读屏不会延长等待。工程用例、单步等待和用户约定的时限仍然有效。

在同一测试工程和团队里，直接说要测什么就行。Test Lab 给智能体推荐旧用例中的相关方法、参数、调用位置和验证记录。换会话或模型仍能查询。可导出的公共方法可以直接调用。授权修改范围包含原用例时，相同的独立函数可提取到 `tests/shared`，旧用例同步改用共享实现。复杂操作由智能体核对依赖后按需拆分，改完复测相关用例。仅咨询、预检或起草不会改文件。

同一业务可以写一份完整流程，平台分别提供读屏、定位、操作和回读方法。每次执行只使用当前设备读到的事实、权限和原始数据。各端可以走不同路径、选择不同对象和独立结束。未覆盖的分支分别报告，不合并成一次通过。已有多个入口时，聚焦预检会给出可能对应的其他平台入口、共享方法和差异线索。按[共用业务判断](packages/plugin/skills/testlab/references/authoring.md#共用业务判断)先核实是否同一目标，再逐步共用方法，无需重建工程。

新版工程 kit 会分开记录启动时的套件摘要和工作进程实际加载的本地代码。比如测试已经加载旧价格规则后你才保存新文件，旧结果仍属于旧规则。若进程后来才加载新规则，即使该用例通过，也不能算原版本的完整回归。旧工程缺少证据时仍能运行，代码版本显示未知。详见[报告约定](packages/plugin/skills/testlab/references/reports.md)。

原会话开启协助的本地单项目完整只读调试或正式回归中，可以在一个用例失败后先查证，其他用例继续。确认公共方法的定位值失效后，可以准备一个修复候选并安排副本复验。原运行结束且设备释放后才启动副本，撤回排队中的候选不会中止原运行。举例来说，两个控件都叫“保存”，要检查选中的记录属于谁，还要检查保存结果。副本按原范围重新运行，保留首次失败、差异、实际命中和未走到的分支。你要求先审时可以看完再决定，取消不会改原文件。写回或回退前如发现工程有新改动，会保留你的修改。当前适用于能只读重跑的本地单项目完整用例，详见[定位修复范围](packages/plugin/skills/testlab/references/authoring.md#在副本中验证定位修复)。

索引按需解析本地 JS 和 TS 测试源码，不执行测试。查找范围包括根目录用例和 tests、test、pages、helpers、shared、support、rules、flows、fixtures、utils、e2e 下的脚本。路径和步骤提示不能代替平台验证。使用新版工程 kit 和默认 Playwright 转换时，会在本地运行记录中保存执行过的方法指纹，不记录方法参数值。旧工程可先备份并对照模板合并 kit，既有报告不会补记。macOS、Windows、Linux 共用这一实现。

在对话的执行记录中，点击「调用了 Test Lab · project_inspect」可展开当次检查的项目目录、构建配置和分支，再点一次收起。每次检查可单独展开。需要选择源码目录、选择构建工程或确认测试分支时，卡片会直接显示。

Agent 根据目标复用已有工程、公共方法和页面证据。用户指定是否分工时按要求执行，其他时候由 Dolina 主智能体评估总用时，调研、编写和调试都能随时分工。目标明确且权限足够时，直接编写和调试。你要求先看方案，或范围、验收、数据影响还需要决定时，Agent 会把步骤、预期和需要你决定的事项放在一起问。待审部分在你同意后执行，跳过或超时都不算同意。只检查能否开写或只要草稿时，使用 `project_inspect({draft:true})` 查看测试目录、现有用例和公共方法。此时不扫描设备、不检查运行工具、不安装依赖，草稿注明尚未实测。

`preflight.gettingStarted` 给出当前工程阶段和下一步。已授权编写且需要新工程时，核实目录和依赖，直接初始化，复查并写第一条用例。已有用例直接复用，遇到非空目录或团队副本冲突先核实。准备实际执行时再按平台检查必要环境，沿用已有授权，只询问缺少的部分。

[编写指引](packages/plugin/skills/testlab/SKILL.md)适用于五种 Agent。先用 `project_inspect` 确认当前工作副本及 `preflight.authoring`。文件清单仅用于找已有用例，预检不会执行项目代码。比对模板标出的 `review` 文件可能含自定义操作，应逐个核对后合并所需能力。不会自动覆盖已有项目。

按验收目标选择粒度。独立场景可用唯一标签配合 `select.caseTag` 精确运行。只想验证一段逻辑时，用 `debugStep` 注册可单独调用的操作或断言，`purpose: "debug"` 配合 `select.step` 启动。移动端用 `ensurePage` 复用已就绪页面，`waitPage` 和 `stateIn` 复用同一份页面证据。用例自己定义目标、起点和失败状态。参见[局部验证](packages/plugin/skills/testlab/references/authoring.md#选择验证范围)。普通运行不包含调试步骤。修复后按原入口完整复验。

已指定的登记设备正在被占用时，准备好的新用例可以排队。释放后服务会重新检查设备和应用，再执行原任务。使用 Dolina 持续目标时，支持恢复的宿主可以在重连后继续等待原任务。运行结果、设备版本和恢复情况由原会话查报告核实。暂停目标会停止自动跟进，已受理的测试仍可能在运行，可在运行记录中查看或停止。

临时运行中设备、账号和数据摘要明确独立时自动并行，显式串行和已保存流程优先。服务在打开页面前检查写入资源，实际登录身份由工程读取。宿主支持持续等待时，按 nextForResult 调用即可接收终态、分端结果或人工步骤，不需要定时查询。用例数量按本次选择后的报告核对，运行历史包含多次执行。

| 阶段 | 操作 | 留下的证据 |
| --- | --- | --- |
| 探索 | 使用 `explore_start`，完成后释放设备 | 用 `explore_status` 查看会话，轨迹只作草稿 |
| 调试 | `run_start` 传 `purpose: "debug"` | 可从原对话或 run_list 查询，不进入正式列表、趋势、规则统计或团队报告 |
| 正式回归 | `purpose: "regression"`，传入设计阶段确定的 `requiredChecks` | 用 `run_report` 核对最终尝试、断言、重试和数据恢复 |

例如 `{"requestId":"checkout-accept-1","projects":["api"],"environment":"local","purpose":"regression","requiredChecks":["试算优惠","订单实付"]}`。名称与 `lab.check` 的 label 一致，不能含个人信息。交互会话发起且未指定用途时默认调试，用户点击、计划任务和独立调用默认正式。用 `run_list` 的 purpose 筛选最近的记录。

一次失败可以同时有多个原因。例如页面明确显示空态，用例却报导航失败。Test Lab 分别记录现场证据和用例问题。允许修改测试工程时，智能体可以先修公共方法，用合成输入验证。只授权一轮时不再启动第二轮，原失败和未执行项保留，离线验证不计为正式通过。详见[异常判断](packages/plugin/skills/testlab/references/reports.md#异常判断)。

中断后在原对话用 `run_list({resume:true})` 找回进度和当时未核实的恢复项，按回执继续查看，避免重复启动。若前提已经恢复，后来另一项检查失败，`project_inspect` 的 `preflight.stepEvidence` 可以帮你找到实际执行过并有独立复核的公共方法。这项记录仍需复核，不改变原失败或正式验收结论。

`acceptance.allVerified` 核对本次选择范围，`fullRegression` 还要求声明必验项、所选平台有结果、没有重试或仅重跑失败项。按 `missingChecks` 查漏验，按 `unresolved` 查未确认恢复项。未纳入设计的需求需另外核对，不能从这些字段推断。未经复验的推断保留在诊断里。

### 存储与清理

在「测试 → 运行记录 → 存储与清理」查看当前项目在这台电脑上的占用。默认保留调试记录（探索、试跑）7 天、正式回归 90 天、截图等附件 14 天。各项都可以填 1 到 3650 的整数。点击「保存设置」后生效，保存时不会立即删除。

从运行结束起算，每天首次打开项目的 Test Lab 时清理到期数据。附件先到期，报告正文仍可看。报告先到期，附件也会一起清掉，旧聊天仍显示当时的结论。要提前执行当日清理，点「一键清理」查看明细，再点「确认清理」。清掉的详情无法恢复。

重要记录可在报告页或「管理记录」中「标记保留」，同时保护现有附件。取消保留后仍按原结束时间计算。运行中的任务和等待团队同步的回归报告会跳过。本机清理不会删除团队服务器上的报告。用量按记录和文件的内容估算，SQLite 可复用已清空的空间，磁盘文件不一定立即变小。

### 从首页运行

打开「测试 → 用例」，按业务名搜索，默认运行用例支持的全部平台。需要单端时先选平台再点「运行」。同一条业务用例只产生一份报告。「运行记录」只列正式运行。旧记录按保存的用途分类，未标明用途的历史记录予以保留。

在测试工程根目录的 `testlab.flows.json` 中维护可复跑的选择。每个条目有稳定的 id、业务标题、平台列表和能唯一匹配该业务的 grep。调试脚本不要写进该文件。常规旧工程没有清单时根据配置里明确的 testDir 和用例文件提供按文件运行。版本变化后刷新列表再运行，避免旧筛选误跑新用例。

同一业务目标保留一个日常条目。在运行窗口勾选需要的端，数据起点由用例自己识别。普通双端条目只选一端时，`selectedRegression` 表示所选范围的正式结果，`unselectedProjects` 列出未验端。`fullRegression` 仍要求全量通过。旧版局部结果不会自动升级。

需要保留的专项可声明 `"special":true`，通过 `workspace_snapshot` 的 `section=special` 单独查询。该标记只影响清单，不改变用例发现、授权或执行。跨文件调用公共方法修改并恢复数据的移动用例可声明 `"restoreWrites":true`，在运行弹窗提示单次授权，仍需用户勾选。适用于无重试、单轮和唯一精确标签的用例。详见[清单与专项](packages/plugin/skills/testlab/references/authoring.md#清单与专项)。

日常用例可以从非空账号开始。用例先读取当前数据，只处理自己新增的内容，结束时核对已有数据保持不变。从用例列表重新发起同一版本的本地单端运行时，Test Lab 会在核身后检查上一轮记录。符合[当前状态运行条件](packages/plugin/skills/testlab/references/data.md#按当前状态运行)时，即使上一轮中断也能独立测试。无需唤起 Agent。上一次的失败和待核记录单独保留。

```json
[
  {
    "id": "filter",
    "title": "列表筛选与恢复",
    "projects": ["android", "ios"],
    "grep": "@filter-flow",
    "requiredChecks": ["筛选结果", "恢复原列表"],
    "requiredChecksByProject": {"ios": ["清除按钮状态"]}
  }
]
```

`case_discover` 按任务需要和现有权限调用。Playwright 会加载项目声明和配置，枚举动态标题，不执行测试体。对不能证明筛选唯一的结果先补标签。浏览首页和预检不会加载测试代码。团队发布沿用原来的审阅和摘要校验。

在「测试 → 用例」点标题查看保存的步骤和必验项。详情不加载历史运行，查看截图和执行结果请到「运行记录」。会话卡片里的「完整记录」展开后可以独立滚动。

点用例右侧的「运行」，在弹框里勾选本次平台、设备和应用。按当前项目、团队和用例查找最近验证过的环境与目标，重新检查设备和应用。原设备离线时不会自动换机。没有应用候选时，先在会话里指定设备、应用和环境试跑。局部调试可使用 `select.grep`，无需提前创建首页条目。

列表识别出直接使用 `lab.withTestData` 的单次移动用例后，需在弹框内勾选同意本次变更。先核实所选设备登录的是测试账号。切换平台、设备或应用后重新勾选。授权只用于本次选择，按实际账号加锁，身份未确认前双端串行。关闭弹框、重新运行或重试不会沿用授权。间接调用、不能唯一定位脚本或需要指定账号和共享数据范围时，请从会话按本次授权运行。恢复未确认时先核对原运行，按已有授权清理并回读。内置保护仅覆盖使用该 SDK 的测试代码。

通用必验项需要每端各自满足，平台差异用 `requiredChecksByProject` 追加。先查 `run_report` 的 `brief:true` 摘要和 `acceptance.byProject`，有缺口再按运行号读详情。选择单端只验收本次范围。明确选择已安装 App 时，按实际应用版本和构建号核对功能。保存的构建分支仅作参考。验收指定分支仍需核实源码提交与安装凭据。报告 checkProgress.byProject 单独统计必验项的匹配情况，missingChecks 表示还缺少通过用例支持的项。

### 项目经验

项目经验仅在当前工程和团队内按目标查找。可以用 `target` 写明适用目标，用 `avoidWhen` 标明禁用条件。先失败后修复的经验要能追溯到原诊断。有完整回归、原断言和实际方法命中依据时，检索会给出 `verificationRunId`。出现新失败、诊断撤回、代码或已记录的基线改变时，按 `recheck` 和原因重新验证。候选不能替换已核实的做法，也不能提供执行授权。

项目经验页按页面操作、设备与环境、数据处理等分类，展示适用平台、条件和做法。单条删除后，新对话不再查到该做法。清空会一并清理当前项目及工作副本在本机的构建经验和近期失败提示，保留用例和报告。失败次数和未经核实的推测留在诊断中。会话里的长期约定和通用方法由 Dolina 的项目记忆管理，插件不扫描历史对话。两种记忆都不授予操作权限。

只问能力或用法时直接回答。具体编写、接手或排障时，首次调用 `project_inspect` 就传入目标特征词 `lessons.query` 或已知的 `lessons.caseId`，写草稿时同时传 `draft:true`。可按平台、环境、应用和分类筛选。优先匹配适用条件，排除仅命中共用词的弱匹配。Agent 每次最多取 8 条。本机保存的做法和排查记录不限条数、不按时间删除，只有用户在项目经验页删除或清空时才移除。验证记录超过 30 天或被归档后，做法转为待复核，仍保留原做法供 Agent 现场复核。之后同一用例用当前代码无重试正式通过时，报告会提示 Agent 核实后按原问题标识重新保存，做法随即恢复可用。原用例改名或移出后，同一选定范围内命中同一公共方法当前版本且无重试正式通过的用例也会触发提示。原用例仍在本次运行中时只认原用例。公共方法改动后待复核的做法同样适用。确认做法只看用例、公共方法和正式复验，与应用和源码版本无关。用户可以在项目经验页展开一条经验，把状态改成已验证、待复核或排查记录，Agent 按用户的设定使用。之后 Agent 用新的复验结果重新保存同一问题时，以新结果为准。

发现下次仍需使用的项目特有做法时，通过 `project_lesson_save` 更新。一次只记一个问题，写明适用条件、处理方法和核验要点。相同环境、平台、应用和分类下，使用相同的 `issueKey` 更新已有做法。不同原因使用不同标识。可用 `helper` 引用测试工程中的公共方法，插件静态检查相对路径、方法名和文件摘要，不执行项目代码。

- 修复后复验需要 `failedRunId` 和 `runId`，同一筛选范围的原失败用例及原断言须重新通过。原运行只因收尾写入未确认而受阻时，需要之后针对原运行的恢复已通过并核实还原。未指定标识时按用例、分类和失败断言匹配。
- 首次直接通过需要 `runId`、`caseId` 和 `issueKey`，指定用例须有本轮声明的命名断言。普通成功记录不自动转为经验。
- 正式经验接受 `acceptance.fullRegression`，也接受普通目录中只选一个平台且 `acceptance.selectedRegression` 为真的报告。单平台经验只适用于该端，按 `lessons.platform` 检索。不能拆分双端失败来登记首次通过，原断言、基线和代码校验继续生效。

使用前核对当前环境、分支、应用版本和公共方法。原生 Playwright 断言只能核对步骤标题和次数。若 `preflight.lessons` 标有 `recheck`，需现场复验。移动端版本未知时提示核对，已知失效的方法从页面隐藏并停止返回操作内容。调试、仅重跑失败项、缺少原断言、恢复未确认或无关用例通过都不能取代复验。

### 设备和测试数据

同一 Dolina 本地配置中的项目共享真机和模拟器清单。连接并授权后，打开「测试 → 设备」即可查看。拔线后保留离线记录。重新连接、打开运行下拉框时会重新检测。选过的设备离线后不会自动改用另一台。应用、账号、默认选择、截图和报告仍按项目处理。

Android 设备能传文件却不出现在 ADB 时，查看设备卡片的提示。华为手机即使打开了 USB 调试，也要核对 USB 连接方式和「仅充电模式下允许 ADB 调试」。待授权时解锁手机确认电脑。macOS 通过 IORegistry、Windows 通过 PowerShell PnpDevice、Linux 通过 sysfs 辅助识别。系统未提供 USB 描述或缺少读取权限时，只能显示调试工具可识别的设备。iOS 设备检测依赖 Mac 和 Xcode。

Xcode 随系统创建的关机模拟器只列在「添加设备 → 登记已有模拟器…」中。启动后会自动发现，手动登记或由 Test Lab 创建的模拟器关机后仍可见。没有现成的 iOS 模拟器时，「新建 iOS 模拟器」可从已安装的系统镜像选择兼容机型。

在「测试 → 设备」右键模拟器卡片或点「⋯」，选择「从项目移除」并确认。只取消当前项目登记，保留本机模拟器、应用、数据、历史报告和其他项目的登记。可通过「添加设备 → 登记已有模拟器…」重新加入。标准 AVD 目录中的 Android 模拟器可从原位置启动，iOS 模拟器需在安装 Xcode 的 Mac 上操作。「删除模拟器」会从本机删除受管 iOS 模拟器，影响所有使用它的项目。

传入 `dialogs: []` 遇到可识别弹窗会停下。已确认某弹窗与测试无关且允许处理时，可以传入形如 `{ app, title, kind:'paste', button:'不允许粘贴' }` 的规则，title 使用实际完整标题。只按精确标题、目标应用和弹窗内唯一可操作的按钮匹配。设备树不足以判断时不点击。使用 `device.snapshot()` 只读观察。验证弹窗本身时省略自动处理规则。应用默认保留状态，`device.returnTo` 先查当前页面，再尝试允许的返回次数和项目导航，只有显式启用 restart 才会尝试重启。

对已获准修改且能可靠复原的测试数据，可以用以下方式组织操作。回读失败应抛错，不要把未知状态视作可安全写入。

```ts
await lab.withRestore({
  label: '测试购物车',
  capture: readTestCart,
  restore: restoreTestCart,
  verify: async before => equivalent(await readTestCart(), before),
}, async () => {
  await addTestItem();
  await lab.check({label:'商品数量', actual:await readCount(), expected:2});
});
```

初始值只留在当前用例中，记录只含恢复项名称和状态。业务步骤抛错也会尝试回读和恢复。断连、强制终止或超时可能中断清理。先重新读取现场，不能盲目重复写入。

### 测试删除与自动清理

测试删除时，先创建本次用例专用的数据，在 `lab.withTestData` 的业务步骤里实际点击删除、处理确认弹窗并断言结果。结束时再独立检查初始状态。用户已授权的清理直接执行。自动清理不会把失败的业务断言改成通过。

如果此时设备断线或无法确认结果，Test Lab 会暂停该测试账号的普通写入。Agent 先核对原运行证据，修正定位问题，再用新的请求 ID 单独运行恢复用例。选择原平台、环境、应用和账号，`writeScope` 传 `projects`、`accountTag` 和 `recoverRunId`（原运行 ID）。只检查、不清理时改用 `verifyRunId` 和 `lab.verifyTestData`。已有测试工程先核对 `kit/index.ts` 和 `kit/device.d.mts`，按需合并新接口，保留项目定制。

```ts
await lab.recoverTestData({
  device, account: readCurrentTestAccount, label: '恢复测试条目',
  verify: async () => equivalent(await readItems(), originalBaseline),
  owns: async () => onlyOriginalTestItemsDiffer(await readItems(), originalBaseline, createdIds),
  restore: async () => removeVerifiedTestItems(createdIds),
});
```

示例中的读取与删除函数由测试工程按业务实现。只在读到明确差异且能识别原运行创建的对象时才清理。读取失败应抛错。删除前重新核对目标，回读一致后才解除保护。恢复用例不会再次执行原测试。

### 接口提交后断线

支持 `Idempotency-Key` 和请求终态查询的接口，可以通过 `http_mutate` 的 `operation` 或新版工程的 `lab.apiMutation` 声明如何核对结果。插件先核实身份、对象和基线，再记录并提交一次。接收响应失败时仍会回读。重启后由原会话通过 `http_request` 查证同一操作，处理中的请求只阻塞相关账号及已登记的共享数据。已确认生效仍要执行原业务断言。

配置、示例及清理流程见[接口写入回执](packages/plugin/skills/testlab/references/data.md#接口写入回执)。不支持这类终态查询的接口仍需项目自己的核对方法。更新插件不会改动旧工程。

### 双端并行与交付核验

一次测试可以给一个或多个测试账号。比如“在两台设备分别用测试号 A、B 验证新增和删除，测完恢复各自的数据”。主智能体可以独立安排调研、编写、运行与诊断。只有实际冲突的操作需要协调。测试设备、登录账号、业务记录都独立时，双端可以同时运行并共用一份报告。

- 已登录的账号按 `writeScope.accountTags` 指定各端的 `testAccountTag` 摘要，单账号仍用 `accountTag`。同一账号在两台设备上也要串行写入。多个账号操作同一条业务记录时，为各端指定同一个 `dataTags` 摘要。若有任何数据摘要，需覆盖所有授权平台。未声明的数据关联无法自动推断。
- 需要服务分配时，在 `project_inspect.preflight.accountFile` 返回的本机文件中，为相应环境增加 `profiles`。避免写入项目目录。macOS 和 Linux 使用当前用户拥有的 0600 文件。Windows 使用当前用户拥有的私有 ACL，只允许本人、SYSTEM 和本机管理员访问。凭据不放在别名中。按环境和团队隔离。保留原有默认账号和其他环境。
- `http_request` 和 `http_mutate` 传 `authenticated:true` 与 `account` 别名可选择相应的本机接口认证，省略别名仍使用环境默认认证。调用方无需传入令牌。移动端用 `writeScope.accountPool` 提供本次已授权的别名。服务按可用状态、平台与数据对象选择，优先独立账号。套件按 `TESTLAB_IOS_ACCOUNT` 和 `TESTLAB_ANDROID_ACCOUNT` 读取分配的别名，复用登录或调用项目自身的登录方法。别名不能代替实际身份校验。
- 只有核实资源独立后才用 `independentDevices:true`。可在固定隔离的流程中声明，也可在本次 `run_start` 传入，传 false 可覆盖流程设置。自定义配置双端并发时使用临时配置，每个平台限制一个 worker，平台需为独立的 ios、android 项目且没有项目依赖和 teardown。若配置依赖特殊相对路径，使用原配置串行执行。源码构建、重复跑、失败重试、计划任务和共享 fixtures 保持串行。
- 本地标准工程在开始执行时为整轮固定一份用例、公共方法、配置和 kit。各端共享这一份，已安装的第三方依赖继续共用。看到 `codePinned: true` 后，可按授权直接修改原工程的测试代码。正在执行的各端保留启动时的版本，新请求使用修复版。不要同时修改工程外文件或安装依赖。使用自定义目录结构、隐藏配置或无法完整复制的输入时，可能仍从原目录运行。标志为假或缺失时，先核对文件是否仍在使用。
- 会话启动的多端正式回归和调试在满足隔离条件、各端独立启动和清理时，会提前通知单端失败和释放。按最新 `nextForResult` 等待，保留 `afterSeq`。收到 `projectResults` 即可定位失败端，待其 `released` 为真并核实数据恢复后，用新请求单端复测。其他端继续执行，原报告保留失败。按 `remainingProjects` 收齐原运行结果。只改独立端时可沿用其他端的调试结果。共享依赖变更或影响范围不明时重验相关端。调试结果不能拼成正式通过。正式回归仍整轮汇总。共用运行进程时可以先查 `changes` 中的尝试失败，不提前交接设备。同一会话多条运行用 `run_wait_any` 带各自的 `runId` 和 `afterSeq`，按最新 `nextForResult` 继续。详见[并发与交接](packages/plugin/skills/testlab/references/concurrency.md)。
- 一端预检失败，已隔离的另一端可继续。任一端恢复未核实时整份报告不能通过。恢复指定实际账号和原数据摘要，不重新分配账号。详见[账号使用](packages/plugin/skills/testlab/references/accounts.md)、[并行运行](packages/plugin/skills/testlab/references/concurrency.md)和[恢复](packages/plugin/skills/testlab/references/data.md)。

本机账号文件示意如下。示例仅演示移动账号选择，将地址替换成对应的环境地址，摘要由 `testAccountTag` 基于实际稳定身份生成。

```json
{
  "qa": {
    "baseURL": "https://example.test/",
    "profiles": {
      "alpha": {"accountTag": "0123456789abcdef", "platform": "ios"},
      "beta": {"accountTag": "fedcba9876543210", "platform": "android"}
    }
  }
}
```

本次运行选用 `"writeScope":{"projects":["ios","android"],"accountPool":["alpha","beta"]}`，并在运行参数中明确指定设备、应用、平台与环境。每端分别进行基线读取、写入、恢复和回读。

如果还要并行跑接口用例，在同一环境增加独立的 `gamma` 账号，配置其身份摘要和 `"platform":"api"`。将 `api` 加入运行的 `projects`，传 `"apiAccount":"gamma"` 和 `"independentDevices":true`。接口用例根据 `TESTLAB_API_ACCOUNT` 选择工程已有的登录方式，并自行管理数据恢复。插件不会把接口令牌传入测试工程。三个项目共享一次运行和报告，移动写入授权仅覆盖移动端。使用相同账号或数据的接口任务应错开执行。

会话用 `workspace_snapshot({section:"overview"})` 查看首页用例和支持的平台。准备运行时，用 `device_list` 和 `app_check` 核对设备与应用。桌面运行窗口的设备建议和勾选状态仅供界面使用。

正式交付前验证首页的 `catalogKey`。脚本或流程改动后，重新获取入口并验证。正式通过后，给 `workspace_snapshot` 同时传入 `catalogKey` 和 `runId` 可核对当前版本、平台与必验项。只有完整正式回归才会返回 `delivery`，包含发布状态、逐端累计必验项数量和缺少源码版本凭据的平台。已安装应用的功能通过不能证明特定源码版本通过。

## 人工操作

在用例列表点击「运行」或在交互会话里通过 `@dolina/testlab` 的 `lab` fixture 等待可检查的条件。普通步骤和日志不触发问题。

```ts
await lab.waitForUser('请在手机上完成登录', async () => isSignedIn(), {
  timeoutMs: 120000,
  intervalMs: 1000,
});
// 已确认登录。读取函数应等到列表加载完成，读取失败时抛错。
await lab.precondition({label:'测试数据已就绪', expected:true, actual:await isDataReady()});
// 通过后再执行依赖这批数据的业务步骤和断言。
```

用实际的只读检测函数替换 `isSignedIn` 和 `isDataReady`。密码与验证码仅在设备上输入。先检查一次，已经完成就跳过提问。默认等待 3 分钟，最多 5 分钟，受用例超时限制。从用例列表启动时，在运行报告中查看提示，在设备上完成操作，检测通过后自动继续。在交互会话中，点击「已完成」立即复查，点击「遇到问题」暂停后续检查，再次查询状态可选择恢复。暂停不延长截止时间。计划任务等非交互运行初次检查未通过时，直接报告需要本人操作。前置条件只比较非敏感数值或布尔值，在报告的 `observations` 中记录 `kind: "precondition"`、`expected`、`value` 和 `met`。不满足时立即结束该次尝试，报告实际值与需要的值。前置条件通过不算完成业务断言。

## Android 模拟器访问本机服务

从 0.2.6 起，新项目内置的 0.1.2 套件提供 `withAndroidBackend(devicePort, hostPort, run)`。当应用通过模拟器的回环地址访问本地测试服务时，用它包住整个需要该服务的异步流程。例如 `await withAndroidBackend(4010, 18461, runCheckout)` 会把模拟器的 4010 端口转到本机的 18461。两个端口按项目填写。已有工程需要先合并套件更新，安装插件不会改写用例。

仅对本次运行指定的 Android 模拟器生效。每次调用先查询 ADB 映射，复用相同映射，遇到冲突保留原配置并报错。冷启动后缺少映射时会重新创建，流程结束时只移除本次创建且仍指向相同端口的映射。使用远程服务或真机时无需调用。

## 断言截图

同一次运行内，内容和格式均相同的截图只保存一份图片数据。步骤仍各有自己的附件标识与查看入口，清理或到期后共享这份图片的步骤会同步显示状态。

使用新版 kit 时，在 `lab.step` 中执行设备操作和断言，步骤结束时会尝试保存一张截图，失败断言优先留图。设备需由同一用例中的 `openDevice` 打开，截图时保持单台设备可用。可用 `screenshots:"failures"` 只自动记录失败现场，显式附件和主动截图仍可用。子断言可查看所属步骤画面。要精确记录断言瞬间，请在切换页面前取图，用第二个参数把图片附到该断言。

```ts
await lab.check({ label: '结算金额', expected, actual }, async step => {
  await step.attach('checkout.png', { body: screenshot, contentType: 'image/png' });
});
```

原有单参数调用保持兼容。插件升级不会覆盖已创建工程的代码。旧工程使用本地 `file:./kit` 时，请按[隔离升级与回退](docs/TEST_LAB_KIT_UPGRADE.md)核对旧模板、新模板和本地定制。

项目能读取实际构建产物、数据快照和外部依赖的摘要时，各用例调用 `lab.baseline({build,data,dependencies})`。同一会话用 `run_report({runId,compareRunId,brief:true})` 对照新运行与原运行。按 impact.priority 安排复测，通过 byProject 查缺失用例、必验项和原公共方法调用者。没有可靠基线时扩大复验范围。完整交付仍需同一轮覆盖全部要求，详见[报告约定](packages/plugin/skills/testlab/references/reports.md)。

默认全程截图，也可以在公共设备方法中显式使用 `openDevice({ platform, app, screenshots: 'all' })`。每个 `lab.step` 和未显式附图的 `lab.check` 都尝试保存画面，包括登录、输入后的页面、弹窗、人工操作前后和失败断言。关键状态在切页前单独成步。全程截图不受 20 张限制，每次尝试的自动截图累计达到 96 MiB 后只保留失败现场。报告单张上限为 2 MiB，macOS 下超出时将同一帧转为 JPEG，必要时等比缩小。图片留在本地报告，不随团队摘要上传。显式使用 `lab.sensitive` 或 `screenshots:false` 仍优先禁止自动截图。

`run_report` 及其简报中的 `screenshots` 统计用例级和步骤级图片、可查看及已清理的数量。`reasons` 按已记录的原因计数，涵盖禁用、隐私保护、超过预算、图片过大和采集不可用。未接入设备套件的旧脚本可能没有原因记录。

登录和输入文字后仍会留图。如需排除指定片段，用 `lab.sensitive` 包裹，或在 `openDevice` 传入 `screenshots:false` 关闭该设备截图。显式附件由用例作者负责。报告中「日志」仅展示当前步骤的状态、设备操作、错误和文本附件。历史报告无法补拍。

## 系统授权提示

探索快照返回可选的 `permission`。用例用 `device.permissionPrompt()` 只读识别常见中英文提示，返回类别和固定名称。未识别、未弹窗都不能证明已经授权。测试权限本身时保留原始快照并断言。需要本人操作时用 `lab.waitForUser` 并重新检查预期状态。启用 `dialogs:[]` 后，未确认的系统授权会阻止后续动作。探索草稿遇到已识别的授权操作时停止生成回放，避免跨设备重放同意。

## App 里的网页无法检查时

页面能正常操作、结果也能核实时，无需打开网页调试。若原生控件树中只有 WebView，先对照实际画面和本次步骤的证据。**看不到输入框和画面空白是两件事。** 开启网页检查可以帮助排查，但不会修复白屏。

在已有探索会话中可以请 Agent「看一下当前网页区域是空白、还在加载，还是读取超时」。新版 Test Lab 的 `sampleWebView` 最多取两帧，第一帧全白后才取第二帧。它只报告采样时看到的画面，不点击、不连接调试端口。工程回放需在[新版 kit](docs/TEST_LAB_KIT_UPGRADE.md) 的公共方法中显式调用，详见[取样说明](docs/TEST_LAB_WEBVIEW.md#网页区域取样)。更新插件不会改写已有用例。

需要查看网页内部时，智能体先检查现有能力。已有授权且能代办的步骤直接处理。确实缺少条件时，只提示当前设备最需要的一步。

- **Android**　在 macOS、Windows 或 Linux 上，先核实 ADB 能访问这台测试设备。若已连接，在目标页查看 Chrome 的 `chrome://inspect/#devices`。已能看到目标网页就无需换包。确认测试构建未开放检查时，优先使用团队现成的可调试测试包。需要开发者配置时，仅在测试构建启用 `WebView.setWebContentsDebuggingEnabled(true)`，该设置作用于应用内的所有 WebView。
- **iPhone**　在受信任的 Mac 上，通过 Safari 的「开发」菜单检查目标网页。若手机未开「网页检查器」，在「设置 → App → Safari → 高级」中开启，较早系统从「设置 → Safari」进入。若设备已可检查，唯独目标页不可见，核实应用的配置。iOS 16.4 起可为测试构建中的目标 `WKWebView` 设置 `isInspectable = true`。Windows 和 Linux 上可借助受信任的 Mac 核对。

若只需要当前 Android 网页的错误计数，已授权时可使用[页面诊断](docs/TEST_LAB_WEBVIEW.md#主页面请求与异常)，无需开启手机代理。

设置后重新进入同一页面，确认能看到目标网页，再复验原步骤。已有页面来源、路径和目标时，可在探索中用 `inspectWebView` 核实网页目标。新版工程的[公共方法](docs/TEST_LAB_WEBVIEW.md#统一定位与操作)可用 `device.hybrid` 先查原生控件，明确缺失时再查网页。已有项目观察器仍可使用。iPhone 的 USB 读取器需额外的工程依赖。网页调试独立于 PAC，不会自动启用抓包或修改系统设置。仅为本次测试开启的设置，用完后按原约定恢复并核实。

## 设备网络采集

1. 仅在可信隔离网络和授权测试设备上使用。在项目的设备卡片右键或点「⋯」进入「网络采集」。确认电脑与手机在同一 Wi-Fi。向导会按手机 IPv4 和网卡掩码匹配电脑地址，识别失败时可手填手机地址。核对测试域名，多个完整域名用逗号分隔。优先沿用本项目当前团队和设备上次的设置，首次配置可从唯一适用的测试环境带入域名。点「启动代理」。保存配置后显示「代理已关闭」「代理待连接」或「代理已连接」。没有配置的设备不显示代理标签。
2. 用测试手机扫码打开本次配置页，长按复制 PAC 地址。记下原 Wi-Fi 代理设置，在测试设备的 Wi-Fi 中选择自动代理，粘贴并保存。扫码失败可以展开「不能扫码？查看手动配置地址」。仅在专用测试设备上安装 Dolina Test Lab CA。首次安装前核对电脑显示的 SHA-256 指纹。Android 在设置中搜索「安装证书」或「凭据存储」，选择「CA 证书」，测试应用需信任用户证书。iOS 在「设置 → 通用 → VPN 与设备管理」安装，再到「设置 → 通用 → 关于本机 → 证书信任设置」开启完全信任。下次使用同一台电脑的同一系统用户，指纹一致时直接验证连接。
3. 在手机配置页点「验证连接」，或访问 `https://check.testlab.test/`。回电脑点「检查连接」。用例仍使用原先选定的设备和应用。桌面运行前若发现该设备的采集未就绪，可返回配置或选择「仅运行测试」跳过本次采集。已连接表示检查成功，不能保证应用也使用代理。代理使用 TCP 8879，只接受指定来源 IP，按完整域名和 HTTP 80、HTTPS 443 转发 HTTP/1.1。不支持证书绑定、绕过系统代理的客户端或 QUIC。来源 IP 不能区分同设备的其他应用，避免并行访问同一域名。
4. 仅手动运行匹配项目、团队和设备时记录，每次最多 500 条。按发起时间关联最内层唯一业务步骤，冲突项留在用例或运行级。代理保存协议（HTTP/HTTPS）、方法、域名、裁剪的路径、状态、耗时、受限的追踪标识、内容类型、分页参数和允许展示的 JSON 字段。原始请求头、查询串和完整报文不会写入报告。在「运行记录 → 用例步骤 → 接口」展开详情。点「查看本次运行」可包含未归属步骤的请求，支持关键词、方法和仅异常筛选。也可用 `network_list` 和 `network_detail` 查询，时间重叠只作排查线索。
5. `network_status.tlsFailure` 表示当前握手问题，`network_list.lastTlsFailure` 保留本次运行最近一次失败。endpoint 区分连接检查（check）和应用请求（app），reason 只记录分类。旧记录没有 scheme 时不推断协议。
6. 结束后停止采集并恢复设备原代理，不再使用时移除测试证书。代理最长运行两小时。退出、超时或选择「仅运行测试」都不会自动恢复手机设置。手机自动代理中如果仍留着过期的 Test Lab PAC，先恢复这个 Wi-Fi 在抓包前的设置，再复查页面。原来没有代理时选「无」。未启动时没有监听端口，常规测试无需配置。

### Android 真机连不上或看不到接口

| 现象 | 先检查什么 |
| --- | --- |
| 找不到自动代理或安装入口 | 以 ColorOS 12.1 为例，打开当前 Wi-Fi 详情，在「代理 → 自动配置」粘贴以 `/proxy.pac` 结尾的完整网址并保存。在「系统安全 → 凭据存储 → 从存储设备安装证书 → CA 证书」选取下载目录里的 .cer。安装后在「信任的凭据」的用户列表核对 Dolina Test Lab CA。其他系统可搜索「安装证书」。 |
| 手机能下载证书，浏览器仍提示不受信任 | 下载成功只说明手机能访问电脑。核对当前 Wi-Fi 的 PAC 网址、用户证书和 SHA-256 指纹。有些浏览器不信任用户 CA，指纹匹配时无需重复安装，也不要忽略安全警告。可用获准的测试客户端按系统代理正常校验验证页，收到 HTTP 200 和「Test Lab · 代理已连接」后回电脑检查连接。 |
| 显示「代理已连接」，步骤中却没有接口 | 先点「查看本次运行」，按目标域名搜索。核对实际运行设备、采集时间和完整域名，确认没有跳过采集。验证页通过只说明验证客户端可以连接。目标应用也要使用系统代理并信任用户 CA。仅在报告看到对应请求后，才能确认该次采集成功。 |
| 更新插件后测试页连不上服务 | 旧代理可能让旧版项目服务继续运行。升级前等任务结束，停止采集并恢复原代理。升级后重开工作区，按需启动采集，复核地址和指纹再验证。若已更新，先核对旧服务是否仍有任务或代理，避免中断运行。 |

### 测试证书的保存和更换

同一系统用户的各项目和设备共用本机测试根证书。macOS 使用登录钥匙串，Windows 使用凭据管理器的本地通用凭据，Linux 需要当前桌面用户的 D-Bus 会话和已解锁的 Secret Service（例如 GNOME Keyring）。代理只将根证书和签发密钥保存在系统凭据存储中，名称为 `Dolina Test Lab CA`，账号为 `testlab.mobile`。系统凭据存储不可用时先解锁或修复服务，再启动代理。回环测试和设置了 `DOLINA_NO_KEYCHAIN=1` 的隔离验收仍使用临时证书。

根证书有效期 1095 天，剩余不足或等于 24 小时会在下次启动时更新。每次启动仅为当前测试域名及验证地址签发有效期 24 小时的服务证书。以前的临时根证书无法复用。首次升级、凭据被移除、证书到期或切换电脑与系统用户后，先核对指纹，指纹改变才需重新安装。停用或怀疑密钥泄露时，在所有测试手机上移除对应证书并停止代理，再从系统凭据存储中移除对应项。

## 开发准备

进入 `dolina-plugins/plugins/testlab`，使用 Node 24–26 运行以下命令。第一条安装 Playwright 并把工作区里的 `@dolina/testlab` 指向[新项目模板](packages/plugin/templates/project/kit)。第二条准备团队驱动和打包工具，单独打包只需第二条。

```sh
npm ci
npm ci --prefix team --include=dev
```

团队逻辑和数据库结构在 [team](team/)，打包时自动生成可独立加载的驱动。源码目录里的 `dist/mysql-driver.mjs` 是开发入口，不能直接拿来替换安装包中的驱动。

## 发行方独立打包

只需本仓库、目标客户端的开发套件、对应的 `Dolina.app` 和发行方认可的 Ed25519 私钥。打包机使用 macOS、Node 24 以上、命令行工具，以及与 `sdk.json` 的 `compiler` 匹配的 Rust 工具链和目标架构。私钥保存在仓库外的发行环境。普通用户只接收生成的 `.dolina` 文件。

```sh
script/package-desktop.sh /path/to/sdk /Applications/Dolina.app \
  /secure/publisher.pem "$PWD/dist/TestLab.dolina"
```

- [打包脚本](script/package-desktop.sh)调用[与 CI 共用的构建脚本](script/build-native.mjs)，在临时 Cargo 工作区构建 `testlab-writer`、`testlab-capture` 和存储库，用 [stage-native.mjs](script/stage-native.mjs) 装配服务，再按[界面模块声明](desktop-module.json)构建原生模块，由 SDK 的 `pack.mjs` 签发完整包。打包不需要 Dolina 或其他插件的源码。
- 输出路径须为新文件。私有依赖可通过 `DOLINA_PLUGIN_BUILD_CACHE` 指定独立的缓存目录。依赖已缓存时可设 `CARGO_NET_OFFLINE=true`。本机验证默认使用临时签名，正式发行请设置 `DOLINA_CODESIGN_IDENTITY` 并完成对应签名和公证检查。
- 桌面 SDK 的共享运行库摘要决定原生兼容性。若摘要变化，发行方用新 SDK 重新构建插件。服务源码在 `packages/plugin`，测试套件在 `packages/plugin/templates/project/kit`。

## 每项目写入进程

- 旧项目继续由 Node 写入。已按[项目数据库交接流程](crates/testlab-storage/README.md)激活的项目使用已审核服务包内的 `bin/testlab-writer`。缺少程序、路径含符号链接、校验失败或版本不合时拒绝启动，不自动降级。开发阶段的 `TESTLAB_WRITER_BIN` 覆盖已移除。
- Rust 独占项目锁与写连接，通过私有标准流接收预定义操作和绑定参数。Node 保留只读查询、MCP 服务、设备和 Playwright 调度。`writes.json` 由两端共享，修改后应一并重建写入进程和服务包。交接仅在隔离环境验证，默认不改用户库。
- `script/check-desktop.sh` 会构建交接工具和写入程序，在临时库联测旧报告、新计划、失去写入进程、重连和回退保护。直接运行 npm test 时，未设置 `TESTLAB_HANDOFF_BIN` 会跳过此项。手动运行此项还需要用 `TESTLAB_STAGED_PLUGIN` 指向装配好的临时服务目录，仅用作测试入口。

## 仅开发联测用的服务目录

源码安装和完整服务包均要求支持声明式 API `^1.6` 以及 `runtime.node` 的宿主。旧客户端会拒绝包含新字段的清单。开发者可运行 node --test test/agent-device.test.mjs 检查安装锁、并发和取消。`packages/plugin` 供源码测试使用。安装联测使用下面装配好的目录，包含自带依赖的团队驱动和两个本机程序。下列命令适用于已有相邻宿主源码的开发环境，仅生成服务、写入程序和网络代理，不含原生页面。输出目录必须尚不存在。

```sh
export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked --offline --release -p testlab-plugin --bin testlab-writer
cargo build --locked --offline --release -p testlab-capture
node script/stage-native.mjs "$CARGO_TARGET_DIR/local-service"
```

- 发布脚本只复制清单列出的文件，加入写入程序、网络代理和对应的 SHA-256 校验文件，把两个程序登记为 `executables`。校验文件用于发现混包，不能替代发布者签名和安装审核。不得在用户项目目录搜索可执行文件。
- 在 macOS 上运行 `script/check-package.sh` 可直接联测宿主打包、解包、执行权限、私有管道、交接、计划恢复和冻结报告。脚本依赖相邻的 `Dolina`、已缓存的 Rust 依赖、本地 Node 和已安装的测试依赖。Playwright 由用例工程提供。
- 发布包只对应构建机器的平台和架构。替换服务包要重新审核授权。升级服务不会自动切换项目数据库。先在独立副本验证，再按交接流程处理各项目。

## 桌面界面和 Rust 读取路径

- [crates/testlab-ui](crates/testlab-ui/README.md) 通过 Dolina GPUI SDK 注册原生页面、对话卡片、状态栏和设置页项目列表。[旧桌面入口](desktop/src/main.rs)只用于静态组合兼容测试。运行服务和用例套件仍由本仓库提供。

- `crates/testlab-plugin` 使用 Dolina 的无窗口 SDK。项目目录、Git、插件存储和版本化引用都来自宿主。各仓库按指定版本单独解析，缺少版本时返回出错的角色。选择 HEAD 需要明确传入。
- `crates/testlab-storage` 在独立 SQLite 快照上查询运行列表、筛选、趋势、尝试、断言和截图。只接受符合当前项目身份的静态副本。列表保留最近 100 条运行，按引用直接打开步骤不受此窗口限制。
- `tests/native-host` 只在联测时依赖完整宿主。使用临时配置档及临时 Git 仓库，测试撤权、旧引用、比较顺序与附件归属。

## 本地回归

本地开发把 `Dolina` 和 `dolina-plugins` 放在同一父目录。在本目录运行以下命令。最后两项需要已有 Node 及本地 Playwright 依赖。测试不会启动浏览器或模拟器。

```sh
export DOLINA_NO_KEYCHAIN=1
export DOLINA_DATA_DIR="$(mktemp -d /tmp/pg-native-XXXXXX)"
cargo test --offline --locked
cargo test --offline --locked -p testlab-ui --features ui-test
cargo build --offline --locked --manifest-path desktop/Cargo.toml
cargo clippy --offline --locked --workspace --all-targets -- -D warnings
cargo test --offline --locked --manifest-path tests/native-host/Cargo.toml
cargo test --offline --locked --manifest-path tests/native-host/Cargo.toml --test playwright -- --ignored
env -i PATH="$PATH" HOME="$DOLINA_DATA_DIR" TMPDIR="$DOLINA_DATA_DIR" GIT_CONFIG_NOSYSTEM=1 npm_config_offline=true npm test
```

现场回放由 Rust 测试创建临时项目，调用 `tests/native-host/playwright.mjs` 执行一条重试用例。旧报告器把事件和样本图片写入测试库。使用 SQLite 备份接口从仍在运行的服务生成一致副本，再交给 Rust 读取。不要把带 WAL 的在用数据库当作静态快照，也不要把测试脚本指向真实用户数据。

### 在对话里查看步骤和截图

运行卡默认显示每端最近两次操作、失败项和执行中的操作。「已操作 N 次」可收起或展开记录。「查看全部」打开独立滚动区，可按平台筛选。点击步骤展开详情，耗时固定在右侧。

卡片顶部的「N 张截图」查看整次运行的图片，平台旁的图片按钮只看该端。步骤旁的图片按钮从该步的第一张开始看，只有直接属于该步的截图才计数，没有截图时留空。图库标出平台、步骤和可核实的机型及真机或模拟器类型。用例级图片仅计入平台与整次运行。Dolina 弹框中用左右方向键翻页，按加减键缩放，放大后可拖动，按 0 复位，Esc 返回。截图只在打开时读取。旧探索只保存了最后一帧，无法补齐当时没有保存的图片。

运行卡片按设备分行，每格对应当前用例的一个业务步骤。绿色表示通过，黄色闪动表示执行中，红色表示失败，白色表示未执行、跳过或结果未知。点击已开始的色格查看对应操作。分支中的检查和重复动作仍在操作记录里，保持原有格数。重试用例时从头显示本次结果。

保存固定流程时从 `@dolina/testlab` 导入 `planSteps`，把步骤名称和顺序随用例保存。下面的例子从开始就显示两格，第二步中的断言不占额外一格。

```ts
const steps = ['打开购物车', '核对金额'] as const;
test('购物车实付', planSteps(...steps), async ({ lab }) => {
  await lab.step(steps[0], openCart);
  await lab.step(steps[1], async () => {
    await lab.check({ label: '实付', actual: await readTotal(), expected: 99 });
  });
});
```

旧工程可以直接用 Playwright 的 `{ annotation: { type: 'testlab.steps', description: JSON.stringify(steps) } }`。原有数字声明继续按顶层步骤顺序计数。未声明计划时，默认代码索引能识别仅由连续、固定名称的 `await lab.step(...)` 或 `await test.step(...)` 组成的简单用例。动态脚本可声明稳定的外层阶段。一个平台只匹配一条用例时，若没有声明顶层步骤，或已保存的必验项多于顶层步骤，横条按必验项显示。只有断言证据能更新核对结果，正在执行的具体操作仍列在下方。圆环统计用例，各平台横条统计已知步骤或核对项。空心圆表示未执行，黄色表示进行中，绿色表示通过，红色表示失败。登录、准备和清理等额外操作按实际记录展示，核对项按同名断言的证据计数。没有可靠计划时只显示已记录的操作和耗时。

点击某端定位到对应的报告，失败时优先定位失败步骤。「调试记录」按平台查看本次对话同一环境、同一用例的试跑。筛选平台后，列表显示该端的结果和已记录的失败步骤，打开报告也保留所选平台。已清理的详情不再计入可查看记录。用 Tab 选中操作栏、步骤、截图或调试记录后可按 Enter 或空格打开。正式回归单独保留。详情到期后仍可查看结论。需要长期留存时，在报告里点「标记保留」。服务离线时可以重新读取。

截图缩放在 macOS 使用系统 sips。Windows 和 Linux 的探索预览和超过 2 MiB 的报告图需要 ImageMagick 7 的 magick 命令。普通报告图片在限制内直接保存。真机连接仍取决于各平台的设备驱动和授权。

### 编写与失败复核

按当前目标检索公共方法及已验证的项目经验。写完核对分支是否遗漏断言，用不同初始数据复查新增、移除和恢复。失败时先看原报告的读屏计时、实际调用方法和局部调试建议。遇到重复症状请先补充证据，写入结果不明先回读。调试结果不能拼成正式通过。已有覆盖最新代码和完整范围的正式报告时，无需为补记录重跑。详见[编写指南](packages/plugin/skills/testlab/references/authoring.md)和[报告说明](packages/plugin/skills/testlab/references/reports.md)。
