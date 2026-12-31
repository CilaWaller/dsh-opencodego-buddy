# opencodego-buddy

一个 DeepSeek Harness（DSH）插件：**按 baseURL 识别并维护六个供应商的模型目录**——套餐类 OpenCode Go（`oc`）/ Command Code（`cc`）/ OpenDesign（`od`），免费类 NVIDIA（`nv`）/ AMD Developer（`amd`）/ SenseNova（`sn`）。逐模型探活，把真正能对话的写回 `llm-pi-ai` 路由；刷新页顶部的供应商选取表可勾选 1–3 个，只有被选取的供应商才显示在设置页与用量卡中。

打开 **设置 → 模型目录刷新**。**刷新**页最上方是供应商表：

| 列 | 内容 |
|---|---|
| 供应商 | OpenCode Go / Command Code / OpenDesign / NVIDIA / AMD Developer / SenseNova |
| 识别到标识 | 按 `baseURL` 自动识别到的短标识与配置 key；未配置则显示「未检测到」 |
| 类别 | 套餐（`cc`、`oc`、`od`）/ 免费（`nv`、`amd`、`sn`） |
| 选取 | 勾选参与本插件的页签、用量与自动刷新；1–3 个，默认 `oc + cc + nv` |

被选取的供应商才出现在页签中：OC（OpenCode Go 日志与订阅余额）、CC（Command Code 模型与账户）、OD（OpenDesign 模型与探活日志）、NV / AMD / SN（免费模型一键探活与测速）、刷新、用量。选满 3 个时再勾选会提示先取消一个；选择持久化在 `~/.dsh/opencodego-buddy-state.json`。

## 按 URL 识别的端点

| 标识 | 类别 | baseURL | 凭证 |
|---|---|---|---|
| `oc` | 套餐 | `https://opencode.ai/zen/go/v1` | `OPENCODE_GO_API_KEY` |
| `cc` | 套餐 | `https://api.commandcode.ai/provider/v1` | `COMMANDCODE_API_KEY` |
| `od` | 套餐 | `https://amr-link.open-design.ai/v1` | `OPENDESIGN_API_KEY` |
| `nv` | 免费 | `https://integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY` |
| `amd` | 免费 | `https://developer.amd.com.cn/radeon/api/v1` | `AMD_API_KEY` |
| `sn` | 免费 | `https://token.sensenova.cn/v1` | `SENSENOVA_API_KEY` |

provider key 可任意命名；未写 `baseURL` 时按经典 key 兜底识别。

## 刷新、保存与自动刷新

- 每个供应商页的「刷新 / 一键探活」只作用于自己；自动刷新计划按已选取的供应商执行（包含免费类，会向上游发探活请求）。
- 模型表的「目录」勾选列决定哪些模型留在目录；取消勾选的模型在「保存」后不再写入，后续探活也不会写回。
- Command Code 的探活请求每轮共用一个 `CommandCode-Session-Id`（该端点自 2026-12-23 起强制要求）。
- OpenDesign Router 是按工作区额度计费的套餐端点：探活与对话都会消耗套餐用量，且官方无余额查询接口，因此 OD 页不显示余量区块。
- 「用量」页统计已选取供应商的真实对话 token、速度与柱状图；数据只来自 `llm/stream` 包装，探活不计入。

## 为什么需要探活

`GET /v1/models` 回答的是「这个账号能看到什么」，不是「这个账号能对话什么」：已下线模型仍列在表里并返回 410，向量 / 检索 / 分类 / 重排模型没有 Chat Completions 端点返回 404。因此目录必须靠一次最小对话请求筛出来。

## 安装

```bash
dsh plugin add opencodego-buddy
# 或指定版本
dsh plugin add opencodego-buddy@1.17.2
```

Windows 离线分发包见 `INSTALL-Windows.ps1` 与 `INSTALL.md`。宿主端改动需要完全重启 DSH 后生效。

## 自检

```sh
node --test
```

## 许可

MIT — 见 [LICENSE](LICENSE)。
