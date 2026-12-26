# 数据授权与恢复

新版 kit 的 `withTestData` 可传 `prepare`，定义与 `lab.ensure` 相同的前提。仅在初始写入范围预检通过后、首次绑定身份前调用。可用于已授权的会话准备，不在该阶段修改业务数据。仍须用真实身份通过正式授权和基线核验。后续身份复查、验证和原运行清理都不会重新调用准备方法。若身份变化，停止相关写入。

普通清理的 `verify` 仅在确认原状态不一致且可核实归属时返回 `false`。读不清时抛错或在新版 kit 中返回 `undefined`，保留保护。已恢复返回 `true`，禁止为获取成功结果重复清理。新版 `withTestData` 和 `withRestore` 均可传 `owns(before)` 独立核对本次变更的归属。提供后只有明确返回 `true` 才会调用 `restore`。旧工程继续在恢复方法内核实目标。

- 用户已授权的测试范围内，主动完成新增、编辑、删除、删除确认及测试后的清理。沿用本次任务已有授权，不重复问，不让用户手动删除。优先创建可识别的测试数据，记录原始基线与本次创建的唯一标识，避免按名称或数量批量删除。用 run_start.writeScope 指定 projects 和有效的 identityRunId 或 testAccountTag 生成的 accountTag，选定设备和应用。用 lab.withTestData({device,account,label,capture,restore,verify},work) 执行业务步骤。将删除作为测试目标时，在 work 内实际删除并断言，再独立核对最终状态。清理成功不能代替业务断言。

- 在耗时导航前调用 withTestData。运行器先核对授权和目标，初始读取后在变更前再次核实身份。account 每次读取当前真实标识。有同等可靠、无需切页的设备会话身份来源时可传 currentAccount，实时读取同一标识，无法读取返回 undefined 回退到 account。不要返回预设账号、上次缓存或独立于设备的接口账号。WRITE_TARGET 核对设备、应用、环境和操作模式，WRITE_ACCOUNT 核对登录身份，WRITE_SCOPE_EXPIRED 先查本次写入与恢复状态。未曾变更时在有效任务范围内重新启动，不按恢复任务处理。

- 身份和导航分开。需要访问个人资料时让 account 只返回新读到的身份。新版工程的 withTestData、verifyTestData 和 recoverTestData 可配 accountNavigation。leave 只执行一次离开资料页的导航，ready 在新快照中确认原应用、无干扰和预期落点。优先用不依赖单个按钮可点击的稳定页面特征。不要在 leave 中写业务数据或切账号。currentAccount 命中时不调用 leave。返回指令超时或断连时只观察目的页，不重发。ACCOUNT_NAVIGATION 表示返回未核实，不能据此认定账号变更或继续写入。只回读缺失的恢复证据，避免重跑业务。老工程按同样职责拆分公共方法，先核实 kit 可用再接入。

- 恢复已经结束、回执丢失或遇到 WRITE_RECOVERY_MISMATCH 时，先在原会话只读查证。用 `run_report({runId,recoveryProof:{platform,accountTag,dataTag}})`，runId 为最初写入的运行，platform 为单个 ios 或 android，摘要沿用原端，原来没传 dataTags 就省略 dataTag。此查询只返回 recoveryProof，不启动用例，不写设备，不消耗授权。
  - 同一会话对已恢复的原运行再次申请单端核验或清理，若收到 `started:false` 和 `recoveryProof`，只返回了历史凭据，未产生新运行或新的设备回读。不得把它当作本次新检查。
  - 收到 `started:false` 和 `inFlight` 时，按 `nextForResult` 等待已有的核验或恢复。只有原运行的恢复凭据为 `verified` 才算已恢复。若 `inFlight.mode` 为 `verify`，清理尚未启动，等核验结束后仍有本次残留时，再按原授权限定清理。
  - `notStartedProjects` 中的项目本次均未启动。核验时尽量只选原平台，独立项目另行跟踪。若收到 `WRITE_TURN_REPLAY`，按原编号核对进度和恢复情况。换成其他正则、局部标签或不筛选仍可能选中同一条用例。
  - 清理到期报告时，原操作仍有待恢复记录或服务无法核实保护状态，会保留相关运行和附件。保留记录不代表允许继续写入。先按原会话查明实际状态，不能为解除保护手工删除记录。
  - `verified` 表示该次操作已核实恢复。用 verifiedAt 和 verificationRunId 查看当时证据。newerActivity 只表示当前会话同一账号、环境、应用、平台和数据范围内是否另有后续记录。历史回执不能证明当前状态，需核对现在的值时独立只读查证，不再用已结束的 verifyRunId 或 recoverRunId 发起恢复。
  - `pending` 表示原操作仍留有未核实标记，继续按下文核对现状。查询返回 `unknown` 或被拒绝时先查原绑定、运行和恢复报告。锁仍占用、旧版没有回执、会话或设备改变、记录归档或超出每个账号最近 256 条核验回执时可能无法查证。不得根据待办为空判定通过，也不得因为回执缺失重放清理。

- 遇到 WRITE_NOT_STARTED 且原运行未进入变更阶段时，核实身份、现场与初始状态。旧 kit 可能在身份复核失败前已记下 pending。结合原始回执、已执行步骤和只读回查判断，不单凭这一条记录推断写入或执行清理。若有同一账号的其他未核实变更，继续按原运行分别核对。

- 遇到 RESTORE_UNVERIFIED、WRITE_RECOVERY_REQUIRED 或意外断线时，先核实原运行和现场。普通写入暂停期间，已授权的清理继续由 Agent 完成。先修复定位或读页问题，核对现有 kit 接口，按需合并新版恢复方法。使用新的 requestId，只选择原平台的恢复用例，在原环境用同一应用和账号，传 writeScope.recoverRunId 指向最初留下残留的运行。调用 lab.recoverTestData({device,account,label,verify,owns,restore})。verify 重新读取并与原基线比较，已一致就结束，明确不一致才返回 false，读不清则抛错。owns 重新核对残留归属，restore 核实精确目标后清理并由框架再次回读。禁止把残留当新基线、删锁、重放原业务操作。仅核对时用 writeScope.verifyRunId 和 lab.verifyTestData，不混用两种模式。只有缺少授权、目标归属不明或缺少必要信息且无法自行查清时，才问具体缺口。

- 需要跨进程恢复完整业务原状态时，给 `lab.withTestData` 的恢复方案增加 `baseline:{encode,decode}`。`encode` 在原状态读取后返回一个字符串，最多 262144 个字符，`decode` 必须在全新进程里只凭该字符串重建用于核实和恢复的最小原状态，不能读取当前残留代替原基线。写入前会试解码。非字符串、超长、内含原始空字符或不成对的代理码元、编解码抛错和解码返回 undefined，均在首次写入前返回 `WRITE_RECOVERY_BASELINE`。字符串随待恢复标记保存到本机受保护的恢复存储，不进入报告或模型日志，核实恢复并在同一事务里解除标记时删除。没有配置 codec 时只保留原有进程内基线，被强杀后不能据此自动还原。
  - `verifyTestData` 和 `recoverTestData` 沿用原签名，`verify`、`owns`、`restore` 的第一参数仍是可选的原运行事件，解码后的基线是第二参数。方案传 `baseline:{decode}`，不要只传 encode。原运行保存了基线却没有提供解码方法会拒绝恢复，清理前也不会调用 `owns` 和 `restore`。原运行没有配置基线时，继续使用项目原有的归属与恢复方法。
  - 直接使用账号摘要也要回到原会话、工程、团队、登记设备、环境、应用和数据范围。归档、绑定不一致、基线或操作记录缺失时保留待核实状态。使用 codec 的恢复和集合往返取消都在发送前登记，清理进程中断也不能重发。遇到 `ROUNDTRIP_REPLAY` 只回读确认，迟到结果未排除时保留原任务。不要借新请求绕开。

- 能自动执行的步骤直接做，只有确实需要人参与时才用 lab.waitForUser。用 lab.precondition 检查数据。通用的可恢复变更可用 lab.withRestore({label,capture,restore,verify},work)，测试账号用上面的 withTestData。不得用同名同数量冒充原始 ID、坐标等完整恢复。

多账号按所在平台使用对应的 accountTags 或 accountPool，细节见 [并行运行](concurrency.md)。恢复使用原平台的 accountTag，若原来指定 dataTags，保留该端对应摘要。不同账号的基线与残留分开核实。

- 已声明共享数据时，服务在同一个 SQLite 事务中登记账号和数据待办，核验恢复后再一起解除并保存回执。遇到 WRITE_STORAGE_UNSAFE 时，先检查本机存储是否支持独占锁、回滚日志和持久化同步，相关写入暂停，不能删库或改用另一账号绕过保护。
- 执行器被强制结束后，先查原运行和恢复证明。磁盘上可能仍有待恢复的日志，此时只读查询可返回 unknown。保留原目录及其全部日志，按原绑定在已有授权内核实，勿删除日志、重发业务操作或把清理当成未执行。其他独立数据可继续。

## 接口写入回执

仅对支持幂等请求头 `Idempotency-Key` 且能回读同一请求终态的接口启用。先看接口约定。没有可信的请求编号、身份、对象、值或终态时，继续使用项目原有的核验方法。未传 `operation` 的历史工具调用、任意脚本和旧 kit 不自动得到这层保护。不要根据响应文案、一次空列表、超时或 5xx 推测是否提交。

使用原会话、本机认证账号及其 `accountTag`，相关账号共用的数据配置相同的 `dataTag`。会话内保留不含凭据的操作定义，保证重启后能重新提供它。下面的字段、路径和状态值是示例，按真实接口协议替换。

```json
{
  "id": "9dbe8362-a514-40a4-bf14-3ccca32ae003",
  "readPath": "/records/sample-1/state",
  "target": "sample-1",
  "previous": null,
  "before": false,
  "after": true,
  "fields": {
    "owner": "data.ownerId",
    "target": "data.recordId",
    "value": "data.enabled",
    "id": "data.lastRequest",
    "status": "data.phase"
  },
  "ready": "initial",
  "applied": "done",
  "rejected": "refused"
}
```

- 为新的逻辑操作生成独立编号，12 至 96 位字母、数字、下划线或连字符。用例重试不能换号重放。字段为从 JSON 根开始的点分路径。身份和对象为稳定字符串。操作前后的值必须可区分，可用布尔值、非空短字符串或安全整数。查询应返回完整的 HTTP 200 JSON，最多 64 KiB。
- 首次操作的 `previous` 设为 null，查询必须读到相同对象、初始值、空请求号 null 和 ready 所指状态。后续操作和清理使用上一次已核实请求的编号，要求原账号、对象、规则、上一次终态与本次基线一致。不要把其他操作的效果认作自己创建的残留。
- 工具调用使用 `http_mutate({environment,account,authenticated:true,method,path,body,operation})`。插件会在同一环境 GET 指定的 readPath，核对基线后发送一次写入，再 GET 核实结果。回执 `receipt.response` 保留响应码、lost 或 unknown。`replayed:true` 表示查到已有记录，没有再次提交。已确认的回执反映该次操作的历史结果，查询实时状态时另做普通读取。
- `receipt.state` 为 applied 时继续验证原业务预期。rejected 表示该请求已明确被拒且值仍为原值，按原测试目标判断失败原因。unconfirmed 表示还不能确定结果，保持原账号和共享数据的写保护，继续独立工作。等待后按已有授权调用 `http_request({environment,account,authenticated:true,method:'GET',path:operation.readPath,operation})`，包括服务中断、用例退出和未收到回执的情况。普通 GET 不解除保护。收不到可信终态时保留未决记录，查项目审计或服务状态，不能删锁、改映射或换账号绕过。
- 清理时先核对归属。使用新编号，previous 指向已核实的操作，before 是该操作后的值，after 是原值。沿用原对象和读取规则，按实际接口选择恢复方法，再次确认 applied。授权撤回后停止新写入。原编号只用于原操作查证。

### 在接口用例中复用

用 `run_start` 选择 api、已配置核验凭据的 apiAccount 和单次运行，不启用重试。检查项目实际 kit 支持 `lab.apiMutation`。项目登录公共方法自行取得当前会话的认证头值，插件不会把本机核验凭据交给项目。让多个用例调用同一个项目方法，保留业务断言和最终恢复步骤。

```ts
await lab.apiMutation({
  label: '变更测试记录',
  authorization: currentAuthorization,
  method: 'PATCH',
  path: '/records/sample-1',
  body: { enabled: true },
  operation
})
await lab.check({ label: '核实业务结果', actual: await readBusinessResult(), expected })
```

只有 applied 才返回。回读未确认、拒绝或核对失败会阻塞依赖该操作的步骤，捕获异常也不能把整条用例标为通过。将独立检查安排在可继续的分支。核实恢复时同样使用项目公共方法或原会话的工具，保留首次异常和后续结果。


## 只读身份预检

本地单端运行需要确认当前登录账号时，优先复用项目的身份读取方法。先核实已安装服务支持 `writeScope.identityRunId`，且工程实际加载的 kit 有 `lab.bindTestIdentity`。仅更新插件不会改变旧工程的 kit。已配置的账号池和明确的账号绑定仍可沿用。

1. 用原对话在明确的环境、设备和应用上单独调试一条只读预检。选择单个移动端、单次尝试，不带写入授权、重试或重复。读到稳定的测试身份后校验它符合预期。用 `lab.check` 记录布尔结论，再调用一次 `lab.bindTestIdentity(account)`。传入与后续 `withTestData.account` 一致的稳定身份，不要传手机号、密码、令牌或已计算的摘要。不要把身份本身放入断言、附件、日志或经验。
2. 确认预检通过，读取原会话的 `run_report`。仅当回执包含 `identityRunId` 时，才把返回值用于下一次运行。例如在 Android 运行时传 `writeScope: { projects: ['android'], identityRunId }`，沿用相同环境、真机或模拟器和应用。不能混用 accountTag、accountTags 或 accountPool。预检只绑定身份，不授予写入权限。仍须遵守用户授权，正式用例重新读身份、基线并核实恢复。
3. 修改预检或其他测试文件后，原清单中所有条目的 catalogKey 都可能失效。正式运行前用 workspace_snapshot 的 overview 重新核对原条目、范围和平台。同一份新清单可用于没有后续修改的两端。条目或范围不符时不要复用旧选择或扩大运行范围。
4. 新写入只可用一次。服务重启、预检归档、超过 30 分钟或下一次独立写入时重新预检。结果不明时先查原运行，不能因编号失效重放业务操作。仍有效的编号可以用于同一会话的原运行恢复核实。用原平台和 identityRunId 代替 accountTag，保留原始 dataTag 及 verifyRunId 或 recoverRunId。若已过期，先在同一目标重新预检，再核实原运行。
5. 固定代码的运行结束后会清理执行副本。旧预检若只写相对路径临时文件，应迁移到上述方式。不要试图抢在清理前读取文件、写死绝对路径或关闭代码隔离。服务与 kit 未同时支持时，沿用可验证的本机账号配置或先合并新版 kit。
