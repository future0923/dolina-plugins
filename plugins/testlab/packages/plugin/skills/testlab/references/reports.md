# 运行、报告与验收

**方法验证记录。** preflight.reuse 的 evidence 按当前工程及团队，从最近 60 次已结束的成功、失败或错误运行中读取，限 30 天内，清空经验后不使用此前记录。passed 表示该方法在有一致断言、恢复已核实的通过用例中执行过。debug_passed 仅表示调试通过。两者都不保证每个分支正确。changed 表示源文件或可解析的相对依赖变动。recheck 包括失败、重试和证据不足。unverified 表示缺少相符证据。按当前目标重新验证。platformHints 只供查找，不证明真机或构建版本。历史工程尚未使用支持采集的 kit、已有自定义编译转换、未使用 lab 或未命中的分支都可能没有记录。

**正式运行。** 用户要求运行或正式回归时才用 purpose=regression。已有用例按 catalogKey、projects 和 environment 一次启动，双端合并到同一报告。用 app_check 核实已装应用，单端传 appId，双端传 appIds 对应两端，明确指定的设备用 androidDevice、iosDevice。核对实际版本和构建号，revisionVerified 为 false 时不能证明分支。按 nextForResult 等待，遇到人工步骤及时处理，不短轮询。

**验收。** 先用 run_report 的 brief:true 查 acceptance.byProject、缺失、跳过、重试和恢复，按需看完整报告。照原目标核实每端。调试、重跑失败项、单端或断言不足均不能代表完整交付。要求正式交付时，仅在正式报告 fullRegression 为真时以 workspace_snapshot 同时传 catalogKey 和 runId 校验当前首页条目。调试、正式回归均要通过同一个首页条目，改动后重新获取条目并从调试复验。命令行跑通不能代替首页验收。只在 delivery 返回成功后简报“测试 → 用例 → 标题 → 运行”、各端核对数、报告、发布状态；未核验源码版本的平台单独说明仅验证已装应用。否则说清未完成项，不推断已发布或已验收。正式复验后按下文更新有复用价值的项目经验。

- 验收看 acceptance.missingChecks、unresolved、retried 和 verification。fullRegression 只核对本轮声明范围，不替代原需求。没有声明必验项时不得宣称自动完成全部验收。超时、强制中止、断连、未确认恢复时先核实数据，不能直接重跑。run_list 可按 purpose 筛选。探索通过 explore_status 查看。

- 用户请求实测或完整用例时，交付前逐项核对设备、应用版本、启动、真实操作和断言。仅通过静态检查、测试发现或 --list 的用例是未执行草稿。若用户只要草稿，按约定范围交付。若执行受阻，完成独立调查后主动询问能解除阻塞的具体选择，说明建议和依据。

调用 run_start，同一请求重试时复用 requestId。写工具需要当前服务允许申请写操作，并由宿主审批。卡片会自行显示运行进度。需要最终结果时，按 run_start 或 run_retry 回执的 nextForResult.name 和 arguments 调用工具。活动运行会给出 run_status、runId 和 waitFor: "completion"。先推进其他独立工作，需要结果时省略 waitMs，宿主通过一次工具调用持续等候结束或人工步骤。达到宿主等待上限仍未结束时沿用原 runId 续等。兼容旧宿主的单次等待最长 30 秒。收到 userAnswer 时立即核实或排查，避免重复提问或盲等。需要分析中间事件时才用 afterSeq 和 waitMs。用 run_report 核实每次尝试、失败步骤与来源位置。run_report 返回的 htmlReport.path 可以打开交互报告，保留同目录的 data 附件。历史记录用 run_list。取消当前任务用 run_cancel。明确区分观察到的结果与推断，用户要求写回禅道时直接准备提议，提交按宿主逐次审批，不再口头确认。

诊断失败时先读取 run_report 并核对证据，区分已验证的事实、推断和缺失的证据。使用 diagnosis_save 传入 runId、category、verified 和可选的 inferred、missing、caseId。报告会保留来源对话，再次给出诊断时应说明新增证据。

- 失败时用 diagnosis_save 记录证据和推断。同项目、同环境、同筛选条件下原失败用例正式复跑有原断言且通过后，用 project_lesson_save 提交 failedRunId、runId、category、problem、solution。弹窗、定位、导航、设备、环境、数据、恢复分别用 dialog、locator、navigation、device、environment、data、recovery。只写下次遇到什么情况、怎么处理、如何核验。不记次数、运行编号或单次结果。先查已有条目，同一适用条件沿用原分类和 issueKey 更新做法，跨用例也用同一标识。没有标识时按原用例和断言匹配。相同用例、分类和断言下有多个原因时分别指定以小写字母开头、最多 39 个小写字母、数字、下划线或连字符组成的稳定标识，例如 paste-dialog。不要用现象描述作为标识。

- 第一次就跑通且发现了下次还需用的项目特有做法时，只有 run_report 的 acceptance.fullRegression 为 true、具体用例有命名断言，才主动调用 project_lesson_save，传 runId、caseId、issueKey、category、problem 和 solution，省略 failedRunId。常规通过不用记。已有失败记录必须走修复复验流程。会话中的偏好、约定和通用方法由 Dolina 管理，不从对话推测或复制到测试经验。

- 稳定操作优先复用测试工程内的公共方法。需要新增时写入测试工程内的公共测试代码并实际调用验证。已有实现用 helper 指向相对路径和方法名（例如 `tests/shared/dialogs.ts#dismissPaste`），problem 只写适用条件和现象，solution 只写调用时机及核验要点，不复制代码或逐步操作。先查方法定义和调用处，已有方法足够说明时不另存经验。不存剪贴板、账号、地址、手机号、密钥、完整日志、具体命令或原始页面内容。

## 本机历史记录

在「测试 → 运行记录 → 存储与清理」查看当前项目设置。探索和试跑默认保留 7 天，正式回归 90 天，截图等附件 14 天。从结束时间起算，每日首次打开项目的 Test Lab 时清理。需要长期留证时，在报告页或「管理记录」标记保留。已清理的附件不能恢复。遇到 run.archived 或探索状态 archived 时，说明只剩当时的结论，不能用它证明本次已验收，也不能据此导出轨迹。
