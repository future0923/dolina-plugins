# Dolina 官方插件

打开 Dolina 的「设置 → 插件 → 市场 → Dolina 官方」，选择插件，查看权限并确认安装。有新版本时可在客户端更新。安装包按需下载，安装后可从「我安装的」管理。

| 插件 | 用途 |
| --- | --- |
| 禅道 | 连接自己的禅道服务，查询待办、Bug、任务与研发需求 |
| Test Lab | 编写并运行移动端、接口和流程用例，查看测试报告 |

当前提供 Apple 芯片 Mac、Intel Mac、Windows x64 和 Linux x86_64 的原生插件，需要与插件 SDK 匹配的 Dolina 客户端。插件使用本机权限，请先核对权限说明。禅道需要配置服务和账号，运行移动测试需要相应的设备环境。

## 开发与测试

[Test Lab](plugins/testlab/README.md) 和[禅道](plugins/zentao/README.md) 的源码、测试、文档和打包入口都在此仓库。开发联测时将 `Dolina` 与 `dolina-plugins` 并排放置。从本仓库根目录运行以下命令，使用 Node 24–26、Rust 和已缓存的 Cargo 依赖。

```sh
cd plugins/testlab
npm ci
npm ci --prefix team --include=dev
npm test
bash script/check-desktop.sh
bash script/check-package.sh
cd ../zentao
bash script/check-sources.sh
bash script/check-worker.sh
```

Test Lab 的 npm 工作区直接使用[项目模板](plugins/testlab/packages/plugin/templates/project/kit)。团队逻辑在 [team](plugins/testlab/team) 维护。CI 和 macOS 独立打包都用 [build-native.mjs](plugins/testlab/script/build-native.mjs) 构建写入程序和网络代理，使用 [stage-native.mjs](plugins/testlab/script/stage-native.mjs) 装配服务。开发工作区依赖宿主，独立打包使用 [锁定的构建配置](plugins/testlab/script/native)，两者引用相同的 Rust 源码。改动程序依赖时同时检查两种构建。

## 发行方式

- [在线目录](./registry.json) 包含版本、平台、SDK、归档大小、SHA-256 与签名内容摘要。
- [Releases](../../releases) 按插件和版本分组。每个版本只有一条 Release，新平台或 SDK 追加附件。文件名标明系统、架构和 SDK 摘要前 12 位。packages 目录以完整 SHA-256 保存备用包。客户端只下载所选插件，安装前用内置公钥验签。
- 这里公开分发已签名的插件，新版禅道只分发原生 Rust 模块、清单和签名，无需 Node.js。Test Lab 仍包含运行所需的脚本和原生模块。请勿提交开发凭据、私钥、账号配置或用户数据。

## 维护者发布

1. 用与客户端匹配的 Dolina SDK 构建两个插件，在本机审核、签名并测试发行包。发布已有平台和 SDK 的新内容时提升插件版本号。
2. 在仓库根目录运行 `python3 scripts/catalog.py /path/to/plugin.dolina`。可一次提供多个包。脚本需要 Python 3 和 Node.js，保留其他条目并拒绝覆盖同版本。
3. 运行 `python3 scripts/catalog.py` 校验整个目录。按下方流程先验收候选包，再推送目录至 main。
4. GitHub Actions 会重新验证清单与 Ed25519 签名，创建缺少的 Release，并下载核对。发布任务无需签名私钥。若发布中断，可重新运行工作流。

## 构建与签名

此仓库同时维护 [禅道源码](./plugins/zentao) 和 [Test Lab 源码](./plugins/testlab)。[桌面构建](../../actions/workflows/desktop.yml) 将两个模块与同一提交的 [Dolina](https://github.com/future0923/Dolina) 和 SDK 配套编译，在各自系统上加载模块、检查入口并验证插件清单。工作流没有正式签名私钥。构建产物仅供验收，不能直接当作正式签名插件安装。

维护者下载并审核通过的构建压缩包后，在对应源码版本的本地仓库运行以下命令。摘要取自对应 GitHub Actions 产物，密钥和输出目录须位于仓库外。

```sh
npm ci --prefix plugins/testlab/team --include=dev --no-fund --no-audit
python3 scripts/sign.py "$ARCHIVE" --sha256 "$DIGEST" --key "$KEY" --out "$OUTPUT"
python3 scripts/catalog.py "$OUTPUT"/*.dolina
python3 scripts/catalog.py
```

先在本地生成目录并校验。将候选包和本次的 [验收清单](./.github/native-checks.json) 一起提交，暂时保留本地的 registry.json 改动。清单中每个平台填写 GitHub Actions 构建产物的编号、SHA-256、对应系统的 runner 名称和两个已签名包的 SHA-256。验收任务用同一套客户端加载模块，确认权限检查与篡改拦截有效。构建产物保留 3 天，请在有效期内验收。通过后再提交 registry.json 以更新商店并发布 Release。

目录按插件 ID、系统架构和 SDK 摘要分别记录版本。客户端根据运行平台和已加载的 SDK 选择包。相同插件的多个平台不会产生重复卡片。旧版客户端仍可获得对应的插件。签名前用本地审核过的源码和锁定依赖重新生成团队驱动，逐字节比对归档。签名流程不运行下载的程序。

## 其他开发者如何发布

自己的插件可以放在自己的 HTTPS Git 仓库。使用者从「添加市场」输入名称和仓库地址即可，更新也回到该仓库，不必提交给 Dolina 官方或在 GitHub 建 Release。

例如在仓库根目录创建 `.dolina-plugin/marketplace.json`，并在 `plugins/notes` 放入带有 `dolina-plugin.json` 的声明式插件。

```json
{
  "plugins": [
    {
      "name": "example.notes",
      "description": "项目笔记",
      "version": "1.0.0",
      "source": "./plugins/notes"
    }
  ]
}
```

请保持 name、插件 ID 和仓库地址稳定，更新时同时更新清单和插件版本。以上方式适用于声明式插件。可执行 Worker 有单独的权限审核要求。原生模块在主程序内运行，必须由客户端信任的发行方签名，放到自建服务器也不例外。直接托管本仓库的 registry.json 不会自动获得官方来源身份。
