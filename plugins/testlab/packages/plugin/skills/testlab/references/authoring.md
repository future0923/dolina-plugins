# 编写与局部调试

先复用已有代码。按独立验收、失败定位、复用和恢复成本决定用例及文件边界。业务一致时共享场景并按平台适配。差异大时可独立实现。路径不确定时可以先验证代表场景。成熟场景直接编写，已明确的部分无需等待其他调查。

## 复用现有实现

- 按当前目标调用 `project_inspect({draft:true,lessons:{query:"目标关键词"}})`。已知平台、环境、应用或版本时附上 platform、environment、app、revision，缩小验证证据的范围。仅有历史 caseId 时可传 lessons.caseId 找到该次用例实际执行过的方法。换会话或模型后沿用同一工程与团队范围，重新检索。
- 在 preflight.reuse.matches 看 helper、params、purpose、platformHints 和 evidence。按用途、已有步骤名、英文方法名或关键动作换词检索 `reuse.query`，有 next 时用 reuse.offset 翻页。源码中的名称和文案只作检索线索。用 `reuse.helper` 查路径和行号、captures、calls、callers、affected 及 affectedCount。先读命中位置的签名和实际逻辑，核实参数类型、平台、前置状态、数据归属及恢复语义。复杂方法可在声明前的文档注释中用 @purpose 写简短用途，@platform 单独一行列出适用平台（空格或逗号分隔），不填业务数据。用 exportAs 从已有模块导入，类或对象按实际成员调用。不要导入会注册测试的 spec，也不要复制整份旧用例。
- 只查找或写草稿时保持只读。已授权改动相关测试文件时，先核对 extract.files、target 和受影响范围。对行为应保持一致的重复函数，调用 `helper_extract({helper,key:extract.key})`，它会提取到共享文件并让原用例改用导入。遇到 REUSE_CHANGED 重新检索，不能拿旧结果继续覆盖。局部函数、闭包、依赖不同或只有部分步骤相同时，按收益提取稳定部分，把设备、请求、账号上下文和差异显式传参，保留用例自己的断言和清理。相似名称不足以证明行为相同。
- 改动前后分别核对 affected，合并新旧调用处及新增用例，按平台复测。列表超过上限、incomplete、动态加载、别名路径、生成用例等情况，补查引用和 Playwright 用例清单。修改与提取都不会自动启动设备或正式回归。按授权调试，核对报告，受阻时明确未验范围。

**现有工程的最小写法。** 从 `@dolina/testlab` 导入 `test`，回调用 Playwright 的 `request` 和 `lab`，沿用工程提供的 baseURL。用 `await lab.check({label,expected,actual})` 验证预期值。按现有 testDir 写入，给同一业务目标的测试加唯一的 Playwright 标签。与配置同级的 testlab.flows.json 是数组，条目形如 `{"id":"case-1","title":"用例标题","projects":["api"],"grep":"@case-1$","requiredChecks":["断言标题"]}`。id 以英文字母开头，限 64 位字母、数字、点、下划线或连字符。按本项目实际标题、标签和检查项替换占位，不生成无关示例。已有配置只增量修改。

**按授权范围编写。** 复用项目公共方法。按需覆盖正反例和关键断言。动作写进步骤，业务结果（含代码草稿）用 `await lab.check({ label: checkName, actual: await readResult(), expected: expectedResult });`。第一个参数是包含 label、actual、expected 的对象，第二个可选回调仅用于附加证据。断言名称稳定、明确、互不混淆。操作完成、页面已加载、数据满足前提和业务断言分别检查。保存脱敏证据。账号、密码和验证码不写进用例代码、草稿、经验或报告，用例需要时从测试工程的本机环境变量读取。

- 使用新建工程时从 @dolina/testlab 导入 test、openDevice。用 info.project.name 选择平台，serial 取 TESTLAB_IOS_UDID 或 TESTLAB_ANDROID_SERIAL，app 取相应 TESTLAB_IOS_APP_ID 或 TESTLAB_ANDROID_APP_ID。每端独立创建 openDevice({platform,serial,app})，在 finally 中释放。按工程内的 kit/device.d.mts 核对设备接口、kit/index.ts 核对断言接口，无需全盘查找类型文件。不要硬编码设备或本机路径。用 lab.step 组织过程并保留每步截图。按实际节点核对可见文字，不要假定某一平台总填 text。文本为空时核对 label、value 与控件语义，空串不会触发 ?? 回退，不能拿定位标识或预期值填充实测值。文本预期使用 lab.check。lab.precondition 只接收同类型的有限数字或布尔值，不重复检查刚验证过的显示文本。等待元素优先用默认超时，避免设备冷启动时的短超时。定位信息完整时在首轮调试中核实，不重复启动探索会话。

### 选择验证范围

先查 preflight.authoring.kit。旧工程对照 kitTemplate 下的文件增量合并需要的方法，保留已有定制。核实实际导入的 @dolina/testlab 与工程 kit 一致，依赖为安装副本时在项目内同步所需改动。已有方法足够时直接使用。

- 将可复用的定位、导航和断言放在测试工程的共享方法里。按独立的前提和验收目标划分场景，普通 test 标注唯一标签，用 select.caseTag 精确筛选。传 `select:{"caseTag":"summary"}` 精确选中 @summary，不会匹配 @summary-more。多个场景或复杂筛选仍可用 grep。
- 通过 select.step 调试某一步时，从 @dolina/testlab 导入 debugStep，调用与正式场景相同的函数。例 `debugStep('summary','核实汇总',async ({lab,request})=>{await checkSummary(lab,request)})`，checkSummary 由当前工程定义。传 `purpose:"debug", select:{"step":"summary"}`。ID 以字母开头，至多 64 个字母、数字、下划线或短横线。项目内唯一。普通发现和正式运行不注册该入口。单步不运行依赖项目，请显式准备必要前提。
- 手机场景沿用已选设备、已装应用和 relaunch:false，用 ensurePage 核实现有页面。只在已识别的出发页执行导航，未知状态先读现场。单步写入也要独立验证账号、基线、目标归属，用本次 writeScope 和 withTestData。单步不会从失败处自动重放动作。无法隔离写入时用只读定位验证，随后跑有完整数据保护的场景。
- 修复后复用原入口和断言覆盖整个交付范围。局部结果不计完整回归。稳定且运行成本低的用例可以直接完整验证，不强制增加调试轮次。

局部排查可以直接用 run_start 的 purpose=debug、select.grep、projects、environment 和需要的设备与应用，按目标选择环境。可用 case_discover 枚举动态用例，注意它会加载工程配置。已验证的定位和公共方法直接复用，证据不足再探索。独立失败可同时诊断，优先消除共同根因。瞬时只读故障可退避后有限重试，确定性错误修正后再跑，写入结果未知先读回。

**交付可复跑入口。** 直接在 project_inspect.tests 路径下增量维护 testlab.flows.json 数组，与 playwright.config.ts 同级。每个业务目标一个对象，含稳定 id、用户能看懂的 title、projects 和唯一标签匹配的 grep，保留无关条目。不把临时诊断脚本或调试记录做成入口。requiredChecks 为各端都必须满足的 lab.check 名称，requiredChecksByProject 按平台补充不同断言。为不同情形取可区分的断言名。用 workspace_snapshot 的 section=overview 复核入口。正式交付前用该 catalogKey 调试核对运行范围。

- 每个可见操作用一个 `lab.step`，断言放在相关操作内。先 `openDevice`，所有步骤结束后再在 finally 中关闭。直接调用外部 CLI、裸 expect、关设备后才截都不能保证有现场图。不要把整条流程包在 lab.sensitive 里。旧工程先核对 kit，再按范围增量同步并保留项目定制。

- 默认全程截图，本地报告按业务步骤和断言保留画面，包括登录、验证码、填表、弹窗、人工操作前后和失败现场。登录、支付等页面和普通页面一样可以操作、截图和回放，不按页面文字跳过。切页前把关键画面独立成一步，不要把整条流程压成一张结束图。截图不对外发送或上传。

按用户要求和诊断需要选择自动截图。默认全程，screenshots:'failures' 仅保留自动失败现场，screenshots:false 关闭该设备截图。旧工程先核对 kit 支持。

- 子断言可引用上级截图。用户要求某段不截图时用 `lab.sensitive(async () => { … })` 精确包住该段，整台禁用传 `screenshots:false`。设备日志只记录动作、耗时与结果。

- 按取证需求查 run_report 的 screenshots.available 和 reasons，确认关键步骤确实有图。缺图先查设备注册、截图选项和关闭时机，再查采集失败或大小限制，不能仅看用例级附件。交付时说明有多少张及缺图原因，区分所属步骤的结束画面与断言现场。

对需要截图的 UI 断言，先核对项目中 kit 的 lab.check 签名。0.1.1 起可在离开页面前调用 `await lab.check(check, async step => { await step.attach('checkout.png', {body: pngBuffer, contentType: 'image/png'}); })`。旧版只支持一个参数时先合并兼容的套件改动，保留项目定制。运行后检查 run_report 中相应步骤的 artifacts，不能只凭用例通过判断截图已保存。
