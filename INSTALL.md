# opencodego-buddy 安装说明（换电脑用）v1.15.6

让你的 **opencode-go / commandcode / nvidia 可用模型列表保持最新**：按订阅模型逐个探活，把真正能对话的写回 `llm-pi-ai` 路由，并按计划自动刷新；同一张设置卡里还有会话头注入（含 Command Code 的按轮会话 ID）与本地用量账本。

这个插件以“自包含”方式分发：插件代码会复制到目标电脑的 DSH profile 内部，不依赖开发目录。安装脚本只复制运行时必需的文件，源码里的测试目录不会一起进去。

## 功能

- **设置 → 模型目录刷新**：一张卡片五个页签 —— **OpenCode Go（日志） / Command Code / NVIDIA / 刷新 / 用量**。拉取 OpenCode Go 订阅的模型列表，按需探活后通过 `configEditor` 写入 `llm-pi-ai` 的 `opencode-go` 路由（不直接改 `cordis.patch.yml`），HMR 就地生效。支持手动刷新（运行中可取消）、自动刷新（每天 / 每周指定星期 / 按间隔）。
- **「Command Code」页签**：探活 `commandcode` 路由的全部模型，把可用的写回 `llm-pi-ai`。CC 页有自己的「刷新」按钮与独立日志；自动刷新计划仍一次覆盖两条订阅路由。模型表显示可用 / 不可用 / 不稳定 / 已排除、延迟与历史实测速度；同样是目录指纹 + 12 小时信任窗口 + 负缓存，目录不变时只探活新模型。
- **「NVIDIA」页签**：一个 **一键探活** 按钮——探活全部模型、显示状态与延迟、把可用的写回 `llm-pi-ai` 的 `nvidia` 路由。NVIDIA 的 `/v1/models` 会继续列出已下线（410）与只有向量/检索端点（404）的模型，探活会把它们从对话目录里排除；新模型只写 id 与显示名，不猜上下文上限。表格按「先可用、再按延迟从快到慢」排序，「测速」列是该模型在真实对话里测出的解码速度加权均值（没有样本时显示「—」）。
- **「用量」页签**：统计本机经 `opencode-go`、`commandcode` 与 `nvidia` 三条路由发出的**真实对话**——路由卡、今日统计、时/天/周柱状图、按模型的 token 与实测速度。数据来自宿主对每次流式调用的包装，**这个页面不向上游发任何请求**，探活请求按构造不计入，所以没有合成数字。
- **省流量的刷新策略**：opencode-go 与 commandcode 都按目录指纹复用上次结果；失败项有负缓存；目录没变化时跳过配置写入。手动刷新会强制全量探活。NVIDIA 段不缓存复用，按钮的含义就是「现在重测一遍」。
- **实时刷新日志**：按增量拉取，显示拉取列表、探活结果、排除原因和写入结果。
- **会话头注入**：为 open / opencode / opencode-go 的 LLM 流请求注入 `x-opencode-session`，保持提示缓存。默认 `uuid` 模式（不把 DSH 内部会话 id 发给 relay）。Command Code 的探活则每轮生成一个 UUID 作为 `CommandCode-Session-Id` 发送（该端点自 2026-12-23 起强制要求）。
- **剩余额度显示**：「OpenCode Go」页下方显示滚动 / 每周 / 每月三个窗口的剩余百分比和距下次重置的倒计时（侧栏额度条已移除，设置页是唯一的额度视图）。
- **设置持久化**：自动刷新规则、目录缓存和负缓存写入 `~/.dsh/opencodego-buddy-state.json`；Command Code 的目录缓存与探活结果写入 `~/.dsh/commandcode-buddy-state.json`；NVIDIA 的探活结果与延迟写入 `~/.dsh/nvidia-buddy-state.json`；用量账本写入 `~/.dsh/opencodego-buddy-usage.json`，重启 DSH 后都不会丢。

## 前置条件

1. 目标电脑已安装 DeepSeek Harness，且 profile 中带有 typert / remote / configEditor / llm 等基础插件（标准 desktop profile 自带）。
2. profile 的 `cordis.patch.yml` 中已配置 `opencode-go` 路由，例如：

   ```yaml
   - id: llm-pi-ai
     name: "@deepseek-ai/dsh-llm-pi-ai"
     config:
       providers:
         opencode-go:
           apiKeyEnv: OPENCODE_GO_API_KEY
   ```

   想用「NVIDIA」分段，还需在同一处配置 `nvidia` 路由（`apiKeyEnv: NVIDIA_API_KEY`，可省略 `baseURL`，默认 `https://integrate.api.nvidia.com/v1`）。想用「Command Code」分段，配置 `commandcode` 路由：

   ```yaml
          commandcode:
            apiKeyEnv: COMMANDCODE_API_KEY
            api: openai-completions
            baseURL: https://api.commandcode.ai/provider/v1
   ```

   没配置的分段会显示对应的「未找到 … 路由」提示，不影响其它路由。
3. 凭证 `OPENCODE_GO_API_KEY` / `COMMANDCODE_API_KEY` / `NVIDIA_API_KEY` 需要在目标电脑上通过 DSH 的凭证机制单独配置一次。凭证出于安全考虑不会随插件包复制。
4. 需要有效的 OpenCode Go / Go Plus 订阅；Command Code 需要可用的 `COMMANDCODE_API_KEY`；NVIDIA 分段需要可用的 NVIDIA API Key。

## 方式一：自动安装（推荐，自包含）

1. 把整个 `opencodego-buddy` 文件夹复制到目标电脑（U 盘 / 网盘都行）。
2. 在该文件夹里打开 PowerShell，执行：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\INSTALL-Windows.ps1
   ```

3. 脚本会自动完成：校验安装包、备份旧版本、复制插件到 profile 的 `.profile-src/opencodego-buddy`、更新
   `package.json` 的依赖与 bundle 列表（保留原格式并备份）、用 DSH 自带的 pnpm 安装。
4. **完全退出 DSH 后重启一次**（首次加载新 bundle 必须重启）。
5. 打开 DSH → 设置 → 模型目录刷新 验证；侧边栏底部应出现 `OpenCode` 额度卡。

如果你的 profile 不在默认位置（`%USERPROFILE%\.dsh\profiles\desktop`），指定路径：

```powershell
.\INSTALL-Windows.ps1 -ProfileDir "D:\your\path\.dsh\profiles\myprofile"
```

## 方式二：通过 DSH 界面安装

1. 打开 DSH → 设置 → 插件（Plugins）→ 添加插件（Add plugin）。
2. 选择解压后的 `opencodego-buddy` 文件夹。
3. 启用 bundle 后**完全重启 DSH**。

注意：这种方式通常是链接到原文件夹，安装后不要删除或移动该文件夹；方式一会把代码复制进 profile，更适合 U 盘分发。

## 方式三：手动安装（脚本失败时的兜底）

1. 把文件夹复制到 profile 下：`<profile>\.profile-src\opencodego-buddy`
2. 编辑 `<profile>\package.json`：
   - `dependencies` 里加：`"opencodego-buddy": "file:./.profile-src/opencodego-buddy"`
   - `dsh.profile.bundles` 数组里加一项：`"opencodego-buddy"`
3. 在 profile 目录执行：

   ```powershell
   pnpm install --dir "<profile>" --config.file-link=copy --no-frozen-lockfile
   ```

4. 完全重启 DSH 后到 设置 → 模型目录刷新 验证。

## 卸载

```powershell
.\INSTALL-Windows.ps1 -Uninstall
```

脚本会备份 `profile/package.json`、移除依赖与 bundle 条目、删除 `.profile-src/opencodego-buddy`，再执行一次 pnpm install。状态文件 `~/.dsh/opencodego-buddy-state.json`、`~/.dsh/commandcode-buddy-state.json` 与 `~/.dsh/nvidia-buddy-state.json` 默认保留，可手动删除。

## 验证清单

- 设置左侧列表出现「模型目录刷新」。
- 卡片顶部有 **OC / CC / NV / 刷新 / 用量** 五个页签；右上角的主操作跟随页签：「OC」与「CC」页是「刷新 / 保存」（各页只刷自己的路由），「NV」页是「一键探活 / 保存」，「刷新」与「用量」页没有主操作。
- 左侧边栏底部（用户头像上方）出现 `OpenCode` 卡片。
- 点击「刷新」，日志出现探活进度；模型表右下计数行的「全选 / 全不选」控制目录勾选，「保存」把勾选写回目录（取消勾选的模型不再写入，且探活也不会写回）。完成后设置页左侧显示模型清单。
- 切到「CC」：右上角同样是「刷新 / 保存」，下方是该路由的模型表、计数与独立的刷新日志；首次全量探活约 115 个模型、40–60 秒，之后目录不变时只探活新模型。订阅余额区显示余额、5 小时/每周窗口与账户基本信息。
- 切到「NVIDIA」：右上角变成「一键探活」（刷新按钮不再显示），下方是路由信息（端点、凭证状态）与模型表格。点「一键探活」应看到 410/404 的模型被标为「不可用」并写出原因。
- 「写入目录」在可用清单与目录一致时是禁用的，这属于正常现象。
- 「下次：…」跟随界面语言显示（英文界面不会出现中文时间）。
- 若额度显示 `–`：检查 `OPENCODE_GO_API_KEY` 是否已配置，以及 DSH 是否在凭证配置后重启过。
- 若 NVIDIA 页签显示「未找到 nvidia 路由」：profile 的 `cordis.patch.yml` 里还没配 `nvidia` 路由，或插件加载后没有重启。
- 若「用量」页显示「用量数据暂不可用」：宿主与界面版本不一致——**完全退出并重新打开 DSH**，让宿主重建 Remote 路由表。

## 升级 / 改代码

安装是复制快照（方式一 / 三），改了源码后不会自动生效。重新运行安装脚本（会先把旧目录移到 `.bak`）或重新复制文件并 `pnpm install`，然后**完全重启 DSH**。

改完代码建议先跑测试（Node 不在 PATH 时用 DSH 自带的）：

```powershell
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" --test
```

## 包内容

- `index.js` / `client.js` / `typert.host.js` / `methods.js` — opencode-go 那一半（宿主服务、客户端 UI、远程方法表与调用描述）。
- `nvidia.js` / `nv-methods.js` — NVIDIA 探活服务与它的方法表；`typert.host.js` 把两个命名空间合并进同一份清单。
- `cordis.patch.yml` — bundle 插入行。
- `locale/`、`docs/`、`icon.svg` — 本地化、文档、图标。
- `INSTALL-Windows.ps1` / `INSTALL.md` — 本安装脚本与说明（仅分发用，不影响插件运行）。
- `test/` — 纯函数与契约测试，不随包分发；在源码目录运行 `npm test` 即可。
