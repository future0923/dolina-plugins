# Dolina Test Lab 原生插件总体设计

2026-12-13 · Rust + GPUI 目标设计。[桌面模块](../desktop-module.json)与 Node 服务由[发行脚本](../script/package-desktop.sh)装配为独立签名的 `.dolina` 包。宿主通过共享 SDK 加载本仓库的页面。独立 Rust 库已通过宿主读取隔离报告、按引用找回断言和截图，并按仓库分别锁定提交。本文定义产品与服务边界，[实施规格](TEST_LAB_IMPLEMENTATION.md) 定义迁移任务，[原生 SDK](../../../../Dolina/docs/PLUGIN_NATIVE_SDK.md) 定义通用能力。折叠的旧版设计只作兼容参考。

Test Lab 让项目 Agent 主导测试工作。用户用自然语言说明要测什么，Agent 读需求和 App 源码，在真实设备上探索，把测试写成项目里可审查、可独立运行的代码，再启动运行、读报告、诊断失败。插件负责设备与 agent-device 管理、测试运行、证据采集、历史记录、报告和权限。当前独立回归只执行已保存的代码，不调用模型。

**核心产品原则**　遇到意外时，分别判断是否存在产品缺陷、能否恢复现场、哪些检查可以继续。主动处理可恢复的阻塞，保留产品问题的证据，继续独立检查，验证并沉淀用例改进。完整流程和分工见[智能执行、异常恢复与用例完善总览](TEST_LAB_RECOVERY_OVERVIEW.md)。当前能力边界、运行中引入 Agent 的条件和验收场景见[异常判断、恢复与用例完善](TEST_LAB_RECOVERY.md)。开发接续见[实施路线与进度表](TEST_LAB_RECOVERY_PLAN.md)。

## 0. 读者先看这里

| 决策 | 现有实现 | 目标 |
|---|---|---|
| 页面归属 | 本仓库中的 [testlab-ui](../crates/testlab-ui/src/lib.rs)，通过宿主 SDK 挂载 | `plugins/testlab` 持有 GPUI 视图、菜单、对比、卡片和领域路由 |
| 谁决定测什么 | 当前对话的 Agent 读技能并调用工具 | 沿用，工具由插件公开，权限和项目由宿主注入 |
| 谁持有运行 | `dist/testlabd.mjs` 中继与 `dist/server.mjs` 服务 | 可脱离窗口的 Rust 运行服务，按需启动，按项目独占写入 |
| 如何执行 | TypeScript 用例、Playwright Test、agent-device | 保留测试工程和驱动。在本地查历史无需 Node，执行或探索时才启动需要的进程 |
| 谁调度 | 宿主计划与插件 `jobs.*` 适配器 | 共用原生任务接口，按计划独立授权，回归不调用模型 |
| 如何发布 | 发行方按目标客户端的 SDK 构建插件，用户直接安装签名包 | SDK 兼容时，界面和服务可随插件独立升级。测试套件、驱动与远端服务各自锁版本 |
| 如何回退 | 现有 SQLite、附件及历史引用 | 保持 ID，先兼容读，再交接唯一写者，最后移除旧模板 |

## 1. 产品决定

1. 用户从任一对话项目说明业务目标。Agent 检查已有用例和工程，按可观察结果选择接口、UI、流程或组合，说明缺少的条件。用户无需选测试类型，也无需手填项目路径或运行 ID。
2. 项目主目录、附加目录和明确选择的分仓目录分别识别。一个对话项目可绑定多个业务仓库和一个测试工程。角色映射按对话所属项目保存。已有测试仓库不强制搬迁。
3. 用例代码由 Agent 在本机工作副本生成，可审查、可独立回归。团队模式通过[团队 MySQL](TEST_LAB_MYSQL.md) 共享测试代码、规则、编排和结构化报告，无需另建用例 Git 仓库。iOS 和 Android 共用 agent-device。接口用 Playwright request。UI 自动化和跨端流程沿用同一套步骤、断言和证据协议。工具版本按实测兼容矩阵锁定。
4. 只读报告、对比、定位、历史引用和已保存截图由 Rust 数据层读取。设备连接、安装依赖、构建、调用外部系统及数据删除必须按各自风险授权。业务源码默认只读，本轮迁移不修改 Demo Shop。
5. 使用现有对照数据作为回归夹具。界面保持原型交互，禁止将优惠金额、平台、应用名、仓库名或测试编号写成通用分支。

## 2. 用户怎么用

### 2.1 从零接入

| 步骤 | 用户看到什么 | 背后发生什么 |
|---|---|---|
| 启用插件 | 在已包含可信原生库的版本中打开测试入口。查看环境检查、缺失项和修复动作 | 读取已保存状态，用户发起检查时按需探测 Node、Xcode、SDK 和驱动。旧包独立安装流程仅用于兼容 |
| 识别工程 | 在业务项目的对话中直接提出测试目标。分仓或候选冲突时从卡片选择 | `project_inspect` 检查工程，需要新建时经授权调用 `project_init`，按项目保存绑定 |
| 构建 App | 运行卡显示两端构建进度和产物 | `run_start` 携带源码版本，服务在隔离目录使用命令行构建，按完整输入缓存制品 |
| 补可测性 | Agent 列出缺少稳定标识的控件和建议 | 优先使用稳定的可访问性标识和测试标签。默认只读业务源码，修改需另行授权 |
| 第一条用例 | 见 2.2 | |

### 2.2 一次完整的测试任务

> “验证新用户首单券抵扣 10 元。两端都测，核对页面和订单接口。失败的话告诉我差异最早出现在哪一步。”

| 时刻 | 用户看到什么 | Agent 和插件做什么 |
|---|---|---|
| 确定期望 | Agent 引用需求原文，写出规则 `COUPON-001` 的期望样例表 | Agent 从禅道需求或用户提供的文档取依据，写入 `rules/coupon.md`。依据冲突且会影响期望时，只问这一个问题，规则标记为待确认也能继续探索 |
| 探索 | 对话里出现探索卡片，显示当前设备截图、Agent 的每步动作和页面变化 | `explore_start` 占用 iOS 模拟器，安装构建产物，建立 agent-device 会话。Agent 读快照，按元素引用点按、输入，核对页面 |
| 写代码 | 工作副本出现 `tests/flows/first-order-coupon.spec.ts`、`pages/checkout.ts` 和数据工厂的 diff | `explore_export` 把探索轨迹整理成带定位器和等待条件的代码草稿，Agent 加上数据准备、断言和清理 |
| 独立运行 | 同一运行卡显示 iOS 和 Android 的独立进度 | `run_start` 返回 runId。执行器准备设备、启动 Playwright Test，报告器传回事件和附件。回归不调用模型 |
| 看到失败 | 卡片显示 Android 通过，iOS 失败。规则期望 1000 分，接口返回 1000 分，iOS 页面显示 ¥9.00 | 页面值和接口值都作为观察值保存。继续执行前提仍成立的独立检查，标记受影响的未执行项 |
| 追问 | 用户点失败步骤的“从这里追问”，问“差异从哪来” | 输入框带上 runId、stepId 和证据引用。Agent 读截图、页面树、iOS 金额格式化代码，按订单号查 Splunk 日志，结论区分已验证事实和推断 |
| 处理 | Agent 生成缺陷摘要或已有 Bug 的备注草稿 | 写禅道前必须经用户确认。新建 Bug 需要另外的提供方能力。新运行可引用旧运行作为对比基准 |

### 2.3 日常用法

- **只测接口。** “给优惠券接口补边界测试。”Agent 读 OpenAPI 文档，生成类型化客户端和参数化用例，运行时无需设备。
- **只测页面交互。** “测一下结算页的券选择弹窗。”
- **跨系统流程。** 造数、App 操作、后端核对、数据库只读核对、清理写在同一个测试里。
- **定时回归。** Dolina 自动化每晚跑回归，不调用模型。在自动化记录里查看各端结果，诊断时另行授权 Agent。
- **App 改版后。** “这次 iOS 改了结算页，哪些用例要跑？”Agent 用用例与页面、规则的映射，结合 App 仓库的 diff，给出最小复跑集合。
- **CI 失败后。** 用户把 CI 产出的结果目录导入 Dolina，Agent 像分析本地运行一样分析它。

## 3. 总体架构

```mermaid
flowchart LR
    A[对话 Agent] -->|工具| R[宿主路由和授权]
    T[自动化计划] -->|任务| R
    V[Test Lab GPUI 页面与卡片] -->|命令| R
    R --> P[插件 Rust 操作处理器]
    P --> Q[只读报告仓储]
    P --> D[按需启动的 Rust 运行服务]
    Q --> DB[(项目数据库与附件)]
    D -->|唯一业务写者| DB
    D --> E[构建 安装 设备租约]
    D --> W[Playwright Test]
    W -->|Node SDK| M[agent-device]
    W --> H[接口服务]
    M --> I[iOS 或 Android]
    W -->|报告器| D
    D --> F[宿主任务订阅]
    F --> V
```

### 3.1 四条路径

| 用户意图 | 插件动作 | 会启动什么 |
|---|---|---|
| 浏览历史、对比、查看证据 | 查询一次只读投影，点开证据再取附件 | 目标只有本地 Rust 读路径，不拉起测试套件、agent-device 或模型 |
| 运行接口用例 | 校验工程与环境，申请运行，启动 Playwright | 只用接口夹具，不准备移动设备 |
| 探索或运行移动端 | 按仓库解析提交，构建或复用已验证制品，租设备，安装后执行 | 仅启动所选平台需要的工具。探索可无 Playwright 用例 |
| 到点回归 | 计划复核冻结的预设、授权和版本策略，走同一执行核心 | 不开对话，模型诊断为独立的可选动作 |

### 3.2 举例说明如何自动选用例

用户说「测一下首单满 50 减 10，核对接口返回、双端结算页和下单后的订单」。Agent 先找规则、金额单位和可测账号。若接口或 UI 缺失，报告该层未覆盖。测试数据按平台和尝试隔离，每个账号只消费一次首单资格。

| 层级 | 输入与执行 | 必须交付的证据 |
|---|---|---|
| 接口 | 已知首单资格，金额 5000 分，查询计价 | 脱敏请求摘要、返回金额、资格与规则版本 |
| UI | iOS 和 Android 各自进入结算页，提交前截图 | 当次截图与同一步的优惠 1000 分、应付 4000 分断言，不能只读接口值 |
| 流程 | 提交、保存订单号、按该订单号回查，独立清理 | 提交响应、查询响应、订单金额、可核实的订单数与清理状态 |

金额是此例夹具，实际期望来自被审核的规则。对比时先按逻辑用例再按平台、尝试和步骤定位。失败侧定位第一处业务失败或阻塞点，通过侧定位相关已通过断言。登录超时不能显示另一端的结算截图。无共同稳定键时让用户选，禁止猜测。

**数据关系。** 一条业务规则可以由多条用例验证。一条用例可以在多个平台项目（`ios`、`android`、`api`）中运行。一次运行固定代码版本、App 构建、设备、环境和数据。报告既能按运行看，也能按规则看各平台结果。

## 4. Agent 主导的工作方式

### 4.1 技能内容

技能主文件控制在 Agent 一次能读完的长度，细节放参考文档，Agent 按需读取。

| 文件 | 内容 |
|---|---|
| `SKILL.md` | 工作流程、工具使用顺序、必须问用户的情形、禁止事项 |
| `references/project-setup.md` | 从零搭工程、读 App 源码填配置、可测性修改规范 |
| `references/writing-tests.md` | 套件 API、页面定义、定位器优先级、等待、数据工厂、清理、规则引用、代码风格 |
| `references/exploring.md` | 快照格式、元素引用、过期快照处理、结果未知的动作怎么核对、探索预算 |
| `references/api-and-flows.md` | 从 OpenAPI 生成客户端、参数化、异步轮询、跨系统流程、数据库只读核对 |
| `references/triage.md` | 失败分类、证据读取顺序、Splunk / QueryCraft 查询方式、Bug 草稿格式、写外部系统前确认 |

### 4.2 工作流程

1. **取得依据。** 读需求、禅道条目、接口文档和 App 源码。期望写进 `rules/` 下的规则文件，附来源。依据缺失时规则状态为 `pending`，断言结果在报告里标为“期望待确认”。
2. **选测试层级。** 计算和边界优先放接口测试。显示格式、交互反馈、系统权限弹窗放 UI 测试。跨端一致性选少量完整流程。Agent 在对话里说明本次选了什么、覆盖什么。
3. **探索。** 陌生页面先探索，已经有页面定义的直接写代码。探索有动作数和时长预算，到预算后保存现场和待验证问题。
4. **写代码。** 从探索导出的草稿出发，补齐数据准备、等待、断言和清理。共用的操作提取到 `screens/`、`data/`、`flows/`。
5. **独立验证。** 用新数据从干净初始状态运行已保存的代码。探索成功、运行完成、断言通过分开记录。
6. **诊断与修订。** 失败先分类，再修。定位器和等待的修改属于测试修订，期望值的修改必须改规则文件并附新依据，产品缺陷生成 Bug 草稿。

### 4.3 Agent 不能做的事

- 为了让测试通过而修改规则期望，除非用户给出新依据。
- 把单次重试通过记为稳定通过。报告里记为“重试通过”，多次同条件样本才计算不稳定率。
- 未经用户确认写入禅道、发送消息或修改共享环境配置。
- 在 `allowWrites: false` 的环境发写请求。
- 绕过 Test Lab 直接操作已被租用的设备。

### 4.4 AI 能力清单

| 能力 | 输入 | 输出 |
|---|---|---|
| 工程搭建 | App 源码、构建脚本 | `testlab.config.ts`、目录骨架、首个冒烟用例 |
| 可测性改造 | 待测页面源码、探索快照 | App 仓库里补 accessibility identifier / testTag 的 diff |
| 探索转代码 | 探索轨迹 | 页面定义、用例代码、数据工厂 |
| 接口用例生成 | OpenAPI / 已有客户端 / 抓到的请求样例 | 类型化客户端、参数化用例 |
| 定位修复 | 失败时的页面树、原操作意图和候选元素 | 在授权范围内验证并保存测试代码改动，用户要求先审时先交审。保留变更和复验依据 |
| 影响分析 | App 仓库 diff、用例与页面和规则的映射 | 最小复跑集合 |
| 覆盖缺口 | 规则 × 平台 × 用例矩阵 | 缺失用例清单和补写建议 |
| 失败诊断 | 报告、截图、页面树、设备日志、接口记录、Splunk、数据库 | 分类结论、证据引用、Bug 草稿 |

## 5. 测试工程规范（从零搭建）

### 5.1 目录

```text
shop-tests/
├── package.json                 # @dolina/testlab、@playwright/test、agent-device 固定版本
├── testlab.config.ts            # 唯一配置入口，内部生成 Playwright 配置
├── rules/                       # 业务规则，带 ID、来源、期望样例
│   └── coupon.md
├── screens/                     # 页面定义，两端定位器写在一起
│   └── checkout.ts
├── api/
│   ├── openapi/                 # 接口文档快照
│   └── clients/                 # 由文档生成的类型化客户端
├── data/                        # 数据工厂，每个工厂自带清理
│   └── users.ts
├── flows/                       # 可复用的业务步骤，例如登录、加购
├── tests/
│   ├── ui/
│   ├── api/
│   └── flows/
├── .testlab/                    # 本地缓存，已在 .gitignore
└── .gitignore
```

### 5.2 配置

```ts
// testlab.config.ts
import { defineTestLab } from "@dolina/testlab/config";

export default defineTestLab({
  apps: {
    shop: {
      ios: {
        source: "../shop-ios",
        build: { project: "Shop.xcodeproj", scheme: "Shop", configuration: "Debug" },
        bundleId: "com.demo.shop",
      },
      android: {
        source: "../shop-android",
        build: { gradleTask: ":app:assembleQaDebug", output: "app/build/outputs/apk/qa/debug/app-qa-debug.apk" },
        appPackage: "com.demo.shop",
        appActivity: ".MainActivity",
      },
    },
  },
  environments: {
    local: { baseURL: "http://127.0.0.1:4010", allowWrites: true },
    qa: {
      baseURL: "https://qa-api.demo.internal",
      allowWrites: true,
      secrets: { apiToken: "secret:qa/api-token" },
      databases: { orders: { driver: "mysql", url: "secret:qa/orders-readonly-url" } },
      logs: { splunkIndex: "shop-qa" },
    },
  },
  devices: {
    "ios-sim": { platform: "ios", kind: "simulator", model: "iPhone 17", os: "27.2" },
    "android-emu": { platform: "android", kind: "emulator", avd: "TestLab_Pixel_API_36" },
  },
  projects: [
    { name: "api", testDir: "tests/api" },
    { name: "ios", testDir: "tests", testIgnore: "tests/api/**", app: "shop", device: "ios-sim" },
    { name: "android", testDir: "tests", testIgnore: "tests/api/**", app: "shop", device: "android-emu" },
  ],
  evidence: { screenshot: "every-step", pageSource: "on-failure", video: "retain-on-failure", deviceLog: "on-failure" },
  redact: { headers: ["authorization", "cookie", "set-cookie"], fields: ["password", "token", "idCard"] },
});
```

- `secret:` 引用在本机由 `testlabd` 从 Dolina 插件密钥（钥匙串）读取，在 CI 读同名环境变量 `TESTLAB_SECRET_QA_API_TOKEN`。仓库里不出现明文。
- `defineTestLab` 生成 Playwright 配置。平台项目的并发数等于本次分到的设备数。
- 用例用标签 `@ios`、`@android`、`@smoke` 选择平台和集合，用例 ID 是文件路径加标题的稳定哈希，改名时可用 `lab.id("COUPON-FLOW-01")` 固定。

### 5.3 规则文件

```md
---
id: COUPON-001
title: 新用户首单券抵扣 10 元
source: zentao:story/1234
status: confirmed
---

新用户首次下单，商品金额满 50 元时自动使用首单券，抵扣 1000 分。

| 场景 | 商品金额（分） | 期望抵扣（分） | 结算页展示 |
|---|---|---|---|
| 满足门槛 | 5000 | 1000 | ¥10.00 |
| 刚好未满 | 4999 | 0 | 不显示优惠行 |
```

- `status` 取 `confirmed` 或 `pending`。
- 用例用 `lab.rule("COUPON-001").examples()` 读样例表做参数化。
- 每次运行记录规则文件的内容哈希，对比报告会标出期望变化。

### 5.4 页面定义

```ts
// screens/checkout.ts
import { defineScreen } from "@dolina/testlab";

export const checkout = defineScreen("checkout", {
  discount: { ios: "~checkout.discount", android: "~checkout.discount" },
  payable: { ios: "~checkout.payable", android: "~checkout.payable" },
  submit: { ios: "~checkout.submit", android: "~checkout.submit" },
  orderNo: { ios: "~order.number", android: "~order.number" },
});
```

定位器按 id、label、text 选择可见且唯一的值。每次动作前重新解析。

### 5.5 测试套件 API

| 夹具 | 主要方法 | 自动记录 |
|---|---|---|
| `lab` | `step(name, fn)`、`observe(label, value, { source, unit })`、`check({ rule, label, expected, actual, unit })`、`correlate(key, value)`、`rule(id)`、`attach(name, data)` | 步骤开始结束、观察值、结构化断言（软断言，失败不中断后续核对）、关联键 |
| openDevice | tap、fill、clear、waitFor、isVisible、launch、terminate、close | 用 screenshot 生成 PNG 并交给 Playwright 附件 |
| `api` | Playwright `APIRequestContext`，已带环境 `baseURL` 和认证。`api.clients` 是生成的类型化客户端 | 方法、路径、状态、耗时、脱敏后的请求和响应摘要、traceId |
| `data` | `create(factory, args)` | 创建的资源登记到运行，测试结束按逆序清理，清理结果单列 |
| `db` | `query(name, sql, params)`，只读连接 | 查询语句、参数、行数，结果按需摘要 |
| `env` | 当前环境配置与已解析的密钥 | 只记录环境别名 |

### 5.6 示例用例

```ts
// tests/flows/first-order-coupon.spec.ts
import { test, expect } from "@dolina/testlab";
import { checkout } from "../../screens/checkout";
import { newUserWithCart } from "../../data/users";
import { loginAndOpenCart } from "../../flows/cart";

test("新用户首单券抵扣 10 元 @ios @android @smoke", async ({ app, api, data, lab }) => {
  const [example] = lab.rule("COUPON-001").examples({ 场景: "满足门槛" });

  const user = await lab.step("准备新用户和购物车", () =>
    data.create(newUserWithCart, { amountCents: Number(example["商品金额（分）"]) }),
  );

  await lab.step("登录并进入结算页", () => loginAndOpenCart(app, user));

  const page = app.screen(checkout);
  const shown = await lab.step("读取结算页优惠", async () =>
    lab.observe("结算页优惠", await page.read("discount"), { source: "ui" }),
  );

  const orderNo = await lab.step("提交订单", async () => {
    await page.tap("submit");
    return lab.correlate("orderNo", await page.read("orderNo", { timeout: 15_000 }));
  });

  const order = await lab.step("查询订单接口", async () => {
    const response = await api.get(`/orders/${orderNo}`, { headers: { "x-user-id": user.id } });
    await expect(response).toBeOK();
    lab.correlate("traceId", response.headers()["x-trace-id"]);
    return response.json();
  });

  await lab.step("按规则核对", async () => {
    lab.check({ rule: "COUPON-001", label: "结算页展示", expected: example["结算页展示"], actual: shown });
    lab.check({ rule: "COUPON-001", label: "订单抵扣", expected: Number(example["期望抵扣（分）"]), actual: order.discountCents, unit: "分" });
  });
});
```

同一份代码按项目分别在 iOS 和 Android 运行。两端各自用新建的用户，互不影响首单资格。

### 5.7 数据工厂

```ts
// data/users.ts
import { defineFactory } from "@dolina/testlab";

export const newUserWithCart = defineFactory({
  name: "新用户和购物车",
  async create({ api, lab }, { amountCents }: { amountCents: number }) {
    const user = await (await api.post("/test-support/users", { data: { type: "new" } })).json();
    lab.correlate("userId", user.id);
    await api.post(`/test-support/users/${user.id}/cart`, { data: { amountCents } });
    return user;
  },
  async cleanup({ api }, user) {
    await api.delete(`/test-support/users/${user.id}`);
  },
});
```

创建请求超时的时候，工厂先按关联键查询资源是否已经生成，再决定是否重试，避免重复造数。

### 5.8 接入真实业务 App

1. 在测试仓库配置里加 App 源码路径和构建方式，Agent 读源码补全。
2. Agent 跑冒烟用例（启动、登录、首页可见），确认构建、安装、会话都通。
3. 按要测的需求补可测性标识，修改提交到 App 仓库，走正常代码审查。
4. 测试环境需要能造数。后端没有测试专用接口时，数据工厂改用已有业务接口加测试账号，报告注明数据来源。


#### 当前可用的指定源码版本运行

在独立测试工程根目录创建 `testlab.sources.json`。每个 App 配置本机 Git 仓库位置和各平台的构建目录、命令、产物及应用标识。构建命令是参数数组，目录相对检出的仓库，产物相对构建目录。例如：

```json
{
  "apps": {
    "shop": {
      "repository": "../shop",
      "ios": {
        "directory": "ios",
        "command": ["xcodebuild", "-project", "Shop.xcodeproj", "-scheme", "Shop", "-configuration", "Debug", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", "out", "build"],
        "artifact": "out/Build/Products/Debug-iphonesimulator/Shop.app",
        "appId": "com.example.shop"
      },
      "android": {
        "directory": "android",
        "command": ["./gradlew", ":app:assembleDebug"],
        "artifact": "app/build/outputs/apk/debug/app-debug.apk",
        "appId": "com.example.shop"
      }
    }
  }
}
```

Dolina 选中的测试工程决定从哪里读取配置。若测试和业务代码共用一个 Git 仓库且测试工程位于仓库根目录，`repository` 可填 `"."`；分开的仓库填写业务源码的本地目录。已有本地仓库无需提供远程地址。当前构建读取本地已有的 Git 对象，不会自动 clone 或 fetch 远程分支。

对话可以直接说“用 shop 的 v1.2.0 构建 iOS 和 Android，跑登录回归”。Agent 从 `project_inspect.sourceApps` 获取 App 名称，并在已有的 `run_start` 请求中提供 `source: {"app":"shop","revision":"v1.2.0"}`。本机 Git 可以解析的分支、标签和提交均可使用。iOS 模拟器及 Android 设备分别由运行环境的 `TESTLAB_IOS_UDID` 和 `TESTLAB_ANDROID_SERIAL` 指定。Android 需要 Android SDK build-tools 与 platform-tools。

服务在入队时解析提交，在持有设备租约期间从独立检出目录构建和安装。iOS 检查 bundle ID、已安装应用的可执行文件及 Info.plist；Android 检查 APK 包名并拉回设备上的 APK，比对 SHA-256。校验失败时结束运行。失败重跑沿用原提交和构建配置。原生报告摘要显示 App、请求版本及短提交号；`run_report.run.source` 和 HTML 报告里的 Metadata 提供完整提交及两端的实际安装版本和摘要。

支持按平台分别选择本机 Git 仓库，产物为 iOS 模拟器 .app 和 Android 单 APK。请求的版本至少要被一个目标仓库解析。其他缺少该引用的仓库取各自当前 HEAD，报告按平台显示实际提交。团队版的源码路径和构建配置留在本机。每次按提交重新构建，Xcode 和 Gradle 可使用各自的依赖缓存。第 8.4 节所述跨运行成品缓存为后续设计。

## 6. 平台与驱动

### 6.0 当前发行包的 Node 环境

[运行时协议与缓存](../../../../Dolina/docs/PLUGIN_NODE_RUNTIME.md) · [移动测试](TEST_LAB_DEVICE.md) · [成品验收记录](../../../../Dolina/docs/PLUGIN_INTEGRATION_REVIEW.md#2026-12-12-宿主管理-node-和插件分发回归)

从 0.2.3 起，**Dolina 提供共享 Node 运行时，Test Lab 管理自己的驱动，测试工程管理用例依赖。** 仅运行接口测试时无需下载 agent-device。旧宿主会拒绝带 `runtime` 的清单，先升级客户端，再从插件页更新服务包。

| 层级 | 实际行为 |
|---|---|
| 客户端 | [清单](../packages/plugin/dolina-plugin.json)声明 `runtime.node` 为 `>=24 <27`。双插件 macOS arm64 发行包使用完整的官方 Node 及 npm。发行预检要求 npm 10 以上 |
| MCP 和计划 | [宿主运行时管理](../../../../Dolina/crates/dolina/src/plugins/node_runtime/mod.rs)优先使用满足范围的随包 Node，其次复用已验证缓存，必要时准备宿主信任的匹配版本。Node 声明生效时不回退到用户系统 PATH。子进程优先使用同目录程序，不改全局环境 |
| 项目服务 | [中继](../packages/plugin/dist/testlabd.mjs)按项目和配置目录找到服务。对话、页面和计划可复用同一项目的服务。页面读取也可能启动它。客户端断开且任务、驱动准备、设备探索、同步等都空闲时，[服务](../packages/plugin/dist/server.mjs)延迟约 1.5 秒退出。执行器使用 `process.execPath` 启动 Playwright。共享 Node 程序文件不会合并插件进程、授权或项目数据 |
| 依赖 | 运行器来自当前测试工程的 `node_modules`。新工程模板声明 Playwright Test 1.65.2、agent-device 0.22.4 与本地 kit。团队副本另行核对摘要、授权安装，详见[团队使用说明](TEST_LAB_MYSQL.md)。项目依赖可以不同，当前不按项目自动切换 Node 版本 |
| 手机驱动 | 发行包携带版本锁，首次移动测试按需安装驱动。用户仍需对应平台的 SDK、设备与测试账号。需要时可从环境检查安装 Android 镜像 |

### 6.1 agent-device 管理

详见[设备运行与探索](TEST_LAB_DEVICE.md)。插件的环境检查和安装工具共用同一份[安装锁](../packages/plugin/dist/agent-device-lock.json)。探索与回归分别持有独立的 SDK 会话，租约覆盖启动、运行和回收。设备操作使用当前页面树中的唯一定位结果。

**待实现**

- 按运行归档驱动日志并加入报告附件。
- 统一 `devices.<名称>.remote` 云设备地址映射、租约和证据采集。
- 按测试文件复用 设备会话，并允许逐项配置 App 重启和数据清理。
- 校验完整的 Xcode、SDK 和系统版本组合。当前 `doctor` 读取工具版本，精确匹配的部分为 agent-device。

### 6.2 iOS

| 环节 | 做法 |
|---|---|
| 模拟器 | `testlabd` 用 `simctl` 创建专用模拟器（名字前缀 `TestLab-`），只有自己创建的模拟器才会被重置或删除 |
| 构建 | `xcodebuild build -destination 'generic/platform=iOS Simulator'`，指定 `-derivedDataPath` 到插件缓存目录。缓存键包含源码树哈希（含未提交改动）、依赖锁文件、Xcode 版本、scheme 和配置 |
| 真机 | 需要开发签名和设备授权，单独验收 |
| 常用能力 | 深链启动、系统弹窗处理、定位模拟、推送模拟（模拟器）、录屏、系统日志按 bundle id 过滤 |

### 6.3 Android

| 环节 | 做法 |
|---|---|
| 模拟器 | 用 `avdmanager` 创建专用 AVD（前缀 `TestLab_`），`emulator` 无窗口启动。`emulator` 不在 PATH 时从 Android SDK 目录定位 |
| 构建 | 调 Gradle 任务，缓存键包含源码树哈希、Gradle 锁文件、变体 |
| 驱动 | agent-device。Compose 页面要求 App 打开 `testTagsAsResourceId`，Agent 在可测性改造中处理 |
| WebView | 需要调试版开启 WebView 调试。用例切换上下文由套件封装，目前未验收 |
| 真机 | `adb` 识别，用户在设备列表登记后才可租用 |
| 常用能力 | 深链、权限预授予、logcat 按包名过滤、录屏 |

### 6.4 接口自动化

- 纯接口用例属于 `api` 项目，不需要设备，可以在任何 CI 机器运行。
- Agent 从 OpenAPI 生成客户端，没有文档时从已有请求样例或 App 源码里的接口定义整理。
- 断言分开传输层（HTTP 状态）和业务层（订单状态、金额整数分值）。
- 异步结果用 `expect.poll` 设明确的间隔和总超时，报告保留最后一次观察值。
- 临时探查用 `http_request` 工具，结果可以作为写用例的依据，但只有写进代码的请求才能回归。

### 6.5 跨系统流程

| 步骤 | 输入 → 输出 | 失败处理 |
|---|---|---|
| 准备数据 | 环境、规则样例 → 用户、券、购物车 | 超时后按关联键核实，避免重复造数 |
| 操作 App | 用户、购物车 → 页面展示值、订单号 | 提交结果未知时先查订单是否存在 |
| 后端核对 | 订单号 → 接口金额、状态、traceId | 区分业务错误、超时、数据未就绪 |
| 数据库核对 | 订单号 → 只读查询结果 | 只用配置里的只读连接 |
| 规则核对 | 规则期望、页面值、接口值 → 每项断言结果 | 已取得的观察值全部保留 |
| 清理 | 本次创建的资源 → 每项清理状态 | 清理失败不覆盖测试结论，按运行 ID 可找回遗留资源 |

### 6.6 Web 页面（最终形态）

运营后台、H5 页面直接使用 Playwright 的 `page` 夹具，流程测试可以先在后台配置券，再到 App 验证。报告、证据、权限与移动端一致。

### 6.7 原生测试结果导入（最终形态）

团队以后另写的 XCTest、Espresso 用例由团队自行维护和运行，`run_import` 导入它们的 `.xcresult` 和 JUnit 结果，进入同一份历史和报告。

## 7. 工具契约

### 7.1 工具清单

当前 [`testlab.mobile` 清单](../packages/plugin/dolina-plugin.json)的 `contributes.tools.testlab` 声明如下。列出工具不表示 Agent 在任意项目都能发现或调用。实际可用集还要结合服务发现、项目、入口和权限。迁移时保留这些外部名称和输入输出样本，内部将其映射给 Rust 操作。

| 声明类别 | 工具 |
|---|---|
| `read` | `workspace_snapshot`、`network_status`、`network_list`、`network_detail`、`device_options`、`app_check`、`device_list`、`doctor`、`app_prepare_status`、`project_inspect`、`team_status`、`team_history`、`team_preview`、`team_reports`、`team_report`、`run_status`、`environment_check`、`artifact_get`、`run_report`、`run_list`、`explore_status`、`explore_export`、`project_list` |
| `execute` | `agent_device_prepare`、`app_prepare`、`app_prepare_cancel`、`project_init`、`source_target`、`source_bind`、`team_bind`、`case_discover`、`run_start`、`run_assist`、`runtime_configure`、`environment_repair`、`project_lesson_save`、`diagnosis_save`、`run_retry`、`run_cancel`、`project_forget` |
| `device` | `network_configure`、`device_manage`、`explore_start`、`explore_act`、`explore_control`、`run_navigate` |
| `external` | `http_mutate`、`http_request` |
| `destructive` | `diagnosis_delete`、`experience_clear`、`device_unregister`、`simulator_delete`、`iphone_prepare`、`artifact_purge`，另有 `device_manage` 的重置操作按参数提升风险 |

已声明 52 项。真机移除由设备页确认后调用 `device_unregister`。团队相关的工具见[团队说明](TEST_LAB_MYSQL.md#agent-能做什么)，其中 `team_bind` 只由测试页的用户操作调用。`case_list`、`case_history`、`run_compare` 和 `run_import` 等为原方案预留名称。当前对比页可读取两份报告完成计算。构建归入运行的源码选项，设备创建与重置由 `device_manage` 承载，结束探索使用 `explore_control`。以下细节为领域行为和目标字段，实际适配先回放旧服务样本。

### 7.2 探索

```ts
// explore_start 输入
interface ExploreStartInput {
  app: string;                 // 配置里的 App 名
  platform: "ios" | "android";
  device?: string;             // 配置里的设备名，缺省按平台选空闲设备
  environment: string;
  build?: "latest" | string;   // 构建 ID，缺省用最新缓存，没有就先构建
  launch?: { deepLink?: string; resetData?: boolean };
  budget?: { maxActions?: number; maxMinutes?: number };
}

// 快照
interface Snapshot {
  snapshotId: string;
  screen: { width: number; height: number; orientation: "portrait" | "landscape" };
  app: { foreground: string; activity?: string };
  elements: Array<{
    ref: string;                         // 例如 "e12"，只在本快照有效
    role: string;                        // button、text、textField、cell、image ...
    label?: string;
    value?: string;
    id?: string;                         // accessibility id 或 resource-id
    bounds: [number, number, number, number];
    enabled: boolean;
    locators: Array<{ value: string; strategy: string; unique: boolean }>;
    children?: number;                   // 折叠的子元素数
  }>;
  alerts: Array<{ title: string; buttons: string[] }>;
  screenshot?: { artifactId: string; image?: "inline" };
  truncated: boolean;                    // 超出节点上限时为 true，按当前探索协议获取后续快照
}

// explore_act 输入
interface ExploreActInput {
  sessionId: string;
  snapshotId: string;
  action:
    | { type: "tap" | "longPress" | "clear"; ref: string }
    | { type: "type"; ref: string; text: string; submit?: boolean }
    | { type: "swipe"; direction: "up" | "down" | "left" | "right"; ref?: string }
    | { type: "scrollTo"; text?: string; locator?: string }
    | { type: "back" | "home" | "relaunch" }
    | { type: "deepLink"; url: string }
    | { type: "alert"; button: string }
    | { type: "waitFor"; locator: string; state: "visible" | "gone"; timeoutMs: number };
  note?: string;                         // Agent 写下这步的目的，进入轨迹
}

// explore_act 输出
interface ExploreActResult {
  outcome: "done" | "stale" | "unknown";
  stepId: string;
  changes: string;                       // 页面变化摘要，例如 "进入 checkout，新增 3 个元素"
  snapshot: Snapshot;
}
```

- 快照默认只保留可交互元素和有文本的元素，上限 200 个，长列表折叠并给出数量。截图最长边缩到 1024 像素，可选在图上标出元素引用。
- `stale` 表示 `snapshotId` 已过期，结果里直接带新快照，Agent 重新选择元素。
- `unknown` 表示动作已发出但结果无法确认，例如点按后 App 崩溃重启。Agent 要先读新快照核对现场。
- `explore_export` 返回 TypeScript 草稿，包含用到的页面定义、按顺序的操作、每步之后实际生效的等待条件和 Agent 写的步骤说明。

### 7.3 运行

```ts
interface RunStartInput {
  requestId: string;                       // 去重键，同一项目内同键同参数返回原运行
  projects: Array<"api" | "ios" | "android" | string>;
  select?: { files?: string[]; grep?: string; tags?: string[]; caseIds?: string[]; failedOf?: string };
  environment: string;
  build?: "latest" | "rebuild" | string;
  repeat?: number;                         // 同条件重复次数，用于估算不稳定率
  retries?: number;
  baselineRunId?: string;
}

interface RunStartResult {
  runId: string;
  state: RunState;
  deduplicated: boolean;
  nextForResult:
    | { name: "run_status"; arguments: { runId: string; waitFor: "completion" } }
    | { name: "run_report"; arguments: { runId: string } };
}

interface RunStatusInput { runId: string; waitFor?: "events" | "completion"; afterSeq?: number; waitMs?: number }
interface CompletionResult { runId: string; state: RunState }
interface EventPage {
  state: RunState;
  progress: { total: number; passed: number; failed: number; flaky: number; skipped: number; running: number };
  events: Array<{ seq: number; at: string; kind: string; caseId?: string; stepId?: string; text: string }>;
  nextSeq: number;
}
```

`failedOf` 选择某次运行里失败的用例重跑。Agent 按启动或重跑回执的 `nextForResult` 取得最终结果。活动运行使用 `waitFor: "completion"`，命中已结束的去重请求时直接读取原报告。普通步骤事件不会唤醒该调用，运行结束或超时（默认 30 秒）返回 `CompletionResult`。省略 `waitFor` 时保留原有的事件游标语义，返回 `EventPage`。同一轮中已有对应运行卡时，正常的状态查询由卡片呈现。失败、被拒绝或没有对应卡片的查询仍在对话中显示。

### 7.4 报告

```ts
interface RunReport {
  run: { runId: string; state: RunState; trigger: "agent" | "user" | "automation" | "ci-import";
         commit: string; dirty: boolean; environment: string; startedAt: string; endedAt?: string };
  builds: Array<{ app: string; platform: string; buildId: string; sourceHash: string }>;
  devices: Array<{ name: string; platform: string; model: string; os: string }>;
  summary: { total: number; passed: number; failed: number; flaky: number; skipped: number; notRun: number };
  cases: Array<{
    caseId: string; title: string; project: string; file: string; line: number;
    result: "passed" | "failed" | "flaky" | "skipped" | "notRun";
    attempts: number; rules: string[];
    firstFailure?: {
      stepId: string; stepTitle: string; message: string; source: { file: string; line: number };
      kind: "assertion" | "locator" | "timeout" | "appCrash" | "setup" | "infrastructure";
      check?: { rule: string; label: string; expected: unknown; actual: unknown; unit?: string };
      evidence: string[];                  // artifactId 列表
      locatorCandidates?: Array<{ locator: string; label?: string; similarity: number }>;
    };
    observations: Array<{ label: string; value: unknown; source: "ui" | "api" | "db"; stepId: string }>;
    correlations: Record<string, string>;  // orderNo、traceId、userId ...
    cleanup: Array<{ resource: string; state: "done" | "failed" | "skipped" }>;
  }>;
  diagnoses: Array<{ caseId: string; category: string; verified: string[]; inferred: string[]; missing: string[]; by: string }>;
}
```

默认只返回失败和不稳定的用例详情，`include: "all"` 返回全部。附件只给 ID，图片和日志由 `artifact_get` 按需读取。

### 7.5 错误码

| 错误码 | 含义 | 结果里附带 |
|---|---|---|
| `SETUP_REQUIRED` | 环境缺依赖 | 缺项和对应的 `doctor` 修复动作 |
| `DEVICE_BUSY` | 设备被租用 | 持有者（本项目的运行或探索）、预计释放时间、可用的其他设备 |
| `SNAPSHOT_STALE` | 快照过期 | 新快照 |
| `ACTION_UNKNOWN` | 动作结果无法确认 | 新快照和最近日志 |
| `BUILD_FAILED` | 构建失败 | 错误摘要、完整日志附件 ID |
| `REQUEST_CONFLICT` | 同一 `requestId` 参数不同 | 原运行 ID |
| `ENV_WRITE_FORBIDDEN` | 环境禁止写请求 | 环境名 |
| `NOT_FOUND` | 运行、会话、附件不存在或不属于本项目 | 无 |
| `CONFIG_INVALID` | 配置校验失败 | 文件、行号、字段 |

业务断言失败属于正常运行结果，不作为工具错误返回。

## 8. `testlabd` 服务

### 8.1 进程模型

当前 Node 实现通过项目定位得到数据目录和本机端点。`server.mjs` 持有 `daemon.lock.sqlite` 写锁，`testlabd.mjs` 负责中继。旧版文档里「每用户一份主服务」和 `relay.mjs` 不是现有部署结构。

目标将业务运行、构建、设备和写入职责移到插件的 Rust 运行服务。以配置档和项目数据目录为实例边界，跨项目共用物理设备锁。启动前校验协议与数据库版本，连接已有实例或竞争锁。只有持锁者可清理旧端点。普通查看通过只读仓储直读本机快照。新的任务与后台写入通过命令端点发送给唯一写者。

- 运行服务与宿主独立。消息带协议版本、项目、请求、运行或租约标识、序号和截止时间。运行器只获授单次运行的事件上报能力，无权向其他运行写数据。
- 关闭页面不影响运行。退出主程序时仅经用户同意且能持久化恢复的运行可继续。无授权则进入可见的停止流程。最后一个任务、租约和连接结束后按空闲策略退出。
- 重新连接先检查任务句柄和最后提交的游标。执行进程提前退出且无结束事件时记录基础设施失败和清理结果。恢复过程不能重放下单、重置或其他外部写入。
- CI 使用相同版本的领域库与执行器，取消和退出码可独立于 GPUI 处理。CI 结果导入是后续能力。

### 8.2 运行状态

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> building
    building --> preparing
    queued --> preparing
    preparing --> running
    running --> collecting
    collecting --> completed
    building --> error
    preparing --> error
    running --> error
    queued --> cancelling
    building --> cancelling
    preparing --> cancelling
    running --> cancelling
    cancelling --> cancelled
    running --> interrupted
    collecting --> interrupted
```

| 状态 | 说明 |
|---|---|
| `queued` | 等设备或并发名额 |
| `building` | 需要构建时构建 App，缓存命中跳过 |
| `preparing` | 启动设备、安装 App、启动 agent-device |
| `running` | Playwright 执行中，事件实时写入 |
| `collecting` | 收集设备日志、录屏、生成报告 |
| `completed` | 运行有可信终态。用例可能通过也可能失败 |
| `error` | 构建、准备或执行框架失败，记录失败阶段和诊断 |
| `cancelling` / `cancelled` | 用户或 Agent 取消。停止派发新测试，通知 Playwright 退出，收集已有证据，执行清理，释放设备 |
| `interrupted` | `testlabd` 崩溃或设备断开后无法确认后续结果，保留部分报告 |

运行状态和用例结果分开记录。一次 `completed` 的运行可以有失败用例，一次 `interrupted` 的运行也会保留已经完成的用例结果。

### 8.3 设备池与租约

- 一台设备同一时间只有一个租约。租约属于某个项目的某次运行或某个探索会话。
- 探索租约有空闲期限（默认 10 分钟没有动作就回收），到期前在卡片上提示。
- 运行需要的设备都被占用时，运行停在 `queued` 并在状态里写明等待谁。
- 只有带 `TestLab-` / `TestLab_` 前缀、由 Test Lab 创建的设备可以被重置。登记的真机和用户自己的模拟器只做安装和启动。
- 移除真机只取消当前项目登记，保留历史报告、其他项目和手机数据。支持离线移除和重新登记。设备有任务、探索或网络采集时先结束占用。

### 8.4 构建缓存

缓存键是源码树哈希（Git 跟踪文件加未提交改动）、依赖锁文件、工具链版本、构建参数的组合。命中时复用产物，不命中就重建。每条运行记录实际使用的构建 ID，报告能说清测的是哪一版 App。

### 8.5 故障恢复

| 情况 | 处理 |
|---|---|
| `testlabd` 崩溃 | 宿主按退避重启。重启后读取持久化的运行记录，检查对应 Playwright 进程和设备。进程还在就重新接上事件流，否则标为 `interrupted` |
| 设备掉线 | 当前测试记为基础设施失败，运行剩余测试按配置换设备或停止 |
| agent-device 会话失效 | 记录失败，动作结果不确定时禁止自动重放 |
| 插件停用或卸载 | 宿主发停止通知，`testlabd` 取消所有运行、释放设备、关闭 agent-device，然后退出 |
| 项目授权撤回 | 该项目的运行全部取消，探索会话关闭 |
| 重复提交 | 同一 `requestId` 返回原运行 |

### 8.6 CI 模式（规划）

```bash
npx testlab run --project ios --project android --env qa --out testlab-results
```

- 命令行进程内直接使用运行核心，可以在没有 Dolina 的 CI 机器上运行。
- 退出码为 0 表示全部通过，1 表示有用例失败，2 表示运行出错。
- 输出目录包含 `run.json`、`events.jsonl`、`artifacts/`、JUnit XML 和 Playwright HTML 报告。
- `run_import` 把这个目录导入 Dolina，Agent 可以像分析本地运行一样分析 CI 失败。

## 9. 报告与证据

### 9.1 每份报告回答的问题

测了哪份代码和哪个构建、在哪台设备和哪个环境、期望来自哪条规则、实际观察到什么、失败最早出现在哪一步、有哪些证据。

### 9.2 证据

| 证据 | 采集时机 | 默认保留 |
|---|---|---|
| 步骤截图 | 每个 UI 步骤结束（可配为仅失败） | 14 天 |
| 页面树和候选定位器 | 失败时 | 14 天 |
| 录屏 | 运行全程录制，测试通过后丢弃 | 失败的保留 14 天 |
| 设备日志 | 按 App 过滤，失败时切取测试时间段 | 14 天 |
| agent-device 日志 | 每次运行 | 14 天 |
| 接口记录 | 套件发出的每个请求的脱敏摘要 | 与运行记录同寿命 |
| 数据库查询 | 语句、参数、行数、结果摘要 | 与运行记录同寿命 |
| 观察值、断言、关联键 | 结构化数据 | 与运行记录同寿命 |

附件过期删除后，报告仍保留结论和“附件已清理”的状态。

### 9.3 示例失败报告

| 字段 | 内容 |
|---|---|
| 运行 | `run-104` · iOS · iPhone 17 / iOS 27.2 模拟器 · qa · 构建 `ios-7f3a` |
| 规则 | `COUPON-001` 新用户首单券抵扣 10 元 |
| 通过 | 准备用户和购物车、提交订单、订单接口 `discountCents` = 1000 |
| 失败 | 步骤“按规则核对”，结算页展示期望 `¥10.00`，实际 `¥9.00`，`tests/flows/first-order-coupon.spec.ts:34` |
| 对照 | 同一提交的 Android 运行 `run-105` 展示 `¥10.00` |
| 证据 | 结算页截图、金额控件属性、订单接口脱敏响应、关联键 `orderNo=QA20261210001`、`traceId=…` |
| 诊断 | 已验证事实是接口金额符合规则，iOS 页面展示不符。推断是 iOS 客户端金额格式化有误，待读代码确认 |

### 9.4 从报告继续对话

用户可以在运行卡片或报告页的任一步骤、断言、附件上点“从这里追问”。输入框会带上结构化引用（runId、caseId、stepId、artifactId）。Agent 拿到引用后调用 `run_report` 和 `artifact_get` 补读，需要日志时按环境配置的 Splunk 索引、时间范围和 traceId 查询，需要数据时用 QueryCraft 的只读测试连接按订单号查询。某个来源不可用时，结论里列出缺少的证据。

### 9.5 诊断记录

Agent 的诊断通过 `diagnosis_save` 保存，在 `run_report` 的 `diagnoses` 字段读取。分类取 `product`、`test`、`environment`、`data`、`flaky`、`unknown`，每条结论区分已验证、推断和缺失证据，并标注诊断由哪个 Agent 在哪次对话给出。诊断和运行器的判定分开保存，互不覆盖。

## 10. 数据存储

当前版本按项目使用本地 SQLite 文件 `runs.sqlite`。运行、步骤事件、断言结果、诊断和来源对话都可以在关闭应用后重新读取。现有服务的运行列表一次查询最近 100 条，超出列表范围的报告仍可按运行 ID 打开。Rust 快照读取器支持游标分页。本机保留策略按项目和绑定范围保存。调试记录含已结束的探索和试跑，默认 7 天，正式回归默认 90 天，截图等附件默认 14 天。按结束时间计算，报告到期同时清除附件。标记保留保护报告及现有附件，运行中和待同步的正式记录跳过清理。旧对话和计划任务保留汇总结论、来源和幂等关联。

每日首次打开项目的测试服务或跨日首次读取工作区时检查到期数据。手动清理在事务中重算预览，范围变化则拒绝执行。文件删除失败保留待处理标记并重试。管理范围不限于最近 100 条。macOS、Windows 和 Linux 共用 SQLite、Node 文件接口和 GPUI 交互，仅处理当前项目生成的输出目录，跳过链接指向的外部内容。

团队按项目绑定，用户在「测试」页的团队标签里连接专用 MySQL、登录、更新和发布，详见[团队说明](TEST_LAB_MYSQL.md)。数据库保存发布的套件版本、成员账号和自动同步的结构化报告。原始附件、设备租约、对话与个人凭据保留在本机。断网后本机仍可执行已准备的用例，恢复连接后补传报告。Agent 用团队工具查看版本和报告，桌面报告页仍读本机记录。核对被测业务数据库需要另行接入受控数据源。

### 10.1 规划中的存储位置

原生迁移第一阶段沿用现有 `runs.sqlite`，包括 `artifacts.bytes` 内的 BLOB 和已过期空值。以下规划表与文件结构仅供后续存储演进，切换 UI 时不改目录和附件位置。正式映射见 [实施规格](TEST_LAB_IMPLEMENTATION.md)。

| 位置 | 内容 |
|---|---|
| 测试工程工作副本 | 用例、页面定义、规则、数据工厂和配置。团队模式显式发布到 MySQL，单机模式留在本地 |
| `<插件数据目录>/testlab.db` | SQLite 索引，所有项目共用，每行带项目 ID |
| `<插件数据目录>/artifacts/<projectId>/<runId>/` | 附件文件 |
| `<插件数据目录>/agent-device/`、`cache/builds/` | agent-device 安装和构建产物 |
| Dolina 插件密钥 | 环境密钥、真机签名信息 |

### 10.2 表结构

| 表 | 主要字段 |
|---|---|
| `projects` | id、path、config_hash、created_at |
| `runs` | id、project_id、request_id、state、trigger、commit、dirty、environment、baseline_run_id、started_at、ended_at、error_stage、error_message |
| `run_builds` | run_id、app、platform、build_id、source_hash |
| `run_devices` | run_id、device_name、platform、model、os |
| `cases` | id、project_id、file、title、tags、rules |
| `attempts` | id、run_id、case_id、project、attempt_no、result、duration_ms |
| `steps` | id、attempt_id、parent_id、seq、title、kind、started_at、ended_at、error |
| `checks` | id、step_id、rule_id、label、expected_json、actual_json、unit、passed |
| `observations` | id、step_id、label、value_json、source |
| `correlations` | attempt_id、key、value |
| `cleanups` | attempt_id、resource、state、error |
| `artifacts` | id、run_id、step_id、kind、path、bytes、sha256、created_at、expires_at、purged |
| `events` | run_id、seq、at、kind、payload_json，追加写入 |
| `devices` / `leases` | 设备登记，租约的 id、device、holder_kind、holder_id、project_id、expires_at |
| `explore_sessions` / `explore_steps` | 探索会话和轨迹 |
| `diagnoses` | id、run_id、case_id、category、verified_json、inferred_json、missing_json、agent、session_ref |
| `audit` | at、project_id、actor、action、target |

本机事件先落盘，再回复调用方。SQLite 采用 WAL 模式，同一项目只允许一个写者，旧服务与原生写入程序通过显式交接切换。

### 10.3 脱敏

- 配置中的 `redact` 规则加上内置规则（认证头、Cookie、常见令牌字段）。脱敏在写入前完成，原文不落盘。
- 截图可能包含个人信息。项目设置可以关闭“截图进入 Agent 上下文”，此时 Agent 只能拿到截图的文字描述和页面树。

## 11. 权限与审批

### 11.1 工具类别

| 类别 | 工具 | 默认授权方式 |
|---|---|---|
| 只读 | 查询、报告、附件、`doctor`、`explore_export` | 仅已启用且获授权的项目范围内免重复询问，跨范围拒绝 |
| 设备 | 探索、准备设备 | 首次使用时询问，可选“本次会话允许”或“本项目始终允许”。探索开始后同一租约内的动作不再询问 |
| 执行 | 构建、运行、取消、初始化、导入 | 首次使用时询问，选项同上 |
| 外部 | `http_request` | 按环境授权，`allowWrites: false` 的环境只允许读请求 |
| 破坏 | 重置设备、删除附件 | 每次询问 |

### 11.2 执行边界

- 运行测试会执行测试仓库代码，构建会执行 App 仓库的构建脚本，按执行项目代码的权限对待。授权界面写明这一点。
- Playwright 进程的环境变量只给白名单和本次运行需要的密钥。
- 每个工具调用由宿主带上项目和会话身份，`testlabd` 校验运行、会话、附件是否属于该项目。
- 聊天里点“停止”会立刻拒绝该会话后续的工具调用，并结束探索会话。已经启动的运行属于后台任务，卡片上显示“运行仍在进行”和取消按钮。

## 12. Dolina 宿主扩展

| 插件注册项（目标） | Test Lab 自己实现 | 宿主共用接口 |
|---|---|---|
| 工作台与设置 | 运行、规则、设备、报告、对比、环境 | 挂载和销毁、主题、用户选择、窗口与状态恢复 |
| 对话工具与技能 | 36 项工具的处理与测试指导，含团队共享 | 项目、来源、工具桥、审批、取消 |
| 运行任务 | 参数预设、执行和状态恢复 | 计划、去重、进度、通知与结果引用 |
| 消息与状态 | 运行卡、探索卡、工程选择、底栏摘要 | 卡片工厂、可见性、共享订阅、重放 |
| 资源 | 运行、断言、截图、诊断、代码位置 | 版本化引用、打开原对话、草稿与权限复核 |

## 13. 插件包

插件目录包含可信 Rust 库、无窗口运行服务、技能和测试工程依赖包。发行方签名覆盖本机 GPUI 模块和与之匹配的服务文件。`testlab.mobile` 保留业务身份。旧声明式快照只有在用户授权切换、确认数据兼容后才能被替换。一次授权范围下只允许一个活动提供方，保留旧路由的只读解析。进程内扩展须通过发行签名与 SDK 兼容性校验。

<details>
<summary>历史方案 · 原 H1–H9、Node 包和宿主模板提案，禁止作为原生发布清单</summary>

### 12.1 插件服务扩展点 `services`

现状是 Worker 按需启动、空闲 10 分钟停止，清单里不能声明常驻进程。`PLUGIN_PLATFORM.md` 已规划 `services.call` 和插件提供的服务。

```json
{
  "contributes": {
    "services": [
      {
        "id": "testlabd",
        "runtime": "node",
        "main": "dist/testlabd.mjs",
        "start": "onDemand",
        "background": true,
        "stopTimeoutSeconds": 10
      }
    ]
  }
}
```

| 规格 | 内容 |
|---|---|
| 入口 | `main` 是插件包内相对路径，在安装快照里解析，规范化后必须仍在快照目录内 |
| 运行时 | `node` 使用宿主已有的 Node 检测（与 Worker 相同），版本不满足时插件停在“等待依赖” |
| 启动 | `onDemand` 在首次工具调用、页面打开或卡片渲染时启动，`always` 在插件启用时启动 |
| 环境 | 沿用 `Process::spawn_clean` 白名单，额外传入插件快照目录和数据目录 |
| 协议 | stdio 上的 JSON-RPC，包含 Worker 已有的页面、卡片、状态栏方法，加上 `tools.list`、`tools.call`、`tools.cancel`、`view.invalidate`、`health.check`、`lifecycle.stop` |
| 后台运行 | `background: true` 允许服务在 Dolina 退出后完成已开始的工作，安装审核时单独列出 |
| 生命周期 | 崩溃按 1、5、30 秒退避重启，连续失败标“出错”。停用、卸载、更新时先发 `lifecycle.stop`，超时后结束进程 |
| 宿主 API | 服务可调用 `secrets.*`、`notifications.show`、`sessions.create`（需能力声明） |
| 代码 | `plugins/manifest.rs` 解析，新建 `plugins/service.rs`，复用 `plugins/worker.rs` 的进程和协议代码，更新 [宿主清单 Schema](../../../../Dolina/docs/schemas/dolina-plugin-v1.json) 和[宿主 Worker SDK](../../../../Dolina/sdk/typescript/) |
| 验收 | 离线测试覆盖启动、崩溃重启、停用停止、更新替换、路径越界拒绝 |

### 12.2 服务工具接入工具桥

现状是插件 MCP 服务的命令不能用变量指向包内文件，`Transport::Plugin` 只服务沙箱 JavaScript 工具。

| 规格 | 内容 |
|---|---|
| 新传输 | `Transport::Service { plugin, service }`，宿主把工具调用转发到服务套接字 |
| 工具声明 | 服务在 `tools/list` 返回工具和类别（12.3），宿主照常做项目过滤、停用拦截、停止处理 |
| 调用身份 | 宿主在 `_meta.dolina` 里附上项目 ID、会话 ID、轮次 ID、Agent 类型。服务以此做项目隔离和审计 |
| 结果 | 支持文本、图片和资源引用。图片沿用 `extensions/images.rs` 的大小处理 |
| 兼容 | 原生清单和 Claude `.mcp.json` 同时支持 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}`（Claude 格式对应 `${CLAUDE_PLUGIN_ROOT}`、`${CLAUDE_PLUGIN_DATA}`），在安装快照阶段解析，给其他需要自带 MCP 程序的插件使用 |
| 代码 | `extensions/mod.rs`、`extensions/bridge.rs`、`extensions/catalog.rs`、`plugins/manifest.rs` |
| 验收 | 离线测试覆盖项目隔离、停用后拒绝、服务重启中的调用、变量解析和越界拒绝 |

### 12.3 按类别授权

现状是插件服务的写工具默认不出现，出现后逐次确认。项目级“始终允许”规则（`mcp_rules.rs`）明确排除了插件服务。

| 规格 | 内容 |
|---|---|
| 声明 | 工具带 `annotations.dolina.category`，取值 `read`、`device`、`execute`、`external`、`destructive`。清单里列出插件用到的类别，安装审核时展示 |
| 授权选项 | “仅这一次”“本次会话允许”“本项目始终允许”“拒绝”。`destructive` 只有“仅这一次” |
| 范围绑定 | 授权绑定插件 ID、插件主版本、类别、项目。插件更新改变某类别下的工具或其输入结构时重新询问 |
| 租约放行 | 服务可以在结果里声明 `_meta.dolina.grantScope = { lease: "<id>" }`，同一租约内的同类调用自动放行，租约结束即失效 |
| 外部类按参数授权 | `external` 授权按工具参数里的 `environment` 细分 |
| 管理 | 设置页列出每个项目的有效授权、使用次数、撤回按钮，复用现有项目规则界面 |
| 代码 | `extensions/approval.rs`、`extensions/mcp_rules.rs`、设置界面 |
| 验收 | 离线测试覆盖各选项、更新后重新询问、撤回立即生效、停止后拒绝 |

### 12.4 插件界面组件与实时更新

现状的组件只有文本、列表、按钮等基础节点，页面动作限时 3 秒，没有服务端推送。

| 规格 | 内容 |
|---|---|
| 新组件 | 布局与交互：`grid`、`split`、`card`、`tabs`、`segmented`、`input`、`icon`，按钮加图标和菜单。数据展示：`ring`、`segments`、`bars`、`stat`、`timer`、`progress`。内容：`image`（元素框、点击位置、手机外框）、`gallery`（胶片条和放大）、`steps`、`compare`、`table`、`code`、`log`、`http`、`link`。所有节点加 `id`。完整定义和原型对照见[实施规格第 3.5 节](TEST_LAB_IMPLEMENTATION.md#35-h4-组件与实时刷新) |
| 实时更新 | 服务推送 `view/invalidate`，可以只指定变化的节点，宿主只替换对应子树，最高每秒 4 次。倒计时由宿主本地走秒。宿主按节点 `id` 保留展开、焦点和动画状态，只有新节点播放入场动画 |
| 长动作 | 动作可以返回 `{ pending: taskId }`，宿主显示进行中状态，服务完成后推送结果，不受 3 秒限制 |
| 附件读取 | 页面里的附件经服务读取，宿主按大小和类型直接渲染图片和视频 |
| 代码 | `sdk/typescript/index.d.ts`、`plugins/worker_pages.rs`、界面渲染代码 |
| 验收 | 先在统一原型补组件和状态，审核通过后实现，在运行中的 Dolina 逐项对照 |

### 12.5 工具结果卡片

现状的消息卡片只在回答结束后渲染一次。

| 规格 | 内容 |
|---|---|
| 绑定 | 工具结果带 `_meta.dolina.card = { block: "run", ref: "run-104" }` 时，时间线在该工具调用位置显示插件声明的卡片，卡片随服务推送实时更新 |
| Test Lab 卡片 | 运行卡片（状态、各平台进度、失败摘要、打开报告、取消、重跑失败）、探索卡片（当前截图、动作列表、结束探索） |
| 历史 | 打开旧对话时卡片按服务里的最新状态渲染，服务不可用时显示保存的文字回退 |
| 代码 | `message_blocks.rs`、`timeline.rs`、`plugins/worker_pages.rs` |
| 验收 | 原型审核后实现，验证长运行、取消、服务重启、旧对话打开 |

### 12.6 引用追问

| 规格 | 内容 |
|---|---|
| 动作 | 插件界面动作可以返回 `{ composeReference: { title, ref, summary } }`，宿主把它作为引用插入当前项目对话的输入框 |
| 发送 | 引用以结构化文本附在消息里（标题、引用 ID、摘要），Agent 据此调用工具读取详情 |
| 代码 | `mention.rs`、`message_refs.rs` |
| 验收 | 从报告页和卡片发起追问，在五种 Agent 上确认引用内容可读 |

### 12.7 定时运行插件任务

按[通用插件任务方案](../../../../Dolina/docs/PLUGIN_JOBS.md)，Test Lab 通过 `contributes.jobs` 声明 `run`。宿主负责计划、项目授权与后台调度，[任务提供方](../packages/plugin/dist/jobs.mjs)负责列出预设、启动、找回、查询、取消和收集结果。启用本机后台执行后，可在桌面窗口关闭时执行。测试目录、配置或团队副本摘要变化时须重新确认授权。

| 规格 | 内容 |
|---|---|
| 无模型执行 | 宿主核对计划授权后启动任务，保存句柄并按游标追踪，运行过程无模型参与 |
| 失败跟进 | 后台调度只提交结果计数，失败诊断默认关闭，模型诊断另行授权 |
| 记录 | 自动化记录保存运行结果和报告引用 |
| 代码 | `automation.rs`、`workspace/automation.rs` |
| 验收 | 离线测试覆盖触发、失败跟进、插件停用时跳过 |

### 12.8 插件卡片环境检查

内置插件已有 `Card.check` 和 `Fix::Run`。开放给服务插件，服务实现 `health/check`，返回检查项和修复动作（运行服务提供的安装任务或打开网址）。修复动作运行前按 `execute` 类别授权。

### 12.9 多 Agent 兼容

| 检查项 | Codex | Claude | Pi | OpenCode | Gemini |
|---|---|---|---|---|---|
| 插件技能加载 | 验证 | 验证 | 验证 | 验证 | 验证 |
| 工具结果中的图片可见 | 验证 | 验证 | 验证 | 验证 | 验证 |
| 30 秒长等待工具不超时 | 验证 | 验证 | 验证 | 验证 | 验证 |
| 结构化引用可读 | 验证 | 验证 | 验证 | 验证 | 验证 |

不支持图片的 Agent 由服务返回页面树和截图的文字描述。每一格用已配置的真实模型做最小验证，记录模型和版本。

### 旧版插件包示意

```text
dolina-testlab/
├── dolina-plugin.json
├── dist/
│   └── testlabd.mjs             # 服务，内含运行核心
├── skills/
│   └── testlab/
│       ├── SKILL.md
│       └── references/
├── templates/
│   └── project/                 # project_init 使用的工程模板
└── compat.json                  # agent-device、驱动、Xcode、Android SDK 兼容矩阵
```

```json
{
  "manifestVersion": 1,
  "id": "dolina.testlab",
  "name": "Test Lab",
  "version": "1.0.0",
  "description": "由 Agent 主导的移动端、接口和流程自动化测试",
  "api": "^2.0",
  "execution": "service",
  "capabilities": ["storage:own", "settings:own", "secrets:own", "notifications", "agent:launch"],
  "contributes": {
    "skills": ["skills/testlab"],
    "services": [{ "id": "testlabd", "runtime": "node", "main": "dist/testlabd.mjs", "start": "onDemand", "background": true }],
    "toolCategories": ["read", "device", "execute", "external", "destructive"],
    "views": [{ "id": "reports", "title": "测试", "location": "sidebar" }],
    "messageBlocks": [{ "id": "run", "title": "测试运行" }, { "id": "explore", "title": "设备探索" }],
    "statusBarItems": [{ "id": "activity" }],
    "jobs": [{ "id": "run", "title": "运行测试", "version": 1, "schedule": true, "provider": { "kind": "mcp", "server": "testlab" } }],
    "slashCommands": [{ "name": "test", "description": "让 Agent 设计并运行测试", "prompt": "使用 testlab 技能完成以下测试任务：${input}" }]
  }
}
```

上面是早期服务架构示意，不能直接安装。当前[插件清单](../packages/plugin/dolina-plugin.json)使用 `testlab.mobile`、`execution: "declarative"`、API `^1.6` 和本地 MCP 服务。已通过 `contributes.jobs` 接入[插件任务协议](../../../../Dolina/docs/PLUGIN_JOBS.md)，支持宿主计划调用。

</details>

## 14. 界面

所有新界面先在[Dolina 统一原型](../../../../Dolina/design/dolina-prototype.html) 设计，在 Ego 浏览器打开给你审核，通过后按原型实现，并在运行中的 Dolina 逐项验收。

| 界面 | 内容 |
|---|---|
| 运行卡片 | 运行状态、各平台进度条、失败用例摘要（规则、期望、实际）、打开报告、取消、重跑失败 |
| 探索卡片 | 当前设备截图、Agent 动作列表、租约剩余时间、结束探索 |
| 报告工作区（侧栏“测试”） | 运行列表、按规则视图、单次报告（步骤树、截图、期望与实际对比、接口记录、日志）、两次运行对比、从步骤追问 |
| 设备面板 | 设备列表、状态、租约持有者、准备和重置操作 |
| 状态栏 | 正在运行和排队的数量，点击打开报告工作区 |
| 插件卡片 | 环境检查和修复 |

## 15. 交付阶段与验收

执行 [N0–N6 总计划](../../../../Dolina/docs/PLUGIN_INTEGRATION_REVIEW.md)。Test Lab 自身按只读工作台、报告与对比、对话卡片、执行与设备、存储交接、双端回归顺序拆分。每步保留可退回的兼容读路径。通过条件见 [实施规格的迁移清单](TEST_LAB_IMPLEMENTATION.md)，旧阶段的工作量不能作为新方案估期。

<details>
<summary>历史方案 · 旧 A–G 的工作量与验收范围，未计入本轮估期</summary>

### 旧版交付阶段

| 阶段 | 交付 | 通过条件 | 估算 |
|---|---|---|---|
| **A · 宿主基础** | 12.1 服务扩展点、12.2 工具桥、12.3 按类别授权、12.8 环境检查 | 示例服务插件在离线测试中覆盖启动、崩溃、停用、授权各选项。用真实模型确认 Agent 能调用服务工具 | 3–4 人周 |
| **B · Demo Shop** | iOS SwiftUI App、Android App（一个 Compose 页面、一个 View 页面）、本地模拟后端（造数接口、订单、首单券、可开关的缺陷注入） | 两端可构建、可启动，后端可在本机和 CI 运行 | 2 人周，可与 A 并行 |
| **C · iOS 核心** | `testlabd`、运行核心、agent-device 管理、iOS 模拟器与构建、套件和报告器、探索工具、运行与报告工具、`project_init`、技能、对话文字报告 | 在空目录里用真实 Agent 从自然语言搭建工程、探索、写出首单券用例。无模型回放一次通过，打开缺陷注入后一次失败，报告读到期望、实际值、源码位置和截图。取消运行后设备可继续使用 | 6–8 人周 |
| **D · Android、接口、流程** | Android 模拟器与构建、agent-device、接口项目和 OpenAPI 客户端生成、数据工厂与清理、数据库只读核对、双端对比 | 同一用例两端运行。纯接口用例在无设备环境运行。已知金额差异定位到步骤。清理失败单列 | 5–6 人周 |
| **E · 界面** | 12.4 组件、12.5 卡片、12.6 引用追问，运行卡片、探索卡片、报告工作区、设备面板、状态栏 | 原型审核通过后实现，在运行中的 Dolina 验证正常、加载、失败、取消、窄窗、键盘操作和重开旧对话，并实测重绘耗时和 CPU 占用 | 8–9 人周 |
| **F · 团队与持续运行** | CI 命令行和结果导入、12.7 定时运行插件任务、真机（开发签名、adb 登记）、远程设备、禅道 Bug 草稿、Splunk 诊断流程 | CI 和本地跑同一份代码且用例 ID 一致。仅在开启失败诊断时生成诊断会话。真机与模拟器验证分开记录 | 4–5 人周 |
| **G · 扩展** | Web 页面测试、原生结果导入、12.9 兼容矩阵补齐 | 运营后台配置券加 App 验证的流程跑通 | 3 人周 |

合计约 31–37 人周，A 和 B 可以并行，C 依赖 A 和 B。估算按一名熟悉 Dolina 的 Rust 开发和一名熟悉 Node 与移动测试的开发计算，本机 Xcode 27.2 的双端模拟器基线已通过，C 阶段仍需验证真实 Agent 的探索、代码生成和业务回放。[S0 实测记录](TEST_LAB_SPIKE.md)

模型使用遵循仓库约定。存储、状态机、取消、证据索引用离线测试。授权、故障和时序边界用模拟。自然语言生成用例、工具调用、从报告继续诊断用已配置的真实模型做最小验证。每条验收记录注明模型方式、环境、真实或模拟后端和设备类型。

</details>

## 16. 风险与对策

| 风险 | 对策 |
|---|---|
| Xcode 或 iOS 升级导致 iOS 运行器不可用 | 兼容矩阵固定驱动版本，`doctor` 提前报告。插件更新随驱动升级发布 |
| agent-device 比原生框架慢 | 造数和登录走接口或深链，文件内复用会话，按设备并发 |
| 定位器不稳定 | 可测性改造补标识，快照给出已核对唯一性的定位器，失败附候选定位器供 Agent 修复 |
| Agent 为了通过而改期望 | 期望只在规则文件里，改规则要新依据。报告标出规则变化，技能明确禁止 |
| 快照过大浪费上下文 | 节点上限、折叠长列表、按引用展开、截图缩放 |
| 多会话抢设备、重复造数 | 单设备单租约、`requestId` 去重、工厂按关联键核实 |
| 测试代码执行风险 | 按执行项目代码授权，环境变量白名单，环境级写权限 |
| 隐私数据进入模型上下文 | 写入前脱敏，项目可关闭截图进上下文 |
| 宿主扩展工作量拖慢测试能力 | A 阶段只做服务、工具桥、授权三项，界面放到 E 阶段。C 阶段报告先以文字形式出现在对话里 |

## 17. 范围之外

- 性能压测、安全扫描、游戏引擎渲染内容的识别。
- 测试用例管理系统（用例评审、计划、人工执行记录）。
- 在 Linux 或 Windows 上运行 iOS 测试。
- 自动提交 App 修复代码。Agent 可以给出修复 diff，由用户决定是否采用。

## 18. 本轮边界

本机 SQLite 与现有执行器负责离线运行。团队模式直连专用 MySQL 共享套件与结构化报告。业务源码保持只读。远程执行端、原生二进制热加载和远程原始附件托管不在本轮范围内。

## 参考

- Playwright Test：https://playwright.dev/docs/api/class-test · https://playwright.dev/docs/api/class-teststep
- Dolina 插件平台：[插件平台](../../../../Dolina/docs/PLUGIN_PLATFORM.md)、[扩展路线图](../../../../Dolina/docs/EXTENSION_ROADMAP.md)、[界面扩展](../../../../Dolina/docs/PLUGIN_UI_M4.md)
