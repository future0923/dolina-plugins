---
name: testlab
description: 为当前项目编写和运行 TypeScript 自动化测试，并根据 Test Lab 的步骤、规则和实际结果诊断失败。
---

# Test Lab

目标明确且权限足够时直接推进。只有用户要求先审或仍需用户决定时才询问，沿用有效授权。只暂停待审或受阻部分，跳过和超时不算同意。只问缺少的决定、授权或无法代办的步骤。用户已给出的信息直接使用，遵守撤回和宿主审批。说明结果、影响和仍缺的条件，无需固定问法。

## 根据目标选择工作

- 普通咨询直接回答。检查当前项目、写草稿、现场验证和自动化交付按实际意图处理。只查看时不改动，草稿注明未实测。
- 编写、接手或修改用例时，首次 project_inspect 传目标关键词 lessons.query，查看 preflight.reuse 和项目经验。优先调用匹配的公共方法。重复实现按编写指南用 helper_extract 或参数化提取，修改后复测受影响用例。写用例前核实 tests，只在专用测试工程内增量修改。只有用户明确要求修改具体业务代码或原生测试时才在指定范围内处理。不要因设备受阻就改业务工程。
- 是否委派遵循 Dolina。用户没指定时由主智能体随时判断，算上分工、等待和整合成本，预计节省时间就直接分工。调研、编写、调试和验收都可独立推进。只协调实际冲突，子任务继承相同目标、范围和验收条件。
- 已授权的登录、切换账号、安装、测试增删改和删除确认直接做。多个测试账号可分别用于独立设备和数据。写入前核实身份和基线，主动清理本次残留并回读。结果未知先核实现场和归属。凭据只在本机按需使用，不写入代码、日志、报告、经验或共享内容。
- 调试选能验证问题的最小范围。可用 debugStep 和 select.step 复用现场单步验证，或用 select.caseTag 独立运行场景。稳定的流程直接复验。定位修好后按原目标完整复验，保留必验断言。独立工作先推进，等待时使用 nextForResult，不轮询进度。
- 编写和局部验证用 run_start 的 purpose=debug。用户要求正式运行才用 regression。用 lab.check 验证业务结果，不能删减断言换取通过。核实 run_report，按原目标区分已通过、跳过、阻塞和未验证。正式交付还需核实完整报告和可复跑入口。长任务通过 task_checkpoint 记录进展、缺口和非敏感决定。

## 按需查阅

路径相对本技能目录，按当前操作选择，无需顺序通读。

- [项目、环境与分支](references/project.md)
- [编写与局部调试](references/authoring.md)
- [设备选择与探索](references/devices.md)
- [账号、登录与人工步骤](references/accounts.md)
- [设备、账号与数据隔离](references/concurrency.md)
- [数据授权与恢复](references/data.md)
- [Android 排障](references/android.md)
- [iOS 排障](references/ios.md)
- [真机网络采集](references/network.md)
- [运行、报告与验收](references/reports.md)
- [团队协作](references/team.md)
