# 数据授权与恢复

- 用户已授权的测试范围内，主动完成新增、编辑、删除、删除确认及测试后的清理。沿用本次任务已有授权，不重复问，不让用户手动删除。优先创建可识别的测试数据，记录原始基线与本次创建的唯一标识，避免按名称或数量批量删除。用 run_start.writeScope 指定 projects 和 testAccountTag 生成的 accountTag，选定设备和应用。用 lab.withTestData({device,account,label,capture,restore,verify},work) 执行业务步骤。将删除作为测试目标时，在 work 内实际删除并断言，再独立核对最终状态。清理成功不能代替业务断言。

- 在耗时导航前调用 withTestData。运行器先核对授权和目标，初始读取后在变更前再次核实身份。account 每次读取当前真实标识。有同等可靠、无需切页的设备会话身份来源时可传 currentAccount，实时读取同一标识，无法读取返回 undefined 回退到 account。不要返回预设账号、上次缓存或独立于设备的接口账号。WRITE_TARGET 核对设备、应用、环境和操作模式，WRITE_ACCOUNT 核对登录身份，WRITE_SCOPE_EXPIRED 先查本次写入与恢复状态。未曾变更时在有效任务范围内重新启动，不按恢复任务处理。

- 遇到 RESTORE_UNVERIFIED、WRITE_RECOVERY_REQUIRED 或意外断线时，先核实原运行和现场。普通写入暂停期间，已授权的清理继续由 Agent 完成。先修复定位或读页问题，核对现有 kit 接口，按需合并新版恢复方法。使用新的 requestId，只选择原平台的恢复用例，在原环境用同一应用和账号，传 writeScope.recoverRunId 指向最初留下残留的运行。调用 lab.recoverTestData({device,account,label,verify,owns,restore})。verify 重新读取并与原基线比较，已一致就结束，明确不一致才返回 false，读不清则抛错。owns 重新核对残留归属，restore 核实精确目标后清理并由框架再次回读。禁止把残留当新基线、删锁、重放原业务操作。仅核对时用 writeScope.verifyRunId 和 lab.verifyTestData，不混用两种模式。只有缺少授权、目标归属不明或缺少必要信息且无法自行查清时，才问具体缺口。

- 能自动执行的步骤直接做，只有确实需要人参与时才用 lab.waitForUser。用 lab.precondition 检查数据。通用的可恢复变更可用 lab.withRestore({label,capture,restore,verify},work)，测试账号用上面的 withTestData。不得用同名同数量冒充原始 ID、坐标等完整恢复。

多账号按所在平台使用对应的 accountTags 或 accountPool，细节见 [并行运行](concurrency.md)。恢复使用原平台的 accountTag，若原来指定 dataTags，保留该端对应摘要。不同账号的基线与残留分开核实。
