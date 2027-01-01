# opencodego-buddy

一个 DeepSeek Harness（DSH）插件：**按 baseURL 识别并维护六个供应商的模型目录**——套餐类 OpenCode Go（`oc`）/ Command Code（`cc`）/ OpenDesign（`od`），免费类 NVIDIA（`nv`）/ AMD Developer（`amd`）/ SenseNova（`sn`）。逐模型探活，把真正能对话的写回 `llm-pi-ai` 路由。**所有供应商同时生效**，设置页只有三个页签：

1. **供应商** — 顶部下拉框切换当前显示和管理的供应商；下方是该供应商的模型表、探活结果、日志（OC / CC 还带订阅余额）与自己的「刷新 / 保存」按钮。
2. **刷新** — 「刷新全部」按钮、自动刷新计划与会话状态。自动刷新与「刷新全部」覆盖所有**已配置**的供应商（含免费类）；不再有 1–3 个的选取上限。
3. **用量** — 本机所有供应商的真实对话 token、速度、柱状图与按模型统计。

打开 **设置 → 模型目录刷新**。供应商下拉列出全部六个（`oc / cc / od / nv / amd / sn`），未配置的会标注「未检测到」；切换只改变当前显示的供应商，不影响其它供应商继续工作。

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

- 供应商页的「刷新 / 一键探活」只作用于当前显示的供应商；刷新页的「刷新全部」按顺序刷新全部已配置供应商；自动刷新计划与「刷新全部」一致（免费类也会发探活请求）。
- 模型表的「目录」勾选列决定哪些模型留在目录；取消勾选的模型在「保存」后不再写入，后续探活也不会写回。状态为「异常 / 不稳定」的模型也可以勾选并保存，保存后后续探活会保留它；「不可用」与未探测的模型仍不可选。
- Command Code 的探活请求每轮共用一个 `CommandCode-Session-Id`（该端点自 2026-12-23 起强制要求）。
- OpenDesign Router 是按工作区额度计费的套餐端点：探活与对话都会消耗套餐用量，且官方无余额查询接口，因此 OD 页不显示余量区块。
- 「用量」页统计全部供应商的真实对话 token、速度与柱状图；数据只来自 `llm/stream` 包装，探活不计入。

## 为什么需要探活

`GET /v1/models` 回答的是「这个账号能看到什么」，不是「这个账号能对话什么」：已下线模型仍列在表里并返回 410，向量 / 检索 / 分类 / 重排模型没有 Chat Completions 端点返回 404。因此目录必须靠一次最小对话请求筛出来。

## 安装

```bash
dsh plugin add opencodego-buddy
# 或指定版本
dsh plugin add opencodego-buddy@1.19.1
```

Windows 离线分发包见 `INSTALL-Windows.ps1` 与 `INSTALL.md`。宿主端改动需要完全重启 DSH 后生效。

## 自检

```sh
node --test
```

## 许可

MIT — 见 [LICENSE](LICENSE)。
