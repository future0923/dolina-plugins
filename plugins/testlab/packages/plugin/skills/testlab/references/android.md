# Android 排障

- 输入中文等非 ASCII 内容时，区分应用输入能力和驱动当前通道。agent-device 的 adb shell 文本回退有字符限制，原生输入和测试输入法能力另查。仅有 `ACTION_UNCERTAIN` 不能确定原因，先回读输入框和结果，不重复输入。仅为检索对象且应用支持时，可另验可输入的关键词，仍按原目标的完整身份和唯一性核实，排除历史记录。测试目的就是输入原文时，保留原文要求，报告缺少的输入能力。不要把驱动错误中的输入预览存入日志或经验。

- 手势报 `ACTION_UNCERTAIN` 且 evidence.reason 为 `helper-parse` 时，驱动未能解析辅助程序的回执。滚动等待的 `pageScroll.helper.dispatch` 中，`no` 表示明确未发送，`unknown` 表示是否发送未知，`unspecified` 表示驱动未提供派发证据。缺失字段不能判断手势是否发送。辅助程序的 `reply` 只描述捕获到的输出特征，崩溃、截断或空输出均不能证明手势成功或失败。先比对 `receipt` 与 `outcome`，保留异常。按[手势回执丢失](devices.md#手势回执丢失)查证。另查读屏超时的 readTiming，区分手势回执、ADB 和辅助功能读屏。不要直接重启应用或重复点击。

- Android 同样检查 Gradle 工程、变体、SDK、JDK、ABI、包名和 adb 连接。其他平台按项目实际工具链诊断。根据输出寻找已装应用、已缓存依赖和可用设备。确实需要用户补充时，只问具体缺口，说明试过什么及验证结果。不要把整套排障交给用户。

- Android 模拟器使用 device_list 返回的 id（AVD 名称）登记、检查、探索和运行。serial 只标识当次连接，重启后可能变化。

- Android 探索或运行前，Test Lab 会检查屏幕，确认无密码滑动锁后才尝试解除一次。收到 DEVICE_LOCKED 或 DEVICE_SCREEN_UNKNOWN 时，先核对实际设备和锁屏状态。已授权且工具能代办时直接解锁，确需本人操作才请用户解锁。复查通过后继续原任务。不要反复重试或把锁屏当成控件缺失。

Android 模拟器访问本机后端时，先确认应用实际连接的是设备回环地址，核实设备端口和本机端口。kit 0.1.2 起可用 `withAndroidBackend(devicePort, hostPort, async () => { /* 连接设备并执行测试 */ })` 包住 Android 用例。每次重跑都检查映射，冷启动后按需恢复，结束时只清理本次建立的映射。不要对真机、远程服务或未指定序列号的设备调用。不要覆盖已有的不同映射。

### 长流程读屏开销

默认挂接保留应用现场。只有本轮允许结束应用、无需跨轮保活时，才考虑在受管 Android 会话使用 `await device.bindAndroidForeground()`。agent-device 0.22.4 绑定后可能在 close 时强制停止应用，不能用于起点准备、探索、严格进程审计或需保留现场的任务。先核实并记录真实起点，在稳定页面、写入许可前显式绑定一次，再用新帧独立核实原页面和对象。绑定失败不重发，始终在 finally 关闭。禁止用重新启动代替现场核实。

关闭前用 `await device.androidCaptureCounts()` 取得绑定后有通道证据的快照计数。reusedFrames 属于 sessionFrames，instrumentFrames 单列。缺少证据不推断复用，不缓存身份、页面和引用，另查首次结果、恢复与总耗时。进程一致仅核到关闭前。
