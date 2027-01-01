# opencodego-buddy 安装说明（换电脑用）v1.19.1

按 baseURL 识别并维护六个供应商的模型目录：套餐类 `oc`（OpenCode Go）/ `cc`（Command Code）/ `od`（OpenDesign），免费类 `nv`（NVIDIA）/ `amd`（AMD Developer）/ `sn`（SenseNova）。设置页只有三个页签：**供应商**（下拉切换查看和管理任一供应商）/ **刷新**（刷新全部与自动刷新计划）/ **用量**（全部供应商）。插件代码复制到目标电脑的 DSH profile 内部，不依赖开发目录，测试目录不会一起复制。

## 功能

- **设置 → 模型目录刷新**：三个页签「供应商 / 刷新 / 用量」。供应商页下拉可选择全部六个供应商；未配置的标注「未检测到」。
- **套餐类**：OpenCode Go 供应商页显示刷新日志与滚动 / 每周 / 每月订阅余额；Command Code 页显示模型表、独立刷新日志与账户信息，每轮 CC 探活共用一个 `CommandCode-Session-Id`（2026-12-23 起端点强制要求）；OpenDesign 页显示 OpenDesign 模型表与独立探活日志（工作区额度计费，官方无余额接口，不显示余量）。
- **免费类**：NV / AMD / SN 各自一键探活全部模型，显示可用性、延迟与历史实测速度，把可用的写回目录。
- **模型目录勾选保存**：各供应商模型表的「目录」列决定哪些模型留在目录；取消勾选后保存不再写入，后续探活也不会写回。异常 / 不稳定模型也可勾选并保存，保存后后续探活会保留；不可用与未探测的模型仍不可选。
- **刷新全部 / 自动刷新**：按顺序刷新所有已配置供应商（含免费类，会探活并向上游发请求）；各供应商页的「刷新 / 一键探活」只刷新当前供应商，不再有 1–3 个选取上限。
- **用量**：统计全部供应商的真实对话 token、速度与柱状图；数据来自 `llm/stream` 包装，探活不计入。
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
- 供应商页顶部下拉列出全部六个供应商（未配置的标注「未检测到」），切换后显示对应模型表、日志与操作按钮。
- 刷新页右上角有「刷新全部」，自动刷新计划同样覆盖全部已配置供应商；在免费类供应商页点「一键探活」，可用的模型写回目录；勾选列可保存/排除模型。
- 「用量」页展示所有供应商的统计；探活不计入。

## 升级 / 改代码

安装是复制快照，改源码后重新运行安装脚本并**完全重启 DSH**。改完建议跑测试：

```powershell
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" --test
```

## 包内容

`index.js`、`client.js`、`providers.js`、`free-probe.js`、`commandcode.js`、`opendesign.js`、`catalog.js`、`usage-ledger.js`、`typert.host.js`、`methods.js`、`free-methods.js`、`nv-methods.js`、`cordis.patch.yml`、`locale/`、`docs/`、`assets/`、图标与安装说明；`test/` 不随包分发。
