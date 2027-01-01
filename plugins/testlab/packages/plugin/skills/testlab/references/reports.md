# 运行、报告与验收

## 执行效率

普通对话读取 run_report 可从 efficiencyReview 看最长步骤和等待迹象。runMs 是整轮，stepWallMs 取已记录步骤的时间并集，parallelMs 仅表示剔除嵌套后的重叠。selfMs 扣除了子步骤并集。caseIndex、attemptIndex、stepIndex 从 0 起，回到完整报告查看。sampling 和 timeout 可能来自同一次等待，不能相加。gaps 或字段缺失时不推定零耗时。先核实身份复查、页面稳定和恢复用途，不能仅按耗时删步骤、判产品缺陷或重跑。

`repeatedSteps` 按单个用例、单次尝试内同名业务步骤的累计占时取前四组。`stepIndex` 指向首例，`count` 是有正耗时且未跳过的次数。`wallMs` 包含内部步骤，`selfMs` 仅计步骤自身，两者分别取时间并集。不同组可能嵌套，不能累加。名称相同也可能是在不同阶段核验不同对象。分开比较数据准备、业务检查和恢复。核对同设备、应用、账号起点、覆盖范围、工程摘要和证据，另列失败、调试和模型用时。缺少设备调用明细时不要把步骤空档归因于模型、读屏或截图。

优先查同一稳定页面是否连续等待、是否为了读取同一事实反复进出。复用已验证的公共方法，避免在每个调用处单独提速。登录态和身份字段来自同一页面时可在同一稳定观察中一起验证，始终核实字段唯一、完整且稳定。换页、写入、身份可能变化或要求独立复核时重新取证。用目标替换、遮挡、加载中和身份变更的反例验证，不能靠缓存旧身份、缩短超时或减少断言提速。

## 先核对证据范围

有 firstPassReview 时，先看 methods 是否属于有复用价值的项目特有做法。reason 表示证据不足，保留缺口。首次正式通过、原失败修复、合成反例分别记录。仅在证据满足时按下文保存，普通成功和单次速度变化无需保存。

`run_report` 的 `failureReview.items` 按失败用例列症状。evidence 中的 attemptIndex、stepIndex 或 observationIndex 按零起始下标回查原证据。首次尝试另见 first，恢复和回读异常见 cleanup。total 是本次识别到的条数，truncated 表示还有未展示的项。未收到帧、收到帧但未命中、曾命中又变化分别处理。Android 辅助程序返回无法解析时先核实实际动作，不能认定设备故障或直接重放。

`pageEntry` 观察保留连续有效帧数 frames、拟采取的动作 action、回执 receipt 和核实结果 outcome。not-sent 表示没发出。unknown 和 reached 同时出现表示虽丢失回执，重新读页已确认导航目标。仍须核实原业务断言。

同一会话用 compareRunId 比较原运行时，`impact.byProject[平台].helperRecheck` 以原用例和方法为单位。changed 表示方法或依赖摘要变化后再次进入，same 表示摘要相同，missing 表示未见再次进入，unknown 表示证据有缺口。业务结果和受影响范围仍单独核实。

经验中的 `helper_recheck` 表示同一范围另一入口在进入同版方法后失败，原因仍待核实。核对该入口的原检查、方法命中和正式复验。另一用例通过、调试通过或更换断言都不能消除这条反例。与上面统计方法变化的 `helperRecheck` 分开看。

新 kit 的 `checkpoint` 观察中，verified 只证明该调试前提已重新核实，fallback 表示需向前查找。延后复核看 `groupCheck` 和对应业务断言。planned 仅表示登记，blocked 查依赖，failed 查实际不符，error 查回读异常或缺证。`REVIEW_UNVERIFIED` 要查截止时间、对象和读取结果，保留未验项。

## 首次观察与稳定结果

按业务要求先明确检查时点和允许的同步窗口。操作后用 `lab.observe` 分别记录同一对象的首次可核实状态、实际发生的等待或恢复动作、独立回读的状态，只留脱敏结果。按原时点用 `lab.check` 断言。要求立即生效时，首次不符合就保留失败，刷新或重进后的成功不能补算。

即使通过，也从完整 `run_report` 的 `cases[].attempts[].observations` 提取每次尝试的观察，再分别核对原断言和恢复凭据。按平台和相同条件汇总差异的出现次数、可比样本数及运行编号。缺少首读就标为未验证，不能从最终通过推断即时通过。只要求最终一致时，单列首读差异，避免直接判为产品缺陷或猜测原因。

## 异常判断

`diagnostic.focus=scroll` 表示同一失败步骤仅有一次未确认目标的滚动和一次可对应的可见区超时。核实前后截图、手势范围和目标是否实际露出，再查[滚动条件](devices.md#连续未命中时改查什么)。驱动响应无法证明位移，单凭超时也无法判定网络故障。运行中预登记的 `pending` 可能只表示稍后需要恢复。出现回执不明、恢复未核实或运行结束仍有待办时，先按原记录只读核实。

原会话 `executionReview.items` 的 `diagnostic.focus` 指出优先核实的方向。`readback` 先回读，`assertion` 保留不符，`driver` 查读屏链路，`device-network` 查同一步设备网络，`request` 查请求归属，`data` 查内容，`auth` 核实认证提示，`condition` 和 `locator` 核对实际条件或控件。`insufficient` 表示证据不足。按同一端、同一用例、同一次尝试、同一失败步骤核实。恢复成功仍保留原差异，独立检查继续。

`page` 只取可关联的超时末段，早期采样可能已过时。`requests` 只统计按发起时间唯一关联的异常请求。用 `network_list` 核实服务、接口与本次动作，排除后台流量。状态 0 也可能是代理转发失败，401 查认证，403 查权限，5xx 核实上游服务。未抓到、采集中断或 TLS 异常都无法证明业务网络好坏。按需查[宿主健康检查](network.md#只读健康检查)。前提恢复后按原目标验收。保留缺证项，不能以延长等待代替核实。

原会话失败报告可能带 `localPlan`。`parallel` 列出可独立推进的工作。`experience` 仅供首个失败用例在对应平台及环境中查证，沿用预检的失效检查，其他用例按需用 project_inspect 定向查。恢复或核身掩盖首错时，可同时看 `executionReview.items[].diagnostic.stepSignal` 的步骤下标与类别。等待时的 completed、matched、sameFrames 和 route 只描述当步观察。连续同帧不能证明写入未发生，也不能据此重放。

reviewWrite 提醒核实写入，mode 为 readback 时对未决操作按原编号只读回查。两者都不妨碍独立诊断、离线反例和无冲突的修复。focus 指出需先查的平台，deferDuringDebug 仅表示调试可暂缓，保留原正式验收范围。candidates 为失败用例实际触达的方法，changed 提醒源码依赖已变，不能当作验证。step 来自唯一静态调试入口，只在[确需局部验证](#复验范围)且已核对前提、平台、操作和断言时选用 purpose=debug、select.step。不会自动执行。failureReview.compareRunId 指向近期同会话同参数、同源码的失败记录，repeated 只说明同一步同类症状，先找新证据再决定是否重试。

Android 出现 accessibility 时检查无障碍读取。按 [设备指南](devices.md) 对照 readTiming 的请求、采集、处理、判断和间隔，缺少计时不能推定网页故障。

出现 failureReview 时先查最先失败的内层步骤。no-frame 表示首个完整观察没返回，adb 表示 Android 驱动明确报告 ADB 超时。unmet 表示已经有观察但未命中，要看上次状态及实际分支，unstable 表示命中过，检查稳定要求。复验传 compareRunId，查看 impact.failureReview。同一环境、用例、平台、步骤标题与症状相同才提示 repeated，仍要查证具体原因。没有新证据、代码或现场变化时不要重复同一轮。写入未知先查证归属与结果，不能重放。

新版只读检查组在 `verification[].checkResults` 中按声明顺序列出通过、失败、受阻、未执行、执行错误和规则不适用。受阻项查看 `blockedBy` 或状态复核原因，原始期望与实际值查看该次尝试的 checks。简报的异常项只列出有限数量，截断时取完整报告。未执行和不适用不算通过，不能把失败用例内其他项目的成功记录当作完整验收。

先看 `run_report` 简报中异常项的 `firstIncident`，再按尝试读取 `observations`、步骤和断言。`incident` 记录出错环节及脱敏原因，`prerequisite` 按同一次调用的 id 和 seq 记录观察、恢复和复核。`blocked` 表示前提未确认，`unconfirmed` 需要核对后续回读。两者都不能单独认定产品缺陷。旧报告没有这些字段时按原证据判断。

1. **是否有问题。** 核对测试目的、依据、前序状态和本次事件。对照现有截图、控件、接口和代码，将正常分支、前置条件不足、用例错误、产品缺陷或待查现象分开说明。产品代码和历史结果只帮助定位，不能擅自取代验收标准。
2. **能否恢复。** 先保存现场。在授权内优先调用已验证的公共方法，复核目标状态。需要已登录时主动登录，游客测试保留游客状态。异常掉线即使能重新登录也须留证。相同现场、相同动作且无新信息时停止重复尝试，改查原因。写入结果不明先回读，账号变化时暂停相关写入和清理。
3. **还能测什么。** 只暂停失去前提或存在资源冲突的部分。继续独立平台、用例和可执行的检查。按原 runId、平台、账号和数据摘要核实恢复，同时检查失败步骤、公共方法及项目经验，直接修复已确认且获准修改的独立用例问题，验证反例。不要声称已从任意代码行续跑，不让探索与执行器同时控制同一设备。

`run_report` 在对话中返回的可选 `webView` 按运行项目提供历史失败的排查线索和主动取样摘要，读取报告不会探测手机。`webView.android.diagnostics` 和 `webView.ios.diagnostics` 按用例取最新尝试最后一条 `webViewSample`。其中 `caseIndex` 和 `attempt` 从 0 开始，对应完整报告的用例和尝试数组。每端最多列 12 条，有 `truncated` 时或需核对步骤时回到原尝试的 observations。`samples` 和 `whiteSamples` 是有效次数与纯白次数，`spanMs` 仅是首尾间隔。遇到相关失败，按[混合页排查](devices.md#混合页排查)区分设备读取超时、原生控件缺失、网页内容未核实和实际展示失败。只报告有证据的采样时点和画面状态，不把等待时长当成白屏时长。按设备、应用构建、步骤与尝试核对证据。后续探索只能补充复现结果，不能倒推原运行时调试已关闭。已违反展示断言时保留失败，即使根因仍待查。

4. **哪些错误不靠现场也能修。** 同一失败的不同原因分别调用 `diagnosis_save`，保留相同的 runId 和 caseId。同类的不同原因用不同的稳定 `issueKey`，补充同一原因沿用原键并写全当前证据。核对 `diagnosisReview.items`。数据原因缺响应时把缺口记在这一项，另记代码可证实的 test 问题。不能只留一个分类，也不能凭页面现象确认服务根因。
5. **独立核验后再收尾。** 支持 `followups` 的宿主上，主会话随 `plan` 同级登记独立修复，如 `[{"item":"候选页分类反例","state":"pending"}]`。按[编写指南](authoring.md#独立修复与离线验证)处理后，同名项传 `state:"verified"` 及本次 evidence 中的具体反例结果 `proof`。只对实际验证过的范围登记。确实受阻用 blocked，范围外用 out_of_scope，分别附 reason。旧宿主在待办中同样保留。数据恢复不能清除用例缺陷。仅授权一轮时不再执行业务。离线反例不能作为固化项目经验的正式复验。

在报告中分开说明原始问题与证据、采取的动作及核验、用例修改及复验、仍受阻的范围和数据恢复状态。产品断言原始失败始终保留，恢复动作不计入业务通过数。下文的诊断和经验保存沿用已有工具与分类。

## 运行与验证

无人值守任务要读取每轮正式报告，最后的回答逐一列出正式运行编号、实际检查数、恢复情况和环境来源。优先用完整编号，短写取同次交付内唯一的前八位。宿主在回答结束后才保存证据，当前轮无需等自己的回执。后续读取时核对 `acceptance.delivery` 的 status、reasons、eligible 与 `roundTrip.hostReview` 或 `stability.hostReview`。required 表示还没有可用证据，incomplete 表示核验不全，verified 仅覆盖本次对话。另查业务结果、数据恢复、登录恢复、实际构建和外部接管。

### 复验范围

原因已查明且修复就绪，仍有正式复验授权和次数、原数据处置已核实、所需资源已释放时，直接按原正式入口、原范围和必验项复验。核对当前 `catalogKey` 和受影响的调用者。`localPlan` 提供排查线索，不要求在正式复验前额外跑一次 debug。

只有具体问题尚未查明，或完整执行成本高、风险大且小范围验证能降低成本或风险时，才做局部验证。说明待确认的条件、选这个范围的理由及如何判定结果。例如要区分目标在屏外还是被页面条件错误排除，可用已留存的脱敏快照验证条件。证据足够就停止调试。局部结果不代替正式结果，未知写入不重放。

**对照复验。** 原会话对同一工程和团队的两次运行，向 `run_report` 同时传新 runId、原 compareRunId 和 brief:true。先看 impact.originalFailures，再看 priority 和 reasons。优先查受影响端。按 byProject 核对 missingCases、missingChecks 和 unconfirmedCallers，最后核对 missingProjects。模块加载可以扩大排查面，不能证明执行过方法。动态依赖、未识别文件、基线不明或变化都按全部相关端复核。旧报告缺少工程来源时，直接按原范围逐端核对。比较只读，不会自动重跑或继承写授权。

`run.baselines` 按端标明 recorded、unknown 或 conflict。项目用 `lab.baseline({build,data,dependencies})` 在各用例中提供实测摘要，详见[编写指南](authoring.md)。冲突时不能认定完整回归。sameScopeRegression 只在本次完整正式运行独立满足原要求、基线一致、原断言和方法命中均可核对时为真。前一次有产品缺陷也要保留原始诊断。若有意切换构建或数据，另验收新目标，明确差异。

### 项目偏好

用户明确要求今后在这个项目默认采用某种做法，即使说「记到项目经验」，也先用 Dolina 的 `memory_save` 保存到 `scope=project`。优先采用的做法用 `kind=preference`，必须遵守的规则用 `kind=rule`。保留适用条件和例外，不加 `project-lesson` 标签。不保存临时指令、凭据或操作授权。具体任务中按关键词用 `memory_search` 查询当前项目，用户本次指定的要求优先。

核对保存回执。误用标签被拒时，去掉该标签后按原项目范围和类型重试。结果不明先回读。记忆不可用或仍失败时，说明尚未保存及原因，不改存全局，也不用 `project_lesson_save` 代存。已保存的偏好在 Dolina「设置 → 记忆」查看。后续有独立运行证据时，再按下方标准保存排查发现或实测做法，在「测试 → 项目经验」查看。

### 排查发现

编写或调试期间查明项目特有的界面结构、路由前提、对象身份或状态同步条件时，先核对运行证据。在原会话用 diagnosis_save 分开记录实测事实、推断和缺口。对其中已核实且无缺口的测试、环境或数据诊断，使用 project_lesson_save，传 runId、diagnosisId、稳定 issueKey、category、problem 和 solution。problem 写下次在何种条件下会观察到什么，solution 只写要独立复核的信号及不适用条件。不要复制日志、私人数据、凭据、固定样本、命令、授权或运行编号。无需整轮通过。相同条件更新原条目，证据被替换或删除后失效。原会话续查 run_report 返回 findingReviews 时，按 items 中的诊断逐项核对，保留尚未解决的其他问题。重复保存同一内容和证据返回 duplicate，不刷新有效期。单条删除后不再从原证据提醒，清空后只看新运行。不要为积累经验重新执行业务。

接手目标或排查失败时，用 `project_inspect` 传 `lessons.query` 的目标关键词或条目标识，同时读取 `preflight.lessons`、`preflight.findings` 和 `preflight.reuse`。按 `reuse.helper` 查已命中的方法和其他调用者，核实平台、环境、版本及例外。发现按 `verifyNext` 复核，经验检查 `recheck` 及原因。不能据此执行操作、判定通过、恢复或断言数据不存在。正式修复复验通过后另按下述标准保存做法。

**保存经验。** `project_lesson_save` 可用 target 写适用目标，用 avoidWhen 写禁用条件。每个原失败用例的各项有效诊断都要可核实，verified 非空且 missing 为空。涉及产品问题、调试、基线或方法已改变、调用未命中时，不沿用旧做法。`evidence_expired` 表示原验证记录已超过 30 天或被归档，不是已知失效。userSet 表示用户在项目经验页手动设定了状态，按用户的设定对待。`manual` 是用户设为待复核，`manual_finding` 是用户设为排查记录，只当线索。二者都附原做法，按原做法在现场复核，正式复验通过后重新保存。saved 只说明写入记录。看 recheck、reason、verificationRunId 和 diagnosisIds，待复核候选不能覆盖已验证的做法。经验不携带授权。

原运行结束时数据处置未确认，后来单独核实恢复的，分别报告两份证据。原记录仍保留阻塞，不能从中推断设备故障。如果原运行只因收尾写入未确认而受阻，且之后用 recoverRunId 针对原运行的恢复已通过并核实还原，可以照常传原 failedRunId 保存修复。仅核对或保留现状不算还原。保存修复被拒时，不要切换成首次通过或为整理经验重跑。若本次通过的运行独立证明了项目事实，可用本次运行记录诊断，依照 `findingReview` 保存待复核的排查发现，只写本次实际观察到的条件和下次复核方法。

**方法验证记录。** preflight.reuse 的 evidence 按当前工程及团队，从最近 60 次已结束的成功、失败或错误运行中读取，限 30 天内，清空经验后不使用此前记录。passed 表示该方法在有一致断言、恢复已核实的通过用例中执行过。debug_passed 仅表示调试通过。两者都不保证每个分支正确。changed 表示源文件或可解析的相对依赖变动。recheck 包括失败、重试和证据不足。unverified 表示缺少相符证据。按当前目标重新验证。platformHints 只供查找，不证明真机或构建版本。历史工程尚未使用支持采集的 kit、已有自定义编译转换、未使用 lab 或未命中的分支都可能没有记录。

**从列表操作。** 点击标题只看保存的用例内容。点右侧「运行」可在弹框选择平台、设备和应用。需要修改测试数据时，勾选只授权所选设备当前测试账号的本次变更和恢复。桌面授权不能用于会话调用，Agent 按本次授权使用 writeScope，不传 catalogLaunch 或 allowTestData。

**从会话核对目标。** 桌面运行窗口的候选和勾选状态只供界面使用。会话用 `workspace_snapshot({section:"overview"})` 找到用例及支持的平台，用 `device_list` 核对实时设备，用 `app_check` 核对目标应用。仅查看用例时无需查设备。查项目经验用 `project_inspect` 的 `lessons` 按任务检索。

**正式运行。** 用户要求运行或正式回归时才用 purpose=regression。已有用例先用 workspace_snapshot 查看 overview，按 catalogKey、projects 和 environment 一次启动，双端合并到同一报告。select.caseTag 仅算局部，即使只找到一个同名用例也不能代替条目验收。正式复验沿用原条目和所需平台，不为得到通过而去掉筛选或扩大范围。用 app_check 核实已装应用，单端传 appId，双端传 appIds 对应两端，明确指定的设备用 androidDevice、iosDevice。核对实际版本和构建号，revisionVerified 为 false 时不能证明分支。按 nextForResult 等待，遇到人工步骤及时处理，不短轮询。

**已装应用与源码。** 明确指定 appId 或 appIds 运行手机上已有的应用时，按应用标识、设备、实际版本和构建号报告功能结果。configuredRevision 是项目保存的构建偏好，不证明这个包来自该分支。revisionVerified 为 false 时不能声称验证了分支。用户要求验证源码版本时，必须核实对应构建与安装凭据，不得改用已安装应用的结果替代。报告有 acceptance.unverifiedRevisions 时单独说明哪些平台缺少此次要求的源码凭据，保留已执行的业务结论和原报告。

**版本证据。** `run.inputDigest` 是启动时读取的本地套件摘要。看 `run.codeSummary` 的各尝试数量和详细报告 `attempts[].code`。spec、kit 是实际加载的用例文件和工程 kit 入口摘要，workerDigest 是该工作进程截至本次尝试收尾时已加载的本地模块集合摘要。它可能包含先前用例加载的模块，方法是否执行仍查实际命中。matched 只表示已观测的模块与启动输入相符。changed 表示出现不同版本，查 acceptance.changedCode，保留断言结果并独立复验。unknown 及旧报告缺字段时，不能宣称版本相同。另查目标应用、外部依赖、环境和数据基线。

**Android 进程连续性。** 同时看 `acceptance.roundTrip.device` 的 `explicitRestarts`（驱动明确重启次数）和 `processState`（首尾主进程核验）。changed 只证明进程变化，不能据此断言应用崩溃或有人主动重启。unknown 表示证据不足，不能证明连续运行。若有 auditIssue，先报告记录缺口。unconfirmed 表示动作回执不确定，blocked 表示动作被拦截，sequence 或 deviceSequence 表示记录不连续。没有可靠计数时不要推断为零次或一次重启。旧报告只有 restarts 时先查操作记录和工程 kit。部分 Android 设备的 ps 启动时间显示会漂移，使用唯一主进程归属和内核启动计数复查，别仅凭显示时间推断。受管 Android 无人值守回归启动时若连续两次取不到进程证据，DEVICE_PROCESS_UNKNOWN 会在设备交给用例之前返回。先检查设备连接、用户配置是否同时运行多个同包名实例以及系统读取权限。普通调试不能代替正式验收。分别说明业务断言、恢复与正式验收，不改写原结果。

**五轮验收。** 仅在任务明确包含五轮时登记同一批次。终态 `run_report.acceptance.stability` 的 completed 只计算连续且证据完整的轮次。核对 rounds 中各轮的编号、分布、检查数、恢复、重启、补读、操作数和耗时。pending 时先查正在进行的任务，stopped 时按 reason 查原失败和未完成的恢复，不能跳到下一轮。第 4、5 轮分别复核第 1、3 轮原账号、各组成员和数量，第 5 轮还要更换各组目标。complete 后按 hostReview 独立核对宿主、模型、实际安装包、外部接管和最终答复。

**验收。** 先用 run_report 的 brief:true 查 acceptance.byProject、缺失、跳过、重试和恢复，按需看完整报告。照原目标核实每端。普通目录用例只选部分平台时，selectedRegression 为真表示本次所选平台通过，unselectedProjects 列出未选平台。调试、重跑失败项、单端或断言不足均不能代表全量交付。原轮报告属于该轮实际执行的工程版本。要求交付当前版本时，正式报告 fullRegression 或 selectedRegression 为真才以 workspace_snapshot 同时传 catalogKey 和 runId 校验当前条目。delivery.scope 为 selected 时明确报告所选端和未验端，不为单端验收另建条目，不拼接不同运行。工程内其他文件变更也会更新目录键。CATALOG_DELIVERY_MISMATCH 时保留原轮结果，当前交付单列为未核实。只读核对两端目标、断言、依赖及变更，不因取交付回执失败就自动重跑或写入。确需验证变更后的当前版本时，按原目标和授权重新获取条目并从调试复验。命令行跑通不能代替首页验收。只在 delivery 返回成功后简报“测试 → 用例 → 对应行的运行 → 确认目标 → 开始运行”、各端核对数、报告、发布状态；未核验源码版本的平台单独说明仅验证已装应用。否则说清未完成项，不推断已发布或已验收。正式复验后按下文更新有复用价值的项目经验。

- 用户问运行进度时，`run_status` 的 `progress.checkProgress.byProject`、完整报告和简报的 `checkProgress.byProject` 按平台汇总必验项。分别列出 required 总数、matched 匹配、mismatched 不符、incomplete 缺实际值或预期值、unobserved 尚无证据。每条用例只看最近一次尝试，步骤和用例结束时重复上报的同名项只计一次，冲突时优先报告不符。没有声明清单或只有历史摘要时，不推断总数。summary 统计用例，不能代替必验项进度。
- `acceptance.missingChecks` 是尚未由通过用例核实的项，可能包含已执行的检查。整条用例失败时保留其中已匹配的观察，不能将 missingChecks 全部说成未执行，也不能凭 matched 判整轮通过。集合往返另查 roundTrip.groups、unobserved 及恢复证明。
- 验收看 acceptance.missingChecks、unresolved、retried 和 verification。fullRegression 只核对本轮声明范围，不替代原需求。没有声明必验项时不得宣称自动完成全部验收。超时、强制中止、断连、未确认恢复时先核实数据，不能直接重跑。run_list 可按 purpose 筛选。探索通过 explore_status 查看。

- 用户请求实测或完整用例时，交付前逐项核对设备、应用版本、启动、真实操作和断言。仅通过静态检查、测试发现或 --list 的用例是未执行草稿。若用户只要草稿，按约定范围交付。若执行受阻，完成独立调查后主动询问能解除阻塞的具体选择，说明建议和依据。

多端正式回归返回 changes 时先查失败证据，保留 afterSeq 继续收齐整轮。多条并行运行按[并行与资源隔离](concurrency.md)用 run_wait_any 收取变化。

调用 run_start，同一请求重试时复用 requestId。写工具需要当前服务允许申请写操作，并由宿主审批。卡片会自行显示运行进度。需要最终结果时，按 run_start 或 run_retry 回执的 nextForResult.name 和 arguments 调用工具。活动运行会给出 run_status、runId 和 waitFor: "completion"。先推进其他独立工作，需要结果时省略 waitMs，宿主通过一次工具调用持续等候结束、分端结果或人工步骤。达到宿主等待上限仍未结束时沿用原 runId 续等。兼容旧宿主的单次等待最长 30 秒。收到 userAnswer 时立即核实或排查，避免重复提问或盲等。单项目完整只读调试或正式回归开启协助后的 caseFailures 可用于提前查证。先看对应 caseId 的报告，保留原任务的 nextForResult，继续跟进未完成的用例。确需隔离验证公共定位候选时按[编写指南](authoring.md#在副本中验证定位修复)处理。分端结果带 projectResults 时沿用最新 nextForResult 的 afterSeq 继续等待，其余端仍在执行。逐条读事件用 waitFor: "events" 和独立的 afterSeq。用 run_report 核实每次尝试、失败步骤与来源位置。run_report 返回的 htmlReport.path 可以打开交互报告，保留同目录的 data 附件。历史记录用 run_list。

中断后原会话用 `run_list({resume:true})` 只读找回同一项目和团队的任务。可按 purpose 筛选，每页最多 8 条，顶层 nextForResult 翻页，每条的 nextForResult 查询原任务。查询不接管任务，不重新启动、不授权、不重放写入。

- 按 byProject 区分各端。started 按用例计数，withoutEnd 表示最后一次尝试有开始记录但缺结束回执，可能仍在运行或已经产生副作用。终态且计划数已知时才有 notStarted，表示计划中没有开始记录的数量。未知不能按零处理。releasedResult 只记录当时已释放端的结果，不能据此断定当前设备可用。按报告核对跳过、重试和完整验收。historyUnavailable 表示记录已归档或无法读取。
- reviewWrite 为真时，先查原报告和[数据恢复](data.md)。执行器仍在收尾时沿用原任务回执，并行推进独立排查和修复。操作结果不明时先读回，不重复提交。recovery 是原报告的恢复事件统计，即使未决项为零也可能缺少接口回执。核对移动端后续恢复用 run_report 的 recoveryProof，接口按原操作编号查证。缺少标记不证明没有写入，也不代表获得新授权。

取消当前任务用 run_cancel。明确区分观察到的结果与推断，用户要求写回禅道时直接准备提议，提交按宿主逐次审批，不再口头确认。

诊断失败时先读取 run_report 并核对证据，区分已验证的事实、推断和缺失的证据。使用 diagnosis_save 传入 runId、category、verified 和可选的 inferred、missing、caseId。missing 只列会影响这次归因的缺口。未覆盖的其他环境、平台或业务场景在最终总结里单列。原因尚未查明时保留缺口，不能为保存经验删掉。报告会保留来源对话。取得新证据时，在原失败的 runId 和 caseId 下追加诊断，说明新增依据。

- 失败时用 diagnosis_save 记录证据和推断。同项目、同环境、同筛选条件下原失败用例正式复跑有原断言且通过后，用 project_lesson_save 提交 failedRunId、runId、category、problem、solution。弹窗、定位、导航、设备、环境、数据、恢复分别用 dialog、locator、navigation、device、environment、data、recovery。只写下次遇到什么情况、怎么处理、如何核验。不记次数、运行编号或单次结果。先查已有条目，同一适用条件沿用原分类和 issueKey 更新做法，跨用例也用同一标识。没有标识时按原用例和断言匹配。相同用例、分类和断言下有多个原因时分别指定以小写字母开头、最多 39 个小写字母、数字、下划线或连字符组成的稳定标识，例如 paste-dialog。不要用现象描述作为标识。

- 正式复验后，发起会话的 run_report 可能返回 lessonReview。只在同一测试目录、环境和筛选的最近两次正式运行先失败后通过，原失败只有一个用例、原因已核实、恢复已确认、断言和基线符合要求时，列出两次都执行过且签名变化的公共方法，或在失败时已有调用记录、正式复验时新命中的方法（newHits）。新命中也可能是流程终于执行到了后续步骤。按 issues 分别核对独立原因，沿用对应的稳定 issueKey。传递依赖变化也会影响签名。核对实际修改，不能把列出的每个方法都当成根因。跨对话分别读两次报告，compareRunId 只用于同一对话的两次运行。
- 已保存的做法因证据过期、方法改动或原诊断变化待复核时，之后同一用例无重试的正式通过会在发起会话的 run_report 返回 lessonRenewal。原用例改名或移出本次选定范围后，命中同一公共方法当前版本且无重试通过的用例也会列出，caseId 为这个新用例。先核对做法在当前代码下仍适用，再按 items 传本次 runId、列出的 caseId、原 issueKey、category 和 helper 重新保存，省略 failedRunId，problem 和 solution 按现状写。不适用时不保存，也不为此重跑。
- 报告不会自动保存经验。发现下次仍需判断的项目规则时，按上面的修复流程主动保存，helper 选实际复用的公共入口。写明适用目标、例外和后置核验，避免复述方法实现。回执需同时满足 saved 为真且 recheck 为假才算当前可用。没有提示时仍按证据判断。旧方法或依赖变化后重新检查，不能套用过期做法。首次预检优先用原条目标题、标识或原核验项全名作为 lessons.query。也可单独用 reuse.helper 精确检查已知方法。遇到 helper_changed 时核对方法和传递依赖，按原目标独立复验。

- 正式经验需要 `acceptance.fullRegression` 为真，或普通目录条目只选一个平台且 `acceptance.selectedRegression` 为真。后者只覆盖 `run.projects` 中的实测平台，按 `lessons.platform` 查询，不推广到 `unselectedProjects`。原失败与修复复验必须同范围。双端中的失败不能靠单端通过转为首次成功。旧局部记录、调试、仅重跑失败项和未确认恢复均不构成正式证据。构建或基线未核实的提示仍需复核。

- 首次正式通过且发现有复用价值的项目做法时，核对具体用例有本轮声明的命名断言，再主动调用 project_lesson_save，传 runId、caseId、issueKey、category、problem 和 solution，省略 failedRunId。常规通过不用记。已有失败记录必须走修复复验流程。会话中的偏好、约定和通用方法由 Dolina 管理，不从对话推测或复制到测试经验。

- 稳定操作优先复用测试工程内的公共方法。需要新增时写入测试工程内的公共测试代码并实际调用验证。已有实现用 helper 指向相对路径和方法名（例如 `tests/shared/dialogs.ts#dismissPaste`），problem 只写适用条件和现象，solution 只写调用时机及核验要点，不复制代码或逐步操作。先查方法定义和调用处，已有方法足够说明时不另存经验。不存剪贴板、账号、地址、手机号、密钥、完整日志、具体命令或原始页面内容。

## 本机历史记录

在「测试 → 运行记录 → 存储与清理」查看当前项目设置。探索和试跑默认保留 7 天，正式回归 90 天，截图等附件 14 天。从结束时间起算，每日首次打开项目的 Test Lab 时清理。需要长期留证时，在报告页或「管理记录」标记保留。已清理的附件不能恢复。遇到 run.archived 或探索状态 archived 时，说明只剩当时的结论，不能用它证明本次已验收，也不能据此导出轨迹。

## 网页目标与请求证据

查看 `run_report` 的 `webView` 分平台摘要。`targets` 按最新尝试的 Playwright 步骤定位，`diagnostics` 保留网页区域取样。查看[请求和脚本异常](network.md#webview-请求和脚本异常)再判断哪些异常与当前目标有关。步骤目标核实、网页请求错误和业务断言各自保留，不能互相替代。
