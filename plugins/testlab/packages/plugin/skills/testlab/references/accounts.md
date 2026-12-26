# 账号、登录与人工步骤

检查 preflight.environments.accounts 的 profiles。使用本次授权范围内的别名，优先复用已验证的登录状态。不同设备可以使用不同账号。只给出一个号也可以完成任务。已有账号可用时直接选择，缺必要信息才问。账号切换先核实当前状态，避免打断其他任务。

本机 accountFile 每个环境保留 baseURL、默认 authorization 和 fixtures，可再设 profiles。别名用字母开头，最多 40 个字母、数字、下划线或连字符，值可含接口 authorization、运行身份摘要 accountTag、可选 platform（ios、android 或 api）和 dataTag。accountTag 取 testAccountTag(稳定测试身份)，同一共享数据对象用相同 dataTag 摘要。别名不能写成手机号或凭据。文件只允许当前用户访问，保留其他环境与账号。http_request 和 http_mutate 用 authenticated:true、account:别名 选择该环境账号，不指定沿用默认项。不要把认证信息当作合成数据。

移动运行使用 accountPool 时，工程可按 info.project.name 读取 TESTLAB_IOS_ACCOUNT 或 TESTLAB_ANDROID_ACCOUNT 别名，用本机登录方法映射凭据。服务不把接口令牌传给用例，也不替应用切换登录。始终从实际登录的设备核实身份。

需要持久核实接口写入时，本机账号同时配置 authorization 和真实身份对应的 accountTag。共用数据按同一个 dataTag 登记。项目自身的认证方法和本机核验账号应对应同一身份。在写入前确定能用原账号回读操作终态，具体格式见[数据授权与恢复](data.md)。

- 接口用 preflight.environments 核实环境、账号状态及合成测试数据。没有配置时先说明缺哪一项，继续能做的 UI 验证。不要猜 URL、业务 ID 或使用默认示例服务。账号由用户在本机 accountFile 配置，用户要求时可以代为写入，不打印文件内容。读取用 http_request，需要登录时传 authenticated=true。已授权的合成数据变更用 http_mutate，核对目标环境、请求范围和清理结果，沿用已有授权。不要在工具参数、代码、日志或团队套件放凭据。

- 探索返回 `precondition.kind=login` 且 `status=required` 时，由 Agent 登录。用户在对话或提问回答里给过测试账号、密码或验证码时，直接用 explore_act 的 tap 和 type 在设备上输入并提交，不再确认，也不让用户自己去设备上操作。先核对已有信息，用 dolina_ask_user 只问缺项，拿到后立即登录。确需验证码且已获准发送时再发送，已有有效验证码不重发。用户要求换号时，先在应用里退出登录再用新账号登录。登录后重新读取快照，登录页消失且实际的 `isSignedIn` 检查为真才继续。账号被拒或验证码失效时说明原因并要新的。回复里不复述密码和验证码。仍未登录时报告阻塞并保留原目标，不切换成让用户手动打开目标页的降级流程。

用例需要登录时先检查 isSignedIn，已登录直接继续。未登录时用项目公共的登录方法，账号从测试工程本机环境变量读取并在设备上输入。环境变量缺失时先按上文登录流程使用已有测试账号，在设备空闲时通过探索登录并核实，再释放设备给用例复用。缺信息只问缺项。仅确需本人操作时用 `await lab.waitForUser('请在手机上完成登录', async () => isSignedIn(), {timeoutMs: 120000})`。将 isSignedIn 替换为实际的、不改动数据的检查，只有返回 true 才算完成。先检查一次，已完成就直接继续。普通 `test.step` 只描述步骤。凭据不写进代码、日志和团队套件。用可靠的已登录标志确认登录，不能仅凭弹窗消失或业务数据数量推断。

登录前置条件必须阻塞依赖账号的后续步骤。`waitForUser` 超时或检查仍为假时，标记为 blocked，暂停依赖登录的步骤，主动排查并继续独立工作。运行仍有效时沿用同一运行和设备，完成登录后复查，不重复创建登录问题。运行已结束时先核实现场和数据状态，不盲目重跑。

登录后先等数据加载完成，读取失败或仍在加载时不能当成空列表。变更数据前用 `await lab.precondition({label:'测试数据已就绪', expected:true, actual:await isDataReady()})` 单独检查，示例函数用项目实际的、不改动数据的检查替换。仅用非敏感数值或布尔值，前置条件不计为业务断言。用 run_report 核对该次尝试的 observations，kind 为 precondition 且 met 为 false 时说明已通过的步骤、需要的条件和实际值。不要重走登录或无变化重跑。能自行核对或安全解决的先处理，需要本人决策时给出可行选项和推荐理由。用户补齐条件后复核，再继续原目标。不得未经授权补数据或把跳过当成通过。用户给了其他测试号或要求换号时直接切换。

人工步骤默认 3 分钟，最长 5 分钟。给 Playwright 用例留出足够时间，更早的截止时间生效。会话调用 run_status 等待时，完成操作会立即触发复查，遇到问题会暂停后续检查，暂停期间仍计时。先协助排查，再用同一 runId 查询状态让用户选择恢复。收到 userWait 为 pending 表示条件仍未满足，checking 表示正在核对，paused 表示已暂停，ended 或 expired 须复查运行结果。不要反复提示、把选择当断言、把超时当同意或重新启动同一运行。没有绑定运行时，仅在需要本人决定或操作时使用可用的 dolina_ask_user。
