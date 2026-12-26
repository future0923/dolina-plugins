# 运行、报告与验收

## 异常判断

原会话失败报告可能带 `localPlan`。先看 reviewWrite 和 mode，readback 时只回查本次操作与恢复。focus 指出需先查的平台，deferDuringDebug 仅表示调试可暂缓，保留原正式验收范围。candidates 为失败用例实际触达的方法，changed 提醒源码依赖已变，不能当作验证。step 来自唯一静态调试入口，核对前提、平台、操作和断言后才用 purpose=debug、select.step。不会自动执行。failureReview.compareRunId 指向近期同会话同参数、同源码的失败记录，repeated 只说明同一步同类症状，先找新证据再决定是否重试。

Android 出现 accessibility 时检查无障碍读取。按 [设备指南](devices.md) 对照 readTiming 的请求、采集、处理、判断和间隔，缺少计时不能推定网页故障。

出现 failureReview 时先查最先失败的内层步骤。no-frame 表示首个完整观察没返回，adb 表示 Android 驱动明确报告 ADB 超时。unmet 表示已经有观察但未命中，要看上次状态及实际分支，unstable 表示命中过，检查稳定要求。复验传 compareRunId，查看 impact.failureReview。同一环境、用例、平台、步骤标题与症状相同才提示 repeated，仍要查证具体原因。没有新证据、代码或现场变化时不要重复同一轮。先只读验证新的判断，再局部复验。写入未知先查证归属与结果，不能重放。

新版只读检查组在 `verification[].checkResults` 中按声明顺序列出通过、失败、受阻、未执行、执行错误和规则不适用。受阻项查看 `blockedBy` 或状态复核原因，原始期望与实际值查看该次尝试的 checks。简报的异常项只列出有限数量，截断时取完整报告。未执行和不适用不算通过，不能把失败用例内其他项目的成功记录当作完整验收。

先看 `run_report` 简报中异常项的 `firstIncident`，再按尝试读取 `observations`、步骤和断言。`incident` 记录出错环节及脱敏原因，`prerequisite` 按同一次调用的 id 和 seq 记录观察、恢复和复核。`blocked` 表示前提未确认，`unconfirmed` 需要核对后续回读。两者都不能单独认定产品缺陷。旧报告没有这些字段时按原证据判断。

1. **是否有问题。** 核对测试目的、依据、前序状态和本次事件。对照现有截图、控件、接口和代码，将正常分支、前置条件不足、用例错误、产品缺陷或待查现象分开说明。产品代码和历史结果只帮助定位，不能擅自取代验收标准。
2. **能否恢复。** 先保存现场。在授权内优先调用已验证的公共方法，复核目标状态。需要已登录时主动登录，游客测试保留游客状态。异常掉线即使能重新登录也须留证。相同现场、相同动作且无新信息时停止重复尝试，改查原因。写入结果不明先回读，账号变化时暂停相关写入和清理。
3. **还能测什么。** 只暂停失去前提或存在资源冲突的部分。继续独立平台、用例和可执行的检查。当前尝试已结束时，核实资源释放、数据恢复和授权，再通过已有入口做局部复验。不要声称已从任意代码行续跑，不让探索与执行器同时控制同一设备。

`run_report` 在对话中返回的可选 `webView` 按运行项目提供历史失败的排查线索和主动取样摘要，读取报告不会探测手机。`webView.android.diagnostics` 和 `webView.ios.diagnostics` 按用例取最新尝试最后一条 `webViewSample`。其中 `caseIndex` 和 `attempt` 从 0 开始，对应完整报告的用例和尝试数组。每端最多列 12 条，有 `truncated` 时或需核对步骤时回到原尝试的 observations。`samples` 和 `whiteSamples` 是有效次数与纯白次数，`spanMs` 仅是首尾间隔。遇到相关失败，按[混合页排查](devices.md#混合页排查)区分设备读取超时、原生控件缺失、网页内容未核实和实际展示失败。只报告有证据的采样时点和画面状态，不把等待时长当成白屏时长。按设备、应用构建、步骤与尝试核对证据。后续探索只能补充复现结果，不能倒推原运行时调试已关闭。已违反展示断言时保留失败，即使根因仍待查。

在报告中分开说明原始问题与证据、采取的动作及核验、用例修改及复验、仍受阻的范围和数据恢复状态。产品断言原始失败始终保留，恢复动作不计入业务通过数。下文的诊断和经验保存沿用已有工具与分类。

## 运行与验证

无人值守任务要读取每轮正式报告，最后的回答逐一列出正式运行编号、实际检查数、恢复情况和环境来源。优先用完整编号，短写取同次交付内唯一的前八位。宿主在回答结束后才保存证据，当前轮无需等自己的回执。后续读取时核对 `acceptance.delivery` 的 status、reasons、eligible 与 `roundTrip.hostReview` 或 `stability.hostReview`。required 表示还没有可用证据，incomplete 表示核验不全，verified 仅覆盖本次对话。另查业务结果、数据恢复、登录恢复、实际构建和外部接管。

**对照复验。** 原会话对同一工程和团队的两次运行，向 `run_report` 同时传新 runId、原 compareRunId 和 brief:true。先看 impact.originalFailures，再看 priority 和 reasons。优先查受影响端。按 byProject 核对 missingCases、missingChecks 和 unconfirmedCallers，最后核对 missingProjects。模块加载可以扩大排查面，不能证明执行过方法。动态依赖、未识别文件、基线不明或变化都按全部相关端复核。旧报告缺少工程来源时，直接按原范围逐端核对。比较只读，不会自动重跑或继承写授权。

`run.baselines` 按端标明 recorded、unknown 或 conflict。项目用 `lab.baseline({build,data,dependencies})` 在各用例中提供实测摘要，详见[编写指南](authoring.md)。冲突时不能认定完整回归。sameScopeRegression 只在本次完整正式运行独立满足原要求、基线一致、原断言和方法命中均可核对时为真。前一次有产品缺陷也要保留原始诊断。若有意切换构建或数据，另验收新目标，明确差异。

**保存经验。** `project_lesson_save` 可用 target 写适用目标，用 avoidWhen 写禁用条件。每个原失败用例需有可核实的测试、数据或环境诊断，verified 非空且 missing 为空。涉及产品问题、调试、证据过期、基线或方法已改变、调用未命中时，不沿用旧做法。saved 只说明写入记录。看 recheck、reason、verificationRunId 和 diagnosisIds，待复核候选不能覆盖已验证的做法。经验不携带授权。

**方法验证记录。** preflight.reuse 的 evidence 按当前工程及团队，从最近 60 次已结束的成功、失败或错误运行中读取，限 30 天内，清空经验后不使用此前记录。passed 表示该方法在有一致断言、恢复已核实的通过用例中执行过。debug_passed 仅表示调试通过。两者都不保证每个分支正确。changed 表示源文件或可解析的相对依赖变动。recheck 包括失败、重试和证据不足。unverified 表示缺少相符证据。按当前目标重新验证。platformHints 只供查找，不证明真机或构建版本。历史工程尚未使用支持采集的 kit、已有自定义编译转换、未使用 lab 或未命中的分支都可能没有记录。

**从列表操作。** 点击标题只看保存的用例内容。点右侧「运行」可在弹框选择平台、设备和应用。需要修改测试数据时，勾选只授权所选设备当前测试账号的本次变更和恢复。桌面授权不能用于会话调用，Agent 按本次授权使用 writeScope，不传 catalogLaunch 或 allowTestData。

**正式运行。** 用户要求运行或正式回归时才用 purpose=regression。已有用例先用 workspace_snapshot 查看 overview，按 catalogKey、projects 和 environment 一次启动，双端合并到同一报告。select.caseTag 仅算局部，即使只找到一个同名用例也不能代替条目验收。正式复验沿用原条目和所需平台，不为得到通过而去掉筛选或扩大范围。用 app_check 核实已装应用，单端传 appId，双端传 appIds 对应两端，明确指定的设备用 androidDevice、iosDevice。核对实际版本和构建号，revisionVerified 为 false 时不能证明分支。按 nextForResult 等待，遇到人工步骤及时处理，不短轮询。

**版本证据。** `run.inputDigest` 是启动时读取的本地套件摘要。看 `run.codeSummary` 的各尝试数量和详细报告 `attempts[].code`。spec、kit 是实际加载的用例文件和工程 kit 入口摘要，workerDigest 是该工作进程截至本次尝试收尾时已加载的本地模块集合摘要。它可能包含先前用例加载的模块，方法是否执行仍查实际命中。matched 只表示已观测的模块与启动输入相符。changed 表示出现不同版本，查 acceptance.changedCode，保留断言结果并独立复验。unknown 及旧报告缺字段时，不能宣称版本相同。另查目标应用、外部依赖、环境和数据基线。

**五轮验收。** 仅在任务明确包含五轮时登记同一批次。终态 `run_report.acceptance.stability` 的 completed 只计算连续且证据完整的轮次。核对 rounds 中各轮的编号、分布、检查数、恢复、重启、补读、操作数和耗时。pending 时先查正在进行的任务，stopped 时按 reason 查原失败和未完成的恢复，不能跳到下一轮。第 4、5 轮分别复核第 1、3 轮原账号、各组成员和数量，第 5 轮还要更换各组目标。complete 后按 hostReview 独立核对宿主、模型、实际安装包、外部接管和最终答复。

**验收。** 先用 run_report 的 brief:true 查 acceptance.byProject、缺失、跳过、重试和恢复，按需看完整报告。照原目标核实每端。调试、重跑失败项、单端或断言不足均不能代表完整交付。要求正式交付时，仅在正式报告 fullRegression 为真时以 workspace_snapshot 同时传 catalogKey 和 runId 校验当前首页条目。调试、正式回归均要通过同一个首页条目，改动后重新获取条目并从调试复验。命令行跑通不能代替首页验收。只在 delivery 返回成功后简报“测试 → 用例 → 对应行的运行 → 确认目标 → 开始运行”、各端核对数、报告、发布状态；未核验源码版本的平台单独说明仅验证已装应用。否则说清未完成项，不推断已发布或已验收。正式复验后按下文更新有复用价值的项目经验。

- 验收看 acceptance.missingChecks、unresolved、retried 和 verification。fullRegression 只核对本轮声明范围，不替代原需求。没有声明必验项时不得宣称自动完成全部验收。超时、强制中止、断连、未确认恢复时先核实数据，不能直接重跑。run_list 可按 purpose 筛选。探索通过 explore_status 查看。

- 用户请求实测或完整用例时，交付前逐项核对设备、应用版本、启动、真实操作和断言。仅通过静态检查、测试发现或 --list 的用例是未执行草稿。若用户只要草稿，按约定范围交付。若执行受阻，完成独立调查后主动询问能解除阻塞的具体选择，说明建议和依据。

多端正式回归返回 changes 时先查失败证据，保留 afterSeq 继续收齐整轮。多条并行运行按[并行与资源隔离](concurrency.md)用 run_wait_any 收取变化。

调用 run_start，同一请求重试时复用 requestId。写工具需要当前服务允许申请写操作，并由宿主审批。卡片会自行显示运行进度。需要最终结果时，按 run_start 或 run_retry 回执的 nextForResult.name 和 arguments 调用工具。活动运行会给出 run_status、runId 和 waitFor: "completion"。先推进其他独立工作，需要结果时省略 waitMs，宿主通过一次工具调用持续等候结束、分端结果或人工步骤。达到宿主等待上限仍未结束时沿用原 runId 续等。兼容旧宿主的单次等待最长 30 秒。收到 userAnswer 时立即核实或排查，避免重复提问或盲等。单项目完整只读调试或正式回归开启协助后的 caseFailures 可用于提前查证。先看对应 caseId 的报告，保留原任务的 nextForResult，按[编写指南](authoring.md#在副本中验证定位修复)处理公共定位问题，继续跟进未完成的用例。分端结果带 projectResults 时沿用最新 nextForResult 的 afterSeq 继续等待，其余端仍在执行。逐条读事件用 waitFor: "events" 和独立的 afterSeq。用 run_report 核实每次尝试、失败步骤与来源位置。run_report 返回的 htmlReport.path 可以打开交互报告，保留同目录的 data 附件。历史记录用 run_list。

中断后原会话用 `run_list({resume:true})` 只读找回同一项目和团队的任务。可按 purpose 筛选，每页最多 8 条，顶层 nextForResult 翻页，每条的 nextForResult 查询原任务。查询不接管任务，不重新启动、不授权、不重放写入。

- 按 byProject 区分各端。started 按用例计数，withoutEnd 表示最后一次尝试有开始记录但缺结束回执，可能仍在运行或已经产生副作用。终态且计划数已知时才有 notStarted，表示计划中没有开始记录的数量。未知不能按零处理。releasedResult 只记录当时已释放端的结果，不能据此断定当前设备可用。按报告核对跳过、重试和完整验收。historyUnavailable 表示记录已归档或无法读取。
- reviewWrite 为真时，先查原报告和[数据恢复](data.md)。执行器仍在收尾时等待原任务，操作结果不明时先读回，不重复提交。recovery 是原报告的恢复事件统计，即使未决项为零也可能缺少接口回执。核对移动端后续恢复用 run_report 的 recoveryProof，接口按原操作编号查证。缺少标记不证明没有写入，也不代表获得新授权。

取消当前任务用 run_cancel。明确区分观察到的结果与推断，用户要求写回禅道时直接准备提议，提交按宿主逐次审批，不再口头确认。

诊断失败时先读取 run_report 并核对证据，区分已验证的事实、推断和缺失的证据。使用 diagnosis_save 传入 runId、category、verified 和可选的 inferred、missing、caseId。missing 只列会影响这次归因的缺口。未覆盖的其他环境、平台或业务场景在最终总结里单列。原因尚未查明时保留缺口，不能为保存经验删掉。报告会保留来源对话。取得新证据时，在原失败的 runId 和 caseId 下追加诊断，说明新增依据。

- 失败时用 diagnosis_save 记录证据和推断。同项目、同环境、同筛选条件下原失败用例正式复跑有原断言且通过后，用 project_lesson_save 提交 failedRunId、runId、category、problem、solution。弹窗、定位、导航、设备、环境、数据、恢复分别用 dialog、locator、navigation、device、environment、data、recovery。只写下次遇到什么情况、怎么处理、如何核验。不记次数、运行编号或单次结果。先查已有条目，同一适用条件沿用原分类和 issueKey 更新做法，跨用例也用同一标识。没有标识时按原用例和断言匹配。相同用例、分类和断言下有多个原因时分别指定以小写字母开头、最多 39 个小写字母、数字、下划线或连字符组成的稳定标识，例如 paste-dialog。不要用现象描述作为标识。

- 正式复验后，发起会话的 run_report 可能返回 lessonReview。只在同一测试目录、环境和筛选的最近两次正式运行先失败后通过，原失败只有一个用例、原因已核实、恢复已确认、断言和基线符合要求时，列出两次都执行过且签名变化的公共方法。传递依赖变化也会影响签名。核对实际修改，不能把列出的每个方法都当成根因。跨对话分别读两次报告，compareRunId 只用于同一对话的两次运行。
- 报告不会自动保存经验。发现下次仍需判断的项目规则时，按上面的修复流程主动保存，helper 选实际复用的公共入口。写明适用目标、例外和后置核验，避免复述方法实现。回执需同时满足 saved 为真且 recheck 为假才算当前可用。没有提示时仍按证据判断。旧方法或依赖变化后重新检查，不能套用过期做法。

- 第一次就跑通且发现了下次还需用的项目特有做法时，只有 run_report 的 acceptance.fullRegression 为 true、具体用例有命名断言，才主动调用 project_lesson_save，传 runId、caseId、issueKey、category、problem 和 solution，省略 failedRunId。常规通过不用记。已有失败记录必须走修复复验流程。会话中的偏好、约定和通用方法由 Dolina 管理，不从对话推测或复制到测试经验。

- 稳定操作优先复用测试工程内的公共方法。需要新增时写入测试工程内的公共测试代码并实际调用验证。已有实现用 helper 指向相对路径和方法名（例如 `tests/shared/dialogs.ts#dismissPaste`），problem 只写适用条件和现象，solution 只写调用时机及核验要点，不复制代码或逐步操作。先查方法定义和调用处，已有方法足够说明时不另存经验。不存剪贴板、账号、地址、手机号、密钥、完整日志、具体命令或原始页面内容。

## 本机历史记录

在「测试 → 运行记录 → 存储与清理」查看当前项目设置。探索和试跑默认保留 7 天，正式回归 90 天，截图等附件 14 天。从结束时间起算，每日首次打开项目的 Test Lab 时清理。需要长期留证时，在报告页或「管理记录」标记保留。已清理的附件不能恢复。遇到 run.archived 或探索状态 archived 时，说明只剩当时的结论，不能用它证明本次已验收，也不能据此导出轨迹。

## 网页目标与请求证据

查看 `run_report` 的 `webView` 分平台摘要。`targets` 按最新尝试的 Playwright 步骤定位，`diagnostics` 保留网页区域取样。查看[请求和脚本异常](network.md#webview-请求和脚本异常)再判断哪些异常与当前目标有关。步骤目标核实、网页请求错误和业务断言各自保留，不能互相替代。
