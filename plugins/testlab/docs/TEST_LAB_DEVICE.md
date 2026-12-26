# Test Lab 移动测试

Test Lab 用 [agent-device](https://github.com/callstack/agent-device) 的 Node SDK 操作设备。探索与回归共用[设备封装](../packages/plugin/templates/project/kit/device.mjs)。Playwright 负责编排、断言和报告。接口测试不需要启动设备服务。

## 驱动与网页检查的边界

日常真机操作使用 agent-device。Test Lab 不启动 Appium Server，也不需要用 Appium 创建整机自动化会话。随包的 [agent-device 官方 Skill](../packages/plugin/skills/testlab/references/agent-device/SKILL.md) 与当前锁定版本一致，通过 Test Lab 的设备任务按需读取。

| 目标 | 当前实现 |
|---|---|
| 打开应用、查看原生树、操作可访问按钮与输入框 | agent-device 的 Node SDK。网页内容如果已暴露为唯一可用的原生节点，直接走这条路径 |
| 检查 Android 应用内网页的 DOM | 在已开放调试的构建上使用 ADB 和 Chromium 调试协议 |
| 检查 iPhone 应用内 WKWebView 的 DOM | 单独使用 Web Inspector。可选的 `appium-ios-remotexpc` 库提供配对设备的 USB 通信，Test Lab 负责核对应用、页面和结果。这是 Appium 项目维护的库，不启动 Appium 服务 |
| 普通浏览器页面 | 使用已有浏览器上下文。agent-device 0.22.4 的 web 平台面向浏览器，不能由此推断已连接手机应用内的网页 |

工程模板和设备安装锁均未默认添加 Appium 依赖。iPhone 工程未安装可选库时，原生操作可继续，依赖网页内部信息的检查需另行核实。具体条件见[混合页接入](TEST_LAB_WEBVIEW.md#统一定位与操作)。

## 首次使用

1. 用 doctor 查看 device.state。未准备时调用空参数工具 agent_device_prepare，经宿主审批安装。返回 running 时等待 doctor 返回 ready。环境检查中的安装按钮也调用同一个安装器。
2. 在本机准备好 Xcode 或 Android SDK。在当前项目登记设备，启动模拟器并安装被测 App。手动运行未指定目标时，可按平台使用唯一在线的已登记模拟器。多台在线时请只保留一台，或用 `TESTLAB_IOS_UDID` 和 `TESTLAB_ANDROID_SERIAL` 显式指定，显式设置优先。Android 虚拟设备按 AVD 名称登记，执行和加锁使用本次启动的 adb 序列号。真机和计划任务仍需显式指定目标。

   在「测试 → 设备」右键真机卡片或点「⋯ → 移除真机」并确认，可取消当前项目的登记。离线也能移除，手机数据、历史报告和其他项目的登记会保留。要重新登记，请连接手机后在设备页添加。
3. 在空工程用 project_init 建立模板，按需运行 api、ios 和 android 项目。单独运行 Playwright 时在测试工程安装依赖。模板系统设置用例支持 iOS 的系统标识和英文 Android 的设置行。

安装器使用宿主自带的 npm，在插件数据目录执行带完整性锁的 npm ci，禁用安装脚本。按锁文件摘要原子切换已校验的安装目录，同一配置档的项目复用。失败和取消都会删除本次未激活目录。工作区刷新只检查本机版本。

## 查看真机接口

在「测试 → 设备 → ⋯ → 网络采集」启用代理并完成连接检查，用这台手机运行用例，再到「运行记录 → 用例步骤 → 接口」查看。详见[配置步骤](../README.md#设备网络采集)和 [Android 真机排查](../README.md#android-真机连不上或看不到接口)。

## 运行记录和重跑

- 自动选择模拟器后，运行器在取得设备使用权时再次核对设备标识。用 `run_report.run.targets` 核对各平台实际选择的设备。`ready` 表示设备可用。只有已核实的应用才记录安装状态、版本等信息。尚未验证源码版本时保留 `revisionVerified: false`。
- 重跑失败项保留原用例标题，按失败用例和平台准备设备、构建和验收。之前已有目标的重跑会保留目标，目标离线时先恢复设备。若中途取消，再次重跑仍沿用原失败项范围。部分重跑通过不代表已重新验证所有平台。
- 目标明确且已授权时，预检后直接编写。用户要求先审或仍有范围、验收、数据影响需要决定时，将步骤和预期集中在一次提问里。同意后执行待审部分，后续只问新增决定。编写期间的调试不进入正式运行记录。

## 编写移动用例

用 `device.state` 区分禁用与遮挡。禁用控件通常也不可点击，系统弹窗、键盘和明确的遮挡信息仍然优先。iOS 按钮若只有一个同名、无独立动作的可点击文字节点，直接用按钮定位即可。驱动派发前会在同一份快照中核对目标。遇到 `ACTION_BLOCKED` 先处理原因，遇到 `ACTION_UNCERTAIN` 先核实操作是否生效，不要直接再次点击。

已有测试工程包含自己的 `kit`。升级插件后，核对工程与新模板的差异，保留项目定制。

~~~ts
import { test, openDevice } from '@dolina/testlab';

test('打开登录页', async ({}, info) => {
  const ios = info.project.name === 'ios';
  const device = await openDevice(ios
    ? {platform:'ios',app:'org.example.ios'}
    : {platform:'android',app:'org.example.android',activity:'.MainActivity'});
  try {
    await device.waitFor('login.phone');
    await info.attach('登录页', {body:await device.screenshot(),contentType:'image/png'});
  } finally {
    await device.close();
  }
});
~~~

字符串按完整的 identifier 匹配，包括 Compose 的 testTag。也可以显式传入 {strategy:'label',value:'确定'}。只对唯一、可用的元素执行写操作。fill 替换输入内容，clear 清空输入，tap 点按。terminate 与 launch 可用于验证异常退出后的恢复。敏感测试数据应来自合成账号，截图可能包含可见输入。

## 探索和回放

当前对话用 `explore_start` 占用设备并取得快照。用 `explore_act` 的 `snapshot` 读取现场时只需提供会话标识和动作。每次点击、输入、清空、滚动或返回都要传最新的 `snapshotId`。前三种还要传同一次快照的 `ref`。服务在操作前重新读页面，比较可见内容、控件状态和布局，元素按稳定定位器重新解析。页面变化、缺失或过期的快照会返回 `stale` 和当前画面。动态加载时等待稳定后重读。页面一致不能证明业务身份或数据归属，仍须分别核对。

发出动作前先记为 `unknown`，收到回执才更新。遇到断线先用 `explore_status` 查原记录，结合当前页面或业务接口确认结果，避免重复提交。记录不保存输入参数和用于比对的页面摘要。截图仍可能包含可见输入。用 `explore_control` 的 `end` 结束探索。`explore_export` 生成接收 Device 和 inputs 的 TypeScript 函数，在第一个不确定动作前停下。调用者补上数据和业务断言后再作为用例运行。

运行服务按平台和设备序列号持锁。同一台设备串行执行，不同设备可以独立占用。移动回归由调度器持有独立的 SDK 后台进程，工作进程退出后再清理和释放租约。独立运行和探索则由 openDevice 创建独立会话并在 close 时回收。驱动包版本与校验值见[锁文件](../packages/plugin/dist/agent-device-lock.json)。

### 交接中断

- `DEVICE_BUSY` 表示本机已有持有者。继续不冲突的诊断和其他端的检查。用例已结束时仍可能有截图、清理或驱动操作在途。
- `DEVICE_RELEASE_UNVERIFIED` 表示上次释放缺少证据。服务在设备锁的 SQLite 文件里保留驱动进程号、独立临时目录及是否已排空。核对原运行报告或探索记录、在途操作和对应驱动的退出记录。已排空、原进程消失、原目录无新驱动且 SDK 迟到的关闭报告证实资源已清理时，下次独占申请可恢复。此后仍须回读身份、对象与写入结果。
- 排空前崩溃、驱动被强制停止且没有可信回执、残留资源未解决时，继续隔离，不能靠超时、重启或删除锁文件恢复。目前没有自动修复这些记录的入口。切回不识别交接记录的旧服务前，须先停接新操作并完成资源核验。不要并行使用旧服务或从外部直接连接受保护的驱动。

## 开发验收

准备已启动的专用 iOS 模拟器或英文 Android 模拟器，通过上面的设备环境变量指定目标。在 `plugins/testlab` 目录运行 `node script/check-agent-device.mjs`。脚本会在临时目录联网准备测试工程和 SDK，验证缓存复用，运行系统设置导航和截图，最后删除临时工程。不会自动挑选手机或改动已有 Test Lab 配置。
