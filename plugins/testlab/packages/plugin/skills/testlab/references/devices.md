# 设备选择与探索

- 用 device_list 和 preflight.simulators 核对真实设备和登记状态。doctor.device 表示工具安装情况。需要启动已有模拟器用 device_manage 的 start。模拟器缺 App 或需要指定版本时，调用 app_prepare，device 用登记的模拟器 ID，app 用 sourceApps 中的项目名，省略 revision 时按平台的测试分支构建，未指定才跟随本地 HEAD，不含未提交改动。按 next 等待 app_prepare_status。ready 后用回执的 appId 探索，blocked 时先查历史冲突，确有理由复验再传 retry=true。

- 移除真机时，在「测试 → 设备」右键真机卡片或点「⋯ → 移除真机」并确认。device_unregister 只接受界面确认。先结束占用该设备的任务、探索或网络采集。离线可移除，只取消当前项目登记，保留手机数据、历史报告和其他项目登记。

本机探索或移动回归前，检查 doctor 的 device.state。缺失时说明首次需要下载并校验 agent-device 0.22.4，调用 agent_device_prepare，参数为空，按宿主 execute 审批结果继续。返回 running 时稍后用 doctor 确认，避免重复安装。取消用 environment_repair，传 id 为 agent-device、action 为 cancel。纯接口测试不需要设备。

移动用例从 @dolina/testlab 导入 openDevice，传入 platform 和 app，Android 可指定 activity。由运行环境提供 TESTLAB_IOS_UDID 或 TESTLAB_ANDROID_SERIAL。用 device.tap、fill、clear、waitFor、screenshot，最后在 finally 内 await device.close()。同一台设备串行运行。

- 回归前结束探索释放设备。run_start 用 iosDevice 或 androidDevice 指定对应设备，已准备好的应用无需重复传 source。纯移动端无接口依赖时可用 environment 为 device，接口测试必须使用已配置环境。每次用 run_report 核实实际执行的测试与断言。

**探索。** 需要探索时观察实际页面和弹窗，确认导航、唯一稳定定位及返回路径。探索用 explore_start 和 explore_act，结果同时带元素和当前画面。每步都看画面判断页面、弹窗、锁屏和加载状态，元素列表看不懂时以画面为准。运行报告里的截图文件用看图工具直接查看。翻页用 explore_act 的 scroll 加 direction，返回用 back。不要另用 adb、simctl 或 agent-device 命令截图、滚动或点击，它们会和探索会话抢设备。设备被占用、读页超时等错误先看报错提示，结束时用 explore_control 释放设备。无需先生成大量脚本。只写草稿或设备不可用时标明未验证处，不虚构元素或测试结果。

设备探索时按 explore_start 返回的元素引用操作，每次使用最新快照。结束时用 explore_control 的 end 操作释放租约。若页面实际显示与需求或接口值有差异，可在 findings 中分别写明观察值和比较依据，供结束卡显示。用 explore_export 导出基于稳定定位的回放草稿，单独传入合成测试数据。遇到 unknown 结果先核实现场，不能重试可能已生效的动作。

- 用 `const tree = await device.waitPage(ready,{stopWhen:failed,timeoutMs:15000})` 取得满足条件的同一帧。ready、failed 根据实际页面编写，明确错误态可提前结束。用 stateIn(tree,locator) 一次核对多个控件。同行重复按钮可用 sameRowAs 指定行内唯一锚点，配合 within 缩小范围。tap 已等待可操作状态，不重复 waitFor 同一个按钮。
- 复用路径用 `await device.ensurePage(ready,{from:canNavigate,navigate:openPage,stopWhen:failed})`。条件同步返回布尔值，核实当前页面和目标数据。目标已满足不跳转，已识别出发页才调用一次 openPage，再等待目标。弹窗、加载中和身份不明时不要猜测。需要稳定期时指定 stableMs。操作仍使用最新帧重定位，不跨帧保存 ref。
- 使用 device.waitFor、waitUntil、scrollTo 和 lab.state 做有界等待、滚动和状态核对。候选定位必须唯一，WebView/OCR 仅用已配置的 readFallback 核对状态，不据此盲点。

- 一个流程只打开一次设备会话，在 finally 关闭。openDevice 默认复用应用状态。先用 device.returnTo(目标定位器, {back:1, navigate:返回函数}) 检查当前页、正常返回、走项目导航。仅确认状态异常且重启安全时才传 restart:true。明确测试冷启动才使用 relaunch:true。禁止自动重放结果未知的写入。

- 探索快照的 permission、用例的 `await device.permissionPrompt()` 只做识别，不会点击，涵盖粘贴、本地网络、联网、通知、定位、相机、麦克风、照片、通讯录、蓝牙和跟踪。未识别不代表已授权。先核对申请方、用途和本次范围，权限就是测试目标时单独断言。不要把项目经验或上次点过的按钮当作本次同意。

- 需要本人决定的授权，探索时主动提问，用例中用 `lab.waitForUser` 说明设备、应用和权限，使用快照检查弹窗是否消失及预期页面是否可用。拒绝时按实际状态走拒绝分支或报告阻塞，禁止重复索取。草稿在识别到授权操作时停止生成自动回放。证书、系统设置和设备调试已获授权且工具能完成时直接做。

- 首先用 device.snapshot() 查看并识别遮挡。未授权自动处理时使用 dialogs:[] 让受阻步骤停止。只有明确获准且与测试目的无关的弹窗，才配置精确规则，如 `dialogs:[{app, title:实测完整标题, kind:'paste', button:'不允许粘贴'}]`。用 device.page() 重读页面。更新提醒和公告同样仅允许明确的延后或关闭操作。测试弹窗本身时省略 dialogs，单独验证弹窗。未知弹窗、歧义、反复出现时停止，保留脱敏证据并诊断。定位、相机、支付、删除等弹窗不走通用自动关闭规则。属于已授权测试步骤时，核对目标后明确操作并断言结果。

- 已知包名先用 app_check。没有指定版本时可优先使用已安装的匹配应用，说明版本验证范围。准备失败、未安装、启动或登录受阻时先诊断，禁止在同一条件下盲跑。复用可靠路径，必要时探索后补齐导航、断言及清理，禁止要求手动停在目标页。检查测试可单独冷启动并重复执行。未执行或缺少断言的内容只算草稿。回归传 appId 和同一台设备，检查 run_report.run.outcome、verification、实际步骤与断言。verification 为 unverified 时未采集到断言，补齐可核验的证据再交付。blocked 是环境阻塞，case_error 是用例异常，assertion_failed 须复核预期与实际，not_run 表示未执行。仅初始化、跳过或未执行不算通过。
