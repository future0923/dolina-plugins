# 项目、环境与分支

定向预检可用 reuse.helper 指定准确方法，或用 lessons.query 查任务。viaHelper 表示本次还按公共方法关联到经过核验的经验。核对适用平台、环境、账号条件、版本和实际断言。方法相同不能证明所有分支都执行过。失效经验不能通过方法关联引入，直接命中且 recheck 时须先重新验证。

只看编写条件或草稿用 project_inspect({draft:true})。检查当前工程能否实际运行时加 readiness:true。按需读取 tests、preflight.authoring、gettingStarted、readiness 和关联目录。具体场景初次查询可带 lessons.query 或 lessons.caseId，按平台、环境和版本核实，recheck 时复验。历史内容仅作线索。

结果中可选的 `preflight.stepEvidence` 来自当前匹配方法，最多 8 条。`local.kind` 为 prerequisite 时表示前提从缺失到复核就绪，为 groupCheck 时表示检查组某一项单独通过。用 runId、caseId 和平台查原报告，local.before 与 local.after 是首次尝试 observations 从 0 起的下标。只认一次明确命中，仍按 recheck 复核。不要据此宣布用例通过或写入正式经验。没有记录也可能是旧模板、归档、重复调用、依赖变化或无法确定结果。按用例编号查找时，同一范围内其他调用者的反例仍会使旧证据降级。切换测试目录后，先核实当前目录的实际调用。共享 kit 或配置变更后要复验。依赖无法静态追全时，套件其他改动也可能导致旧证据标为 changed。

用 platformStatus、platforms 和 directories 核对相关平台。missing 时检查关联目录和实际工程证据，ambiguous 时先核对 targets，需要用户选源码才使用项目卡片。缺源码不阻塞已安装应用验证。不要由后端目录推断移动端缺失。

**执行前预检。** 仅读写已确认的专用测试工程，业务工程不能修改。specFiles 是候选文件名，truncated 表示存在遗漏，不能当作用例数量。核对账号、权限、设备、已安装的目标版本、数据及可恢复性。能先检查的先做，集中询问必要缺口。必须登录后才能确认的条件在登录后立即验证。已有 kit 标为 review、missing 或 unreadable 时先查实际接口和项目定制，不能整目录覆盖或假定具备新能力。

- 先按项目卡片确定业务目录。按 tests 定位专用测试工程。现场探索无需先安装 Playwright。已授权编写且 runner 为 setup_required 时，确认目录为空再调用 project_init。团队 v0 空草稿可初始化，已有版本走下文的摘要校验。对已有文件不覆盖、不另开一套。awaiting_first_case 表示已准备好写第一条用例。

- 准备运行时先看 project_inspect.preflight.readiness，只检查本次目标涉及的分支。区分已登记、在线、已安装、能启动、可操作和可回归。按用例核对环境、账号状态、授权和测试数据，集中说明需要用户解决的缺口。能独立验证的分支继续做。My Mac 能启动也不能通过移动端 runner 验收，不为移动任务安装桌面插件或索取桌面权限。

- 用户明确说出“安装分支是 X”“测试分支用 X”“按 X 分支测试”或等价说法时，这就是保存决定，不要再次询问是否适用。先用 project_inspect 核对所有关联目录的 branches，再对实际存在该分支或远端跟踪分支的平台分别调用 source_target 保存 platform 和 branch，随后用 project_inspect 复核 targets。分支只存在一个平台时只记住该平台，其余平台沿用各自本地分支并明确说明。分支在多个平台都存在时分别记住，不要把一个仓库的分支套到另一个仓库。找不到分支时报告缺口并停止该平台，不能静默回退到 master。要求恢复跟随本地时传 HEAD。仅咨询、临时比较、查看类检查或用户明确说“不保存”时不保存。不要切换用户工作区。

- 新会话、交接和跨平台测试都按 project_inspect.targets 分平台核对。目录的 branch 和 head 只表示本地工作区。查询源码、提取临时副本优先用对应目标的 commit，未设置时才跟随本地。目标异常时说明原因，禁止静默回退。远端跟踪分支以本地记录为准，未刷新前不称远端最新。

- 按已记住的目标构建时省略 revision，run_start 的 source 只填 app。用户明确指定单次版本时才传 revision。按报告中的平台提交核实实际版本。已安装应用缺少对应构建凭据时不得声称验证了该分支。

普通检查的项目卡片默认收起，点击 project_inspect 调用行可查看。需要选目录、选工程或确认测试分支时，项目卡片直接显示。project 是这条对话的项目根目录，directories 列出项目的每个目录及其 Git 仓库、分支、提交和识别到的 iOS、Android 工程，platforms 是每个平台实际用哪个目录构建。sourceRepository 是单目录项目的业务源码位置，branch、head、branches、tags 来自本地 Git，分支列表只含本地分支。pending 不为空时，同一平台有多个候选工程；先检查 targets 中的 issue，分支不可用时请用户核对分支。只有缺少业务源码或目录有歧义时才需要选择目录。如需选择目录，请用户点项目卡片上的按钮选择，不要自己猜目录，也不要让用户手填路径。用户选完后，Test Lab 按项目记住，同项目的新对话直接沿用。识别 Git 与平台构建配置是两件事。需要在回归中从指定版本直接构建模拟器或 Android App 时，读取 project_inspect 的 sourceApps，在同一次 run_start 中传 source: {app} 与所需平台，仅单次覆盖版本时增加 revision；多目录项目的 app 用项目名，或在 tests 下的 testlab.sources.json 里配置。构建命令、产物路径和 App ID 写在 testlab.sources.json 的平台配置里，多目录项目不用写仓库路径。revision 使用用户指定的 Git 标签、分支或提交，它只在包含它的仓库生效，其他仓库构建当前分支。服务从归档提交独立构建、安装并校验后才执行测试。用 run_report.run.source.builds 核对每个平台实际用的仓库、版本、提交、安装包和摘要。遇到构建错误按工程排查步骤验证替代方案，核实真正阻塞点。不要退回已装 App 冒充指定版本。

- 先读工程入口、构建说明、CI 脚本和已有配置，核对版本和未提交差异。在独立临时目录检出对应版本，隔离产物和缓存，逐次只变一个条件验证假设，记录关键差异与结论，结束清理自己的副本。不要修改原工程、覆盖草稿或跳过校验。安装新依赖、改签名、导入证书、切换真机或在真机安装先核对已有授权，只问尚未授权的部分。

- 构建失败时先核实首个错误。锁文件一致不能证明依赖已构建。sdks 是按链接线索筛选的候选，checkedArch 仅代表所查切片，truncated 表示需要补查。核对同库其他变体及实际链接路径。installationProbe 只检查安装情况，不能代替根因排查。对可行目标分别说明已验证、被什么阻塞或仍待确认，未经授权不改签名、不切换设备。

- recent 按平台、环境和筛选条件列出近期运行和连续失败次数。若有未解决的失败，用 run_report 查看原始证据，先检查上次缺的条件，不要原样重试。knownIssues 和 verifiedBuilds 是构建记录，安装成功不表示用例通过。
