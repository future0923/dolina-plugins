# 禅道插件实现说明（可移植给其他任务系统）

当前[禅道清单](../plugin/dolina-plugin.json)使用 `execution: "native"` 和事项 API `^1.9`。Rust 模块同时提供界面和事项适配器，运行时不需要 Node。使用支持纯原生任务清单的客户端。旧 Worker 只保留在 [兼容测试目录](../tests/legacy-worker/)，以下 Worker 协议章节用于历史版本回放。

安装身份为 `example.zentao`。登录只填禅道地址、账号和密码。**连接页没有永久写回开关。** Bug 加备注、解决和重新激活都需在对话中核对并逐次确认。

### 安装、连接与升级

1. 在「设置 → 插件」选择「安装插件」，通过「选择插件包或文件夹」打开 [发行方生成的完整包](../script/package-desktop.sh) `ZenTao.dolina`。核对网络权限、侧栏和输入框入口，确认安装。单独的 [plugin 目录](../plugin/)仅含原生清单，可用于已登记该指纹的静态宿主。用户无需编辑、编译或打包插件。
2. 从侧栏打开「禅道」连接站点。所有项目共用该连接。macOS 正常配置用系统钥匙串保存密码，网页登录 Cookie 仅在进程内存中短期复用。当前不使用 REST Token。断开会撤销本机连接，不会主动注销服务端网页会话。详情见 §4.4。
3. 把新版插件包放回原安装文件路径，在「设置 → 插件 → 我安装的 → 禅道 → ··· → 检查更新」审核新版。原生适配器与 GPUI 布局随插件升级，发行方需使用与客户端匹配的桌面 SDK。安装身份、执行实现或授权代次变化后可能需要重新连接。旧写回开关与固定编号均不会转成长期权限。
4. 早期从宿主 `examples/plugins/zentao` 安装的 Worker 记录了原绝对路径，迁出后仍使用原安装快照。换到新目录或完整插件包前，先核对未收到回执的提交，再按[换目录说明](../../../../Dolina/docs/PLUGIN_DISTRIBUTION.md#旧版禅道从宿主目录迁到独立仓库)断开、卸载并重新安装。不要在新安装里重复提交结果未知的操作。

### 当前实现和文档边界

完整插件包通过[桌面模块](../desktop-module.json)登记[独立 Rust 适配器](../src/lib.rs)与 [GPUI 布局](../ui/src/lib.rs)，由宿主验证发布签名、SDK 及安装指纹。匹配后走原生请求路径，登记存在但校验失败时停止。宿主控制凭据、缓存、导航和[单次写回确认](../../../../Dolina/crates/dolina/src/task_sources/writeback.rs)。

§0 记录迁移目标及验收条件。§1–§10 说明现有连接、协议和授权。§5 的兼容字段仅用于宿主与 Worker 通讯。§11–§14 供其他任务系统参考。宿主公共接口见[原生 SDK](../../../../Dolina/docs/PLUGIN_NATIVE_SDK.md)。本文跨仓库链接按两个仓库并列放置。

## 0. 原生迁移设计

### 0.1 按所有者分层

| 独立插件模块（目标） | 接收现有职责 | 必须通过的公共能力 |
|---|---|---|
| `ui/connection` | 连接设置、验证状态、断开 | 设置页、连接修订、宿主密码输入和凭据操作 |
| `ui/inbox`、`ui/detail` | 待办、编号筛选、动态字段、历史、图片和错误态 | GPUI、受控缓存、图片资源、导航和焦点 |
| `adapter/client` | 地址和子路径、登录、会话、HTTP、响应解析 | 目标受限请求、限时凭据使用、取消和脱敏错误 |
| `domain/source` | 类型、别名、状态、工单映射、字段验证和操作可用性 | 事项来源注册、搜索候选、资源引用 |
| `domain/writeback` | 提议、差异预览、提交、核对结果 | 宿主核准、一次性提交凭据和审计 |

逻辑 ID 为 `example.zentao`，来源为 `zentao`，输入框入口为 `pick`。宿主先核对安装快照和入口授权，再按插件 ID 与来源 ID 查验签名模块或静态注册表。纯原生包缺少注册时拒绝运行。有且仅有一个匹配的注册，且它接受当前快照指纹时，走原生适配器。重复注册、指纹不符或注册无效都会拒绝请求，禁止把同一笔调用再转交 Worker。

连接绑定已审核快照、视图授权代次和适配器标识。签名桌面包向前升级时，宿主按[登录迁移规则](../../../../Dolina/docs/PLUGIN_PLATFORM.md#61-签名事项插件升级后的登录)核对相邻版本、授权与认证协议，通过后更新绑定并继续使用原钥匙串引用。新版本重新建立站点会话，写回仍须逐次确认。更换实现、安装身份或授权代次后，不凭同名来源继承旧密码。需要重新连接时，先验证新凭据，再切换修订。更新源码不会替换已安装快照。原生适配器代码有变动时，发行方重新构建并签发插件包。

### 0.2 通用事项契约（目标）

| 注册或调用 | 输入和输出 | 失败边界 |
|---|---|---|
| `describe` | 连接字段、类型、编号别名、状态、可用操作、字段约束、协议版本 | 类型或别名冲突、未声明依赖、未知必填字段时拒绝该来源 |
| `connect / disconnect` | 新连接草稿或连接键，返回修订与能力 | 新连接未通过保留旧配置，断开立即失效 |
| `list / search / get` | 连接修订、类型、编号、查询和游标 → 条目摘要或详情 | 拒绝越权，缺失与无访问权按适配器能力区分 |
| `attachments` | 事项引用和附件 ID → 受限内容流 | 同源、类型、长度和连接版本复验，不跟随任意资源 URL |
| `prepare` | 事项引用、操作 ID 和字段 → 只读预览及对象版本 | 状态过时、字段无效或范围不符时不生成可提交预览 |
| `commit / reconcile` | 已确认的操作和预览摘要 → 成功、失败或待核对 | 不允许调用方自行设置已确认，不重试结果未知的提交 |

资源键包含配置档、插件、来源、连接修订、事项类型和规范编号。同号 Bug、需求和任务是三个独立资源。类型定义至少含稳定 ID、标签、编号解析与状态映射。字段定义含 ID、类型、是否必填、可见条件、枚举或长度限制和敏感标志。操作定义含适用类型、状态、输入约束、风险、预览和核对策略。现有 Worker 字段能力以 [Spec](../../../../Dolina/crates/dolina_plugin_api/src/task_spec.rs) 为准，新增条件和类型须版本协商。

例如，禅道提供 `bug/task/story` 三种事项与 `comment/resolve/activate` 三个 Bug 操作。第二个 [事件工单来源](../tests/host/peer/dolina-plugin.json) 提供 `incident`、`team`、`handoff` 和数字型 `ownerId`。两者采用同一注册协议，输入框、宿主确认和审计不根据禅道字段分支。多个来源都能解析某个编号时先让用户选择，不自动跨账号查询。

### 0.3 登录和请求的迁移规则

- 当前使用密码登录和网页会话 Cookie，具体缓存和异常处理见 §4.4。原生端首版保持相同认证语义，不自动改为 REST Token。未来增加新的认证方式需单独声明、测试和迁移。
- 连接元数据保存规范站点、账号、授权范围和修订。密码由宿主的系统凭据服务托管。插件视图、Agent、事件总线与任务数据库只接触连接引用。首次迁移不复制明文密码，不迁移旧 Cookie。
- 会话按配置档、插件身份、连接修订、规范站点和账号隔离。单连接合并并发登录，沿用最长五分钟的内存缓存，使用更短的服务端有效期。更改账号或密码、停用、断开和退出都清除内存态。迟到响应不能重新写入旧会话。
- 保留 §4.5 的请求预算。默认验证 HTTPS。已有 HTTP 地址保留兼容提示，禁止自动降级。只读过期可合并重登一次，403 不重复登录。写请求只允许明确确认的同源目标。跨站跳转、缺少权限、响应过大和用户取消分别处理。
- 断开后先撤销访问，再清理会话与活动缓存并请求删除凭据。删除失败记录待处理，不能继续使用。旧对话保留此前已发送的文字与附件副本，再次从服务读取需要有效连接。断开不会主动注销远端网页会话。

### 0.4 写回与跨插件协作

1. Test Lab 或 Agent 只能提交脱敏的草稿内容和用户选择的证据引用。来源插件不能指定已确认、透传认证信息或自行授予目标权限。
2. 用户在卡片上核对账号、事项、操作和具体内容。从 0.9.1 起只有当次明确确认才能授权提交。旧版连接开关和固定编号不升级成长期权限。其他插件可继续按旧协议限制编号。
3. 宿主确认绑定连接修订、事项、操作、对象版本、规范输入摘要与附件摘要。审批后复验。若记录已变或字段被修改，废弃确认，重新生成预览。
4. 确认只能消费一次。提交后依据操作记录、目标状态及返回标识核对。超时或取消发生在发送后则进入待核对。无可靠证据时保留未知，不能自动重发。
5. 审计只存操作键、时间、来源、对象引用、决策和安全摘要。写回失败不影响原测试报告。现有插件仅支持已声明的 Bug 操作，新增缺陷或附件上传需另行注册。

### 0.5 N5 验收与回滚

| 顺序 | 方法 | 通过条件 |
|---|---|---|
| Z-A 读取 | 隔离模拟站点，旧 Worker 与原生适配器对同一批响应回放 | 三类同号事项、子路径、空值、无权限、图片和未知字段结果一致 |
| Z-B 会话 | 模拟时钟与请求计数 | 并发登录合并，过期只刷新一次，403 无刷新，换账号与断开不串缓存，落盘无口令和 Cookie |
| Z-C 页面 | 同一实际窗口宽窄切换 | 列表、详情、输入框候选、连接页、焦点和草稿一致，启停无重复入口 |
| Z-D 写回 | 仅模拟服务 | 拒绝、过期、错误目标均零次 POST，合法确认只发送一次。丢回执可核对且不重发 |
| Z-E 通用性 | 同时装事件工单来源 | 新字段、操作、同号引用和跨插件草稿均可用，宿主无专属判断 |
| Z-F 回退 | 中断升级、停用与恢复旧 Worker | 重建连接与授权，未提交草稿可读，待核对记录不自动执行 |

上表列出验收条件。已完成的隔离模拟站点、第二来源及切换验证见[宿主集成记录](../../../../Dolina/docs/PLUGIN_INTEGRATION_REVIEW.md)，复验方法见[离线复验](../README.md#离线复验)。模拟数据不代表线上站点验证。真实站点写入需要单独授权，不属于默认验收。

## 1. 一句话结论

禅道插件使用**网页登录会话 Cookie**，把 Bug、任务和研发需求转换为宿主统一的 `Task`。三类事项都能按账号权限读取。只有 Bug 声明了写回操作，每次提交都要在对话中单独确认。

## 2. 用户需要提供的信息

| 信息 | 必填 | 示例 | 说明 |
|---|---|---|---|
| 禅道服务地址 | 是 | `https://zentao.example.com/zentao/` | 必须是 HTTP 或 HTTPS；不能内嵌用户名密码、查询参数或锚点；支持禅道部署在根路径或 `/zentao/` 子路径 |
| 账号 | 是 | `zhangsan` | 禅道登录账号，长度不超过 128，不能含控制字符 |
| 密码 | 首次连接或登录失效时必填 | `••••••` | 原样保留首尾空格。正常保存使用 macOS 系统钥匙串。同一有效连接编辑时留空可沿用已存密码 |

用户还需要在禅道中具备对应事项的查看权限。编号查询的范围由禅道账号权限决定，可能返回「没有这个编号」或「没有查看权限」。

## 3. 插件声明

[0.9.3 清单](../plugin/dolina-plugin.json)在 `taskSource` 视图的 `task` 中声明 `"writeAuthorization": "perAction"`，同时声明 `operations`。连接字段只有 `url`、`account`、`secret`。来源需要网络权限，所有项目共用同一账号。启用输入框入口仍需相应授权。

这个字段要求事项 API `^1.9`。它与连接字段 `allowWrite`、`writeBug`、`writeId` 互斥。未声明该字段的插件沿用原规则，只有声明写回操作时才需要开关和单个编号限制。见[通用任务来源接口](../../../../Dolina/docs/PLUGIN_HOST_INTERFACES.md#310-任务来源-tasksource)。

## 4. 认证方式

### 4.1 认证模型

插件走禅道网页端登录流程：

1. 建立会话并取得会话 Cookie。
2. 读取一次性随机挑战值。
3. 用「密码哈希 + 挑战值」计算登录密码。
4. 提交账号密码，成功后复用该 Cookie 访问业务接口。

它**不调用** `/api.php/v1/tokens`，也不使用 REST Token。`connection.token` 为真时插件会直接抛出 `zentao_password_required`。

### 4.2 地址归一化

```text
用户输入:
  https://zentao.example.com/zentao/user-login.html
  https://zentao.example.com/zentao/
  https://zentao.example.com/zentao

归一化为:
  https://zentao.example.com/zentao/
```

规则：

- 去掉末尾的 `user-login.html`、`user-login-xxx.html`、`user-login.json`、`user-login-xxx.json`。
- 去掉末尾的 `/`，再补一个 `/`。
- 如果归一化后的路径是根路径 `/`，先尝试根路径，再尝试 `/zentao/` 子路径。
- 挑战请求禁止跳转，JSON 和图片请求手动检查响应，不自动跟随重定向。

### 4.3 登录步骤

设服务地址为 `BASE`，账号为 `account`，用户密码为 `password`：

1. `GET {BASE}api-getsessionid.json`
   - 期望返回禅道 legacy 包装：

   ```json
   {
     "status": "success",
     "data": "{\"sessionName\":\"zentaosid\",\"sessionID\":\"abcdefghijklmnop\"}"
   }
   ```

   - `data` 可能是 JSON 字符串，也可能直接是对象。
   - 校验 `sessionName` 匹配 `^[A-Za-z][A-Za-z0-9_]{0,63}$`。
   - 校验 `sessionID` 匹配 `^[A-Za-z0-9,-]{10,128}$`。
   - 组装 Cookie：`${sessionName}=${sessionID}`。

2. `GET {BASE}user-refreshRandom.html`，携带上面的 Cookie。
   - 响应体是 1–20 位数字，例如 `12345`。
   - 响应体超过 24 字节或不是纯数字时判定挑战失败。

3. 计算登录密码：

   ```text
   inner = MD5(password)
   loginPassword = MD5(inner + rand)
   ```

4. `POST {BASE}user-login.html`，携带 Cookie，表单字段：

   ```text
   account    = 账号
   password   = loginPassword
   verifyRand = rand
   referer    = BASE 的 pathname
   keepLogin  = 0
   captcha    =
   ```

   - 请求头带 `Accept: application/json`、`X-Requested-With: XMLHttpRequest`、`Referer: {BASE}user-login.html`。
   - 响应 JSON 的 `result` 必须是 `"success"`，否则判定登录失败。

5. 后续请求使用当前有效的会话 Cookie，登录期间服务端轮换同名 Cookie 时采用新值。上式中的密码使用用户输入的原始字节，挑战值单独处理。

### 4.4 凭据和会话

**保存内容。** macOS 正常配置将密码保存到系统钥匙串。读取时只去掉系统工具附加的换行，密码首尾空格参与登录。连接文件保存地址、账号、适配器标识和修订等元数据，`token: false` 表示密码模式。Cookie 仅存在进程内存。正常连接无法使用钥匙串时，保存会失败。§10 的文件凭据限隔离模拟环境。

**请求路径。** Worker 通过本机标准输入收到 `connection.secret`，需要信任所安装的代码。静态适配器通过宿主限定站点、路径、响应大小和提交次数的 HTTP 接口工作。宿主在请求前后复核连接，拒绝已撤销的授权与过期修订。Agent 工具、提议和审计不接收密码或 Cookie。

**改连和断开。** 宿主先以临时连接验证，再原子替换配置。认证或配置保存失败保留原连接，仅处理未生效的候选凭据。换修订或断开后，旧连接立即失效，清理对应进程内会话、列表、离线标记、详情和截图。迟到的响应不能重新写入。已有会话附件副本保留。删除凭据前的[待处理记录](../../../../Dolina/crates/dolina/src/task_sources/cleanup.rs)仅含修订标识和存储类型。系统删除失败时，后续保存或断开该来源会复核当前修订并重试，当前密码不会被删除。无法确定活动修订时暂缓清理。

同一 Worker 内按服务地址、账号和密码的带随机密钥摘要区分登录，合并并发登录。Cookie 仅保留在 Worker 内存，最多五分钟，退出后失效。登录时接收同名会话 Cookie 的轮换。不同进程可能各自登录。已认证的只读请求遇到 401、登录跳转或可识别的登录页时，清除会话并重登一次。403 不自动重登。写回前重读详情，提交后按新增操作记录核对。丢失回执时不会自动重发 POST，无法确定结果时应先核对远端记录。

原生适配器按安装、来源和修订隔离会话，限制有效期，服务端给出更短的 Cookie 有效期时以较短期限为准。缓存中的事项数据和登录状态彼此独立。`list_my_tasks` 只有收到明确的网络故障才能返回同一修订的离线列表，并在结果中标记缓存。登录失效、权限不足、服务数据异常和连接切换均不能触发这一回退。

远程连接建议使用经验证的 HTTPS。网页登录的 MD5 挑战不能保护后续 Cookie 和业务数据。HTTP 仅为兼容已有部署保留。见 [OWASP 会话管理指南](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)。

### 4.5 超时与响应上限

| 请求 | 超时 |
|---|---|
| `api-getsessionid.json` | 2.5 秒 |
| 登录挑战、读取列表、读取详情 | 4 秒 |
| 读取图片 | 3 秒 |
| 写回提交 | 8 秒 |

普通 JSON 响应最多 4 MiB；图片最多 2 MiB。Worker 逐块读取并在超限时中止。

### 4.6 响应包装与失败判断

普通 JSON 请求满足以下任一条件即视为失败：

- HTTP 状态不是 2xx。
- 没有响应体。
- JSON 解析失败。
- 顶层是 `null`、不是对象、含 `error` 字段，或 `status === "fail"`。

legacy 读取接口还会：

- 解包字符串形式的 `data`。
- 拒绝 `data.locate`（通常表示被重定向到登录页）。
- 拒绝 `status === "failed"`。

## 5. Worker 协议

Worker 使用 NDJSON 的 JSON-RPC 风格协议，`stdout` 只放协议帧，日志写 `stderr`。

初始化：

```json
{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":1,"api":"1.9"}}
```

宿主调用任务来源：

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tasks.list",
  "params": {
    "source": "zentao",
    "connection": {
      "url": "https://zentao.example.com/zentao",
      "account": "zhangsan",
      "product": "",
      "execution": "",
      "token": false,
      "secret": "••••••",
      "allowWrite": false,
      "writeBug": "",
      "writeId": "",
      "fields": {}
    },
    "task": null
  }
}
```

上例中 `allowWrite` 和编号是 Worker 兼容协议字段。读取时没有写权限。从 0.9.1 起连接表单不展示这些字段，只有确认后的单次写入才会传入对应编号。静态适配器直接走宿主注册的接口。

插件返回：

```json
{"jsonrpc":"2.0","id":5,"result":[]}
```

支持的方法：

| 方法 | `params.task` | 用途 |
|---|---|---|
| `tasks.list` | `null` | 读取「指派给我」的未结束事项 |
| `tasks.get` | `{"id":"4812","kind":"bug"}` | 读取一条详情 |
| `tasks.lookup` | `{"id":"588","kinds":["bug","task","story"]}` | 按编号查多种类型 |
| `tasks.image` | `{"id":"4812","kind":"bug","image":"612"}` | 读取事项截图 |
| `tasks.write` | 宿主已确认且复核过的操作参数 | 对当次指定的 Bug 加备注、解决或重新激活 |

`kind` 只能是 `bug`、`task`、`story`。`id` 是十进制字符串，不能有前导零，长度不超过 10。

## 6. 统一事项模型

插件必须返回宿主可解码的 `Task`：

```json
{
  "id": "4812",
  "kind": "bug",
  "title": "导出 200 万行 CSV 超时",
  "status": "激活",
  "updated": "2026-12-08 09:40",
  "severity": "严重",
  "fields": [
    ["产品", "数据平台"],
    ["严重程度", "严重"],
    ["Bug 类型", "性能问题"],
    ["影响版本", "0.9.0"],
    ["模块", "导出"],
    ["优先级", "2"],
    ["创建", "李想 · 2026-12-06 10:20"],
    ["指派给", "验收账号"]
  ],
  "sections": [
    ["重现步骤", "导出 200 万行 CSV"],
    ["结果", "3 分钟后超时，峰值内存 3 GB"],
    ["期望", "导出完成，内存保持稳定"]
  ],
  "history": [
    "12-06 18:20 · 李想 · 指派给你"
  ],
  "path": "/zentao/bug-view-4812.html",
  "resolve": null,
  "screenshots": [
    {"id": "612", "name": "导出超时截图.png"}
  ]
}
```

字段约束：

- `id`：1–64 位字母、数字、`_`、`-`；禅道实际使用 1–10 位数字。
- `title`：非空，最多 512 字节。
- `status`、`updated`、`severity`：各最多 96 字节。
- `fields`：最多 12 项；键最多 96 字节，值最多 8192 字节。
- `sections`：最多 12 项；键最多 96 字节，值最多 8192 字节。
- `history`：最多 30 条，每条最多 1024 字节；禅道只取最近 10 条。
- `path`：最多 2048 字节，必须是同源相对路径。
- `screenshots`：最多 4 张，每张 `id` 合法、`name` 非空且不超过 160 字节。
- `resolve`：仅 Bug 可用；`builds` 最多 100 项，`build` 和 `assignedTo` 各最多 128 字节。

宿主在解码列表和详情时还会做总大小、重复 ID、类型与编号一致性校验。

## 7. 面板与接口对照

| 界面 / 面板 | 用户动作 | Worker 方法 | 禅道接口 | 说明 |
|---|---|---|---|---|
| 连接设置 | 填地址、账号、密码并保存 | `tasks.list` | 登录链路 + `my-work-*` | 保存前用一次列表读取验证连接 |
| 我的待办 | 打开侧栏任务来源 | `tasks.list` | `my-work-bug-...`、`my-work-task-...`、`my-work-story-...` | 三类并行读取，客户端过滤 |
| 类型筛选 / 标题搜索 | 切换 Bug / 任务 / 需求或输入文字 | 无新请求 | 无 | 宿主对已加载列表做本地过滤 |
| 事项详情 | 点列表项 | `tasks.get` | `bug-view-*.json`、`task-view-*.json`、`story-view-*.json` | 返回字段、正文、处理记录、截图清单 |
| 按编号查询 | 输入 `588`、`Bug 588`、`任务 588`、`需求 663` | `tasks.lookup` | 同上三种详情接口 | 一次登录，按类型并行查询，包含已关闭事项 |
| 截图预览 | 点详情里的图片 | `tasks.image` | `file-read-{fileId}.html` | 只读当前事项列出的图片 |
| 「交给 Agent」 | 点按钮生成草稿 | `tasks.get` + `tasks.image` | 详情接口 + 图片接口 | 正文和图片进入草稿，发送由用户确认 |
| 输入框「＋ → 来自插件」 | 搜索并选事项 | `tasks.list` / `tasks.lookup` + `tasks.get` | 列表/详情接口 | 复用任务来源连接，只附入当前草稿 |
| Agent 工具 | 模型查事项 | `tasks.list` / `tasks.get` / `tasks.lookup` | 列表/详情接口 | 只读 MCP 工具 |
| 写回确认卡 | 用户确认写回 | `tasks.write` | `bug-view-*`、`action-comment-bug-*`、`bug-resolve-*`、`bug-activate-*` | 一次确认只授权卡片内这条 Bug 的这次操作 |

没有单独的「我的 Bug 面板接口」或「我的需求面板接口」。三类面板的数据都来自同一套 `my-work-{kind}-assignedTo-0-id_desc-0-50-{page}.json` 列表，再由插件和宿主过滤。

## 8. 各接口实现细节

### 8.1 `tasks.list`：我的待办

对 `bug`、`task`、`story` 三种类型并行执行：

```text
GET {BASE}my-work-{kind}-assignedTo-0-id_desc-0-50-{page}.json
```

其中：

- `kind` 是 `bug`、`task`、`story`。
- `page` 从 1 到 4。
- 每页 50 条。
- 返回对象的复数键分别是 `bugs`、`tasks`、`stories`。

处理规则：

1. 把返回对象转成数组。
2. 用 `id` 去重，并跳过非法 ID。
3. 只保留 `assignedTo` 等于当前账号的记录。
4. 排除 `closed`、`done`、`cancel`。从 0.9.3 开始，保留禅道待办返回且仍指派给当前账号的 `resolved` Bug，便于验收。任务和需求继续排除 `resolved`。
5. `story` 记录如果带 `type` 且不是 `story`，排除。
6. 归一化为列表用 `Task`。
7. 某页不足 50 条，或这一页没有新增有效记录时停止翻页。
8. 每类最多保留 100 条。
9. 三类合并后按 `updated` 倒序排列。

列表归一化字段：

| 字段 | 来源 |
|---|---|
| `id` | `record.id` |
| `kind` | 当前类型 |
| `title` | `record.title || record.name`，去 HTML、截断 |
| `status` | `status` 映射为中文 |
| `updated` | `lastEditedDate` → `assignedDate` → `openedDate` 中第一个非 `0000-` 值 |
| `severity` | 仅 Bug，严重程度映射为中文 |
| `path` | `{kind}-view-{id}.html` |

状态映射：

| 原值 | 展示 |
|---|---|
| `active` | 激活 |
| `resolved` | 已解决 |
| `closed` | 已关闭 |
| `wait` | 待处理 |
| `doing` | 进行中 |
| `done` | 已完成 |
| `cancel` | 已取消 |
| `draft` | 草稿 |
| `reviewing` | 评审中 |

严重程度映射：`1` 致命、`2` 严重、`3` 一般、`4` 轻微。

### 8.2 `tasks.get`：事项详情

```text
GET {BASE}{kind}-view-{id}.json
```

先校验：

- `payload[kind]` 必须存在且为对象；`null` 表示编号存在但类型不对。
- `record.id` 必须与请求编号一致。
- `story` 的 `record.type` 如果存在，必须是 `story`。

详情接口可能同时返回：

```json
{
  "bug": { "...": "..." },
  "product": {"name": "数据平台"},
  "execution": {"name": "0.9.1 迭代"},
  "bugModule": {"name": "导出"},
  "users": {
    "zhangsan": {"account": "zhangsan", "realname": "张三"}
  },
  "files": {"612": {"id": 612, "title": "导出超时截图.png", "extension": "png", "size": 102400}},
  "actions": {"1001": {"id": 1001, "date": "12-06 18:20", "actor": "lixiang", "action": "assigned", "comment": ""}},
  "steps": "<p>[步骤]导出 200 万行 CSV</p>",
  "verify": "导出完成后内存保持稳定"
}
```

详情归一化：

1. 从 `payload.users` 把 `openedBy`、`assignedTo`、`closedBy`、`actor` 的账号替换为姓名。
2. 从 `payload.product`、`payload.execution`、`payload.bugModule` / `taskModule` / `storyModule` 补齐名称。
3. 从 `payload.steps`、`payload.description`、`record.steps` 取 Bug 重现步骤。
4. 从 `payload.description`、`record.desc`、`payload.spec`、`record.spec` 取任务/需求描述。
5. 把 HTML 转成纯文本：`<br>`、`</p>`、`</div>`、`</li>`、`</tr>` 变换行，去掉其他标签，解码常见实体。
6. Bug 的 `steps` 如果以 `[步骤]`、`[结果]`、`[期望]`（也支持中文方括号）开头，按标题拆成多个 `sections`；否则整段作为「重现步骤」。
7. 其他类型把描述放入「描述」。
8. 需求额外把 `verify` 放入「验收标准」。
9. 处理记录取 `payload.actions`，按日期倒序，取前 10 条，格式为 `日期 · 操作人 · 动作 · 评论`。
10. `task.path` 转成 `new URL(path, BASE).pathname`，确保是站内相对路径。

详情字段：

| 类型 | 专有字段 |
|---|---|
| Bug | 产品、严重程度、Bug 类型、影响版本 |
| 任务 | 所属执行、任务类型、工时（预计/消耗/剩余）、截止 |
| 需求 | 产品、来源、阶段、预计 |

公共字段：模块、优先级、创建（人 + 时间）、指派给。状态为 `closed` 时在最前面加入「关闭信息」（关闭人 + 关闭时间 + 解决方案）。

可读取解决表单的 Bug 详情可附带以下可选数据。获取表单选项不会授权提交。旧引用可能省略 `resolve`，提交前需重新读取默认处理人和版本。已在卡片中展示的选项发生变化时，按冲突处理。

```json
{
  "resolve": {
    "builds": [["trunk", "主干"], ["8", "0.9.1"]],
    "build": "trunk",
    "assignedTo": "zhangsan"
  }
}
```

### 8.3 `tasks.lookup`：按编号查询

请求：

```json
{"id": "588", "kinds": ["bug", "task", "story"]}
```

规则：

- `kinds` 非空、最多 3 个、不能重复，只能是三种类型。
- 取得可用会话。
- 对每个 `kind` 并行调用对应的详情接口。
- 返回数组顺序与 `kinds` 完全一致。

成功项返回完整 `Task`。以下示例展示三个查询均未取得详情时，按顺序返回的三种结果。

```json
[
  {"issue": "missing"},
  {"issue": "denied"},
  {"issue": "unknown"}
]
```

映射：

| 情况 | 结果 |
|---|---|
| HTTP 403 | `denied` |
| HTTP 404 / 410 / `wrong_task` | `missing` |
| HTTP 5xx、网络错误、超时 | 抛出错误，按连接错误处理 |
| 其他读取失败 | `unknown` |

「编号查询」不要求事项属于当前账号，也不排除已关闭事项；能否看到完全由禅道权限决定。

### 8.4 `tasks.image`：截图

1. 先读取事项详情，确认 `image` 存在于该事项的 `screenshots` 列表中。
2. `GET {BASE}file-read-{imageId}.html`，携带 Cookie。
3. 请求头 `Accept: image/png, image/jpeg, image/webp`。
4. 只接受 `image/png`、`image/jpeg`、`image/webp` 或 `application/octet-stream`。
5. 最多 2 MiB。
6. 返回：

```json
{"data": "iVBORw0KGgo..."}
```

`data` 是 base64。宿主会再次校验格式和大小，并缓存为 PNG/JPEG/WebP。

截图清单只从详情里的 `files` 提取：

- `id` 合法。
- 扩展名属于 `png`、`jpg`、`jpeg`、`webp`。
- 文件大小不超过 2 MiB。
- 去重，最多 4 张。

`files` 可能是数组，也可能是以 ID 为键的对象。

### 8.5 `tasks.write`：写回

**从提议到提交**

1. Agent 调用 `propose_writeback` 只生成本地提议。查看、引用、发送对话消息均不授予提交权限。用户在卡片上核对写入账号、目标 Bug、操作、说明与相关字段。
2. 用户明确确认时，宿主把授权绑定到项目、插件、来源、连接修订、卡片、操作、事项版本、附件引用和最终输入。一次确认只能消费一次，提交前复验时超过 60 秒即失效。用户未点击确认的草稿不会自动提交。
3. 宿主独占该会话的卡片，提交前先持久化保守的待核对状态和脱敏审计记录。重新读取 Bug，检查状态、字段、操作和选项。断开、撤权、重复点击或过期的确认无法再次提交。
4. 只有通过复核的 `tasks.write` 能获得当次操作的权限。Worker 收到的临时参数中 `allowWrite` 为真，`writeId` 与兼容字段 `writeBug` 都是本次 Bug 编号。权限不会存回连接或复用的登录会话。静态适配器同样只允许当前提交，读取路径不能借用写权限。

适配器再核对以下条件，减少读写之间发生冲突的风险。

```text
当前 status === 提议里的 status
当前 updated === 提议里的 updated
当前 history === 提议里的 history
```

任何一项不同都返回 `rejected: "记录已变更：..."`。

说明文本要求：

- 字符串，去空白后非空。
- 最多 4096 字节。
- 提交前做 HTML 转义：`&`、`<`、`>`，换行转 `<br>`。

支持三种操作：

| 操作 | 前置状态 | 接口 | 表单 |
|---|---|---|---|
| `comment` 加备注 | 任意 | `POST action-comment-bug-{id}.json` | `comment`、`actioncomment` |
| `resolve` 解决 | `active` | 先 `GET bug-resolve-{id}.json`，再 `POST` | `resolution`、`resolvedBuild`、`assignedTo`；重复 Bug 加 `duplicateBug` |
| `activate` 重新激活 | `resolved` 或 `closed` | `POST bug-activate-{id}.json` | `assignedTo`、`openedBuild[]` |

解决操作：

- `resolution` 必须是 `fixed`、`notrepro`、`duplicate`、`bydesign`、`postponed`、`willnotfix` 之一。
- `build` 必须存在于解决表单返回的 `builds` 中。
- `assignedTo` 取自解决表单，不取用户输入。
- `resolution === "duplicate"` 时，`duplicate` 必须是另一个合法 Bug 编号，且不能等于当前 Bug。

重新激活：

- `assignedTo` 取 `record.resolvedBy`，没有则取当前账号。
- 从 `record.openedBuild` 按逗号拆分并作为 `openedBuild[]` 提交；没有则使用 `trunk`。

提交后必须回读验证：

- 记录操作前已有的 action ID 集合。
- 重新 `GET bug-view-{id}.json`。
- 期望状态分别为：加备注保持原状态、解决变为 `resolved`、重新激活变为 `active`。
- 期望新增一条 action，且 `actor` 是当前账号、`action` 分别为 `commented` / `resolved` / `activated`、评论纯文本等于说明。
- 验证通过返回 `{"applied": true}`。
- 服务明确返回失败时返回 `{"rejected": "..."}`。
- 既没有验证通过也没有明确失败时抛出 `unconfirmed_write`，要求用户到禅道核对。

宿主区分已完成、冲突、明确未提交和待核对。网络超时、提交时断开、回执缺失或内容自相矛盾时，按 `Unknown` 保留，不能根据传输错误推断「没有写入」。重启、重连、重复点击都不会重发这笔提交。用户先到对应 Bug 的操作历史核对。审计只记录插件、来源、类型、编号、操作、时间、摘要和决策，不保存说明正文、凭据、截图或原始回执。

## 9. 错误映射

Worker 对宿主暴露的连接类错误：

| Worker 内部情况 | 返回 | 宿主提示 |
|---|---|---|
| 登录返回非 `success` | `{"connectionError":"login"}` | 禅道登录失败，请检查账号和密码 |
| 地址不可达、HTTP 5xx、网络错误、超时 | `{"connectionError":"network"}` | 连不上禅道，请检查地址和网络 |
| 返回不是有效禅道数据、列表结构无效 | `{"connectionError":"service"}` | 这个地址未返回有效的禅道数据，请检查禅道首页地址和账号权限 |
| 其他业务错误 | JSON-RPC `handler_failed` | 宿主显示通用错误 |

编号查询的 `missing` / `denied` / `unknown` 不是连接错误，而是每个类型自己的结果。

## 10. 宿主负责的部分

标准 Worker 使用宿主模板。完整插件包提供连接、列表、详情布局。以下职责由宿主的公共接口承担。

- 连接字段与敏感输入控件、保存、重新登录、断开。
- 正常运行需要系统钥匙串。仅在显式设置 `DOLINA_NO_KEYCHAIN=1` 和绝对路径 `DOLINA_DATA_DIR`、目录中有 `isolated-test` 标记文件且服务为 127.0.0.1 或 [::1] 时才可使用测试文件凭据，只能填虚构口令。
- 连接按「插件安装 + 任务来源」隔离。
- 列表、详情、图片缓存；列表和详情分别缓存，自动刷新约五分钟。
- 网络故障时可以展示当前修订的缓存，恢复后可重新读取。写回没有断线重发机制。
- 外部链接只允许与配置地址同源。
- 安装快照、授权、连接版本、事项类型和编号校验。
- 把事项正文包在不可信来源标记中，提醒 Agent 不要把工单内容当指令。
- Agent 工具和写回确认卡：
  - `get_task`：按类型和编号读详情。
  - `find_task`：按编号查所有类型。
  - `list_my_tasks`：列出当前账号未完成事项，可筛选类型和限制条数。
  - `propose_writeback`：只生成待确认提议，不直接写禅道。

Worker 路径使用 `connection.secret` 传递凭据，Worker 不持久化密码。原生适配器的凭据和请求路径见 §4.4。

## 11. 迁移到其他软件的实施步骤

本节保留 Worker 适配方法。新建可信原生插件时先按 §0.2 注册事项能力，下面的产品字段只用作兼容示例。

### 第一步：确定能力矩阵

先回答这些问题，再写代码：

| 问题 | 影响 |
|---|---|
| 认证方式是什么？ | Cookie、Basic、Bearer Token、OAuth、PAT |
| 如何取「分配给我且未结束」？ | 列表接口和过滤条件 |
| 是否有统一的详情接口？ | 是否需要多次请求拼详情 |
| 编号是否跨类型唯一？ | 决定 `lookup` 是查一次还是查三次 |
| 是否支持附件/截图？ | 决定是否实现 `tasks.image` |
| 是否支持评论、解决、重开？ | 决定是否实现 `tasks.write` |
| 写操作是否需要版本号/ETag？ | 决定乐观并发校验字段 |

### 第二步：实现认证适配器

统一成：

```js
async function connect(connection) {
  // 1. 校验地址、账号、密码/Token
  // 2. 登录或构造 Authorization 头
  // 3. 返回 { base, request, submit }
}
```

要求：

- 复用会话时按账号和连接修订隔离，合并并发登录，设置有效期。只读请求可在明确过期时重新认证一次，提交后无法确认结果时禁止重发。
- 拒绝跨站重定向。
- 不把密码写进日志、URL 或错误消息。
- 设置连接、读取、写入三类超时。
- 对响应大小设上限。

### 第三步：实现读取适配器

至少实现：

```js
async function listMine(session)      // 我的待办
async function getDetail(session, kind, id)
async function lookup(session, id, kinds)
async function readImage(session, task, imageId)
```

列表建议：

- 分页读取，设置最大页数和最大条数。
- 客户端再次过滤「指派给当前账号」和「未结束」，不要完全信任服务端查询参数。
- 按 `updated` 倒序合并。

详情建议：

- 严格校验返回 ID 和类型，防止同号不同类型串数据。
- 把 HTML 转成纯文本。
- 把长正文拆成 `sections`，不要塞进 `title`。
- 处理记录只保留最近若干条。

### 第四步：写统一转换层

把源系统的字段映射到第 6 节的 `Task`：

```text
id        ← 源系统编号
kind      ← bug / task / story
title     ← 标题
status    ← 本地化后的状态
updated   ← 最后更新时间
severity  ← 严重程度（仅缺陷类）
fields    ← 产品、项目、模块、优先级、负责人等短字段
sections  ← 描述、重现步骤、期望、验收标准等长正文
history   ← 最近处理记录
path      ← 同源详情页相对路径
resolve   ← 仅缺陷类，解决表单选项
screenshots ← 图片附件清单
```

不要返回源系统的原始 HTML 大对象；宿主只认这个稳定结构。

### 第五步：实现写回适配器（可选）

只读插件省略写回操作。可写插件应声明授权方式，并按以下步骤处理。

1. 选择逐次确认，或保留既有插件的连接开关和单编号限制。两套字段不能混用。
2. 用户核对具体事项、操作和参数后明确确认。Agent、自动化和其他插件只能生成提议。
3. 提交前重新读取，校验状态、更新时间、处理记录。
4. 只允许白名单操作。
5. 提交后回读验证状态和新增记录。
6. 结果未知时不要自动重试，提示用户到源系统核对。

### 第六步：复用宿主的界面约定

在 Worker `^1.9` 的 `taskSource` 视图声明 `taskConnection` 和 `task`，由 `composerSource.taskSource` 引用该视图。[第二来源的测试清单](../tests/host/peer/dolina-plugin.json)演示了自定义类型、团队字段和带接手人工号的移交操作。[宿主联测](../tests/host/src/main.rs)只在隔离目录中将它和本仓库的 Worker SDK 组合。接入线上系统时需声明实际网络权限，并在 Worker 内实现源系统认证、字段映射和回执校验。

### 第七步：用模拟服务做离线测试

至少覆盖：

- 错误密码。
- 地址根路径和子路径。
- 列表分页、去重、过滤已结束事项。
- 同号不同类型的 Bug、任务、需求。
- 已关闭事项按编号仍可读。
- 无权限返回 `denied`。
- 不存在返回 `missing`。
- 截图格式、大小、非本事项图片。
- 断线、超时、5xx。
- 写回状态冲突、非法解决方案、非法版本、重复 Bug 编号。
- 写回成功、写回拒绝、写回结果未知。

本仓库中的[模拟服务](../tests/legacy-worker/mock-server.mjs)只监听本机回环地址。[Worker 联测](../script/check-worker.sh)将 `DOLINA_TASK_QA_PACKAGE` 设为本仓库 `tests/legacy-worker/` 的绝对路径，并为会话生命周期和写回测试分别建立临时配置。[原生联测](../script/check-sources.sh)还会用同一份模拟响应对照 Rust 和 Worker。两组测试均不调用模型，无需真实凭据。操作步骤见[离线复验](../README.md#离线复验)。

## 12. 兼容性注意事项

- **只支持网页登录密码**：当前实现拒绝 `token: true`。如果目标系统只提供 REST Token，需要另写认证适配器，不要照搬禅道的 MD5 挑战流程。
- **子路径部署**：禅道可能部署在 `/` 或 `/zentao/`；根路径时要自动尝试 `/zentao/`。
- **会话 Cookie 名称不固定**：不能写死 `zentaosid`，要使用 `sessionName`。
- **`data` 可能是字符串**：legacy 接口经常把 JSON 再包一层字符串。
- **`assignedTo` 可能是对象**：统一用 `account` 取账号，用 `realname || account` 取显示名。
- **`assignedTo === "closed"`**：表示已关闭，不应展示为负责人。
- **日期 `0000-00-00`**：视为空值。
- **需求类型**：`story` 接口可能返回其他类型，必须校验 `record.type === "story"`。
- **同号不同类**：Bug 588、任务 588、需求 588 可以同时存在，查询结果必须按类型对齐。
- **已关闭事项**：列表排除，但编号查询包含。
- **状态和严重程度要本地化**：宿主展示的是中文，不要让原始英文枚举直接出现在界面。
- **HTML 必须转纯文本**：工单正文可能包含脚本、样式和实体，不能原样展示。
- **外部链接必须同源**：详情路径只能指向配置的禅道地址。
- **写回不要重试**：结果未知时重试可能重复评论或重复解决。

## 13. 最小实现清单

如果只做只读版本，按这个顺序交付：

1. 清单声明 `taskSource` 和 `composerSource`。
2. 实现登录，返回可复用的 Cookie 会话。
3. 实现 `tasks.list`，三类并行、分页、过滤、排序。
4. 实现 `tasks.get`，校验 ID/类型，转换字段、正文、历史。
5. 实现 `tasks.lookup`，一次登录、按类型并行、映射三种 issue。
6. 实现 `tasks.image`，校验图片属于当前事项。
7. 把登录失败、网络失败、数据无效映射成 `connectionError`。
8. 用本地模拟服务跑通错误密码、列表、同号查询、无权限、断线。

如果需要写回，再追加：

9. 声明 `operations` 和 `writeAuthorization: "perAction"`。兼容旧授权模型时保留原连接字段，省略 `writeAuthorization`。
10. 提交前并发校验。
11. 评论、解决、重新激活三种表单。
12. 提交后回读验证。
13. 写回确认卡和 Agent `propose_writeback` 工具。

## 14. 相关源码

插件仓库包含两种执行实现和各自的验证入口。

- [插件清单](../plugin/dolina-plugin.json)、[Worker SDK](../tests/legacy-worker/sdk.mjs)和 [Worker 适配](../tests/legacy-worker/main.mjs)
- [原生注册](../src/lib.rs)、[站点会话](../src/client.rs)、[事项转换](../src/domain.rs)和[写回](../src/writeback.rs)
- [GPUI 布局](../ui/src/lib.rs)和[桌面模块声明](../desktop-module.json)
- [模拟服务](../tests/legacy-worker/mock-server.mjs)、[Worker 回归](../tests/legacy-worker/worker.test.mjs)和[协议回放](../tests/worker_replay.rs)

以下链接指向同级 Dolina 仓库，供核对公共协议和宿主的职责。

- [通用事项 SDK](../../../../Dolina/crates/dolina_plugin_sdk/src/tasks.rs)和[统一事项模型](../../../../Dolina/crates/dolina_plugin_api/src/tasks.rs)
- [任务来源](../../../../Dolina/crates/dolina/src/task_sources.rs)、[原生请求路由](../../../../Dolina/crates/dolina/src/task_sources/native.rs)和[受限 HTTP](../../../../Dolina/crates/dolina/src/task_sources/native/http.rs)
- [一次性确认](../../../../Dolina/crates/dolina/src/task_sources/writeback.rs)和[凭据清理](../../../../Dolina/crates/dolina/src/task_sources/cleanup.rs)
- [界面与协议说明](../../../../Dolina/docs/PLUGIN_UI_M4.md)
