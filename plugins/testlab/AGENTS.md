# Test Lab 插件开发

从本目录运行下列命令，按改动范围选择检查。Node 服务、[随包技能](packages/plugin/skills/testlab/SKILL.md)和工程模板在 `packages/plugin`。Rust 界面在 `crates/testlab-ui`。工作区 `@dolina/testlab` 直接使用 `packages/plugin/templates/project/kit`。团队代码在 `team/`，打包和签名前校验通过 `script/bundle-driver.mjs` 生成自包含驱动，勿将产物写回源码。

## 自动化和报告

- 修改方法索引或复用时，同时检查 team/code-index.mjs、装配脚本、project_inspect、helper_extract、Playwright 转换、工程 kit、报告和随包技能。运行 `node --test --test-name-pattern="MCP reuses|index isolates" test/run.test.mjs`，再用 TESTLAB_STAGED_PLUGIN 指向装配包复测。检查未执行分支、依赖修改、提取前后原用例、跨会话、工程和团队隔离。仅在专用测试工程内更新旧 kit，保留本地修改。

- 用户指定分工时遵循其决定，其他情况由 Dolina 主智能体按预计总用时自主分工。不要在技能、斜杠命令、工具描述或运行回执里固定人数、阶段或主智能体亲自编写的范围。主技能只保留决策依据和按需索引。参考文档逐个加入清单，装配和升级后对照实际安装的技能目录，含 references 子目录。用 `node script/check-installed.mjs <装配目录> <实际安装目录>` 核对同一发行包的清单和全部声明文件。
- 改动账号和调度时，用 `test/project-preparation.test.mjs`、`test/device-guard.test.mjs` 和 `test/run-targets.test.mjs` 验证单账号兼容、别名隔离、并行期间两端真实重叠、共享数据冲突、撤回和恢复、失败侧隔离及统一验收。不要用进程数、耗时或命令行参数替代实际重叠证明。检查本机账号文件、运行摘要和报告都不会向其他项目传递凭据。

- 用例清单和主动发现由插件负责。宿主不解释业务名或执行项目脚本。对照斜杠命令、随包技能、预检结果和诊断建议，验证已有授权直接执行，要求先审或缺决定时才提方案。检查待审部分取消后文件不变、通过后生成可复跑清单。检查经验隔离、调试不进入首页与正式统计、双端必验项不能互相补齐、数据恢复失败时暂停普通写入，保留核验和已授权的恢复通道。
- 已获授权的测试数据增删改、删除确认和本次残留清理由 Agent 主动完成，不能因为动作是删除就要求用户操作或再次授权。区分普通写入、只读核验和原运行恢复。清理前核对账号、环境、平台、应用、原始状态和目标归属，回读一致再释放保护。结果未知先查状态，不盲目重放。修改这条链路时同时检查斜杠命令、随包技能、错误提示、工具参数、运行服务、测试工程 kit 和既有工程副本。用 `test/device-guard.test.mjs` 和 `test/run-targets.test.mjs` 覆盖授权删除、断线后主动清理、错误身份、归属不明、已清理、回读失败和解锁。
- macOS 上验证真实模型时，先装配服务包，设置 `TESTLAB_QA_PACKAGE` 为装配目录的绝对路径、`PG_TEST_SECOND` 为已配置的 Magpie 模型 ID。切到 Dolina 根目录运行 `node dev/verify-shared-models.mjs --live --authorized`，按需在末尾指定引擎。该检查使用独立项目、本地回环接口和真实 Playwright，测试程序只为当前临时环境批准一次会话访问。核对没有重复提问、首次删除返回 503 后先回读再重试、最终数据恢复且调试报告通过。用 `--review-accept` 和 `--review` 分别检查要求先审时同意和取消的路径。测试程序代答审核，不接触业务账号。
- 验证 Dolina 自主修复时，沿用上述隔离环境，运行 `node dev/verify-shared-models.mjs --live --repair pi`。真实模型先用原用例试跑，再自行修复并复测。核对同一检查项先失败后通过、原断言和清单不变，另用随机记录验证修复。此项使用只读回环接口，不代表双端真机已通过。
- 人工操作用 `lab.waitForUser` 绑定检查与截止时间。数据加载后用 `lab.precondition` 核对数量或状态，前置条件不计入业务断言。
- 验证弹窗规则、设备复用和长流程中每次操作前的锁屏检查。工具结果每步附当前画面。对授权的测试应用和测试账号，不依据登录、验证码、支付等页面文字拦截操作、遮挡控件、跳过截图或停止回放。只有用例显式标记的片段或用户关闭截图才跳过。用 `test/run.test.mjs` 验证全程截图、`lab.sensitive` 片段和日志。

## 设备与网络

- 修改设备页时，运行 `cargo test --locked -p testlab-ui --features ui-test` 和 `node --test test/physical-phones.test.mjs`。验证进入设备页时获取在线真机画面，登记成功后只自动截取新登记的在线真机一次，普通轮询不触发截图。真机预览只在当前设备页内存中保留，离页丢弃。另测锁屏失败、手动重试和放大预览。运行 `node --test test/unregister-phone.test.mjs`，用隔离数据验证真机移除的界面确认、占用拦截、离线移除、预览清理和重新登记，保留其他项目与历史报告。
- 常规回归使用隔离环境与临时证书，保留日用代理和设备信任设置。用模拟凭据存储验证根证书跨重启复用、到期更新和损坏保护。核对 macOS 钥匙串、Windows 本地凭据和 Linux Secret Service 的配置。
- 用回环代理覆盖扫码配置页、证书验证、项目和团队隔离、报文脱敏、步骤归属。验证多网卡匹配、识别失败手填、运行前检查和单次跳过。保持用例原有设备和应用选择规则，检查报告的当前步骤与整次运行筛选，未归属的请求也应可查。
- 受托配置真机时按[真机网络采集说明](README.md#设备网络采集)分开核实手机访问、HTTPS 验证和目标应用的报告证据。覆盖浏览器拒绝用户 CA 后换用正常校验证书的客户端重试，核对验证地址与应用请求的错误归属。临时验证应用仅在授权范围内使用，验后确认卸载。

## 装配与升级

- 使用 Node 24–26 和已缓存的 Rust 依赖。首次开发或依赖锁变化时执行 `npm ci` 和 `npm ci --prefix team --include=dev`。MySQL 集成测试只使用独立的临时本机数据库，运行前核实测试配置。
- 源码回归运行 `npm test`。独立服务包先执行 `node script/build-native.mjs` 构建 release 版代理和 writer，再用 `node script/stage-native.mjs "$service"` 装配到尚不存在的绝对路径。检查两个程序的平台、权限及摘要，核对装配后的技能与源码一致。使用 `TESTLAB_STAGED_PLUGIN="$service" node --test test/network.test.mjs test/device-run.test.mjs test/run-targets.test.mjs` 验证装配包。交接用例还要指定 `TESTLAB_HANDOFF_BIN`。不要把 `packages/plugin` 当作已打包的服务。
- 完整桌面和写入交接联测运行 `bash script/check-desktop.sh`。macOS 上用 `bash script/check-package.sh` 验证打包与解包。
- 更新 Test Lab 前检查运行中的任务和网络采集。旧代理会让旧服务保持运行，空闲后先通过设备菜单停止采集，避免新版工作区连接失败。更新后核对签名、启用范围、项目服务和设备登记。用户需要继续采集时，按原范围恢复，核对地址和 CA 指纹。
