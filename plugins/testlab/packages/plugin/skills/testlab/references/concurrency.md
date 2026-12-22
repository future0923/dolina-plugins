# 设备、账号与数据隔离

分工遵循宿主。核对设备、账号、数据对象和文件修改区间，只协调互相影响的操作。同一设备的交互串行。读源码、编写、诊断等独立任务继续。多个账号可能操作同一条业务数据，先核实隔离再并行。一个任务受阻时推进独立任务，保留各自的证据。

一次 run_start 可传 projects 为 ios 和 android、iosDevice、androidDevice、appIds、environment 和唯一 requestId。临时运行中每端都有不同账号和明确不同的 dataTags，且没有共享 fixtures 等冲突时自动并行，接口端也要有独立数据摘要。可用 false 明确串行。其余按实际情况设置 independentDevices。确认两个平台设备、账号和业务数据独立时设 true，可写在固定隔离的流程条目。临时条件改变时在本次调用传 false。未确认隔离时不声明。源码构建、调度计划、重试、重复运行及共有 fixtures 不启用双 worker。自定义配置需明确本次隔离或使用独立写入账号，服务限制每个平台一个 worker。

写入时另传 writeScope，projects 覆盖对应端。按条件选择一种方式。

- 已授权的本机账号池可传 {"projects":["ios","android"],"accountPool":["alpha","beta"]}。优先匹配空闲、平台合适且数据独立的账号。只剩一个兼容账号时串行复用。登录状态固定时按平台明确绑定。
- 已登录账号各不相同可传 {"projects":["ios","android"],"accountTags":{"ios":"0123456789abcdef","android":"fedcba9876543210"}}。替换为真实 testAccountTag 摘要。已知数据集时同时传 dataTags，键与平台完全一致，值为 16 位小写十六进制摘要。共享数据必须用相同摘要。
- 共享一个账号沿用 accountTag。每端在本次授权内使用一次 withTestData，独立核实身份、基线和恢复。恢复按原运行、原平台、实际账号及原数据摘要单独处理，禁止重新分配账号。

需要接口验证时，可把 api 加入 projects，传 apiAccount 选择第三个已配置身份摘要的本机别名。接口项目在 TESTLAB_API_ACCOUNT 读取别名并使用已有登录方法，不能从环境中读取插件的接口令牌。确认三个任务都独立时传 independentDevices:true。每个项目一个 worker。共享账号或业务数据时单独安排接口操作，接口变更由用例自行记录基线并清理。

同一次运行的报告合并各端结果。只重跑或单端补验不算完整交付。
