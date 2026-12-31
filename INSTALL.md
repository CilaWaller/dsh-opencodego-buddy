# opencodego-buddy 安装说明（换电脑用）v1.18.0

按 baseURL 识别并维护六个供应商的模型目录：套餐类 `oc`（OpenCode Go）/ `cc`（Command Code）/ `od`（OpenDesign），免费类 `nv`（NVIDIA）/ `amd`（AMD Developer）/ `sn`（SenseNova）。刷新页顶部表格区分套餐与免费并选取 1–3 个；只有被选取的供应商才显示设置页页签与用量卡。插件代码复制到目标电脑的 DSH profile 内部，不依赖开发目录，测试目录不会一起复制。

## 功能

- **设置 → 模型目录刷新**：刷新页顶部「供应商 / 识别到标识 / 类别 / 选取」表格；默认 `oc + cc + nv`，最多选 3 个，选择持久化。
- **套餐类**：OC 页显示刷新日志与滚动 / 每周 / 每月订阅余额；CC 页显示模型表、独立刷新日志与账户信息；每轮 CC 探活共用一个 `CommandCode-Session-Id`（2026-12-23 起端点强制要求）；OD 页显示 OpenDesign 模型表与独立探活日志（工作区额度计费，官方无余额接口，不显示余量）。
- **免费类**：NV / AMD / SN 各自一键探活全部模型，显示可用性、延迟与历史实测速度，把可用的写回目录。
- **模型目录勾选保存**：三张模型表的「目录」列决定哪些模型留在目录；取消勾选后保存不再写入，后续探活也不会写回。
- **自动刷新**：按已选取供应商执行；免费类也会探活并向上游发请求。
- **用量**：只统计已选取供应商的真实对话 token、速度与柱状图；数据来自 `llm/stream` 包装，探活不计入。
- **状态文件**：`~/.dsh/opencodego-buddy-state.json`、`commandcode-buddy-state.json`、`opendesign-buddy-state.json`、`nvidia-buddy-state.json`、`amd-buddy-state.json`、`sensenova-buddy-state.json` 与 `opencodego-buddy-usage.json`。

## 前置条件

1. 目标电脑已安装 DeepSeek Harness，标准 desktop profile 自带 typert / remote / configEditor / llm 基础插件。
2. 在 `cordis.patch.yml` 的 `llm-pi-ai.providers` 中按需配置供应商，例如：

```yaml
providers:
  opencode-go:
    apiKeyEnv: OPENCODE_GO_API_KEY
    api: openai-completions
    baseURL: https://opencode.ai/zen/go/v1
  commandcode:
    apiKeyEnv: COMMANDCODE_API_KEY
    api: openai-completions
    baseURL: https://api.commandcode.ai/provider/v1
  opendesign:
    apiKeyEnv: OPENDESIGN_API_KEY
    api: openai-completions
    baseURL: https://amr-link.open-design.ai/v1
  nvidia:
    apiKeyEnv: NVIDIA_API_KEY
  amd:
    apiKeyEnv: AMD_API_KEY
    api: openai-completions
    baseURL: https://developer.amd.com.cn/radeon/api/v1
  sensenova:
    apiKeyEnv: SENSENOVA_API_KEY
    api: openai-completions
    baseURL: https://token.sensenova.cn/v1
```

未配置的分段显示「未检测到」，不影响其它路由。凭证需在 DSH 凭证机制中单独配置一次，不会随包复制。

## 方式一：自动安装（推荐，自包含）

```powershell
powershell -ExecutionPolicy Bypass -File .\INSTALL-Windows.ps1
```

脚本校验安装包、备份旧版本、复制到 `<profile>\.profile-src\opencodego-buddy`、更新 `package.json` 依赖与 bundle 列表，并用 DSH 自带 pnpm 安装。非默认 profile 可加 `-ProfileDir "D:\your\path"`。

**完全退出 DSH 后重启一次**（首次加载新 bundle 需要）。

## 方式二：DSH 界面安装

设置 → 插件 → 添加插件 → 选择解压后的文件夹，启用 bundle 后**完全重启 DSH**。

## 卸载

```powershell
.\INSTALL-Windows.ps1 -Uninstall
```

状态文件默认保留，可手动删除。

## 验证清单

- 设置左侧出现「模型目录刷新」，卡片标题右侧显示版本号。
- 刷新页顶部表格按 baseURL 识别到已配置供应商；选取 1–3 个后，只有被选取的供应商出现在页签与用量卡。
- 在免费类页签点「一键探活」，可用的模型写回目录；勾选列可保存/排除模型。
- 「用量」页只展示已选取供应商的统计；探活不计入。

## 升级 / 改代码

安装是复制快照，改源码后重新运行安装脚本并**完全重启 DSH**。改完建议跑测试：

```powershell
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" --test
```

## 包内容

`index.js`、`client.js`、`providers.js`、`free-probe.js`、`commandcode.js`、`opendesign.js`、`catalog.js`、`usage-ledger.js`、`typert.host.js`、`methods.js`、`free-methods.js`、`nv-methods.js`、`cordis.patch.yml`、`locale/`、`docs/`、`assets/`、图标与安装说明；`test/` 不随包分发。
