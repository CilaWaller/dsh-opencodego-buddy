# opencodego-buddy

一个 DeepSeek Harness（DSH）插件：**让你的 OpenCode Go / Command Code / NVIDIA 可用模型列表保持最新**——按订阅模型逐个探活，把真正能对话的写回 `llm-pi-ai` 路由，并按计划自动刷新；同一张卡片里还有模型目录勾选保存、订阅余额与账户信息、会话头注入（Command Code 探活按轮注入会话 ID）与本地用量账本。

打开 **设置 → 模型目录刷新**，一张卡片五个页签：

| 页签 | 做什么 |
|---|---|
| OpenCode Go（日志） | 实时滚动日志：拉取列表、探活结果、排除原因、写入结果；下方是三个订阅余额区间 |
| Command Code | 探活 `commandcode` 路由的全部模型，逐行显示可用性 / 延迟 / 历史实测速度，把可用的写回路由；与 OpenCode Go 共用自动刷新计划 |
| **NVIDIA** | **一键探活**：探活全部模型、逐行显示可用性与延迟、把可用的写回 `nvidia` 路由；「测速」列是历史实测解码速度的加权均值 |
| 刷新 | 自动刷新计划（每天 / 每周指定星期 / 按间隔）、会话头状态（含 Command Code 的按轮会话 ID） |
| 用量 | 三条路由的真实对话用量：路由卡、今日统计、时/天/周柱状图、按模型 token 与实测速度 |

OpenCode Go 与 Command Code 两个页签各有自己的「刷新」按钮和独立日志：OC 页只刷 opencode-go，CC 页只刷 commandcode；两者各自有独立的目录缓存、负缓存与状态文件。Command Code 的探活请求每轮共用一个 `CommandCode-Session-Id`（该端点自 2026-12-23 起强制要求）。自动刷新计划（「刷新」页）仍一次覆盖两条订阅路由。NVIDIA 由自己的「一键探活」控制，不进入这条计划。

三张模型表都有「目录」勾选列：默认勾选全部可用模型，取消勾选的模型在「保存」后不再写入目录，之后的探活也不会把它写回。模型名以短名显示（`zai-org/glm-5.3` → `glm 5.3`），完整 id 在悬停提示里。

「用量」页的数据只来自 `llm/stream` 对三条路由每次流式调用的包装——**这个页面不向上游发任何请求**，探活请求按构造不经过它，所以上面是真实对话流量，没有合成数字。tok/s 只统计解码窗口且过了两道闸门（窗口 <250ms 或速率 >250 tok/s 都丢弃），免得一次 1ms 的样本把整张卡带到几千。柱状图的三个区间都补齐空桶：没有 token 的日子是零高度柱子，不是轴上消失的一天。

## 为什么需要探活

`GET /v1/models` 回答的是「这个账号能看到什么」，不是「这个账号能对话什么」：

- 已下线的模型仍留在列表里，对话请求返回 **410** 并带下线日期；
- 向量 / 检索 / 分类 / 重排模型根本没有 Chat Completions 端点，返回 **404**；
- 实测某个账号的 31 个目录模型里，只有 13~15 个真正可对话。

所以目录必须靠一次最小对话请求筛出来，不能直接采纳 `/models`。

## 写入的内容

- 可用（2xx）写入；
- 终态失败（400/403/404/410/422）一律不写；
- 暂时失败（429/5xx/超时）只保留**本来就在目录里**的模型——一次限流不该删掉一个能用的模型；
- **已存在的模型条目原样保留**（`name`、`contextWindow`、`maxTokens`、`input`、`reasoningEfforts`、`compat`）；
- 新模型只写 `id` 与由 id 推导的显示名，容量交给 pi-ai 的路由默认值（内置目录只描述 20 个 NVIDIA 模型，凭空编 `contextWindow` 会让请求被静默切成错误尺寸）；
- 通过 `configEditor` 写入，合并 inherited 与 current 两层，只替换 `providers.<route>.models`，其它 provider 不受影响；
- 没有任何可用模型时拒绝写入，不会清空目录。

## 安装

见 [INSTALL.md](INSTALL.md)。自包含分发：解压后在目录里运行

```powershell
powershell -ExecutionPolicy Bypass -File .\INSTALL-Windows.ps1
```

然后完全退出并重启 DSH。

前置条件：目标 profile 的 `cordis.patch.yml` 里已配置对应路由，且 `OPENCODE_GO_API_KEY` / `NVIDIA_API_KEY` 凭证已配置。**API Key 不随插件分发。**

## 开发

```sh
npm test        # node:test，含安装清单守卫（导入集合 ⊆ 拷贝清单 ⊆ files）
```

测试覆盖状态分类、保留规则、条目合并、状态清理，以及双命名空间契约：两个方法表各自实现、Typert 清单 id 唯一、`$mount` 只调用一次、设置页注册早于挂载、中英文案完整、主题 token 存在。另有用量账本（窗口闸门、加权速率、脏输入不抛、状态往返）、`llm/stream` 包装器（经真实宿主半边驱动）、五个页签的顺序与归属、三条路由的用量断言、语言键与 CSS 类一致性，以及最小 React 运行时的渲染冒烟。

`test/install-manifest.test.js` 守的是**分发与安装**这一侧：`index.js` / `nvidia.js` / `typert.host.js` / `client.js` 的相对导入必须同时出现在安装脚本的完整性清单与拷贝清单、以及 `package.json` 的 `files` 里；安装脚本不得再写死版本号、必须带 UTF-8 BOM；`files` 每条都在磁盘上，changelog 首条版本与 `package.json` 一致；分发文件不含本机绝对路径。它来自一次真实事故——1.10.0 新增 `usage-ledger.js` 时安装脚本没跟上，全新安装会因少一个文件而整个 bundle 解析失败。

## 结构

```
index.js            opencode-go 那一半的宿主服务；挂 llm/stream 包装器与用量账本，并驱动 Command Code 同批刷新
catalog.js          与路由无关的目录规划：分类、指纹、信任窗口、负缓存、模型写入形状
commandcode.js      Command Code 探活服务：/models → 逐模型探活 → configEditor 写回
nvidia.js           NVIDIA 探活服务
usage-ledger.js     用量账本：按路由 / 日 / 模型累计 token、TTFT 与解码窗口
client.js           浏览器 UI（单次 $mount 携带 ogrefresh + nvprobe 两个命名空间）
methods.js          opencode-go 的 Remote 方法表
nv-methods.js       NVIDIA 的 Remote 方法表
typert.host.js      合并后的 Typert 清单
cordis.patch.yml    bundle 插入行
locale/ docs/ icon.svg / assets/   本地化、文档、图标（assets 是市场卡片位图）
awesome-entry.yml   awesome-dsh-plugin 收录条目草稿
scripts/            打包与发布校验：pack.cjs（zip，含导入集合前置校验）、verify.cjs（发布门禁）、add-bom.cjs（.ps1 的 UTF-8 BOM）
test/                node:test，含安装清单守卫与最小 React 运行时渲染冒烟
```

## 许可

MIT
