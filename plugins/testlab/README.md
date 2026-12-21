# Test Lab

在 Dolina 的「设置 → 插件」中选择「安装插件」，通过「选择插件包或文件夹」打开发行方提供的 `TestLab.dolina`，审核权限并启用。**一个包包含原生 GPUI 界面、运行服务和本机写入程序。** 用户无需下载源码、编译、打包或另装 Node。移动端的设备、平台工具和业务账号按项目准备。

本地文件安装会记住安装来源。升级时把新版文件放回原路径，在「我安装的 → Test Lab → ··· → 检查更新」核对变更。只要桌面 SDK 兼容，就可以单独更新插件界面和服务。如果提示版本不兼容，请使用与当前客户端匹配的插件包。

从 0.2.3 起使用 Dolina 统一管理的 Node。移动探索和回归共用 agent-device。首次使用经授权安装并复用，详见[移动测试](docs/TEST_LAB_DEVICE.md)。纯接口测试无需安装手机驱动。见[运行环境](docs/TEST_LAB_DESIGN.md#6-平台与驱动)。

本目录维护 Test Lab 的原生 GPUI 页面、运行服务和团队共享。项目默认只在本机，需要共用时在「测试」页的团队标签里连接一个专用 MySQL，管理员在同一处给成员开账号。成员在测试页更新、运行和发布用例，详见[团队说明](docs/TEST_LAB_MYSQL.md)。见[总体设计](docs/TEST_LAB_DESIGN.md)、[实施和验收](docs/TEST_LAB_IMPLEMENTATION.md)。

## 编写和验收用例

新建或修改自动化用例时，Agent 先按目标调研现有工程和可用页面，再说明覆盖平台、总步数、每一步的操作和预期。确认方案后才初始化、写文件和调试。提出修改、跳过或超时都会保留在设计阶段。直接运行已有用例和咨询无需确认设计。目标不清时，Agent 会先问缺少的信息。只检查能否开写或只要草稿时，使用 `project_inspect({draft:true})` 查看测试目录、现有用例和公共方法。此时不扫描设备、不检查运行工具、不安装依赖，草稿注明尚未实测。

`preflight.gettingStarted` 给出当前工程阶段和下一步。需要写入新工程时，先说明测试目录和依赖，获准后初始化，复查并写第一条用例。已有用例直接复用，遇到非空目录或团队副本冲突先核实。准备实际执行时再按平台检查必要环境，用户完成授权后复查并接着做。

[编写指引](packages/plugin/skills/testlab/SKILL.md)适用于五种 Agent。先用 `project_inspect` 确认当前工作副本及 `preflight.authoring`。文件清单仅用于找已有用例，预检不会执行项目代码。比对模板标出的 `review` 文件可能含自定义操作，应逐个核对后合并所需能力。不会自动覆盖已有项目。

将连续的一个业务目标写为一条用例，多个动作组织为步骤。独立的业务目标或相互冲突的前提可以拆开。用例数量按本次选择后的报告核对，运行历史包含多次执行。

| 阶段 | 操作 | 留下的证据 |
| --- | --- | --- |
| 探索 | 使用 `explore_start`，完成后释放设备 | 用 `explore_status` 查看会话，轨迹只作草稿 |
| 调试 | `run_start` 传 `purpose: "debug"` | 可从原对话或 run_list 查询，不进入正式列表、趋势、规则统计或团队报告 |
| 正式回归 | `purpose: "regression"`，传入设计阶段确定的 `requiredChecks` | 用 `run_report` 核对最终尝试、断言、重试和数据恢复 |

例如 `{"requestId":"checkout-accept-1","projects":["api"],"environment":"local","purpose":"regression","requiredChecks":["试算优惠","订单实付"]}`。名称与 `lab.check` 的 label 一致，不能含个人信息。交互会话发起且未指定用途时默认调试，用户点击、计划任务和独立调用默认正式。用 `run_list` 的 purpose 筛选最近的记录。

`acceptance.allVerified` 核对本次选择范围，`fullRegression` 还要求声明必验项、所选平台有结果、没有重试或仅重跑失败项。按 `missingChecks` 查漏验，按 `unresolved` 查未确认恢复项。未纳入设计的需求需另外核对，不能从这些字段推断。未经复验的推断保留在诊断里。

### 从首页运行

打开「测试 → 用例」，按业务名搜索，默认运行用例支持的全部平台。需要单端时先选平台再点「运行」。同一条业务用例只产生一份报告。「运行记录」只列正式运行。旧记录按保存的用途分类，未标明用途的历史记录予以保留。

在测试工程根目录的 `testlab.flows.json` 中维护可复跑的选择。每个条目有稳定的 id、业务标题、平台列表和能唯一匹配该业务的 grep。调试脚本不要写进该文件。常规旧工程没有清单时根据配置里明确的 testDir 和用例文件提供按文件运行。版本变化后刷新列表再运行，避免旧筛选误跑新用例。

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

`case_discover` 只在确认后显式调用。Playwright 会加载项目声明和配置，枚举动态标题，不执行测试体。对不能证明筛选唯一的结果先补标签。浏览首页和预检不会加载测试代码。团队发布沿用原来的审阅和摘要校验。

首次真机试跑需在原会话明确设备、应用、catalogKey 以及 local 环境。列表只复用同版本同环境下预检过的唯一目标，不自动给测试账号写入授权。共享数据变更应使用 `lab.withTestData`，恢复未确认时先单独核验。内置保护仅覆盖使用该 SDK 的测试代码。

通用必验项需要每端各自满足，平台差异用 `requiredChecksByProject` 追加。先查 `run_report` 的 `brief:true` 摘要和 `acceptance.byProject`，有缺口再按运行号读详情。选择单端只验收本次范围。已安装 App 的实际版本、构建号与源码提交分别核对。

### 项目经验

项目经验页按页面操作、设备与环境、数据处理等分类，展示适用平台、条件和做法。单条删除后，新对话不再查到该做法。清空会一并清理当前项目及工作副本在本机的构建经验和近期失败提示，保留用例和报告。失败次数和未经核实的推测留在诊断中。会话里的长期约定和通用方法由 Dolina 的项目记忆管理，插件不扫描历史对话。两种记忆都不授予操作权限。

只问能力或用法时直接回答。具体编写、接手或排障时，首次调用 `project_inspect` 就传入目标特征词 `lessons.query` 或已知的 `lessons.caseId`，写草稿时同时传 `draft:true`。可按平台、环境、应用和分类筛选。优先匹配适用条件，排除仅命中共用词的弱匹配。Agent 每次最多取 8 条，本机每个范围最多保留 32 条，保留 30 天。

发现下次仍需使用的项目特有做法时，通过 `project_lesson_save` 更新。一次只记一个问题，写明适用条件、处理方法和核验要点。相同环境、平台、应用和分类下，使用相同的 `issueKey` 更新已有做法。不同原因使用不同标识。可用 `helper` 引用测试工程中的公共方法，插件静态检查相对路径、方法名和文件摘要，不执行项目代码。

- 修复后复验需要 `failedRunId` 和 `runId`，同一筛选范围的原失败用例及原断言须重新通过。未指定标识时按用例、分类和失败断言匹配。
- 首次直接通过需要 `runId`、`caseId` 和 `issueKey`。正式回归的 `acceptance.fullRegression` 必须为真，指定用例须有本轮声明的命名断言。普通成功记录不自动转为经验。

使用前核对当前环境、分支、应用版本和公共方法。原生 Playwright 断言只能核对步骤标题和次数。若 `preflight.lessons` 标有 `recheck`，需现场复验。移动端版本未知时提示核对，已知失效的方法从页面隐藏并停止返回操作内容。调试、仅重跑失败项、缺少原断言、恢复未确认或无关用例通过都不能取代复验。

### 设备和测试数据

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

初始值只留在当前用例中，记录只含恢复项名称和状态。业务步骤抛错也会尝试回读和恢复。断连、强制终止或超时可能中断清理，须人工核实，不能盲目重试写入。

### 双端并行与交付核验

同一流程的两个平台使用独立设备、独立账号和独立数据时，可以在流程条目中声明 `"independentDevices": true`。只有使用原版工程配置、每端一个 worker 且本地环境未配置共享服务的双端用例才会并行。单端、共享数据、申请写入、源码构建、失败重试和定时任务沿用串行执行。无法确认隔离时省略此字段。

调试和正式回归都使用首页的 `catalogKey`。脚本或流程改动后，重新获取入口并验证。正式通过后，给 `workspace_snapshot` 同时传入 `catalogKey` 和 `runId` 可核对当前版本、平台与必验项。只有完整正式回归才会返回 `delivery`，包含发布状态、逐端累计必验项数量和缺少源码版本凭据的平台。已安装应用的功能通过不能证明特定源码版本通过。

## 人工操作

在交互会话里通过 `@dolina/testlab` 的 `lab` fixture 等待可检查的条件。普通步骤和日志不触发问题。

```ts
await lab.waitForUser('请在手机上完成登录', async () => isSignedIn(), {
  timeoutMs: 120000,
  intervalMs: 1000,
});
// 已确认登录。读取函数应等到列表加载完成，读取失败时抛错。
await lab.precondition({label:'测试数据已就绪', expected:true, actual:await isDataReady()});
// 通过后再执行依赖这批数据的业务步骤和断言。
```

用实际的只读检测函数替换 `isSignedIn` 和 `isDataReady`。密码与验证码仅在设备上输入。先检查一次，已经完成就跳过提问。默认等待 3 分钟，最多 5 分钟，受用例超时限制。点击「已完成」立即复查，点击「遇到问题」暂停后续检查，再次查询状态可选择恢复。暂停不延长截止时间。无交互会话且初次检查未通过时，直接报告需要本人操作。前置条件只比较非敏感数值或布尔值，在报告的 `observations` 中记录 `kind: "precondition"`、`expected`、`value` 和 `met`。不满足时立即结束该次尝试，报告实际值与需要的值。前置条件通过不算完成业务断言。

## Android 模拟器访问本机服务

从 0.2.6 起，新项目内置的 0.1.2 套件提供 `withAndroidBackend(devicePort, hostPort, run)`。当应用通过模拟器的回环地址访问本地测试服务时，用它包住整个需要该服务的异步流程。例如 `await withAndroidBackend(4010, 18461, runCheckout)` 会把模拟器的 4010 端口转到本机的 18461。两个端口按项目填写。已有工程需要先合并套件更新，安装插件不会改写用例。

仅对本次运行指定的 Android 模拟器生效。每次调用先查询 ADB 映射，复用相同映射，遇到冲突保留原配置并报错。冷启动后缺少映射时会重新创建，流程结束时只移除本次创建且仍指向相同端口的映射。使用远程服务或真机时无需调用。

## 断言截图

同一次运行内，内容和格式均相同的截图只保存一份图片数据。步骤仍各有自己的附件标识与查看入口，清理或到期后共享这份图片的步骤会同步显示状态。

使用新版 kit 时，在 `lab.step` 中执行设备操作和断言，步骤结束时会尝试保存一张截图，失败断言优先留图。设备需由同一用例中的 `openDevice` 打开，截图时保持单台设备可用。默认每次尝试保留 20 张自动截图，达到上限后仍可保留失败现场。子断言可查看所属步骤画面。要精确记录断言瞬间，请在切换页面前取图，用第二个参数把图片附到该断言。

```ts
await lab.check({ label: '结算金额', expected, actual }, async step => {
  await step.attach('checkout.png', { body: screenshot, contentType: 'image/png' });
});
```

原有单参数调用保持兼容。插件升级不会覆盖已创建工程的代码。旧工程使用本地 `file:./kit` 时，请对照[模板](packages/plugin/templates/project/kit)合并更新并保留项目定制。

专用测试数据允许全程截图时，在该项目的公共设备方法中使用 `openDevice({ platform, app, screenshots: 'all' })`。每个 `lab.step` 和未显式附图的 `lab.check` 都尝试保存画面，包括登录、输入后的页面、弹窗、人工操作前后和失败断言。关键状态在切页前单独成步。全程截图不受 20 张限制，每次尝试的自动截图累计达到 96 MiB 后只保留失败现场。报告单张上限为 2 MiB，macOS 下超出时将同一帧转为 JPEG，必要时等比缩小。图片留在本地报告，不随团队摘要上传。显式使用 `lab.sensitive` 或 `screenshots:false` 仍优先禁止自动截图。

`run_report` 及其简报中的 `screenshots` 统计用例级和步骤级图片、可查看及已清理的数量。`reasons` 按已记录的原因计数，涵盖禁用、隐私保护、超过预算、图片过大和采集不可用。未接入设备套件的旧脚本可能没有原因记录。

默认模式下，人工等待、敏感步骤和检测到敏感内容的画面跳过自动截图。检测不能识别所有隐私数据，敏感流程应使用 `lab.sensitive` 包裹，或在 `openDevice` 传入 `screenshots:false`。默认模式下输入文本后本次设备会话停止自动留图。显式附件由用例作者负责。报告中「日志」仅展示当前步骤的状态、设备操作、错误和文本附件。历史报告无法补拍。

## 系统授权提示

探索快照返回可选的 `permission`。用例用 `device.permissionPrompt()` 只读识别常见中英文提示，返回类别和固定名称。未识别、未弹窗都不能证明已经授权。测试权限本身时保留原始快照并断言。需要本人操作时用 `lab.waitForUser` 并重新检查预期状态。启用 `dialogs:[]` 后，未确认的系统授权会阻止后续动作。探索草稿遇到已识别的授权操作时停止生成回放，避免跨设备重放同意。

## 设备网络采集

1. 仅在可信隔离网络和授权测试设备上使用。在项目的设备卡片右键或点「⋯」进入「网络采集」。输入电脑与设备的局域网 IPv4 和完整的测试域名，点「启动代理」。保存配置后显示「代理已关闭」「代理待连接」或「代理已连接」。没有配置的设备不显示代理标签。
2. 记下原 Wi-Fi 代理设置。iOS 或 Android 测试设备的 Wi-Fi 选择自动代理，填入弹窗给出的 PAC 地址。仅在专用测试设备上安装本次临时 CA，iOS 还需开启信任，Android 测试应用需本身信任用户证书。信任前将证书的 SHA-256 与设备弹窗中的指纹核对。iOS 手动安装后还需在「设置 → 通用 → 关于本机 → 证书信任设置」开启本次证书的完全信任。每次重启代理会生成新证书，私钥不落盘。
3. 设备浏览器访问 `https://check.testlab.test/`，点「检查连接」。通过后再启动对应设备的测试。已连接表示检查成功，不能保证应用也使用代理。代理使用 TCP 8879，只接受指定来源 IP，按完整域名和 HTTP 80、HTTPS 443 转发 HTTP/1.1。不支持证书绑定、绕过系统代理的客户端或 QUIC。来源 IP 不能区分同设备的其他应用，避免并行访问同一域名。
4. 仅手动运行匹配项目、团队和设备时记录，每次最多 500 条。按发起时间关联最内层唯一业务步骤，冲突项留在用例或运行级。代理保存协议（HTTP/HTTPS）、方法、域名、裁剪的路径、状态、耗时、受限的追踪标识和少量 JSON 数值或布尔字段。原始请求头、查询串和完整报文不会写入报告。使用 `network_list` 和 `network_detail` 查看，时间重叠只作排查线索。
5. `network_status.tlsFailure` 表示当前握手问题，`network_list.lastTlsFailure` 保留本次运行最近一次失败。endpoint 区分连接检查（check）和应用请求（app），reason 只记录分类。旧记录没有 scheme 时不推断协议。
6. 结束后恢复设备原代理，移除本次测试证书并停止采集。代理最长运行两小时。退出或超时不会自动恢复手机设置。未启动时没有监听端口，常规测试无需配置。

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
