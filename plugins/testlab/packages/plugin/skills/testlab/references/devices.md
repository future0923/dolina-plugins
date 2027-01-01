# 设备选择与探索

同一本机配置的各项目自动发现已授权真机和模拟器。按任务核对设备、应用、账号和环境，保留原选择。设备清单共享不代表授权跨设备或跨项目运行。手动移除只在当前项目隐藏，重新添加后恢复显示。Xcode 返回的关机实例可能只是候选机型，不代表已登记或在线。先区分现有实例和新建选项。仅在需要创建时使用 device_options 中的 image，不能把镜像当作执行目标。

先看 `device_list` 的 `devices` 与 `diagnostics`。仅 USB 描述可见的条目只用于诊断，不能传给运行、安装或探索。手机能传文件仍可能没有开放调试接口。华为或荣耀检查 USB 调试、传输文件和仅充电时允许 ADB 调试。OPPO 在系统设置或其他设置的开发者选项中检查 USB 调试。已出现 ADB 接口但工具没列出时核对主机工具、驱动和访问权限。只有状态为 unauthorized 时才提示用户解锁并确认这台电脑。确认后重新检测，无需重启应用、撤销所有授权或循环拔插。不要仅凭设备缺席推断开关关闭。

需要刷新本机设备时，调用一次 `workspace_snapshot({section:"deviceStatus",refresh:true})`。收到 pending 后沿用 deviceStatus，省略 refresh。查看 `fleetTiming.durationMs` 和各阶段 `stages` 的 count、maxMs、timeouts、failed。阶段可能并行，不能累加成总耗时。`stale:true` 表示取回较早的扫描，可能仍在刷新。操作前按目标实时预检，不凭历史状态推断当前空闲。

- 用 device_list 和 preflight.simulators 核对真实设备和连接状态。doctor.device 表示工具安装情况。需要启动已有模拟器用 device_manage 的 start。模拟器缺 App 或需要指定版本时，调用 app_prepare，device 用登记的模拟器 ID，app 用 sourceApps 中的项目名，省略 revision 时按平台的测试分支构建，未指定才跟随本地 HEAD，不含未提交改动。按 next 等待 app_prepare_status。ready 后用回执的 appId 探索，blocked 时先查历史冲突，确有理由复验再传 retry=true。

- 移除真机时，在「测试 → 设备」右键真机卡片或点「⋯ → 移除真机」并确认。device_unregister 只接受界面确认。先结束占用该设备的任务、探索或网络采集。离线可移除，只取消当前项目登记，保留手机数据、历史报告和其他项目登记。

- 取消模拟器登记时，在「测试 → 设备」右键空闲或离线的模拟器卡片或点「⋯」，选择「从项目移除」并确认。保留本机模拟器、应用、数据、历史报告和其他项目的登记。通过「添加设备 → 登记已有模拟器…」重新登记，标准目录下的 Android AVD 可从原位置启动。「删除模拟器」会从本机永久删除受管 iOS 模拟器，不能用于取消登记。

本机探索或移动回归前，检查 doctor 的 device.state。缺失时说明首次需要下载并校验 agent-device 0.22.4，调用 agent_device_prepare，参数为空，按宿主 execute 审批结果继续。返回 running 时稍后用 doctor 确认，避免重复安装。取消用 environment_repair，传 id 为 agent-device、action 为 cancel。纯接口测试不需要设备。

移动用例从 @dolina/testlab 导入 openDevice，传入 platform 和 app，Android 可指定 activity。由运行环境提供 TESTLAB_IOS_UDID 或 TESTLAB_ANDROID_SERIAL。用 device.tap、fill、clear、waitFor、screenshot，最后在 finally 内 await device.close()。同一台设备串行运行。

- 回归前结束探索释放设备。run_start 用 iosDevice 或 androidDevice 指定对应设备，已准备好的应用无需重复传 source。纯移动端无接口依赖时可用 environment 为 device，接口测试必须使用已配置环境。每次用 run_report 核实实际执行的测试与断言。运行中收到明确的 scroll 协助请求时，按[同一执行器滚动一次](authoring.md#同一执行器滚动一次)处理。

**探索。** 需要探索时观察实际页面和弹窗，确认导航、唯一稳定定位及返回路径。探索用 explore_start 和 explore_act，结果同时带元素和当前画面。每步都看画面判断页面、弹窗、锁屏和加载状态，元素列表看不懂时以画面为准。运行报告里的截图文件用看图工具直接查看。翻页用 explore_act 的 scroll 加 direction，返回用 back。不要另用 adb、simctl 或 agent-device 命令截图、滚动或点击，它们会和探索会话抢设备。设备被占用、读页超时等错误先看报错提示，结束时用 explore_control 释放设备。无需先生成大量脚本。只写草稿或设备不可用时标明未验证处，不虚构元素或测试结果。

在原运行确认释放设备后，由当前对话发起 explore_start。run_assist 仅提供建议。每次操作都传最新 snapshotId，包括 scroll 和 back。tap、clear 和 type 另传本帧 ref。收到 stale 时对照新画面核实应用、账号、对象和目标。遇到 unknown 或断线时先用 explore_status 和新快照查证结果，不重放可能已生效的动作。结束时用 explore_control 的 end 操作释放租约。若页面实际显示与需求或接口值有差异，可在 findings 中分别写明观察值和比较依据，供结束卡显示。用 explore_export 导出基于稳定定位的回放草稿，单独传入合成测试数据。

- 用 `const tree = await device.waitPage(ready,{stopWhen:failed,timeoutMs:15000})` 取得满足条件的同一帧。ready、failed 根据实际页面编写，明确错误态可提前结束。用 stateIn(tree,locator) 一次核对多个控件。同行重复按钮可用 sameRowAs 指定行内唯一锚点，配合 within 缩小范围。tap 已等待可操作状态，不重复 waitFor 同一个按钮。
- 复用路径用 `await device.ensurePage(ready,{from:canNavigate,navigate:openPage,stopWhen:failed})`。条件同步返回布尔值，核实当前页面和目标数据。目标已满足不跳转，已识别出发页才调用一次 openPage，再等待目标。弹窗、加载中和身份不明时不要猜测。需要稳定期时指定 stableMs。操作仍使用最新帧重定位，不跨帧保存 ref。
- 已知原生页面的一次导航点击，可用 `await device.ensurePage(ready,{from:idleSource,navigate:()=>device.tap(locator),unchangedMs:4000,timeoutMs:60000})`。示例时间按实际导航证据调整。idleSource 每次同步确认同一页面、对象和业务空闲状态，无副作用。单次点击收到回执后，至少四帧仍为同一完整原生页面、原目标仍可用且达到观察时长，才提前报告 NAVIGATION_UNCHANGED。观察中出现变化、部分帧、加载或网页等就取消提前判断。默认不开启，禁止用于写入和异步同步。该提示只说明采样期间未见跳转，先读现状，不自动再点。
- agent-device 的手势回执无法解析时，把结果记作未知，先只读核对页面、对象和触发后的实际变化。不能据此认定手机有故障或手势一定没发出。
- 使用 device.waitFor、waitUntil、scrollTo 和 lab.state 做有界等待、滚动和状态核对。候选定位必须唯一，OCR 与项目观察器只读。网页交互按下方混合页方法核实对象和结果。

- 一个流程只打开一次设备会话，在 finally 关闭。openDevice 默认复用应用状态。Android 应用已在前台时直接附着，在后台时按桌面图标的方式带回前台再附着，关闭会话不会结束应用，下一次运行接着当前现场。显式绑定前台应用后，关闭会话可能结束应用，适用条件见 [Android 长流程读屏开销](android.md#长流程读屏开销)。terminate 之后的 launch、relaunch:true 和指定 activity 仍由驱动启动，关闭会话时会结束应用。先用 device.returnTo(目标定位器, {back:1, navigate:返回函数}) 检查当前页、正常返回、走项目导航。仅确认状态异常且重启安全时才传 restart:true。明确测试冷启动才使用 relaunch:true。禁止自动重放结果未知的写入。
- 连续业务流程先在同一次启动中核实变化。修改前记原集合，修改后回到原页面，只核对本次目标的变化和其余数据不变。撤销后按原集合核对。空态专项单独报告，原集合非空时不得删原数据、改清单或原样重跑来补空态。
- 普通滚动只证明发出了滚动命令。核实下拉刷新要有加载、刷新结束或列表更新的证据。仍显示旧数据时先留同一对象的前后画面，分别记录正常返回、刷新和重新进入的结果。不得把关停再启动包装成“刷新”，也不要按分类固定重启。冷启动后才一致时只证明重新加载后数据正确，保留正常路径的异常。遇到回执不明先只读核实，不能重复写。
- Android returnTo 的返回键只有在本次驱动请求自身到期且发送结果未知时，才额外用最多 5 秒只读核实。连续两帧同一可用目标才返回 back，表示到达目标，不能据此推断手势回执正常。未确认就停止，不再按返回、不关弹窗、不走其他导航或重启。外部取消或明确未发送不触发这次核实。

- 探索快照的 permission、用例的 `await device.permissionPrompt()` 只做识别，不会点击，涵盖粘贴、本地网络、联网、通知、定位、相机、麦克风、照片、通讯录、蓝牙和跟踪。未识别不代表已授权。先核对申请方、用途和本次范围，权限就是测试目标时单独断言。不要把项目经验或上次点过的按钮当作本次同意。

- 需要本人决定的授权，探索时主动提问，用例中用 `lab.waitForUser` 说明设备、应用和权限，使用快照检查弹窗是否消失及预期页面是否可用。拒绝时按实际状态走拒绝分支或报告阻塞，禁止重复索取。草稿在识别到授权操作时停止生成自动回放。证书、系统设置和设备调试已获授权且工具能完成时直接做。

- 首先用 device.snapshot() 查看并识别遮挡。未授权自动处理时使用 dialogs:[] 让受阻步骤停止。只有明确获准且与测试目的无关的弹窗，才配置精确规则，如 `dialogs:[{app, title:实测完整标题, kind:'paste', button:'不允许粘贴'}]`。用 device.page() 重读页面。更新提醒和公告同样仅允许明确的延后或关闭操作。测试弹窗本身时省略 dialogs，单独验证弹窗。未知弹窗、歧义、反复出现时停止，保留脱敏证据并诊断。定位、相机、支付、删除等弹窗不走通用自动关闭规则。属于已授权测试步骤时，核对目标后明确操作并断言结果。

- 已知包名先用 app_check。没有指定版本时可优先使用已安装的匹配应用，说明版本验证范围。准备失败、未安装、启动或登录受阻时先诊断，禁止在同一条件下盲跑。复用可靠路径，必要时探索后补齐导航、断言及清理，禁止要求手动停在目标页。检查测试可单独冷启动并重复执行。未执行或缺少断言的内容只算草稿。回归传 appId 和同一台设备，检查 run_report.run.outcome、verification、实际步骤与断言。verification 为 unverified 时未采集到断言，补齐可核验的证据再交付。blocked 是环境阻塞，case_error 是用例异常，assertion_failed 须复核预期与实际，not_run 表示未执行。仅初始化、跳过或未执行不算通过。

同一应用、相同完整标题、相同类别和相同按钮的重复规则只处理一次。处理决定冲突、来源不符或同一弹窗持续出现时停止，保留原始错误。父步骤和子步骤可同时记录同一错误，按步骤归属查最内层失败，耗时不相加。缺少弹窗证据时不要凭通用错误推断弹窗内容。

常规调试沿用当前页面。只在目标要求验证冷启动或确有证据必须重启时才重启，别把冷启动写进共用入口。检查 app-restart 所在的调用点，结合 run_report.restartReview 的实际重启记录核实是否必需。只计算最近一次尝试中记录到的重启，普通唤起不计入，私密操作可能没有记录。

如果应用重启后出现粘贴弹窗，文字命中并不能证明按钮可点。先查 DIALOG_BLOCKED 的具体原因，在同一弹窗内核对按钮层级、唯一性、可见性、可交互状态与遮挡。用户只想跳过粘贴提示、两种选择均可时，优先用拒绝按钮。不在每个用例里重写弹窗流程。用户明确授权当前 iOS 应用允许粘贴时，新 kit 可将上述精确规则的 button 设为实测的 `允许粘贴` 或 `Allow Paste`。不默认同意，不读取或记录剪贴板。弹窗没有出现就继续，不专门等待或重启。精确匹配的按钮短暂不可点或中心在屏外时，驱动只重读一次，弹窗消失就继续，仍存在则核实原规则与新按钮后才点击。不得点背景同名控件或盲点坐标。业务失败又恢复失败时，先看 firstIncident 和 observations 里的 work，再单独查 identity、readback 和恢复证明。身份读取受阻不能推断为账号已切换。允许继续时先核实原运行的恢复状态，不重放新增。

### 可见与可操作

Android 的 `tapVerified` 在即将点击的画面上检查独立可点击控件是否同时占用目标中心。出现点击区域重叠且 `targetDispatch=not-started` 时，尚未派发，先把目标滚到无遮挡位置，重新识别原对象。切到其他应用或结果不明时先只读查证，不能当成未派发。不要按固定底部高度裁掉所有控件。

先明确验收目标。控件树能定位、画面能看见、可以交互、操作确实生效是四个独立问题。Android、iOS 都可能保留被裁剪的节点。不要用 ref、enabled、hittable、ready 或同名文字单独证明可见或可点击，也不要要求画面隐藏时节点必须消失。若明确验证辅助功能节点本身，则保留单独的结构断言。

- 视觉检查先核对同一步、同页、同一对象所在区域的截图和稳定页面状态。确认目标区域完整、没有加载或临时遮挡。画面隐藏但树里仍有节点时分别记录两项事实。没有可靠视觉证据就保留待核实，不能把 missing、covered、unknown 或 !isVisible 当作隐藏通过。
- 新 kit 会检查显式祖先裁剪。按钮复用整个容器的边界、同名小标题明显偏离中心时，即使驱动报告可点也可能无法确定真实点击区域。stateIn 的 status 为 unknown 且 observation.reason 为 uncertain-button-bounds 时，isVisible 抛出 LOCATOR_UNKNOWN，目标操作不发送。此时核对截图、父级布局和独立状态。没有暴露祖先的快照仍可能漏报。不要改点文字、父节点或坐标来绕过。
- 只在原测试目标需要且已授权时执行操作，核实对象与业务结果。没有实际操作就不能断言能点、不能点或可以突破业务上限。不要为了证明隐藏而试点可能产生写入的控件。

### 定位和超时查证

新版 Android 在一次等待中的读屏预算至少 12 秒时，为恢复预留时间。只有该次快照请求已经结束，且明确出现软取消、ADB 超时或辅助功能采集超时，在原期限仍有至少 2 秒时才补读。每次设备调用最多补读一次。驱动忽略取消时保留原请求直至截止，调用仍未结束则继续隔离设备。不并发补读、不重放点击、不延长验收时限。不要再按错误文字包一层同样的重试。

iOS 的限制与启动诊断见 [iOS 排障](ios.md)。两端超时先看最内层步骤的错误和 readTiming。耗时均为毫秒，只记录计数、耗时与固定分类。慢请求或成功补读时也会在设备操作记录中列出摘要。

- requests 和 frames 是 SDK 读屏请求数和回传帧数。requestMs 是累计时间，longestMs 为单次最长耗时，pendingRequestMs 仅表示截止时尚未结束的那次请求。它们不相加。driver 未返回时无从区分设备、链路和驱动内部耗时。failure 为 adb 时才有 ADB 明确超时证据，accessibility 表示驱动报告辅助功能采集超时。retry 只记录补读原因。
- Android 的 `networkReview.items[].attempts` 按尝试区分打开、检查和关闭时的网络状态。仅关闭时离线不能解释之前失败。同一步检查无默认网络时优先核实环境。公共方法可用 `await device.network()` 在得出登录或空态结论前自查，connected 只表示有默认网络，不证明后端可达。iOS 缺少这项探测，核对页面和同一步请求。
- READ_CANCELLED 或 failure 为 cancelled 表示读屏请求被取消，不能据此判断网络、ADB、页面加载或业务失败。SDK 也会把本地软截止报告为 request canceled。只有取消原因与本次软截止一致、SDK 调用已返回且原预算至少剩余 2 秒时，才允许补读一次。retry 为 cancelled 表示补读已经发生。仅凭报错文字不补读。
- 先区分发出动作前后的取消。targetDispatch 为 not-started 表示本次目标操作尚未发送。phase 为 gesture 时查看手势回执，不能归因于读屏。若 ACTION_UNCERTAIN 或动作后核验读屏被取消，先回读对象归属和实际效果，不重复操作。tapVerified 的 effect 为 observed 表示已观察到目标状态，仍保留原始回执异常。
- helperMs 来自 agent-device 0.22.4 返回的 androidSnapshot.elapsedMs。helperSamples 表示有计时的帧数，缺少字段时保留未知。手机辅助程序采集包含在 SDK 请求内，差值还包含调度和处理，不能归为 ADB。如果 presentationFailure 有值，查看控件树生成的截止、复杂度或结构异常。不要把不完整树当业务空态。
- treeMs 是本地定位和原生状态检查时间。conditionMs 包含用户等待条件回调及其内部检查，intervalMs 是轮询间隔。收到多帧仍未命中就核对场景分支和目标条件。条件本身超时时看回调，避免在其中再发设备请求。动作回执不明时，先核实原目标和实际效果，不能依据无帧或超时推断可以重放。

- 核对工程实际加载的 kit 是否支持下列能力。旧工程继续使用已验证的精确定位。区分图片资源名、可访问标识、标签和文本。先从当前应用和目标页取证。系统未提供的字段不能靠另一端猜测。
- 明确为标识符形式的词组，精确匹配缺失且角色已核实时才可尝试 `{strategy:'label',value:'edit_item',role:'Button',wordSeparators:true,sameRowAs:'row-anchor'}`。仅在同字段比较英文单词间的空格和下划线，保留大小写、数字和 id 命名空间。禁止用来放宽业务断言、账号、金额、用户输入或普通文案。新 kit 的 `stateIn(tree, locator).matchedBy` 标记 exact 或 word-separators。精确匹配被挡或禁用时先处理原问题。
- 变体只用于候选，不能直接 tap、fill 或 clear。先用 sameRowAs 或 within 指向唯一对象，再用 `await device.tapVerified(locator,{before:matchesOriginalObject,after:showsExpectedResult,timeoutMs:15000})`。before 同步核实账号、对象、页面和基线。after 在新帧确认动作后的目标状态，可异步读取截图，仍受本次操作的等待预算约束。写入操作仍需原有授权与数据保护。核验不明、操作结果不明或回执丢失先回读，不能重复点击。已观察到目标状态也要保留原回执异常。
- 区分 WAIT_TIMEOUT 的快照读取超时、页面加载、目标缺失、被挡和禁用。上次驱动调用未返回时，DEVICE_BUSY 期间不要并发操作。ensurePage 共享出发页和目标页等待预算，导航本身也消耗预算。核对业务时限，不能把延长观察当成业务达标。
- 先看同一等待已完成的观察数和命中数。旧工程可能在末次读屏时用完预算，首行写着「读取设备页面超时」，此前已有多帧返回。零观察才按首次读屏未完成排查。多次未命中先对照当前目标、可见区域和前一动作的回执，曾命中再查稳定条件。屏外标记不能证明目标在屏外。父步骤已包含子步骤耗时，同一错误只统计一次。卡片保留摘要，原始时序查完整报告。
- 每次 tap 都重新定位。前一个 waitPage 的超时配置不会传到这次定位。仅在工程 kit 支持时可传 tap(locator, {timeoutMs}) 约束点击前的读取。若明确返回 targetDispatch 为 not-started，目标手势还没发出，先重新核对当前页和对象。tapVerified 的核验失败仍为 ACTION_UNCERTAIN，优先回读，不能从观察次数或内部超时推断手势没有发出。
- 新 kit 中 waitProgress.pendingMs 是超时时未完成的那一次观察耗时。blocker 只描述上一次完整观察，区分键盘、弹窗、视口、祖先裁剪、驱动点击测试未命中等。不能把一帧推断为整个等待期。
- 超时先读已完成的观察次数、命中次数和最后一次观察状态。零次表示尚未完成一次观察。多次观察均未命中时，检查操作后的页面、业务条件和定位。命中过又消失时，查页面切换和稳定时长。末次读取超时只说明剩余预算耗尽，快照含 WebView 也不能据此推断白屏。可能已写入时先回读，不重放点击。
- tap 后紧接 waitPage 或 waitUntil 超时时，kit 会比较点击前和最后可比较的原生快照。画面相同只说明两帧一致，不证明中间没有切换。画面有变化但原位置仍可见同名同类控件时，可能只是其他区域变化，不能直接认定已经跳转或保存。先看截图里是历史、搜索结果还是目标详情，核对文字与实际可点击容器的关系，勿自动改点父节点。目标确实在网页内时，用同页证据和网页检查确认；原生树里存在网页容器不证明点击的目标在其中。
- 探索回执 observation、用例 stateIn 或 device.state 的可选 observation 提供脱敏的原生树状态及可见 WebView 数量。stable 仅表示当前快照未标记加载或截断。只有 WebView 容器时，原生树没有输入框不能证明网页内容缺失。核实目标页与画面持续时间，按授权使用已配置的 readFallback('webview') 或网络证据。缺少可绑定的上下文时标明未核实，不能据此推断网络、渲染根因或直接点击坐标。

### 手势回执丢失

iOS 快照同时标记列表上下均有隐藏内容时，核对表格自身的垂直滚动条、首行与表格上缘、全部可见行的范围。仅在唯一滚动条明确为一页且几何证据一致时，允许用下述接口核实后下拉。无卡片时由页面判断明确核对空状态文案。缺少滚动条、多页、行未读全或其他区域的标记均不能提供这项证据。允许手势不代表已证实数据完整。

优先用支持页面核对的 `await device.scroll('refresh',onPage)`。同步函数 `onPage(tree)` 须从新画面确认当前应用内的目标分类、列表处于顶部且允许刷新。iOS 原生短列表没有滚动范围时，驱动可能无法确认顶部。这个重载在唯一可用的原生 Table 内按当前可见区域计算一次下拉，避开工具栏、按钮、键盘和遮罩。Android 核验后使用驱动的刷新手势。页面不明、容器不唯一或回执不明，不自动改用另一种手势。实际工程需具备这个重载，旧版可能忽略第二个参数。

下拉刷新与向上滚动是两种手势。核对工程声明支持 `refresh` 后，仅当业务允许刷新、原生列表支持下拉且已在顶部时使用一次 `await device.scroll('refresh')`。普通 `scroll('up')` 不保证触发刷新。驱动提示 `scroll_refresh_not_at_top` 且 `targetDispatch` 为 `not-started` 时，先核实容器和顶部。出现 `scroll_no_progress` 只表示未观察到内容移动。手势完成也不能证明数据更新。只读核对同一分类、对象和实际增量，保留正常路径的失败。列表与详情不一致时核实双方，不能仅凭旧列表认定写入未发生或已恢复。勿重发收藏、删除等业务动作。

核实当前工程已支持相关选项。只在同一应用内的可逆原生导航用 `await device.tapVerified(locator,{navigation:true,before,after})`。两个回调都同步判断。发出前 before 核实来源和对象，after 必须为 false。提交、删除、切换开关、授权和网页操作均不能声明为导航。

新 kit 仅对上述可逆导航处理临时遮挡。驱动明确 `dispatched=no` 且原因为目标被遮挡或暂不可点击时，原期限内重新取帧，等待上限为 2 秒加稳定时间。仍是同一页面、同一对象且核验条件成立，至少两帧稳定可点并持续不短于 250 毫秒或原要求的较长时间，才可再试一次。看到首次拒绝记录不代表已经到达目标。普通点击、写入、目标变化、状态不明均不适用。不要再套一层点击重试。读屏失败查 `readTiming.failurePhase`，分别核对点击前、重新核对和点击后。不能从累计帧数推算点击后已经读到页面。

该导航或 `scrollTo` 丢失回执时，新 kit 在原期限内只读核对。须连续两帧确认同一应用内一致的新画面，并满足原目标。滚动还要精确匹配唯一目标，不能靠空格或下划线变体判定。找到后重新核对启用状态、固定栏、重叠按钮和当前可点击区域。裸 `scroll` 没有指定目标，不能自动核实。保留原回执异常，遇到 `ACTION_UNCERTAIN` 先查现场，不重发。

### 混合页排查

探测和取样均不改应用源码。未检测到端点时先核实目标，再复用可检查的同版本测试包。确实缺包且已有应用修改及部署授权时，检查实际构建变体、现有初始化逻辑和承载网页的进程，在对应测试构建中处理并复查目标页。不能默认每个项目都用同一段 `BuildConfig.DEBUG` 判断。保留正式构建策略。

**白屏、脚本或资源失败时**，先查同一尝试的网络证据。需要区分脚本、HTTP 和传输失败时，按[网页诊断](network.md#webview-请求和脚本异常)在授权范围内检查当前 Android 主页面。曾用抓包代理的设备按[网络采集](network.md)核实当前 Wi-Fi 代理、PAC 地址和服务状态。页面报告加载完成也可能缺少关键资源。优先排除环境阻塞，再考虑改定位或启用调试，不因白屏自动修改系统设置。

**需要网页目标时**，当前探索租约内用 `explore_act` 传 `action=inspectWebView`、`sessionId`、最新 `snapshotId` 和 `web`。例如 `{"origin":"https://fixture.test","path":"/checkout","locator":{"strategy":"id","value":"apply"}}`。仅传项目已核实的来源、路径和目标，省略查询、片段、凭据。定位用精确 id、label 或 text，可加 role。同源子页面另传 `frame:{id,path}`。读取 `webViewTarget` 和可选 `next`，下一次操作前重新 snapshot。缺目标信息时先查项目源码或公共方法。不要传调试地址、脚本或任意选择器。

**用例回放**，先复用公共方法。新版 kit 支持 `await device.hybrid({native,web,samePage,action:'tap',after,timeoutMs})`。同步页面检查绑定当前账号、对象和页面，同步结果检查从新原生树确认预期变化。纯网页操作可省略 native 并用 `after:{locator,text}` 或 `after:{locator,value}` 读回。输入用 `action:'fill'` 加 text。先按原授权和恢复规则核实写入条件，敏感步骤用 lab.sensitive。原生目标明确缺失才查网页。仅查看时省略动作与 after。只读 ready 不能证明动作成功，HYBRID_BLOCKED 表示未执行，ACTION_UNCERTAIN 时只回读和核对原始记录，不能自动重试。沿用业务断言，视觉证据按下段读取。

Android 复用 ADB 与应用已开放的调试端点。iOS 真机需受信任的 Mac、原生驱动和可检查页面。测试工程可通过独立的 USB 通信库 `appium-ios-remotexpc@6.2.13` 连接网页检查器，无需另启自动化服务。仅在需要该通道且缺少依赖时，在获准的工程副本安装此库并复核加载路径。检查器不可用不能单凭报错判断开关状态。两端均不依赖 PAC。

**需要画面证据时**，先检查这次尝试已有的观察和截图。设备已在探索中，用同一会话的 `explore_act` 传 `action=sampleWebView`、`sessionId`、最新 `snapshotId`，读取 `webViewSample`。采样后或收到 stale 时用 `snapshot` 刷新，重新核实对象，不重放上次点击。执行期间不要另开探索。新版工程可在已有公共方法中调用 `await device.sampleWebView({samePage,timeoutMs})`，用同步谓词核对当前页面的稳定锚点，传入剩余诊断预算。旧工程先核对实际加载的 kit。截图关闭、仅失败截图或 `lab.sensitive` 期间无额外取样。

`content-sample` 仅表明区域含非白像素，`changed` 表明白色后出现非白像素，`repeated-white` 表明两个时点均为白色。都不能确认 DOM 或业务结果。`loading` 来自驱动，`timeout` 表示诊断预算不足，`unbound` 先核对前台、页面和遮挡，`unavailable` 或 `unknown` 检查读取条件。保留原断言和时限。只有独立、持续的监测证据才能报告连续空白时长。

1. 先核对当前前台应用、目标页、遮挡和加载进展。原生控件与实际画面已足以完成验证就继续。否则先复用项目已有的网页观察公共方法、允许读取的画面和同一步骤的网络证据。不要仅因存在 WebView 就提示开启调试。
2. 查看 `explore_start` 或 `explore_act` 回执顶层的可选 `webView`，结合 `state`、`reason` 与 `next` 查证。Android 的 `detected` 表示发现目标应用调试端点，继续核对页面归属及项目读取器，无需再提示开启。`not-detected` 表示本次未发现，先核对应用版本、进程与当前页面。可用时参考系统 `webViewMajor` 和应用 `debuggable`。系统 WebView 早于 113 时不能依赖应用的可调试标志自动开启网页调试，113 需核实完整版本。`unknown`、缺字段、读取失败和多个候选都不能证明调试关闭。iOS 需另查真机和目标网页。不要在运行占用设备时另起探索。
3. 仅在缺少网页内部证据确实阻塞当前目标时，选下面一项。已获授权且有工具就直接代办。需要改应用、换包或调整设备设置时核对授权范围和测试数据保留条件。缺决定或无法代办时，说明受阻的步骤、已查到的事实、谁能做什么、怎样核实。不要把候选方案全部转给用户。同一阻塞不重复问，用户拒绝或撤回后停止相关动作，保留未核实项，继续独立检查。
4. 环境变化后重新核对设备、应用构建与同一目标页。在有效探索会话中用 `explore_act` 传 `action=snapshot`、`sessionId` 和最新 `snapshotId` 复查。确认读取器能绑定当前页面再复测原断言，更新公共方法后复验受影响的调用者。测试结束按约恢复临时设置并回读，保留原有设置。网页调试、网络代理和证书信任分别处理。

| 当前缺口 | 优先处理 |
|---|---|
| Android 设备未连通或未信任 | macOS、Windows、Linux 均先按 [Android 排障](android.md)恢复 ADB，只有设备端需要确认时才请持机人处理 |
| Android 已连接，目标网页未显示 | 用 Chrome 的 `chrome://inspect/#devices` 核对。先找同版本可检查的测试包。确认应用未开放且没有合适构建时，建议开发者仅在测试构建启用 `WebView.setWebContentsDebuggingEnabled(true)`，该开关会影响所在进程内的 WebView |
| iOS 真机无法检查 | 按[真机网页检查器](ios.md#真机网页检查器)核实原值、配对、前台目标与恢复。确认手机开关关闭才提示「设置 → App → Safari → 高级 → 网页检查器」，较早系统从「设置 → Safari」进入。Windows 和 Linux 可借助受信任的 Mac |
| iOS 设备可见、唯独目标网页不可检查 | 核对对应测试构建。iOS 16.4 及以上可由开发者为目标 `WKWebView` 设置 `isInspectable = true` |
| 已看到目标网页，工程缺少读取器 | 先核实内置通道的依赖和目标，再按下节接入或复用只读观察公共方法。若只能手工检查，保留已验证范围，不宣称已自动读取 DOM |

### 混合页证据

- 先读原生语义。项目只需核对计数或布尔值时仍用 `readFallback('webview')`。需要区分 DOM、画面和网络时，在新版 kit 的 `openDevice` 中配置项目公共方法 `fallback.observeWebView`。仅连接该设备上已有授权的只读通道，Android 核实可检查的 WebView，iOS 核实真机及网页检查能力。浏览器优先使用现有 Playwright 页面与 frame。
- 步骤开始时保存 Node 的 `const startedAt = performance.now()`，以当前步骤实例为 `step`。例如 `const evidence = await device.observeWebView({page,context,frame,step,startedAt,samePage,timeoutMs:5000})`。`samePage(tree)` 同步核实原生目标页、账号、对象和必要前提。观察前后必须是同一稳定页面且只有一个可见未被挡住的 WebView。`unbound` 表示归属不足，`changed` 表示页面已变化，`unavailable` 表示通道不可用，`timeout` 表示诊断超时。重新导航后废弃旧句柄与旧证据。观察不点击或代关弹窗，超时后等通道释放。
- 读取器在采样前后分别核实并返回 `before`、`after`。每份都包含独立确认的 `app,page,context,frame,generation,step,at` 和 `unique,foreground,unobscured`。使用非敏感短标识，`generation` 随文档重新导航变化。`at` 用同一 Node 单调时钟。不要照抄预期来证明归属。服从传入的 `signal`，无法核实时返回 `undefined`。可选 `dom` 返回 `readyState` 和目标 `target`，区分 visible、covered、hidden、missing、ambiguous。无 DOM 可保留独立的画面或网络证据。
- 仅在已有网络授权且需要排查时传 `includeNetwork:true`。读取器只在该开关开启时查现有证据。`networkFailure` 带同一组七个归属及时刻字段，`kind` 限 transport、http、timeout。仅接收本步开始后至采样结束的同页事件。命中只是线索，不能推断具体服务导致白屏。
- 实际画面检查传 `region` 标识目标区域。只有读取器收到 `allowRender:true` 才能读取画面，遵守截图开关与敏感片段限制。`render` 返回同一组七个字段、`region`、`state`（content 或 blank）。仅在同一前台页面、同一区域连续观测到未遮挡的空白时提供 `blankSince`，不能用 DOM 状态或两次孤立画面推算。仅当用例已明确连续空白时限时才传 `blankLimitMs`。达到时 `display` 为 `blank-limit-exceeded`，保留该展示失败，即使之后恢复也不能冲销。诊断超时不生成业务断言。
- `status` 为 `observed` 仅表示归属核实，缺失的通道保留 unknown。用 `await lab.observe('混合页检查',evidence,'ui')` 记录脱敏结果，按原用例单独断言。不要输出原始 DOM、URL、请求内容、身份标识和画面文本。

`waitPage` 多次收到稳定页面却未命中时，查看超时的 `waitProgress.completed`、`matched` 和 `scrollOnly`。最后一项仅统计检查未命中且可见性标记只涉及屏外内容的帧，不能证明过滤失败的具体原因。按[编写指引](authoring.md)复查 viewport-filter，滚动与局部命中不构成完整列表的证据。

### 上游方法与 Test Lab 的对应关系

本地已带 [agent-device 官方 Skill](agent-device/SKILL.md) 和 [MIT 许可证](agent-device/LICENSE)，对应锁定的 0.22.4 版。日常运行无需联网下载其他 Skill。下面的资料用于查证驱动行为和开发新能力。上游工具的命令、临时引用和会话各自独立，不能直接替代 Test Lab 当前的设备租约。

- 探索用当前租约下返回的引用，按原样传回。目标有变化时再读快照。检查是否存在使用只读状态查询，注意独立 CLI 的裸 `find` 可能点击目标。
- 回放用 `waitFor`、`waitPage` 等状态等待，屏外查找用有上限的 `scrollTo`。页面没有前进或出现重名就停止，保留错误。只在确认操作未发出且现场仍有效时重新决策。
- 设备忙时先核对持有者、正在进行的操作和上次回执。等待原任务结束或按现有恢复机制回收已确认的孤立会话，不能批量杀进程。需要恢复原前台应用时，在关闭 SDK 会话后再核对一次。旧版 kit 或驱动启动的会话，关闭时会一并结束应用。

| 现成资料 | 可复用的方法 | 在 Test Lab 里的做法 |
|---|---|---|
| [Callstack agent-device 0.22.4 Skill](https://github.com/callstack/agent-device/blob/v0.22.4/skills/agent-device/SKILL.md) | 用当前画面定位，动作后检查返回状态，页面变化就更新引用 | `explore_start` 已返回首帧。目标已知时直接使用当前快照的 ref 和 snapshotId。内容稀疏先核对画面；只见网页容器时查网页能力。脚本保存稳定定位，不能把一次探索的编号、屏幕坐标写成固定操作 |
| [Microsoft Playwright CLI Skill](https://github.com/microsoft/playwright-cli/blob/main/skills/playwright-cli/SKILL.md) | 结合页面结构、请求和执行轨迹区分交互失败与加载故障 | 浏览器测试沿用当前 Playwright 页面和 frame。移动网页按[页面诊断](network.md#webview-请求和脚本异常)查看同一步的证据，不能从时间相近直接认定故障来源 |
| [Maestro MCP](https://github.com/mobile-dev-inc/Maestro#maestro-mcp--agentic-ui-testing) | 把探索确认过的路径变成可重复运行的流程 | 先查公共方法，补充项目用例并用 Playwright 验证，保留断言和恢复逻辑。无需在同一设备另开一套自动化会话 |

### 连续未命中时改查什么

查同一步 `readTiming` 和 `waitPage` 的 `diagnose` 结果。首帧未返回时查读屏链路。已有多帧时分清错页、遮挡、目标在屏外和数据停滞。仍有加载进展就沿用原期限，重复相同画面不能证明网络异常、加载完成或允许点击。

确认是同一对象的只读前提停滞，已有安全可逆的入口，且没有未决写入或丢失输入风险时，优先用项目已有的 [lab.ensure 重进一次](authoring.md#只读前提停滞时重进一次)。动作前重新读页，回执未知只回读。重新核实账号、对象和完整前提，保留首次异常。首次加载、刷新时限、写入结果等被测目标不能靠重进补算通过。

原会话开启协助后，`waitReview` 可提前提示仍在等待的页面状态或可见范围问题。每次运行每端每类最多一次。`reason=page-state` 来自项目 [diagnose](authoring.md#入口导航和业务等待)，属于临时线索。剩余至少五秒且步骤仍活动时可收到。按[网络指引](network.md#只读健康检查)核实已有证据，不延长等待。若可见范围提醒附有 `artifactId`，用 `artifact_get` 传本次 `runId`、`id=artifactId` 和 `asImage:true` 取现场图，核对目标、滚动区域和遮挡情况。没有这张图时，不能拿相邻步骤截图当作当前帧。原运行继续计时，沿 `nextForResult` 的游标接收结果。这条提醒不允许接管、点击、重发动作或判定业务失败。

核对实际工程是否接入新版公共方法。未声明滚动条件时，只有非私密、允许完整截图且取图前后页面一致的等待步骤可能提供现场图。声明滚动条件的等待可在完整报告中查 `pageScroll`。`receipt=received` 表示收到驱动回执，`outcome=reached` 表示后续观察已满足原条件。两者都要核对，再用实际可见目标与原断言验证滚动效果。`pageDecision` 只能说明选择了哪种处理方式，不能证明发生了滚动。回执未知或未确认目标时，先核实页面，不重复操作。

驱动未能确认滚动时，新版会在原期限内只读核对。`receipt=unknown` 且 `outcome=reached` 表示两次新观察确认页面已变化、原条件已满足，驱动回执仍未知。分别报告结果，不能把它当作收到正常回执。若驱动明确报告 `scroll_no_progress`，原生页面仍空闲且多次回读与操作前一致，可提前结束回读并保留结果未确认。此时核查可见目标和其他入口，不原样重滚或续满同一等待。

大图只在原等待预算内转码，不重新抓图。`pageDecision.frameStatus` 为 `attached` 表示已附图，`budget` 表示时间不足，`conversion` 表示无法转换到附件限额内，`unavailable` 表示未取到可附加的同页画面。字段缺失不能推断原因。原会话实际收到图片仍以取图回执为准。

先核对项目实际加载的 `kit/device.d.mts` 是否提供 `ViewportWait`。当业务目标明确在同一原生滚动区域之外，且方向已知，可用以下方式。两个判断都需同步、无副作用。`targetOutsideBelow` 需独立确认当前对象、页面空闲、可滚动区域及目标在下方的证据，不能只写成未找到目标。

```ts
const frame = await device.waitPage(ui.targetVisible, {
  viewport: {direction: 'down', when: ui.targetOutsideBelow},
  stopWhen: ui.wrongPage,
  timeoutMs: remainingMs
})
```

Android 纵向页面有轮播图、横向列表或嵌套滚动区时，在 `viewport` 中加入 `region: ui.visibleBodyRect`，或向 `scrollTo` 传同一个 `region`。同步函数只从手势发出前的最新快照返回可见正文的 `{x,y,width,height}`，排除遮挡和嵌套区域，宽至少 96、高至少 180，全部位于视口内。无法确认时返回 `undefined`，本次不发送手势。iOS 和横向滚动不支持显式区域。省略区域时沿用原驱动。对照前后可见内容核实位移与原目标。

连续四次同一原生可见区满足条件后再用新帧核实，最多向上或向下滚动一次。滚动后继续核验原目标，沿用原截止时间。目标仍在屏外且连续确认时报告 `SCROLL_STOPPED`，回执不明不自动重发。只读观察、动作后的直接回读、等待后台同步、网页或弹窗不要用这种写法。可见候选需跨多屏定位时用 `scrollTo` 或有边界的逐屏采集。旧工程先核对已有公共方法，按需增量合并，保留定制。

`waitPage` 在原生可见内容连续 4 帧相同且条件未满足时记录一次 `pageWait` 提示。默认长等待会降低重复采样频率，变化或命中后恢复正常，显式 `intervalMs` 和总截止时间不变。明确加载失败、走错页面或可见候选批次已经稳定时，优先由用例按已核实的终止条件提前分流，使用 `stopWhen` 或返回稳定批次再判断。同步中的业务断言要保留正常观察窗口。原生树相同不能推出像素、网页或后台数据不变。

失败复核的 `pages` 只汇总最后一次尝试中超时前持续相同的原生帧。`sampling` 只是过程，`timeout` 也可能是已处理的局部等待。先对照原步骤和数据归属，再用 `route` 决定下一次独立观察。`viewport` 查可见卡片过滤，`partial` 查快照缺口，`dialog` 检查弹窗处理，`webview` 先确认目标归属再查同页网页通道，`native` 对照同一步截图和定位条件。检查结果不代表允许手势、重复写入或重跑。

## 设备排查

- 同名控件先限定当前窗口、列表行和业务对象，再从新快照确认唯一可操作目标。iOS 工具栏被 XCTest 标成整屏时，核对实际命中与几何范围。真实固定栏、弹窗、键盘和离屏目标仍要拦截。
- 切换底栏后用目标页的内容和当前分类核实结果。自定义栏可能只暴露文字和容器或工具栏按钮，不能仅凭原生标签数量推断入口缺失。返回后重新核实原页状态。动作结果不明先查现场，不重复点击。
- iPhone 只出现 WebView 容器时，按 [iPhone 排查步骤](ios.md#真机网页检查器)核对检查器、应用、页面和 frame 的归属。Safari 能看到网页而工具无法绑定时，优先查读取通道。换页或网页重绘后重新定位。
- 多层报错先查最早异常步骤的动作和回执，分开记录后续失败及清理异常。复验时比较起点、实际命中的公共方法和受影响的调用方。重跑通过仍保留原始失败。
