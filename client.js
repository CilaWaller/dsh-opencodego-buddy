/**
 * Client half of the opencode-go refresh panel.
 *
 * Registers one Settings section (`settings.section`) with a five-tab card
 * under Settings > Catalog refresh:
 *
 *   1. Log          — the rolling refresh log, last result, and the three
 *                     subscription windows underneath it;
 *   2. Command Code — the `commandcode` route's catalog and verdicts, kept by
 *                     the same refresh run and the same auto-refresh schedule;
 *   3. NVIDIA       — one-button probe, with the measured decode rate beside
 *                     the latency of each model;
 *   4. Refresh      — the auto-refresh schedule and a compact session-header
 *                     block;
 *   5. Usage        — local usage of all three routes: route cards, today's
 *                     numbers, a bar chart, and the per-model speed table.
 *
 * The Refresh page opens with a provider selection table: detected providers
 * are labelled by short id (oc / cc / nv / amd / sn), classified as plan or
 * free, and 1-3 of them may be picked. Only picked providers appear as tabs
 * and in the usage page; the selection is persisted by the host.
 *
 * All work lives in the host services `ctx.get('remote.ogrefresh')` and
 * `ctx.get('remote.nvprobe')`; this module only renders and drives them. The
 * Command Code page deliberately has no Remote namespace of its own: its
 * snapshot rides `ogrefresh.status()` because it shares that page's status
 * poll and schedule. The card header carries one primary action per tab —
 * refresh/cancel on the two model pages, the probe on the NVIDIA page, nothing
 * on the others — because an action belongs to the route it acts on and a
 * schedule starts nothing. Polling is 300ms while a refresh runs and 3s when
 * idle (6s once the window is hidden — hidden only slows the panel-level status poll),
 * and a tab that is not on screen polls nothing, because only the active tab is
 * mounted: the card keeps its request rate proportional to what the reader can
 * actually see.
 */
window.__ModuleLoader__.load({
  id: 'opencodego-buddy',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useRef = React.useRef

    const PANEL_ID = 'og-refresh'
    const NS = 'ogrefresh'
    const NV_NS = 'nvprobe'
    const PROVIDER_NS = { nv: 'nvprobe', amd: 'amdprobe', sn: 'snprobe' }
    const DEFAULT_SELECTION = ['oc', 'cc', 'nv']
    const PROVIDER_META = [
      { id: 'cc', label: 'CC', name: 'Command Code', kind: 'plan' },
      { id: 'oc', label: 'OC', name: 'OpenCode Go', kind: 'plan' },
      { id: 'od', label: 'OD', name: 'OpenDesign', kind: 'plan', base: 'https://amr-link.open-design.ai/v1' },
      { id: 'nv', label: 'NV', name: 'NVIDIA', kind: 'free', base: 'https://integrate.api.nvidia.com/v1' },
      { id: 'amd', label: 'AMD', name: 'AMD Developer', kind: 'free', base: 'https://developer.amd.com.cn/radeon/api/v1' },
      { id: 'sn', label: 'SN', name: 'SenseNova', kind: 'free', base: 'https://token.sensenova.cn/v1' },
    ]
    /** Route names the host ledger keys its rows by (see index.js). */
    const ROUTE_OG = 'opencode-go'
    const CC_ROUTE = 'commandcode'
    const NV_ROUTE = 'nvidia'
    const OD_ROUTE = 'opendesign'
    const LOG_MAX = 400
    // Matches the host-side 60s cache; polling faster only repeats same data.
    const QUOTA_POLL_MS = 60_000
    /**
     * How a poller reacts to failures.
     *
     * A dead host must not be hammered at the idle cadence forever: each
     * consecutive failure doubles the wait, capped so the retry never drifts
     * out of the session. `POLL_FAIL_LIMIT` is where the panel-level status
     * poll stops asking altogether and says the host is unavailable — the
     * reader keeps an explicit retry, because a silent "idle" panel reads as
     * "nothing to do" rather than "the host is gone".
     */
    const POLL_FAIL_LIMIT = 5
    const POLL_FAIL_MAX_MS = 60_000
    const pollDelay = (baseMs, fails) => (fails > 0
      ? Math.min(baseMs * 2 ** (fails - 1), POLL_FAIL_MAX_MS)
      : baseMs)

    const DEFAULT_SCHEDULE = { enabled: false, mode: 'daily', weekdays: [1], time: '09:00', intervalMin: 60, listOnly: false }

    const ZH = {
      locale: 'zh-CN',
      title: '模型目录刷新',
      tabsLabel: '页面切换',
      tabRefresh: '刷新',
      providerColVendor: '供应商',
      providerColDetected: '识别到标识',
      providerColKind: '类别',
      providerColPick: '选取',
      providerKindPlan: '套餐',
      providerKindFree: '免费',
      providerNotDetected: '未检测到',
      providerHint: '按 baseURL 识别；最多选取 1–3 个供应商，被选取的才会显示在设置栏中。',
      providerPick: '选取此供应商',
      providerUnpick: '取消选取',
      providerMin: '至少保留 1 个供应商。',
      providerMax: '最多选取 3 个供应商，请先取消一个。',
      providerRestartHint: '请完全重启 DSH 后重试以生效。',
      tabLog: 'OC',
      tabLogSection: '刷新日志',
      statusReady: '目录已就绪',
      statusIdle: '待命',
      statusWorking: '正在刷新目录',
      statusFailed: '刷新需要处理',
      // Said when the status poll has given up on an unreachable host; the
      // two lines are the same fact at two lengths (header line / notice).
      hostUnavailable: '宿主服务不可用：已停止轮询；可完全重启 DSH 或点「重试」。',
      hostDown: '宿主不可用',
      retryPoll: '重试',
      scheduleHint: '选择适合你的更新频率',
      logEmptyTitle: '等待第一次刷新',
      sessionEmpty: '尚未产生会话请求',
      logCount: (n) => `${n} 条记录`,
      agoSeconds: (n) => `${n} 秒前`,
      agoMinutes: (n) => `${n} 分钟前`,
      agoHours: (n) => `${n} 小时前`,
      agoDays: (n) => `${n} 天前`,
      progressOf: (done, total) => `${done}/${total}`,
      progressLabel: '刷新进度',
      fastModel: (name, tps) => `最快 ${name} · ${tps} tok/s`,
      nextFireTitle: '下次自动刷新',
      refreshNow: '刷新',
      refreshing: '刷新中…',
      refreshHint: '强制重新探活全部模型',
      probed: (done, total) => `探活进度 ${done}/${total}`,
      writing: '正在写入配置…',
      autoRefresh: '自动刷新',
      listOnly: '只刷新列表',
      autoOn: '已开启',
      autoOff: '已关闭',
      mode: '执行方式',
      modeDaily: '每天',
      modeWeekly: '每周指定星期',
      modeInterval: '按间隔',
      weekdays: '星期（1=一 … 7=日）',
      refreshTime: '刷新时间',
      intervalMin: '间隔（分钟）',
      soon: '即将触发',
      tomorrow: (t) => `明天 ${t}`,
      weekday: (label, t) => `周${label} ${t}`,
      dateLabel: (m, d, t) => `${m}月${d}日 ${t}`,
      weekdayNames: ['日', '一', '二', '三', '四', '五', '六'],
      headerPending: '等待首次请求',
      statusLabel: '状态',
      sessionRunning: '运行中',
      sessionIdle: '待命',
      sessionHits: (n, at) => `命中 ${n} 次 · 最近 ${at}`,
      quotaTitle: '剩余额度显示',
      clear: '清除',
      lastRefresh: '最近一次刷新',
      failed: (e) => `失败：${e}`,
      added: '新增 ',
      removed: '移除 ',
      none: '无',
      resultMeta: (at, count, ms) => `${at} · ${count} 个模型 · ${ms} ms`,
      ogEmpty: '还没有模型数据，点右上角「刷新」拉取并探活。',

      ogStateOk: '可用',
      ogStateOkFree: '可用/免费',
      ogStateDead: '不可用',
      ogStateSlow: '不稳定',
      ogStateExcluded: '已排除',
      ogStateCarried: '沿用',
      ogStateUnknown: '未探测',
      ogColModel: '模型',
      ogColState: '状态',
      ogColMs: '延迟 (ms)',
      ogInCatalog: '在目录',
      ogNotInCatalog: '未写入',
      ogRouteUnavailable: '未找到 opencode-go 路由：请在 cordis.patch.yml 配置 baseURL 为 https://opencode.ai/zen/go/v1 的供应商（或保留 opencode-go 路由名）',
      rolling: '滚动',
      weekly: '每周',
      monthly: '每月',
      resetSoon: '即将重置',
      resetMin: (m) => `${m} 分钟后重置`,
      resetHour: (hh, mm) => `${hh} 小时${mm ? ` ${mm} 分` : ''}后重置`,
      resetDay: (d, hh) => `${d} 天${hh ? ` ${hh} 小时` : ''}后重置`,
      noDataShort: '暂无数据',
      unknown: '未知',
      weekdaysShort: [
        { v: 1, label: '一', full: '星期一' },
        { v: 2, label: '二', full: '星期二' },
        { v: 3, label: '三', full: '星期三' },
        { v: 4, label: '四', full: '星期四' },
        { v: 5, label: '五', full: '星期五' },
        { v: 6, label: '六', full: '星期六' },
        { v: 7, label: '日', full: '星期日' },
      ],
      // ── NVIDIA tab ──────────────────────────────────────────────────────
      tabNvidia: 'NV',
      nvColModel: '模型',
      nvColState: '状态',
      nvColMs: '延迟',
      nvStateOk: '可用',
      nvStateDead: '不可用',
      nvStateSlow: '异常',
      nvInCatalog: '目录中',
      nvNotInCatalog: '未写入目录',
      nvProbeNow: '一键探活',
      nvProbingShort: '探活中…',
      nvProbeHint: '探活全部模型并把可用的写回目录',
      nvLastRun: (at, elapsed) => `${at} · 用时 ${elapsed}`,
      nvRouteUnavailable: (name, base) => `未找到 ${name} 路由：请在 cordis.patch.yml 配置 baseURL 为 ${base} 的供应商（或保留原路由名）`,
      nvEmpty: '还没有探活结果',
      nvColSpeed: '测速',
      nvSpeedTip: '来自真实会话的历史解码速度（tok/s）；— 表示暂无样本。',
      // ── Command Code tab ────────────────────────────────────────────────
      tabCommandcode: 'CC',
      // ── OpenDesign tab ──────────────────────────────────────────────────
      tabOpendesign: 'OD',
      odInCatalog: '在目录',
      odNotInCatalog: '未写入',
      odEmpty: '还没有 OpenDesign 模型数据，点右上角「刷新」拉取并探活。',
      odRouteUnavailable: '未找到 opendesign 路由：请在 cordis.patch.yml 配置 baseURL 为 https://amr-link.open-design.ai/v1 的供应商（或保留 opendesign 路由名）',
      odPlanNote: 'OpenDesign Router 为套餐类端点（工作区额度计费），探活与对话都消耗套餐用量；无余额查询接口。',
      ccColModel: '模型',
      ccColState: '状态',
      ccColMs: '延迟 (ms)',
      ccInCatalog: '在目录',
      ccNotInCatalog: '未写入',
      ccEmpty: '还没有 Command Code 模型数据，点右上角「刷新」拉取并探活。',

      ccRouteUnavailable: '未找到 commandcode 路由：请在 cordis.patch.yml 配置 baseURL 为 https://api.commandcode.ai/provider/v1 的供应商（或保留 commandcode 路由名）',
      ccBalance: '余量',
      ccFiveHour: '5 小时',
      ccCreditUnit: '额度',
      accountPlan: '套餐',
      ccWindowExceeded: '已用满',
      save: '保存',
      saveHint: '按勾选写回模型目录；取消勾选的模型不再写入目录',
      keepHeader: '目录显示',
      accountInfo: '基本信息',
      accountName: '账户',
      accountOrg: '组织',
      infoCredential: '凭证',
      infoEndpoint: '端点',
      infoModels: '目录模型',
      infoReadAt: '读取于',
      summaryRequests: '账期内请求',
      summaryCredits: '消耗 credits',
      selectAll: '全选',
      selectNone: '全不选',
      shareRefreshHint: '各页按钮只刷新自己的供应商；自动刷新计划覆盖所有已选取的供应商（含免费类）。',
      // ── usage page ──────────────────────────────────────────────────────
      tabUsage: '用量',
      usageRange: (today, all) => `今日 ${today} 次 · 累计 ${all} 次`,
      usageRouteTitle: '按路由',
      usageStatTokens: '今日 token',
      usageStatIn: (n) => `输入 ${n}`,
      usageStatThink: (n) => `思考 ${n}`,
      usageStatRequests: '今日请求',
      usageStatTtft: '首帧均值',
      usageStatTps: '解码速度',
      usageNone: '—',
      usageEmpty: '暂无记录：用任一路由发一条消息即开始统计。',
      usageUnavailable: '用量暂不可用：宿主未应答账本接口；请完全退出并重启 DSH。',
      usageScope: '只统计本机已选取供应商的真实对话；探活不计入，也非订阅余额（余额在「OpenCode Go」页）。',
      // ── usage chart ─────────────────────────────────────────────────────
      usageChartTitle: '用量',
      usageChartHour: '时',
      usageChartDay: '天',
      usageChartWeek: '周',
      usageChartRangeHour: (day) => `${day} · 逐小时`,
      usageChartRangeDay: '近 14 天 · 每日',
      usageChartRangeWeek: '近 8 周 · 每周',
      usageChartHint: '柱高是该时段 token 总量；悬停看数值与路由拆分。',
      usageModelTitle: '按模型',
      usageColModel: '模型',
      usageColRoute: '路由',
      usageColCalls: '请求',
      usageColTokens: 'token',
      usageColTtft: '首帧',
      usageColTps: 'tok/s',
      usageColFail: '失败',
      usageTpsNone: '暂无实测',
      usageTipTps: '速度',
      usageRouteOg: 'OpenCode Go',
      usageRouteCc: 'Command Code',
      usageRouteOd: 'OpenDesign',
      usageRouteNv: 'NVIDIA',
      usageRouteAmd: 'AMD Developer',
      usageRouteSn: 'SenseNova',
      quotaSectionTitle: '订阅余额',
    }

    const EN = {
      locale: 'en-US',
      title: 'Catalog refresh',
      tabsLabel: 'Sections',
      tabRefresh: 'Refresh',
      providerColVendor: 'Provider',
      providerColDetected: 'Detected id',
      providerColKind: 'Class',
      providerColPick: 'Pick',
      providerKindPlan: 'Plan',
      providerKindFree: 'Free',
      providerNotDetected: 'not detected',
      providerHint: 'Detected by baseURL; pick 1–3 providers. Only picked providers appear in Settings.',
      providerPick: 'Pick this provider',
      providerUnpick: 'Unpick',
      providerMin: 'Keep at least 1 provider.',
      providerMax: 'Pick at most 3 providers; unpick one first.',
      providerRestartHint: 'Restart DSH fully to apply.',
      tabLog: 'OC',
      tabLogSection: 'Refresh log',
      statusReady: 'Catalog ready',
      statusIdle: 'Idle',
      statusWorking: 'Refreshing catalog',
      statusFailed: 'Refresh needs attention',
      // Said when the status poll has given up on an unreachable host; the
      // two lines are the same fact at two lengths (header line / notice).
      hostUnavailable: 'Host unavailable: polling stopped — fully restart DSH or press “Retry”.',
      hostDown: 'Host unavailable',
      retryPoll: 'Retry',
      scheduleHint: 'Choose a cadence that works for you',
      logEmptyTitle: 'Ready for the first refresh',
      sessionEmpty: 'No session requests yet',
      logCount: (n) => `${n} entr${n === 1 ? 'y' : 'ies'}`,
      agoSeconds: (n) => `${n}s ago`,
      agoMinutes: (n) => `${n}m ago`,
      agoHours: (n) => `${n}h ago`,
      agoDays: (n) => `${n}d ago`,
      progressOf: (done, total) => `${done}/${total}`,
      progressLabel: 'Refresh progress',
      fastModel: (name, tps) => `fastest ${name} · ${tps} tok/s`,
      nextFireTitle: 'Next auto refresh',
      refreshNow: 'Refresh',
      refreshing: 'Refreshing…',
      refreshHint: 'Force-probe every model',
      probed: (done, total) => `Probing ${done}/${total}`,
      writing: 'Writing config…',
      autoRefresh: 'Auto refresh',
      listOnly: 'List only',
      autoOn: 'On',
      autoOff: 'Off',
      mode: 'Schedule',
      modeDaily: 'Daily',
      modeWeekly: 'Weekly',
      modeInterval: 'Interval',
      weekdays: 'Weekdays (1=Mon … 7=Sun)',
      refreshTime: 'Time',
      intervalMin: 'Interval (minutes)',
      soon: 'about to run',
      tomorrow: (t) => `tomorrow ${t}`,
      weekday: (label, t) => `${label} ${t}`,
      dateLabel: (m, d, t) => `${m}/${d} ${t}`,
      weekdayNames: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      headerPending: 'Awaiting first request',
      statusLabel: 'Status',
      sessionRunning: 'Active',
      sessionIdle: 'Standby',
      sessionHits: (n, at) => `${n} hit${n === 1 ? '' : 's'} · last ${at}`,
      quotaTitle: 'Remaining quota',
      clear: 'Clear',
      lastRefresh: 'Last refresh',
      failed: (e) => `Failed: ${e}`,
      added: 'Added ',
      removed: 'Removed ',
      none: 'none',
      resultMeta: (at, count, ms) => `${at} · ${count} models · ${ms} ms`,
      ogEmpty: 'No model data yet. Click “Refresh” to fetch and probe.',

      ogStateOk: 'Usable',
      ogStateOkFree: 'Usable · free',
      ogStateDead: 'Unavailable',
      ogStateSlow: 'Unstable',
      ogStateExcluded: 'Excluded',
      ogStateCarried: 'Carried over',
      ogStateUnknown: 'Unprobed',
      ogColModel: 'Model',
      ogColState: 'State',
      ogColMs: 'Latency (ms)',
      ogInCatalog: 'In catalog',
      ogNotInCatalog: 'Not written',
      ogRouteUnavailable: 'No opencode-go route found — set a provider baseURL to https://opencode.ai/zen/go/v1 in cordis.patch.yml (or keep the opencode-go key)',
      rolling: 'Rolling',
      weekly: 'Weekly',
      monthly: 'Monthly',
      resetSoon: 'resets soon',
      resetMin: (m) => `resets in ${m} min`,
      resetHour: (hh, mm) => `resets in ${hh}h${mm ? ` ${mm}m` : ''}`,
      resetDay: (d, hh) => `resets in ${d}d${hh ? ` ${hh}h` : ''}`,
      noDataShort: 'No data',
      unknown: 'unknown',
      weekdaysShort: [
        { v: 1, label: 'M', full: 'Monday' },
        { v: 2, label: 'T', full: 'Tuesday' },
        { v: 3, label: 'W', full: 'Wednesday' },
        { v: 4, label: 'T', full: 'Thursday' },
        { v: 5, label: 'F', full: 'Friday' },
        { v: 6, label: 'S', full: 'Saturday' },
        { v: 7, label: 'S', full: 'Sunday' },
      ],
      // ── NVIDIA tab ──────────────────────────────────────────────────────
      tabNvidia: 'NV',
      nvColModel: 'Model',
      nvColState: 'State',
      nvColMs: 'Latency',
      nvStateOk: 'Usable',
      nvStateDead: 'Offline',
      nvStateSlow: 'Error',
      nvInCatalog: 'In catalog',
      nvNotInCatalog: 'not in catalog',
      nvProbeNow: 'Probe all',
      nvProbingShort: 'Probing…',
      nvProbeHint: 'Probe every model and write the usable ones back',
      nvLastRun: (at, elapsed) => `${at} · ${elapsed}`,
      nvRouteUnavailable: (name, base) => `No ${name} route found — set a provider baseURL to ${base} in cordis.patch.yml (or keep the route key)`,
      nvEmpty: 'No probe results yet',
      nvColSpeed: 'Speed',
      nvSpeedTip: 'Historical decode rate (tok/s) from real conversations; — means no sample yet.',
      // ── Command Code tab ────────────────────────────────────────────────
      tabCommandcode: 'CC',
      // ── OpenDesign tab ──────────────────────────────────────────────────
      tabOpendesign: 'OD',
      odInCatalog: 'In catalog',
      odNotInCatalog: 'not in catalog',
      odEmpty: 'No OpenDesign model data yet. Click “Refresh” to fetch and probe.',
      odRouteUnavailable: 'No opendesign route found — set a provider baseURL to https://amr-link.open-design.ai/v1 in cordis.patch.yml (or keep the opendesign key)',
      odPlanNote: 'OpenDesign Router is a plan-backed endpoint billed from workspace credits; both probes and conversations consume plan usage. There is no balance endpoint.',
      ccColModel: 'Model',
      ccColState: 'State',
      ccColMs: 'Latency (ms)',
      ccInCatalog: 'In catalog',
      ccNotInCatalog: 'not in catalog',
      ccEmpty: 'No Command Code model data yet. Click “Refresh” to fetch and probe.',

      ccRouteUnavailable: 'No commandcode route found — set a provider baseURL to https://api.commandcode.ai/provider/v1 in cordis.patch.yml (or keep the commandcode key)',
      ccBalance: 'Remaining',
      ccFiveHour: '5 hours',
      ccCreditUnit: 'credits',
      accountPlan: 'Plan',
      ccWindowExceeded: 'exhausted',
      save: 'Save',
      saveHint: 'Write the checked models back; unchecked ones leave the catalog',
      keepHeader: 'In catalog',
      accountInfo: 'Account',
      accountName: 'Account',
      accountOrg: 'Org',
      infoCredential: 'Credential',
      infoEndpoint: 'Endpoint',
      infoModels: 'Catalog models',
      infoReadAt: 'Read at',
      summaryRequests: 'Period requests',
      summaryCredits: 'Credits spent',
      selectAll: 'Select all',
      selectNone: 'Deselect all',
      shareRefreshHint: 'Each page’s button refreshes its own provider only; the auto-refresh schedule covers every picked provider (including free tiers).',
      // ── usage page ──────────────────────────────────────────────────────
      tabUsage: 'Usage',
      usageRange: (today, all) => `${today} today · ${all} all time`,
      usageRouteTitle: 'By route',
      usageStatTokens: 'Tokens today',
      usageStatIn: (n) => `in ${n}`,
      usageStatThink: (n) => `thinking ${n}`,
      usageStatRequests: 'Requests today',
      usageStatTtft: 'First token',
      usageStatTps: 'Decode rate',
      usageNone: '—',
      usageEmpty: 'Nothing yet: send one message through any route to start counting.',
      usageUnavailable: 'Usage is unavailable: the host did not answer the ledger interface — fully quit and restart DSH.',
      usageScope: 'Counts real conversation through the picked providers on this machine; probes are excluded and this is not the subscription balance (the windows live on the OpenCode Go page).',
      // ── usage chart ─────────────────────────────────────────────────────
      usageChartTitle: 'Usage',
      usageChartHour: 'Hour',
      usageChartDay: 'Day',
      usageChartWeek: 'Week',
      usageChartRangeHour: (day) => `${day} · by hour`,
      usageChartRangeDay: 'Last 14 days · per day',
      usageChartRangeWeek: 'Last 8 weeks · per week',
      usageChartHint: 'Each bar is the period’s token total; hover for the figure and per-route split.',
      usageModelTitle: 'By model',
      usageColModel: 'Model',
      usageColRoute: 'Route',
      usageColCalls: 'Calls',
      usageColTokens: 'Tokens',
      usageColTtft: 'TTFT',
      usageColTps: 'tok/s',
      usageColFail: 'Failed',
      usageTpsNone: 'no sample',
      usageTipTps: 'Rate',
      usageRouteOg: 'OpenCode Go',
      usageRouteCc: 'Command Code',
      usageRouteOd: 'OpenDesign',
      usageRouteNv: 'NVIDIA',
      usageRouteAmd: 'AMD Developer',
      usageRouteSn: 'SenseNova',
      quotaSectionTitle: 'Subscription balance',
    }

    // ── UI language ──────────────────────────────────────────────────────
    // locale/*.json covers the plugin list; these objects are the in-page copy.
    // The browser tag is only the initial guess: once the host locale service
    // is available it owns the choice, including a live language switch.
    let T = (() => {
      const tag = String((typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language)) || 'zh')
      return tag.toLowerCase().startsWith('zh') ? ZH : EN
    })()
    const localeSubs = new Set()

    /** Re-render a mounted component when the host locale changes. */
    function useLocaleTick() {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force((n) => n + 1)
        localeSubs.add(fn)
        return () => { localeSubs.delete(fn) }
      }, [])
    }

    // ── remote plumbing ──────────────────────────────────────────────────
    const strictCodec = (typeSymbol) => ({
      mode: 'strict',
      typeSymbol,
      create: () => ({ parse: (value) => value }),
    })

    const desc = (method, params = []) => ({
      id: `opencodego-buddy#${NS}/${method}`,
      service: 'ogRefreshPanel',
      namespace: NS,
      method,
      invocation: { kind: 'direct' },
      parameters: params.map((name) => ({
        name,
        wire: name,
        source: 'json',
        codec: strictCodec(`opencodego-buddy/types#${method}.${name}`),
      })),
      result: {
        mode: 'strict',
        typeSymbol: `opencodego-buddy/types#${method}.result`,
        create: () => ({ parse: (value) => value }),
      },
    })

    const REMOTE_CONTRIBUTION = {
      package: 'opencodego-buddy',
      descriptors: [
        desc('refresh', ['force']),
        desc('providers'),
        desc('setSelection', ['ids']),
        desc('abort'),
        desc('ccRun', ['force']),
        desc('ccAbort'),
        desc('ccClearLogs'),
        desc('odRun'),
        desc('odAbort'),
        desc('odClearLogs'),
        desc('applyCatalog', ['scope', 'ids']),
        desc('status', ['cursor', 'epoch']),
        desc('setSchedule', ['next']),
        desc('clearLogs'),
        desc('usage'),
        desc('refreshUsage'),
        desc('ledger'),
      ],
    }

    /**
     * Descriptors of the NVIDIA namespace.
     *
     * One package may mount several Remote namespaces: each descriptor names
     * its own namespace and service, and the gateway dispatches by the
     * service's `typertRemote` binding, so `nvprobe` and `ogrefresh` coexist.
     */
    const freeDesc = (ns, service, method) => ({
      id: `opencodego-buddy#${ns}/${method}`,
      service,
      namespace: ns,
      method,
      invocation: { kind: 'direct' },
      parameters: [],
      result: {
        mode: 'strict',
        typeSymbol: `opencodego-buddy/types#${method}.result`,
        create: () => ({ parse: (value) => value }),
      },
    })

    /**
     * Both namespaces travel in ONE contribution.
     *
     * `$mount` registers the contribution with the client Typert registry,
     * which rejects a second contribution from the same `package` in the same
     * batch — two `$mount` calls under one package name fail, and the failure
     * takes the whole `.then` chain with it (that is exactly how this panel
     * once disappeared from Settings). `mountContribution` already groups
     * descriptors by namespace and installs one service per group, so a single
     * contribution is both legal and atomic: either both namespaces mount or
     * neither does.
     */
    const MOUNT_CONTRIBUTION = {
      package: 'opencodego-buddy',
      descriptors: [
        ...REMOTE_CONTRIBUTION.descriptors,
        ...[
          ['nvprobe', 'nvProbePanel'],
          ['amdprobe', 'amdProbePanel'],
          ['snprobe', 'snProbePanel'],
        ].flatMap(([ns, service]) => ['refresh', 'status', 'applySelection'].map((method) => freeDesc(ns, service, method))),
      ],
    }

    // Set by apply(); the whole module shares this closure, so no window global.
    let hostCtx = null
    /** Current provider selection, mirrored from the host for route-independent pages. */
    let activeSelection = [...DEFAULT_SELECTION]

    /** Short display name: last path segment, separators read as spaces
     *  (`zai-org/glm-5.3` → `glm 5.3`); the full id stays in the tooltip. */
    const shortModelName = (id) => {
      const value = String(id ?? '')
      const tail = value.includes('/') ? value.slice(value.lastIndexOf('/') + 1) : value
      return tail.split(/[-_]+/).filter(Boolean).join(' ') || value
    }

    /** Pending per-route checkbox selections; null = follow the snapshot. */
    const keepSelection = { og: null, cc: null, od: null, nv: null, amd: null, sn: null }
    const isUsableKind = (kind) => kind === 'ok' || kind === 'carried'

    /** The ids a route's save would write: the pending set, or the snapshot's
     *  default (every usable id the reader has not unchecked). */
    const effectiveSelection = (route, rows, excluded) => {
      const pending = keepSelection[route]
      if (pending) return [...pending]
      return rows
        .filter((m) => isUsableKind(m.kind) && !(excluded || []).includes(m.id))
        .map((m) => m.id)
    }

    /** Record one checkbox flip; seeds the pending set from the snapshot. */
    const toggleKeep = (route, rows, excluded) => (id, checked) => {
      const set = new Set(effectiveSelection(route, rows, excluded))
      if (checked) set.add(id)
      else set.delete(id)
      keepSelection[route] = set
    }

    /** The trailing checkbox cell of a model row. Unavailable models are
     *  inert; usable ones default to checked unless excluded. Controlled:
     *  the select-all toggle rewrites the whole set, so the boxes must
     *  repaint from the cache (bump re-renders the page). */
    const keepCell = (route, rows, excluded, bump) => (m) => {
      const usable = isUsableKind(m.kind)
      const pending = keepSelection[route]
      const checked = pending ? pending.has(m.id) : usable && !(excluded || []).includes(m.id)
      return h('td', { className: 'ogr-nvKeep' },
        h('input', {
          type: 'checkbox', className: 'ogr-keepBox', 'aria-label': T.keepHeader,
          checked, disabled: !usable,
          onChange: (e) => {
            toggleKeep(route, rows, excluded)(m.id, e.target.checked)
            if (bump) bump()
          },
        }))
    }

    /** The select-all / deselect-all toggle under a model table: one button,
     *  the label names the action the next click performs. */
    const keepAllButton = (route, rows, excluded, bump, disabled) => {
      const usableIds = rows.filter((m) => isUsableKind(m.kind)).map((m) => m.id)
      const selected = new Set(effectiveSelection(route, rows, excluded))
      const allSelected = usableIds.length > 0 && usableIds.every((id) => selected.has(id))
      return h('div', { className: 'ogr-keepBar' },
        h('button', {
          className: 'ogr-btn ogr-keepAll',
          disabled: disabled || usableIds.length === 0,
          title: allSelected ? T.selectNone : T.selectAll,
          onClick: () => {
            keepSelection[route] = new Set(allSelected ? [] : usableIds)
            if (bump) bump()
          },
        }, allSelected ? T.selectNone : T.selectAll))
    }

    const apiOf = () => {
      if (!hostCtx) throw new Error('刷新面板：宿主上下文尚未就绪')
      const api = hostCtx.get('remote.ogrefresh')
      if (!api || typeof api.status !== 'function') {
        throw new Error('刷新面板：宿主服务 remote.ogrefresh 尚未挂载')
      }
      return api
    }

    const unwrap = (result, what) => {
      if (result && result.ok === true) return result.value
      if (result && result.error) {
        const e = result.error
        throw new Error(`${what}: ${e.message ?? String(e)}`)
      }
      return result
    }

    const sameSchedule = (a, b) => !!a && !!b
      && a.enabled === b.enabled
      && a.mode === b.mode
      && a.time === b.time
      && a.intervalMin === b.intervalMin
      && a.listOnly === b.listOnly
      && JSON.stringify(a.weekdays) === JSON.stringify(b.weekdays)

    const fmtTime = (iso) => {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso)
      return d.toLocaleString(T.locale, {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      })
    }

    /**
     * Relative age of a log line: scanning a rolling log asks "how recent is
     * this", which a wall-clock stamp answers only after mental arithmetic.
     * The full stamp stays in the hover title, so nothing is lost.
     */
    const fmtAgo = (iso) => {
      if (!iso) return ''
      const t = new Date(iso).getTime()
      if (!Number.isFinite(t)) return String(iso)
      const seconds = Math.max(0, Math.round((Date.now() - t) / 1000))
      if (seconds < 60) return T.agoSeconds(seconds)
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return T.agoMinutes(minutes)
      const hours = Math.round(minutes / 60)
      if (hours < 24) return T.agoHours(hours)
      return T.agoDays(Math.round(hours / 24))
    }

    const quotaTone = (pct) => !Number.isFinite(pct) ? 'none' : pct < 20 ? 'bad' : pct < 50 ? 'warn' : 'ok'

    /** Credits read better rounded: 51.928588006 → 51.9. */
    const fmtCredits = (n) => Number.isFinite(n) ? String(Math.round(n * 10) / 10) : '—'

    /** Compact countdown for the tight balance-card slot: whole days once
     *  the reset is more than a day out (`26 天后重置`), full form otherwise. */
    const quotaUntilShort = (iso) => {
      const full = quotaUntil(iso)
      if (!iso || !full) return full
      const ms = Date.parse(iso) - Date.now()
      if (Number.isFinite(ms) && ms > 0) {
        const hours = Math.floor(ms / 3_600_000)
        if (hours >= 24) return T.resetDay(Math.round(hours / 24))
      }
      return full
    }

    /** A cancel the reader asked for is an ended state, not a failure to act on. */
    const isCancelMessage = (message) => typeof message === 'string' && message.includes('已取消')

    /** True when two flat id→value maps hold the same entries. */
    const sameKeys = (a, b) => {
      if (a === b) return true
      const ka = Object.keys(a || {})
      const kb = Object.keys(b || {})
      if (ka.length !== kb.length) return false
      return ka.every((k) => a[k] === b[k])
    }

    // Countdown text for a window's next reset, recomputed on each render.
    const quotaUntil = (iso) => {
      if (!iso) return ''
      const ms = Date.parse(iso) - Date.now()
      if (!Number.isFinite(ms)) return ''
      if (ms <= 0) return T.resetSoon
      const mins = Math.floor(ms / 60_000)
      if (mins < 60) return T.resetMin(mins)
      const hours = Math.floor(mins / 60)
      if (hours < 24) return T.resetHour(hours, mins % 60)
      const days = Math.floor(hours / 24)
      return T.resetDay(days, hours % 24)
    }

    /**
     * Render the host's structured next-trigger descriptor in the active
     * locale. The host only reports `{ kind, at }`, so this is the single place
     * that knows how "today / tomorrow / weekday / date" reads.
     */
    const fmtNextFire = (info) => {
      if (!info || typeof info !== 'object') return ''
      if (info.kind === 'off') return ''
      if (info.kind === 'soon') return T.soon
      if (!info.at) return ''
      const when = new Date(info.at)
      if (Number.isNaN(when.getTime())) return ''
      const hhmm = when.toLocaleTimeString(T.locale, {
        hour: '2-digit', minute: '2-digit', hour12: false,
      })
      const now = new Date()
      const target = new Date(when.getFullYear(), when.getMonth(), when.getDate())
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      const dayDiff = Math.round((target - today) / 86_400_000)
      if (dayDiff <= 0) return hhmm
      if (dayDiff === 1) return T.tomorrow(hhmm)
      if (dayDiff < 7) return T.weekday(T.weekdayNames[when.getDay()], hhmm)
      return T.dateLabel(when.getMonth() + 1, when.getDate(), hhmm)
    }

    const LEVEL_COLOR = {
      info: 'var(--dsw-alias-label-secondary)',
      warn: 'var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary))',
      error: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary))',
    }

    const css = `
/* Four-tab card in the style of DSH CodeArts: one settings card, a compact
   header, a segmented tab strip, and one active panel. Theme tokens only. */
.ogr-root{--og-accent:var(--dsw-alias-brand-primary);--og-good:var(--dsw-alias-state-success-primary,var(--og-accent));--og-warn:var(--dsw-alias-state-warn-primary,var(--og-accent));--og-bad:var(--dsw-alias-state-error-primary,var(--og-accent));box-sizing:border-box;width:100%;max-width:none;padding:calc(16px + var(--dsh-frame-top-clearance,0px)) clamp(16px,2vw,24px) 24px;color:var(--dsw-alias-label-primary);overflow:auto}
.ogr-card{border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));box-sizing:border-box;width:100%;max-width:none}
.ogr-head{align-items:flex-start;gap:12px;padding:12px 16px;display:flex;flex-wrap:wrap}
.ogr-headText{flex-direction:column;flex:1;gap:6px;min-width:220px;display:flex}
.ogr-name{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:22px;margin:0;display:flex;align-items:center;gap:8px}
.ogr-version{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);border-radius:999px;padding:1px 7px;font-size:11px;font-weight:500;line-height:16px;font-variant-numeric:tabular-nums}
.ogr-desc{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px;margin:0;min-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* While work runs, this same line carries the live status. It is the one line
   that is on screen whichever tab is open, so the status does not need to be
   repeated inside every page. */
.ogr-desc[data-busy='1']{color:var(--dsw-alias-label-primary);font-weight:500}
.ogr-desc[data-tone='error']{color:var(--og-bad);font-weight:500}
/* The track is always mounted with an empty fill when idle, so a refresh
   changes the colour of the bar and never the height of the header. */
.ogr-progress{position:relative;height:3px;margin-top:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}
.ogr-progressFill{display:block;height:100%;width:0;border-radius:999px;background:var(--og-accent);transition:width .25s ease}
.ogr-progress[data-active='0'] .ogr-progressFill{background:transparent}
.ogr-progress[data-indeterminate='1'] .ogr-progressFill{width:35%;animation:ogr-progress-slide 1.15s ease-in-out infinite}
@keyframes ogr-progress-slide{0%{margin-left:0}50%{margin-left:65%}100%{margin-left:0}}
/* A clamped one-line status keeps the card header the same height on every
   tab: switching pages swaps text, never layout. */
.ogr-headText .ogr-statusLine{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ogr-statusLine{color:var(--dsw-alias-label-primary);align-items:center;gap:6px;font-size:14px;font-weight:500;line-height:22px;display:inline-flex}
.ogr-statusDot{width:7px;height:7px;border-radius:50%;background:var(--og-good);flex:none}
.ogr-statusLine[data-tone='working'] .ogr-statusDot{background:var(--og-accent)}
.ogr-statusLine[data-tone='bad'] .ogr-statusDot{background:var(--og-bad)}
/* Refresh and Save share one row; no cancel — a run finishes on its own. */
.ogr-headActions{flex:none;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.ogr-btn{appearance:none;font-family:inherit;cursor:pointer;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l2);padding:5px 12px;font-size:13px;line-height:20px;display:inline-flex;align-items:center;gap:6px}
.ogr-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.ogr-btn:disabled{opacity:.42;cursor:default}
/* DSH's brand-primary is intentionally near-black in light theme; the matching
   readable text token is label-on-color (white). Do NOT use bg-canvas here —
   it is also dark in light theme and produced invisible black-on-black text. */
.ogr-btn-primary{background:var(--dsw-alias-brand-primary,var(--og-accent));color:var(--dsw-alias-label-on-color,var(--dsw-alias-bg-canvas));border-color:transparent}
.ogr-btn-primary:hover:not(:disabled){filter:brightness(1.06)}
.ogr-btn:focus-visible,.ogr-tab:focus-visible,.ogr-switch:focus-visible,.ogr-day:focus-visible{outline:2px solid var(--og-accent);outline-offset:2px}
.ogr-providers{margin:8px 0 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);overflow:hidden}
.ogr-providerHead,.ogr-providerRow{display:grid;grid-template-columns:1.4fr 1.5fr .8fr 64px;align-items:center;gap:8px;padding:6px 12px;font-size:12px;line-height:18px}
.ogr-providerHead{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);font-weight:500}
.ogr-providerRow{border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.ogr-providerRow[data-picked='1']{background:var(--dsw-alias-interactive-bg-hover)}
.ogr-providerName{color:var(--dsw-alias-label-primary);font-weight:500}
.ogr-providerId{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ogr-providerKind{text-align:center;border-radius:999px;padding:1px 8px;font-size:11px}
.ogr-providerKind[data-kind='plan']{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}
.ogr-providerKind[data-kind='free']{background:var(--dsw-alias-bg-layer-3);color:var(--og-good)}
.ogr-providerPick{appearance:none;cursor:pointer;width:26px;height:26px;justify-self:center;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-on-color);font-size:14px;line-height:1}
.ogr-providerPick[data-on='1']{background:var(--og-accent);border-color:transparent}
.ogr-providerHint,.ogr-providerError{padding:6px 12px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);border-top:1px solid var(--dsw-alias-border-l2)}
.ogr-providerError{color:var(--og-bad)}
.ogr-icon{width:15px;height:15px;flex:none;display:block}
.ogr-body{border-top:.5px solid var(--dsw-alias-border-l2);margin:0 16px;padding:4px 0 16px}
.ogr-tabs{margin-top:12px;display:flex;gap:4px;padding:3px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.ogr-tab{flex:1;min-width:0;appearance:none;font-family:inherit;cursor:pointer;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);padding:7px 8px;font-size:13px;font-weight:500;line-height:18px;white-space:nowrap}
.ogr-tab:hover{color:var(--dsw-alias-label-primary)}
.ogr-tab[data-active='1']{background:var(--dsw-alias-bg-canvas);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px var(--dsw-alias-border-l2);font-weight:600}
/* One-line answer per tab: the NVIDIA badge shows the usable-model count. */
.ogr-tabBadge{margin-left:6px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;line-height:16px;font-variant-numeric:tabular-nums}
.ogr-tab[data-active='1'] .ogr-tabBadge{background:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.ogr-tabPanel{padding-top:12px}
.ogr-notice{min-height:18px;margin:0 0 8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.ogr-notice[data-tone='error']{color:var(--og-bad)}
.ogr-progress{height:3px;margin-top:6px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden}
/* Idle track paints nothing: it read as a stray thick rule under the header.
   The height stays so the locked header does not jump when a run starts. */
.ogr-progress[data-active='0']{background:transparent}
/* Header progress: beside the status text, visible from any tab. */
.ogr-headProgress{display:inline-flex;align-items:center;gap:8px;min-width:120px}
.ogr-headProgress .ogr-progress{flex:1;min-width:60px;margin-top:0}
.ogr-headProgressText{color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
/* The usage page's one-line takeaway under the stat grid. */
.ogr-quick{display:flex;align-items:center;gap:7px;margin-top:10px;padding:8px 10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px}
.ogr-progress-fill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary,var(--og-accent));transition:width .2s}
.ogr-entry{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:12px;margin-top:10px}
.ogr-row{align-items:center;gap:10px;padding:8px 0;display:flex;min-height:36px}
.ogr-label{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;white-space:nowrap;flex:none}
.ogr-input{box-sizing:border-box;min-width:0;width:100%;max-width:200px;height:32px;padding:0 10px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none;margin-left:auto}
.ogr-input:focus{border-color:var(--dsw-alias-border-selected)}
.ogr-meta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:12px;line-height:18px;margin:0}
.ogr-hint{color:var(--dsw-alias-label-tertiary);margin:0;padding:0 0 8px;font-size:12px;line-height:18px}
.ogr-days{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
.ogr-day{width:30px;height:30px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}
.ogr-day[data-on='1']{background:color-mix(in srgb,var(--og-accent) 14%,var(--dsw-alias-bg-layer-1));color:var(--og-accent);border-color:color-mix(in srgb,var(--og-accent) 40%,var(--dsw-alias-border-l3))}
.ogr-ts{color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}
.ogr-switch-group{display:inline-flex;align-items:center;gap:8px;margin-left:auto}
.ogr-switch-copy{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ogr-switch{position:relative;box-sizing:border-box;display:block;flex:none;width:38px;height:22px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;transition:background .18s ease}
.ogr-switch[data-on='1']{background:var(--dsw-alias-brand-primary,var(--og-accent))}
.ogr-switch:disabled{opacity:.45;cursor:default}
/* White thumb on the near-black track; bg-canvas is dark in light theme. */
.ogr-switch-thumb{position:absolute;top:2px;left:2px;box-sizing:border-box;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-label-on-color,var(--dsw-alias-bg-layer-2));border:.5px solid var(--dsw-alias-border-l3);box-shadow:0 1px 2px var(--dsw-alias-border-l2);transition:transform .18s ease}
.ogr-switch[data-on='1'] .ogr-switch-thumb{transform:translateX(16px);border-color:transparent}
.ogr-loghead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.ogr-loghead .ogr-meta{margin-right:auto}
.ogr-log{box-sizing:border-box;height:360px;min-height:180px;overflow-y:auto;padding:4px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:19px}
.ogr-line{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:10px;padding:5px 0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ogr-line:last-child{border-bottom:0}
.ogr-ts{color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ogr-empty-state{height:100%;min-height:200px;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:13px}
.ogr-summary{border-top:.5px solid var(--dsw-alias-border-l2);padding:12px 0 0;margin-top:10px;max-height:170px;overflow-y:auto}
.ogr-summary[data-ok='false'] .ogr-sumtitle{color:var(--og-bad)}
.ogr-sumtitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0 0 8px}
.ogr-result-meta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:12px;margin:0 0 8px}
.ogr-result-error{font-size:12px;line-height:18px;color:var(--og-bad);white-space:pre-wrap;word-break:break-word}
.ogr-result-row{display:flex;align-items:flex-start;gap:8px;font-size:12px;margin-top:6px}
.ogr-result-label{flex:none;min-width:32px;color:var(--dsw-alias-label-secondary)}
.ogr-chip{display:inline-block;margin:0 4px 4px 0;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-size:11px}
.ogr-chip[data-k='add']{color:var(--og-good)}
.ogr-chip[data-k='rm']{color:var(--og-bad)}
.ogr-balanceRow{flex-wrap:wrap;align-items:baseline;gap:6px;display:flex}
.ogr-balance{color:var(--dsw-alias-label-primary);letter-spacing:-.02em;font-variant-numeric:tabular-nums;font-size:28px;font-weight:600;line-height:34px}
.ogr-balanceUnit{color:var(--dsw-alias-label-secondary);font-size:12px}
.ogr-creditRows{flex-direction:column;gap:4px;margin-top:8px;display:flex}
.ogr-creditRow{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;justify-content:space-between;align-items:baseline;gap:12px;font-size:12px;line-height:18px;display:flex}
.ogr-bar{background:var(--dsw-alias-border-l2);border-radius:2px;height:4px;margin-top:4px;display:block;overflow:hidden}
.ogr-barFill{background:var(--dsw-alias-brand-primary,var(--og-accent));border-radius:2px;height:100%;transition:width .2s;display:block}
.ogr-entry[data-tone='warn'] .ogr-barFill{background:var(--og-warn)}
.ogr-entry[data-tone='bad'] .ogr-barFill{background:var(--og-bad)}
.ogr-entry[data-tone='none'] .ogr-barFill{background:var(--dsw-alias-border-l3)}
.ogr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
.ogr-session-detail{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin-top:2px}
/* ── NVIDIA tab: one button, verdicts, latency ───────────────────────── */
.ogr-nvStats{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
/* Catalog-keep column: every column except the name centers; the two numeric
   columns narrow so the checkbox fits without crowding the id. */
.ogr-nvTable th:not(:first-child),.ogr-nvTable td:not(:first-child){text-align:center}
.ogr-nvTable th,.ogr-nvTable td{padding:7px 6px}
.ogr-nvNum{width:76px;min-width:60px}
.ogr-nvRate{width:72px;min-width:56px}
.ogr-nvKeep{width:36px}
.ogr-keepBox{width:14px;height:14px;margin:0;accent-color:var(--og-accent);cursor:pointer}
/* Card rows keep one line: rounded numbers then always fit the third.
   The account card opts back into wrapping for long URLs. */
.ogr-balanceRow span,.ogr-entry>.ogr-creditRow span{white-space:nowrap}
/* The account/config cell spans the whole balance grid — a cramped side
   cell clipped its label column (穿模). Long values wrap, never push. */
.ogr-infoCard{grid-column:1/-1}
.ogr-infoCard .ogr-creditRow span{white-space:normal}
.ogr-infoCard .ogr-creditRow{gap:12px}
.ogr-infoCard .ogr-creditRow span:last-child{min-width:0;word-break:break-all;text-align:right}
/* The select-all toggle rides the counters row's right end. */
.ogr-keepBar{margin-left:auto;flex:none}
.ogr-keepAll{padding:3px 10px;font-size:12px;line-height:18px}
.ogr-nvStat{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-size:12px;line-height:18px;padding:2px 9px;border-radius:999px;border:.5px solid transparent;font-variant-numeric:tabular-nums}
.ogr-nvStat[data-tone='ok']{color:var(--og-good);background:color-mix(in srgb,var(--og-good) 12%,transparent);border-color:color-mix(in srgb,var(--og-good) 32%,transparent)}
.ogr-nvStat[data-tone='bad']{color:var(--og-bad);background:color-mix(in srgb,var(--og-bad) 12%,transparent);border-color:color-mix(in srgb,var(--og-bad) 32%,transparent)}
.ogr-nvStat[data-tone='warn']{color:var(--og-warn);background:color-mix(in srgb,var(--og-warn) 12%,transparent);border-color:color-mix(in srgb,var(--og-warn) 32%,transparent)}
.ogr-nvStat[data-tone='none']{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-border-l2)}
.ogr-nvBadge{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;border:.5px solid transparent}
.ogr-nvBadge[data-tone='ok']{color:var(--og-good);background:color-mix(in srgb,var(--og-good) 12%,transparent);border-color:color-mix(in srgb,var(--og-good) 32%,transparent)}
.ogr-nvBadge[data-tone='bad']{color:var(--og-bad);background:color-mix(in srgb,var(--og-bad) 12%,transparent);border-color:color-mix(in srgb,var(--og-bad) 32%,transparent)}
.ogr-nvBadge[data-tone='warn']{color:var(--og-warn);background:color-mix(in srgb,var(--og-warn) 12%,transparent);border-color:color-mix(in srgb,var(--og-warn) 32%,transparent)}
.ogr-nvBadge[data-tone='none']{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-border-l2)}
.ogr-nvTablewrap{box-sizing:border-box;max-height:440px;overflow:auto;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
/* Fixed layout: a long model id must never steal width from the verdict and
   latency columns, and a 60-character id must not wrap into a six-line row. */
.ogr-nvTable{table-layout:fixed;box-sizing:border-box;width:100%;border-collapse:collapse;font-size:12px}
.ogr-nvTable th{position:sticky;top:0;z-index:1;text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;white-space:nowrap}
.ogr-nvTable td{border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;color:var(--dsw-alias-label-secondary);vertical-align:middle;overflow:hidden}
.ogr-nvTable tr:last-child td{border-bottom:0}
/* Column widths are explicit on every column: with only some widths set, a
   fixed-layout table can starve the auto column, which is what left the model
   id at ~170px while the mostly-empty detail column held ~200px. The model id
   is the field the reader scans, so it takes everything the three short
   columns leave; latency and the measured rate are pure numbers. */
.ogr-nvTable th:nth-child(1){width:auto}
/* 84px fits the widest verdict badge in either language: Chinese "不可用"
   needs ~65px, English "Offline" needs ~75px (11px text + the badge's 8px
   padding each side + this cell's 8px). A clipped badge is worse than a
   narrower model column. */
.ogr-nvTable th:nth-child(2){width:84px}
.ogr-nvTable th:nth-child(3){width:60px}
.ogr-nvTable th:nth-child(4){width:64px}
/* One line, ellipsis, full id on hover (the cell carries a title). */
.ogr-nvId{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ogr-nvIdTag{margin-left:6px;font-family:inherit;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary);border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 5px;vertical-align:1px}
/* Latency is the reason this table exists, so it gets tabular figures. */
.ogr-nvNum{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ogr-nvTable tr[data-kind='ok'] .ogr-nvNum{font-weight:600}

.ogr-logDetails{margin-top:10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:0 10px 10px}
.ogr-logDetails>.ogr-loghead{margin-top:8px}
.ogr-logSummary{cursor:pointer;padding:10px 0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;justify-content:space-between;gap:8px;list-style:none}
.ogr-logSummary::-webkit-details-marker{display:none}
.ogr-nvTable tr[data-kind='dead'] td{opacity:.62}
/* The measured rate is history, not this run's verdict: it reads quieter
   than the latency beside it and never carries a tone of its own. */
.ogr-nvRate{color:var(--dsw-alias-label-tertiary)}
.ogr-nvTable tr[data-kind='ok'] .ogr-nvRate{color:var(--dsw-alias-label-primary)}
.ogr-nvEmpty{padding:26px 8px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
/* ── usage page: route cards, stat grid, calendar heat, model table ───────
   The look is deliberately its own rather than a copy of the CodeArts page:
   route cards carry the "both routes" answer first, the calendar tints with
   the theme's brand colour at five strengths instead of a fixed green ramp
   (so it follows light/dark), and numbers stay tabular throughout. */
.ogr-sec{margin-top:16px}
.ogr-secHead{justify-content:space-between;align-items:baseline;gap:12px;display:flex}
.ogr-secLabel{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:500}
.ogr-count{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;flex:none;font-size:12px}
.ogr-routes{grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-top:10px;display:grid}
.ogr-route{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.ogr-route[data-empty='1']{opacity:.72}
.ogr-routeName{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:18px}
.ogr-routeVal{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;font-size:20px;font-weight:600;line-height:26px;letter-spacing:-.01em}
.ogr-routeSub{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:11px;line-height:16px}
.ogr-statGrid{grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:8px;margin-top:10px;display:grid}
.ogr-statCard{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);flex-direction:column;gap:1px;padding:8px 10px;display:flex;min-width:0}
.ogr-statLabel{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.ogr-statValue{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;font-size:15px;line-height:20px}
.ogr-statSub{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:11px;line-height:16px}
/* ── usage chart: three ranges, vertical bars ─────────────────────────────
   A bar chart rather than a calendar: the question is "how much, over what
   span", and a bar answers it by height, which reads faster than a tint.
   Bars are pure divs so the page stays dependency-free. */
.ogr-seg{gap:2px;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);display:inline-flex}
.ogr-segBtn{appearance:none;font-family:inherit;cursor:pointer;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);padding:3px 10px;font-size:11px;font-weight:500;line-height:16px;white-space:nowrap}
.ogr-segBtn:hover{color:var(--dsw-alias-label-primary)}
.ogr-segBtn[data-active='1']{background:var(--dsw-alias-bg-canvas);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px var(--dsw-alias-border-l2)}
.ogr-chart{height:132px;margin-top:10px;display:flex;align-items:flex-end;gap:3px}
.ogr-chartCol{flex:1 1 0;min-width:0;height:100%;display:flex;flex-direction:column;justify-content:flex-end;gap:4px;cursor:default}
/* The track keeps an empty bar visible as a baseline rather than nothing. */
.ogr-chartTrack{flex:1 1 auto;min-height:0;display:flex;align-items:flex-end;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
.ogr-chartFill{background:color-mix(in srgb,var(--og-accent) 82%,var(--dsw-alias-bg-layer-2));border-radius:3px 3px 0 0;width:100%;min-height:2px;transition:height .16s ease-out}
.ogr-chartCol:hover .ogr-chartFill{background:var(--og-accent)}
.ogr-chartCol[data-zero='1'] .ogr-chartFill{background:0 0;min-height:0}
.ogr-chartLabel{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;text-align:center;font-size:10px;line-height:14px;white-space:nowrap;overflow:hidden}
.ogr-chartCol[data-peak='1'] .ogr-chartLabel{color:var(--dsw-alias-label-primary);font-weight:600}
.ogr-tip{z-index:40;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);min-width:180px;max-width:260px;color:var(--dsw-alias-label-secondary);text-align:left;font-variant-numeric:tabular-nums;pointer-events:none;padding:8px 10px;font-size:12px;line-height:1.9;position:fixed;box-shadow:0 10px 28px #00000073}
.ogr-tipName{max-width:240px;color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.ogr-tipSep{background:var(--dsw-alias-border-l2);height:1px;margin:4px 0}
.ogr-tipRow{justify-content:space-between;gap:24px;display:flex}
.ogr-tipRow span:last-child{color:var(--dsw-alias-label-primary);font-weight:600}
.ogr-uWrap{box-sizing:border-box;max-height:420px;overflow:auto;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);margin-top:10px}
.ogr-uTable{table-layout:fixed;box-sizing:border-box;width:100%;border-collapse:collapse;font-size:12px}
.ogr-uTable th{position:sticky;top:0;z-index:1;text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;white-space:nowrap}
.ogr-uTable td{border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;color:var(--dsw-alias-label-secondary);vertical-align:middle;overflow:hidden}
.ogr-uTable tr:last-child td{border-bottom:0}
/* Every column is sized explicitly, and the model column takes the largest
   share: it is the field the reader scans. With only some widths set, a fixed
   table can starve the auto column — the failure mode that once left a model
   id at ~170px while a near-empty detail column held ~200px. */
.ogr-uTable th:nth-child(1){width:46%}
.ogr-uTable th:nth-child(2){width:15%}
.ogr-uTable th:nth-child(3){width:8%}
.ogr-uTable th:nth-child(4){width:10%}
.ogr-uTable th:nth-child(5){width:8%}
.ogr-uTable th:nth-child(6){width:7%}
.ogr-uTable th:nth-child(7){width:6%}
.ogr-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ogr-uName{color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media(max-width:700px){
  .ogr-uTable th:nth-child(1){width:40%}
  .ogr-uTable th:nth-child(2){width:22%}
  .ogr-uTable th:nth-child(3),.ogr-uTable th:nth-child(4),.ogr-uTable th:nth-child(5),.ogr-uTable th:nth-child(6),.ogr-uTable th:nth-child(7){width:7%}
}
@media(max-width:700px){
  /* The id keeps its auto share; only the two numeric columns tighten. */
  .ogr-nvTable th:nth-child(2){width:80px}
  .ogr-nvTable th:nth-child(3){width:58px}
  .ogr-nvTable th:nth-child(4){width:62px}
}
@media(max-width:700px){.ogr-head{flex-direction:column}.ogr-headActions{width:100%}.ogr-log{height:280px}}
`

    const EMPTY_QUOTA = {
      rolling: { found: false },
      weekly: { found: false },
      monthly: { found: false },
    }

    // One poller shared by the sidebar card and the settings block. The host
    // caches for 60s; this avoids two independent 60s timers.
    let quotaState = { state: 'idle', windows: EMPTY_QUOTA, error: null }
    const quotaSubs = new Set()
    let quotaTimer = null
    let quotaInFlight = null
    // Consecutive quota-poll failures; drives the backoff, reset on success.
    let quotaFails = 0

    function stopQuota() {
      if (quotaTimer) {
        window.clearTimeout(quotaTimer)
        quotaTimer = null
      }
    }

    function quotaPoll() {
      if (quotaInFlight) return quotaInFlight
      quotaInFlight = (async () => {
        try {
          const api = apiOf()
          const snapshot = unwrap(await api.usage(), 'usage')
          quotaFails = 0
          if (snapshot) {
            quotaState = snapshot
            for (const notify of quotaSubs) notify(snapshot)
          }
        } catch (e) {
          // "No data" and "could not read" are different states: the last good
          // snapshot stays on screen, but the failure is recorded so the
          // cards can say the read failed instead of silently repeating
          // stale numbers that look live.
          quotaFails += 1
          const message = e && e.message ? e.message : String(e)
          quotaState = { ...quotaState, error: message }
          for (const notify of quotaSubs) notify(quotaState)
        } finally {
          quotaInFlight = null
          stopQuota()
          if (quotaSubs.size > 0) {
            quotaTimer = window.setTimeout(() => {
              quotaTimer = null
              void quotaPoll()
            }, pollDelay(QUOTA_POLL_MS, quotaFails))
          }
        }
      })()
      return quotaInFlight
    }

    function useQuota(enabled = true) {
      const [data, setData] = useState(quotaState)
      useEffect(() => {
        if (!enabled) return undefined
        quotaSubs.add(setData)
        setData(quotaState)
        if (!quotaTimer && !quotaInFlight) void quotaPoll()
        return () => {
          quotaSubs.delete(setData)
          if (quotaSubs.size === 0) stopQuota()
        }
      }, [enabled])
      return data
    }

    // Small inline icons keep the page self-contained; no Harness Client package
    // or icon font is imported, and they inherit the surrounding text color.
    function Icon({ name, size = 16 }) {
      const paths = {
        refresh: [h('path', { key: 'a', d: 'M20 11a8 8 0 1 0-2.3 5.7' }), h('path', { key: 'b', d: 'M20 4v7h-7' })],
        calendar: [h('rect', { key: 'a', x: 3, y: 5, width: 18, height: 16, rx: 3 }), h('path', { key: 'b', d: 'M8 3v4M16 3v4M3 10h18' })],
        clock: [h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }), h('path', { key: 'b', d: 'M12 7v5l3 2' })],
        link: [h('path', { key: 'a', d: 'M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1' }), h('path', { key: 'b', d: 'M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1' })],
        activity: [h('path', { key: 'a', d: 'M3 12h4l2-7 4 14 2-7h6' })],
        // The probe button asks for `pulse`: without this entry the icon
        // fell through to `activity`, so the button silently wore the log's
        // glyph and the two actions looked identical at a glance.
        pulse: [h('path', { key: 'a', d: 'M2 12h3.5l2-6.5 3.5 13 2.5-6.5H22' })],
        terminal: [h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 16, rx: 3 }), h('path', { key: 'b', d: 'm7 9 3 3-3 3M13 15h4' })],
        quota: [h('path', { key: 'a', d: 'M12 3v18M17 6.5c0-1.4-2.2-2.5-5-2.5S7 5.1 7 6.5 9.2 9 12 9s5 1.1 5 2.5-2.2 2.5-5 2.5-5 1.1-5 2.5S9.2 19 12 19s5-1.1 5-2.5' })],
      }
      return h('svg', {
        className: 'ogr-icon', width: size, height: size, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, paths[name] || paths.activity)
    }

    function SwitchControl({ value, onChange, disabled, label, onText, offText }) {
      return h('span', { className: 'ogr-switch-group' },
        h('span', { className: 'ogr-switch-copy' }, value ? onText : offText),
        h('button', {
          type: 'button', className: 'ogr-switch', 'data-on': value ? '1' : '0',
          role: 'switch', 'aria-checked': value, 'aria-label': label,
          disabled, onClick: onChange,
        }, h('span', { className: 'ogr-switch-thumb', 'aria-hidden': 'true' })),
      )
    }

function QuotaCards() {
      useLocaleTick()
      const data = useQuota(true)
      // CodeArts-style balance cards: one big number per window plus a thin bar.
      const windows = ['rolling', 'weekly', 'monthly'].map((key) => {
        const w = (data && data.windows && data.windows[key]) || {}
        const pct = Number.isFinite(w.remainingPercent)
          ? Math.max(0, Math.min(100, w.remainingPercent)) : null
        const tone = quotaTone(pct)
        const resetInline = quotaUntil(w.resetsAt) || (w.found ? T.unknown : T.noDataShort)
        return h('div', { key, className: 'ogr-entry', 'data-tone': tone },
          h('div', { className: 'ogr-balanceRow' },
            h('span', { className: 'ogr-balance' }, pct === null ? '–' : `${Math.round(pct)}`),
            h('span', { className: 'ogr-balanceUnit' }, '%'),
            h('span', { className: 'ogr-label', style: { marginLeft: 'auto' } }, T[key]),
            h('span', { className: 'ogr-meta' }, resetInline),
          ),
          h('span', { className: 'ogr-bar' },
            h('span', { className: 'ogr-barFill', style: { width: pct === null ? '0%' : `${pct}%` } }),
          ),
          h('div', { className: 'ogr-creditRow' },
            h('span', null, w.found ? `${T.quotaTitle}` : T.noDataShort),
          ),
        )
      })
      return h('div', { className: 'ogr-sec' },
        h('div', { className: 'ogr-secHead' },
          h('span', { className: 'ogr-secLabel' }, T.quotaSectionTitle),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: '10px', marginTop: '8px' } }, [...windows, usageInfoCard(data)]),
        data && data.error ? h('p', { className: 'ogr-hint', title: data.error }, data.error) : null,
      )
    }

    /**
     * Command Code's subscription balance, from the /alpha endpoints (see
     * commandcode.js). Same card shapes as the OC block: one balance card in
     * credits plus a card per live window. The monthly cap, when the plan is
     * one of the known ones, is a community-mapped estimate — the card keeps
     * the remaining-credits number as its headline and the estimate in the
     * small print.
     */
    function ccQuotaSection(quota, route) {
      if (!quota) return null
      if (quota.state === 'error') {
        return h('div', { className: 'ogr-sec' },
          h('div', { className: 'ogr-secHead' },
            h('span', { className: 'ogr-secLabel' }, T.quotaSectionTitle),
          ),
          h('p', { className: 'ogr-hint', title: quota.error }, quota.error),
        )
      }
      const cards = []
      const plan = quota.plan
      const bal = quota.balance
      if (bal && Number.isFinite(bal.monthly)) {
        const cap = plan && Number.isFinite(plan.monthlyCredits) ? plan.monthlyCredits : null
        const pct = cap != null && cap > 0 ? Math.max(0, Math.min(100, (bal.monthly / cap) * 100)) : null
        const reset = quotaUntil(plan && plan.currentPeriodEnd)
        cards.push(h('div', { key: 'balance', className: 'ogr-entry', 'data-tone': quotaTone(pct) },
          h('div', { className: 'ogr-balanceRow' },
            h('span', { className: 'ogr-balance' }, pct === null ? '–' : Math.round(pct)),
            h('span', { className: 'ogr-balanceUnit' }, '%'),
            h('span', { className: 'ogr-label', style: { marginLeft: 'auto' } }, T.ccBalance),
          ),
          h('span', { className: 'ogr-bar' },
            h('span', { className: 'ogr-barFill', style: { width: pct === null ? '0%' : `${pct}%` } }),
          ),
          h('div', { className: 'ogr-creditRow' },
            h('span', null, cap != null
              ? `${fmtCredits(bal.monthly)} / ${cap}`
              : `${fmtCredits(bal.monthly)} ${T.ccCreditUnit}`),
            h('span', null, quotaUntilShort(plan && plan.currentPeriodEnd) || ''),
          ),
        ))
      }
      const windows = quota.windows
      if (windows) {
        for (const [key, label] of [['fiveHour', T.ccFiveHour], ['weekly', T.weekly]]) {
          const w = windows[key]
          if (!w) continue
          const pct = w.cap > 0 ? Math.max(0, Math.min(100, ((w.cap - w.used) / w.cap) * 100)) : null
          const tone = w.exceeded ? 'bad' : quotaTone(pct)
          cards.push(h('div', { key, className: 'ogr-entry', 'data-tone': tone },
            h('div', { className: 'ogr-balanceRow' },
              h('span', { className: 'ogr-balance' }, pct === null ? '–' : Math.round(pct)),
              h('span', { className: 'ogr-balanceUnit' }, '%'),
              h('span', { className: 'ogr-label', style: { marginLeft: 'auto' } }, label),
              h('span', { className: 'ogr-meta' }, w.exceeded ? T.ccWindowExceeded : ''),
            ),
            h('span', { className: 'ogr-bar' },
              h('span', { className: 'ogr-barFill', style: { width: pct === null ? '0%' : `${pct}%` } }),
            ),
            h('div', { className: 'ogr-creditRow' },
              h('span', null, `${fmtCredits(w.used)}/${w.cap}`),
              h('span', null, quotaUntilShort(w.resetAt) || (w.exceeded ? T.resetSoon : '')),
            ),
          ))
        }
      }
      // Account facts: CC's API provides them (whoami), so they are real. The
      // same four route facts OC shows follow, for an identical card design.
      if (quota.state === 'ok') {
        const acct = quota.account
        const cfg = route || {}
        const usage = quota.usage || {}
        cards.push(infoCard([
          [T.accountName, acct ? (acct.name || acct.userName || acct.id) : ''],
          [T.accountOrg, acct ? acct.orgId : ''],
          [T.accountPlan, plan ? plan.name : ''],
          [T.summaryRequests, usage.totalCount],
          [T.summaryCredits, usage.totalCredits],
          [T.infoCredential, cfg.apiKeyEnv],
          [T.infoEndpoint, cfg.baseURL],
          [T.infoModels, cfg.modelCount],
          [T.infoReadAt, quota.at ? fmtTime(quota.at) : ''],
        ]))
      }
      if (cards.length === 0) return null
      return h('div', { className: 'ogr-sec' },
        h('div', { className: 'ogr-secHead' },
          h('span', { className: 'ogr-secLabel' }, T.quotaSectionTitle),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: '10px', marginTop: '8px' } }, cards),
        quota.error ? h('p', { className: 'ogr-hint', title: quota.error }, quota.error) : null,
      )
    }

    /** CC's own refresh log: same incremental seq protocol as the og log,
     *  fed from the commandcode section of the shared status poll. */
    /** The full-width info cell under a balance grid. Both routes share the
     *  same chrome — title right, label:value rows — and CC adds its real
     *  account rows on top of the same four facts OC shows. */
    function infoCard(rows) {
      return h('div', { key: 'info', className: 'ogr-entry ogr-infoCard' },
        h('div', { className: 'ogr-balanceRow' },
          h('span', { className: 'ogr-label', style: { marginLeft: 'auto' } }, T.accountInfo)),
        rows.map(([label, value]) => h('div', { className: 'ogr-creditRow' },
          h('span', null, label),
          h('span', null, value === undefined || value === null || value === '' ? '—' : String(value)))),
      )
    }

    function usageInfoCard(data) {
      const info = data && data.info
      return infoCard([
        // Plan identity: probed from the console's go/status each usage cycle;
        // a dash means the API key was not accepted there.
        [T.accountPlan, data && data.plan ? data.plan : ''],
        [T.infoCredential, info ? info.credential : ''],
        [T.infoEndpoint, info ? info.baseURL : ''],
        [T.infoModels, info ? info.modelCount : ''],
        [T.infoReadAt, data && data.at ? fmtTime(data.at) : ''],
      ])
    }


    // ── NVIDIA tab ────────────────────────────────────────────────────────
    // One button, verdicts and latencies, nothing else. The page exists to
    // answer "which nvidia models work right now, and how fast" — not to
    // manage a subscription over time.

    /** Verdict → badge tone, shared by the table and the counters. */
    const NV_TONE = { ok: 'ok', dead: 'bad', slow: 'warn' }

    const nvApi = () => {
      if (!hostCtx) throw new Error('NVIDIA 面板：宿主上下文尚未就绪')
      const api = hostCtx.get('remote.nvprobe')
      if (!api || typeof api.status !== 'function') {
        throw new Error('NVIDIA 面板：宿主服务 remote.nvprobe 尚未挂载')
      }
      return api
    }
    const freeApi = (id) => {
      const ns = PROVIDER_NS[id] || 'nvprobe'
      const label = PROVIDER_META.find((p) => p.id === id)?.name || '免费'
      if (!hostCtx) throw new Error(`${label} 面板：宿主上下文尚未就绪`)
      const api = hostCtx.get(`remote.${ns}`)
      if (!api || typeof api.status !== 'function') {
        throw new Error(`${label} 面板：宿主服务 remote.${ns} 尚未挂载`)
      }
      return api
    }

    /** Latency in a form the eye can compare at a glance. */
    const nvMs = (ms) => {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return '—'
      return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`
    }

    /** An ISO instant as a short wall-clock stamp. */
    const nvWhen = (iso) => {
      if (!iso) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso)
      const today = new Date()
      const sameDay = d.getFullYear() === today.getFullYear()
        && d.getMonth() === today.getMonth()
        && d.getDate() === today.getDate()
      return sameDay
        ? d.toLocaleTimeString(T.locale, { hour: '2-digit', minute: '2-digit', hour12: false })
        : d.toLocaleString(T.locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    }

    const NV_LABEL = {
      ok: () => T.nvStateOk,
      dead: () => T.nvStateDead,
      slow: () => T.nvStateSlow,
    }

    function NvBadge({ kind }) {
      const label = NV_LABEL[kind] ? NV_LABEL[kind]() : T.nvStateSlow
      return h('span', { className: 'ogr-nvBadge', 'data-tone': NV_TONE[kind] || 'none' }, label)
    }

    const OG_TONE = { ok: 'ok', dead: 'bad', slow: 'warn', carried: 'ok', excluded: 'bad', unknown: 'none' }
    const OG_LABEL = {
      ok: () => T.ogStateOk,
      dead: () => T.ogStateDead,
      slow: () => T.ogStateSlow,
      carried: () => T.ogStateCarried,
      excluded: () => T.ogStateExcluded,
      unknown: () => T.ogStateUnknown,
    }
    function OgBadge({ kind, id }) {
      // A free-tier model says so right on its badge: the `:free` / `-free`
      // suffix is the two routes' shared marker for zero-cost models.
      const free = (kind === 'ok' || kind === 'carried')
        && /(:free|-free)$/i.test(String(id || ''))
      const label = free
        ? T.ogStateOkFree
        : OG_LABEL[kind] ? OG_LABEL[kind]() : T.ogStateUnknown
      return h('span', { className: 'ogr-nvBadge', 'data-tone': OG_TONE[kind] || 'none' }, label)
    }

    /**
     * The whole NVIDIA page.
     *
     * No visibility flag of its own: the card renders the active tab only, so
     * mounting is the switch. A page that is not on screen is unmounted, and
     * an unmounted page polls nothing — a flag that is always `true` would
     * only pretend to be that guarantee.
     *
     * The last snapshot is kept at module scope and seeds the fresh mount, so
     * switching back to this tab paints the table immediately instead of
     * flashing an empty list for one poll (the tab-switch flicker).
     */
    const nvEmptySnapshot = () => ({
      running: false, progress: null, models: [], lastRun: null,
      route: null, routeError: null,
      counts: { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 },
    })
    const freeCaches = { nv: null, amd: null, sn: null }
    const freeSpeedsCaches = { nv: {}, amd: {}, sn: {} }
    /** Detected provider keys from the host, so renamed routes still match ledger rows. */
    let detectedProviders = []

    function NvTab({ provider = 'nv', actRef, onBusy }) {
      const api = () => freeApi(provider)
      const meta = PROVIDER_META.find((p) => p.id === provider) || PROVIDER_META[2]
      const routeKeys = new Set([
        meta.id === 'nv' ? 'nvidia' : meta.id === 'sn' ? 'sensenova' : meta.id,
        ...detectedProviders.filter((d) => d.id === provider).map((d) => d.key),
      ])
      const [data, setData] = useState(() => freeCaches[provider] || nvEmptySnapshot())
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false)
      const stoppedRef = useRef(false)
      /** Measured decode rate per model id, from the local usage ledger. */
      const [speeds, setSpeeds] = useState(() => ({ ...(freeSpeedsCaches[provider] || {}) }))
      /** Bumped when a keep-checkbox flips, so the boxes repaint from cache. */
      const [keepTick, setKeepTick] = useState(0)
      const bumpKeep = () => setKeepTick((n) => n + 1)

      // A probe takes tens of seconds, so the table refreshes on a timer while
      // it runs and the page shows progress instead of a frozen list. The
      // ledger rides the same tick: it changes only when a real call finishes,
      // so 5s is already generous and no extra request is made for it.
      useEffect(() => {
        let stopped = false
        let timer = null
        let fails = 0
        const tick = async () => {
          if (stopped) return
          try {
            const snapshot = unwrap(await api().status(), 'status')
            if (!stopped && snapshot) {
              setError('')
              setData(snapshot)
              fails = 0
            }
          } catch (e) {
            // A failing poll doubles the wait instead of knocking every 5s.
            fails += 1
            if (!stopped && e && e.message) setError(e.message)
          }
          // The ledger is optional history ridden along on the same tick. It
          // has its own catch on purpose: a host whose route table predates
          // this method answers 404, and that must not turn the probe page
          // into an error page — the speed column simply stays "—".
          try {
            const ledger = unwrap(await apiOf().ledger(), 'ledger')
            if (!stopped && ledger && Array.isArray(ledger.models)) {
              const next = {}
              for (const row of ledger.models) {
                if (row && routeKeys.has(row.provider) && Number.isFinite(row.tps)) {
                  next[row.model] = row.tps
                }
              }
              setSpeeds((prev) => {
                if (sameKeys(prev, next)) return prev
                freeSpeedsCaches[provider] = next
                return next
              })
            }
          } catch {
            // No measured history available; the column reads as "—".
          }
          if (!stopped) {
            // A running probe stays fast: progress is the reason to be here.
            const base = busyRef.current ? 500 : 5000
            timer = window.setTimeout(tick, pollDelay(base, fails))
          }
        }
        void tick()
        return () => { stopped = true; stoppedRef.current = true; if (timer) window.clearTimeout(timer) }
      }, [])

      const doProbe = async () => {
        if (busy || data.running) return
        setError('')
        setBusy(true)
        busyRef.current = true
        try {
          unwrap(await api().refresh(), 'refresh')
        } catch (e) {
          setError(e.message)
        } finally {
          busyRef.current = false
          setBusy(false)
            // Pull the finished snapshot immediately instead of waiting a tick.
            try {
              const snapshot = unwrap(await api().status(), 'status')
              if (snapshot && !stoppedRef.current) {
                freeCaches[provider] = snapshot
                setData(snapshot)
              }
            } catch {
            // The poller will pick it up.
          }
        }
      }

      const busyNow = busy || data.running
      const counts = data.counts || { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 }
      const progress = data.progress
      const lastRun = data.lastRun
      const models = Array.isArray(data.models) ? data.models : []

      // Publish the action to the card header (see Panel) on every render, so
      // the button up there always calls the current closure; and report the
      // busy edge only when it changes, so the header is not re-rendered into
      // a loop. The report also carries the two numbers the header and the tab
      // badge show while this page is unmounted: probe progress and the count
      // of models the last run marked usable.
      const lastReport = useRef(null)
      useEffect(() => {
        if (actRef) actRef.current = { run: doProbe, busy: busyNow }
        if (!onBusy) return undefined
        const report = {
          busy: busyNow,
          done: busyNow && progress ? progress.done : null,
          total: busyNow && progress ? progress.total : null,
          ok: counts.ok,
          totalModels: counts.total,
          err: error || data.routeError || null,
          // The save button lives in the card header, so the page also ships
          // the two inputs it needs: usable ids and the host's exclusions.
          ids: models.filter((m) => isUsableKind(m.kind)).map((m) => m.id),
          excluded: Array.isArray(data.excluded) ? data.excluded : [],
        }
        const before = lastReport.current
        const changed = !before
          || before.busy !== report.busy
          || before.done !== report.done
          || before.ok !== report.ok
          || before.totalModels !== report.totalModels
          || before.err !== report.err
          || JSON.stringify(before.ids) !== JSON.stringify(report.ids)
          || JSON.stringify(before.excluded) !== JSON.stringify(report.excluded)
        lastReport.current = report
        if (changed) onBusy(report)
        return undefined
      })

      return h('div', null,
        // Errors report to the card header line (see onNvReport); this page
        // keeps only the last run's own failure record, like the other pages.
        lastRun && lastRun.error
          ? h('div', { className: 'ogr-result-error', style: { marginTop: '8px' } }, lastRun.error)
          : null,

        // Counters: the one-line answer before the table.
        h('div', { className: 'ogr-nvStats' },
          h('span', { className: 'ogr-nvStat', 'data-tone': 'ok' }, `${T.nvStateOk} ${counts.ok}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'bad' }, `${T.nvStateDead} ${counts.dead}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'warn' }, `${T.nvStateSlow} ${counts.slow}`),
          data.route
            ? h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.nvInCatalog} ${counts.inConfig}`)
            : null,
          lastRun && lastRun.at && !lastRun.error
            ? h('span', { className: 'ogr-meta', style: { marginLeft: 'auto' } },
              T.nvLastRun(nvWhen(lastRun.at), nvMs(lastRun.elapsedMs)))
            : null,
          keepAllButton(provider, models, data.excluded || [], bumpKeep, busyNow),
        ),

        // The table: model, verdict, latency, measured rate. The "why" column is
        // gone — a 400 that only names a rejected parameter told the reader
        // nothing they could act on, and the width it held now goes to the id.
        h('div', { className: 'ogr-nvTablewrap' },
          models.length === 0
            ? h('div', { className: 'ogr-nvEmpty' },
              data.routeError
                ? T.nvRouteUnavailable(meta.name, meta.base)
                : T.nvEmpty)
            : h('table', { className: 'ogr-nvTable' },
              h('thead', null, h('tr', null,
                h('th', null, T.nvColModel),
                h('th', null, T.nvColState),
                h('th', { className: 'ogr-nvNum', title: T.nvColMs }, T.nvColMs),
                h('th', { className: 'ogr-nvNum', title: T.nvSpeedTip }, T.nvColSpeed),
                h('th', { className: 'ogr-nvKeep', title: T.keepHeader }, ''),
              )),
              h('tbody', null, models.map((m) => {
                const tps = speeds[m.id]
                return h('tr', { key: m.id, 'data-kind': m.kind },
                  h('td', null, h('div', { className: 'ogr-nvId', title: m.id }, shortModelName(m.id),
                    m.inConfig ? null : h('span', { className: 'ogr-nvIdTag' }, T.nvNotInCatalog))),
                  h('td', null, h(NvBadge, { kind: m.kind })),
                  h('td', { className: 'ogr-nvNum', title: m.status ? `HTTP ${m.status}` : undefined }, nvMs(m.ms)),
                  // History, not this run: it is the weighted rate of real
                  // calls, so "—" means "never measured", never "measured slow".
                  h('td', {
                    className: 'ogr-nvNum ogr-nvRate',
                    title: tps === undefined ? T.nvSpeedTip : `${tps} ${T.usageColTps} · ${T.nvSpeedTip}`,
                  }, tps === undefined ? T.usageNone : tps),
                  keepCell(provider, models, data.excluded || [], bumpKeep)(m),
                )
              })),
            ),
        ),
        h('p', { className: 'ogr-hint', style: { marginTop: '8px' } }, T.nvSpeedTip),
      )
    }

    /**
     * The usage page.
     *
     * Two routes, one ledger: the host records every call that goes through
     * either route (the `llm/stream` wrapper in index.js), so this page
     * answers "what did I actually spend, and how fast is each model" without
     * spending anything itself — no request on this page ever reaches an
     * upstream. Probes are excluded by construction, so the numbers below are
     * conversation traffic and nothing synthetic. The last snapshot seeds the
     * fresh mount, so a tab switch repaints the numbers instead of flashing
     * the empty state for one poll.
     */
    let usageCache = null

    function UsagePage() {
      useLocaleTick()
      const [data, setData] = useState(() => usageCache)
      const [error, setError] = useState('')
      const [tip, setTip] = useState(null)
      /** Which span the bar chart draws: this day's hours, recent days, weeks. */
      const [range, setRange] = useState('hour')

      // Only the visible tab polls — it is mounted, and nothing else is. 20s is
      // generous for a page whose numbers move when a reply finishes, not when
      // a second passes.
      useEffect(() => {
        let stopped = false
        let timer = null
        let fails = 0
        const tick = async () => {
          if (stopped) return
          try {
            const snapshot = unwrap(await apiOf().ledger(), 'ledger')
            if (!stopped && snapshot) {
              usageCache = snapshot
              setData(snapshot)
              setError('')
              fails = 0
            }
          } catch (e) {
            fails += 1
            if (!stopped && e && e.message) setError(e.message)
          }
          if (!stopped) timer = window.setTimeout(tick, pollDelay(20_000, fails))
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [])

      // Error first, empty second, and the two never compete: an unreadable
      // ledger is not an empty ledger. Without this order a host that is down
      // while an old (or empty) snapshot is in hand reads as "you have not
      // used anything", which is a different and much quieter lie.
      if (error && (!data || !data.hasData)) {
        // A host that has not reloaded its Remote route table answers this
        // method with a transport 404. Saying so plainly beats printing the
        // raw status line: the manifest is right, the process is stale.
        return h('div', { className: 'ogr-nvEmpty', title: error }, T.usageUnavailable)
      }
      if (!data || !data.hasData) {
        return h('div', { className: 'ogr-nvEmpty' }, T.usageEmpty)
      }

      // Declared before any render tree is built: a handler reference evaluated
      // while the tree is constructed would read these before they exist.
      const showTip = (event, node) => setTip({ x: event.clientX, y: event.clientY, node })
      const hideTip = () => setTip(null)

      // Only picked providers count here; the host ledger may still hold rows
      // for providers the reader unpicked (or renamed routes under custom keys).
      const keyFor = (id) => {
        const hit = detectedProviders.find((d) => d.id === id)
        return hit ? hit.key : ({
          oc: ROUTE_OG, cc: CC_ROUTE, od: OD_ROUTE, nv: NV_ROUTE, amd: 'amd', sn: 'sensenova',
        })[id] || id
      }
      const pickedKeys = new Set(activeSelection.map(keyFor))
      const providers = (Array.isArray(data.providers) ? data.providers : [])
        .filter((p) => pickedKeys.has(p.id))
      const selectedGrand = providers.reduce((acc, p) => ({
        input: acc.input + (Number(p.input) || 0),
        output: acc.output + (Number(p.output) || 0),
        reasoning: acc.reasoning + (Number(p.reasoning) || 0),
        calls: acc.calls + (Number(p.calls) || 0),
        failed: acc.failed + (Number(p.failed) || 0),
      }), { input: 0, output: 0, reasoning: 0, calls: 0, failed: 0 })
      const grand = { ...(data.grand || {}), ...selectedGrand }
      const byProvider = (id) => providers.find((p) => p.id === id) || null
      const routeName = (id) => ({
        [ROUTE_OG]: T.usageRouteOg,
        [CC_ROUTE]: T.usageRouteCc,
        [OD_ROUTE]: T.usageRouteOd,
        [NV_ROUTE]: T.usageRouteNv,
        amd: T.usageRouteAmd,
        sensenova: T.usageRouteSn,
      })[id] || id

      // Route cards first: "which of my routes is doing the work" is the
      // question this page exists to answer, so it is answered before the
      // numbers that need a second look.
      const usageRoutes = [
        ...activeSelection.map((id) => keyFor(id)),
      ]
      const routeCards = usageRoutes.map((id) => {
        const row = byProvider(id)
        const tokens = row ? row.input + row.output : 0
        return h('div', {
          key: id, className: 'ogr-route', 'data-empty': row ? '0' : '1',
        },
          h('span', { className: 'ogr-routeName' }, routeName(id)),
          h('span', { className: 'ogr-routeVal' }, row ? fmtCount(row.calls) : T.usageNone),
          h('span', { className: 'ogr-routeSub' },
            row
              ? `${fmtK(tokens)} token${row.tps === null ? '' : ` · ${row.tps} ${T.usageColTps}`}`
              : T.usageEmpty),
        )
      })

      // No "failed today" card: on a page whose job is "what did I spend", a
      // failure count invites the wrong question. The per-model table still
      // carries it, where a number can be acted on.
      const statCards = [
        {
          label: T.usageStatTokens,
          value: fmtK(grand.input + grand.output),
          sub: `${T.usageStatIn(fmtK(grand.input))}${grand.reasoning > 0 ? ` · ${T.usageStatThink(fmtK(grand.reasoning))}` : ''}`,
        },
        { label: T.usageStatRequests, value: fmtCount(grand.calls), sub: T.usageRange(todayCalls(data), grand.calls) },
        // One rate for the machine, not one route's: the host hands over the
        // combined decode totals so this is weighted across both.
        { label: T.usageStatTps, value: rateLabel(grand.tps), sub: null },
        { label: T.usageStatTtft, value: msLabel(worstTtft(providers)), sub: null },
      ].map((card) => h('div', { key: card.label, className: 'ogr-statCard' },
        h('span', { className: 'ogr-statLabel' }, card.label),
        h('span', { className: 'ogr-statValue' }, card.value),
        card.sub ? h('span', { className: 'ogr-statSub' }, card.sub) : null,
      ))

      const filteredData = {
        ...data,
        grand,
        providers,
        models: (Array.isArray(data.models) ? data.models : [])
          .filter((m) => pickedKeys.has(m.provider)),
        days: (Array.isArray(data.days) ? data.days : []).map((d) => ({
          ...d,
          providers: Object.fromEntries(Object.entries(d.providers || {}).filter(([k]) => pickedKeys.has(k))),
        })),
        hours: (Array.isArray(data.hours) ? data.hours : []).map((h) => ({
          ...h,
          providers: Object.fromEntries(Object.entries(h.providers || {}).filter(([k]) => pickedKeys.has(k))),
        })),
      }
      const bars = usageBars(filteredData, range)
      const chart = h('div', { className: 'ogr-sec' },
        h('div', { className: 'ogr-secHead' },
          h('span', { className: 'ogr-secLabel' }, T.usageChartTitle),
          h('span', { className: 'ogr-seg', role: 'group', 'aria-label': T.usageChartTitle },
            [['hour', T.usageChartHour], ['day', T.usageChartDay], ['week', T.usageChartWeek]]
              .map(([id, label]) => h('button', {
                key: id, type: 'button', className: 'ogr-segBtn',
                'data-active': range === id ? '1' : '0',
                'aria-pressed': range === id,
                onClick: () => setRange(id),
              }, label)),
          ),
        ),
        h('div', { className: 'ogr-count' }, bars.rangeLabel),
        h('div', { className: 'ogr-chart', role: 'img', 'aria-label': bars.rangeLabel },
          bars.items.map((item) => h('div', {
            key: item.key, className: 'ogr-chartCol',
            'data-zero': item.total > 0 ? '0' : '1',
            'data-peak': item.peak ? '1' : undefined,
            title: item.title,
            onMouseEnter: item.tip ? (event) => showTip(event, item.tip) : undefined,
            onMouseLeave: item.tip ? hideTip : undefined,
          },
            h('div', { className: 'ogr-chartTrack' },
              h('div', {
                className: 'ogr-chartFill',
                style: { height: item.total > 0 ? `${Math.max(1.5, (item.total / bars.max) * 100)}%` : '0%' },
              })),
            h('div', { className: 'ogr-chartLabel' }, item.label),
          )),
        ),
        h('p', { className: 'ogr-hint', style: { marginTop: '6px' } }, T.usageChartHint),
      )

      const models = filteredData.models.slice(0, 60)
      // The one-line takeaway for a reader who will not scan four stat cards:
      // which model carried the traffic today, and how fast it went.
      const today = providers.length > 0
        ? models.reduce((best, row) => (
          Number.isFinite(row.tps) && (!best || row.tps > best.tps) ? row : best
        ), null)
        : null
      const quickLine = today
        ? T.fastModel(today.model, today.tps)
        : null
      const table = models.length === 0
        ? null
        : h('div', { className: 'ogr-uWrap' },
          h('table', { className: 'ogr-uTable' },
            h('thead', null, h('tr', null,
              h('th', null, T.usageColModel),
              h('th', null, T.usageColRoute),
              h('th', { className: 'ogr-num' }, T.usageColCalls),
              h('th', { className: 'ogr-num' }, T.usageColTokens),
              h('th', { className: 'ogr-num' }, T.usageColTtft),
              h('th', { className: 'ogr-num' }, T.usageColTps),
              h('th', { className: 'ogr-num' }, T.usageColFail),
            )),
            h('tbody', null, models.map((row) => h('tr', { key: row.id },
              h('td', null, h('div', { className: 'ogr-uName', title: row.id }, row.model)),
              h('td', null, routeName(row.provider)),
              h('td', { className: 'ogr-num' }, fmtCount(row.calls)),
              h('td', { className: 'ogr-num' }, fmtK(row.input + row.output)),
              h('td', { className: 'ogr-num' }, msLabel(row.avgTtft)),
              h('td', { className: 'ogr-num', title: row.tps === null ? T.usageTpsNone : undefined },
                rateLabel(row.tps)),
              h('td', { className: 'ogr-num' }, row.failed === 0 ? T.usageNone : fmtCount(row.failed)),
            ))),
          ))

      return h('div', null,
        error ? h('p', { className: 'ogr-hint', title: error }, error) : null,
        h('div', { className: 'ogr-sec' },
          h('div', { className: 'ogr-secHead' },
            h('span', { className: 'ogr-secLabel' }, T.usageRouteTitle),
            h('span', { className: 'ogr-count' }, T.usageRange(todayCalls(data), grand.calls)),
          ),
          h('div', { className: 'ogr-routes' }, routeCards),
        ),
        h('div', { className: 'ogr-statGrid' }, statCards),
        quickLine
          ? h('div', { className: 'ogr-quick' },
            h(Icon, { name: 'pulse', size: 12 }), quickLine)
          : null,
        chart,
        table === null
          ? null
          : h('div', { className: 'ogr-sec' },
            h('div', { className: 'ogr-secHead' },
              h('span', { className: 'ogr-secLabel' }, T.usageModelTitle),
              h('span', { className: 'ogr-count' }, fmtCount(models.length)),
            ),
            table),
        h('p', { className: 'ogr-hint', style: { marginTop: '12px' } }, T.usageScope),
        tip ? h('div', {
          className: 'ogr-tip', role: 'tooltip', style: tipPointStyle(tip),
        }, tip.node) : null,
      )
    }

    /** Legend-free: the bar chart's scale is its own height. */
    /**
     * Position a hover card next to the pointer, flipping near the viewport
     * edges. A 24-bar chart is ~29px per column, so a card anchored to the bar
     * would cross the whole chart to point at its subject.
     */
    function tipPointStyle(point) {
      const width = 230
      const height = 190
      const viewWidth = typeof window === 'undefined' ? 0 : window.innerWidth
      const viewHeight = typeof window === 'undefined' ? 0 : window.innerHeight
      const left = viewWidth > 0 && point.x + 16 + width > viewWidth ? point.x - 16 - width : point.x + 16
      const top = viewHeight > 0 && point.y + 16 + height > viewHeight ? point.y - 16 - height : point.y + 16
      return { left: Math.max(8, left), top: Math.max(8, top) }
    }

    /** Rows of one hover card: title, then the totals that explain the bar. */
    function tipRows(label, rows) {
      return h('div', null,
        h('div', { className: 'ogr-tipName' }, label),
        h('div', { className: 'ogr-tipSep' }),
        rows.map((row, index) => h('div', { key: index, className: 'ogr-tipRow' },
          h('span', null, row[0]), h('span', null, row[1]))),
      )
    }

    /** `YYYY-MM-DD` → `MM/DD`, for an axis label that must fit one column. */
    const shortDate = (day) => day.slice(5).replace('-', '/')

    /** Local calendar day `back` days before today, as `YYYY-MM-DD`. */
    const dayOffset = (back) => {
      const d = new Date()
      d.setDate(d.getDate() - back)
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const day = String(d.getDate()).padStart(2, '0')
      return `${d.getFullYear()}-${m}-${day}`
    }

    /**
     * The bars for one range, as { items, max, rangeLabel }.
     *
     * Height is relative to the busiest bar in the visible span, so a quiet
     * week still shows shape; the exact number lives in the hover card rather
     * than on the axis, where 24 labels would not fit anyway.
     */
    function usageBars(data, range) {
      const splitRows = (total, providers) => {
        const rows = [[T.usageColTokens, fmtK(total)]]
        for (const id of Object.keys(providers || {})) {
          rows.push([
            ({
              [ROUTE_OG]: T.usageRouteOg,
              [CC_ROUTE]: T.usageRouteCc,
              [NV_ROUTE]: T.usageRouteNv,
              amd: T.usageRouteAmd,
              sensenova: T.usageRouteSn,
            })[id] || id,
            `${fmtK(providers[id].input + providers[id].output)} · ${fmtCount(providers[id].calls)}`,
          ])
        }
        return rows
      }
      const finish = (items, rangeLabel) => {
        const max = items.reduce((peak, item) => Math.max(peak, item.total), 0)
        const peakKey = items.find((item) => item.total === max && max > 0)?.key
        return {
          max: max > 0 ? max : 1,
          rangeLabel,
          items: items.map((item) => ({
            ...item,
            peak: item.key === peakKey,
            // A bar with traffic earns the full label plus its total; a zero
            // bar earns only its date, so the native tooltip never claims a
            // number that was not measured.
            title: item.total > 0 ? `${item.title} · ${fmtK(item.total)} token` : shortDate(item.title || ''),
            tip: item.total > 0 ? tipRows(item.title, splitRows(item.total, item.providers)) : null,
          })),
        }
      }

      /**
       * A fixed number of calendar-aligned buckets ending today.
       *
       * Padding matters: a time axis that silently starts at the first day
       * with traffic makes "I only used it twice last week" look like "I
       * started last week". A bucket with no tokens is a zero bar, which is
       * the truth, not a gap.
       */
      const paddedDays = (count, pick) => {
        const out = []
        for (let back = count - 1; back >= 0; back -= 1) {
          const day = dayOffset(back)
          const hit = pick(day)
          out.push(hit ?? {
            key: day, label: shortDate(day), title: day, total: 0,
            providers: {},
          })
        }
        return out
      }

      if (range === 'hour') {
        const hours = Array.isArray(data.hours) ? data.hours : []
        return finish(hours.map((entry) => ({
          key: `h${entry.hour}`,
          label: entry.hour % 6 === 0 ? String(entry.hour) : '',
          total: entry.total,
          providers: entry.providers,
          title: `${entry.day} ${String(entry.hour).padStart(2, '0')}:00`,
        })), T.usageChartRangeHour(hours[0]?.day ?? data.day))
      }

      if (range === 'week') {
        // Eight whole weeks ending today, aggregated from the day buckets.
        // Each bucket is a rolling 7-day window, so the last bar always covers
        // a full week rather than a partial one that reads as a collapse.
        // Same guard as `hours` below: a malformed ledger payload must blank
        // the chart, not throw while the page is being built.
        const byDay = new Map([...(Array.isArray(data.days) ? data.days : [])]
          .sort((a, b) => a.day.localeCompare(b.day))
          .map((day) => [day.day, day]))
        const weeks = []
        for (let back = 0; back < 8; back += 1) {
          const slice = []
          for (let d = back * 7 + 6; d >= back * 7; d -= 1) slice.push(byDay.get(dayOffset(d)))
          const total = slice.reduce((sum, day) => sum + (day ? day.total : 0), 0)
          const providers = {}
          for (const day of slice) {
            for (const [id, row] of Object.entries(day?.providers ?? {})) {
              const acc = providers[id] ?? { input: 0, output: 0, calls: 0 }
              acc.input += row.input
              acc.output += row.output
              acc.calls += row.calls
              providers[id] = acc
            }
          }
          const last = dayOffset(back * 7)
          const first = dayOffset(back * 7 + 6)
          weeks.push({
            key: `w${first}`, total, providers,
            title: `${first} → ${last}`, label: shortDate(last),
          })
        }
        return finish(weeks.reverse(), T.usageChartRangeWeek)
      }

      const days = [...(Array.isArray(data.days) ? data.days : [])]
        .sort((a, b) => a.day.localeCompare(b.day))
      const byDay = new Map(days.map((day) => [day.day, day]))
      return finish(paddedDays(14, (day) => {
        const hit = byDay.get(day)
        return hit
          ? { key: hit.day, total: hit.total, providers: hit.providers, title: hit.day, label: shortDate(hit.day) }
          : null
      }), T.usageChartRangeDay)
    }

    /** Calls recorded today across both routes. */
    function todayCalls(data) {
      // Defensive like every other field of this payload: `days` is the one
      // array this page reads three times, and a ledger written by another
      // version of the host may not carry it at all.
      const days = Array.isArray(data.days) ? data.days : []
      const today = days.find((d) => d.day === data.day)
      if (!today) return 0
      const providers = today.providers || {}
      return Object.keys(providers).reduce((sum, id) => sum + providers[id].calls, 0)
    }

    /** Worst (slowest) mean first-token time among the routes that have one. */
    function worstTtft(providers) {
      const values = providers.map((p) => p.avgTtft).filter((v) => Number.isFinite(v))
      return values.length === 0 ? null : Math.max(...values)
    }

    const rateLabel = (v) => (Number.isFinite(v) ? v : T.usageNone)
    const msLabel = (v) => (Number.isFinite(v) ? `${v} ms` : T.usageNone)

    /** 1.2k / 12.3k / 4.5M — a card value must stay one line at any size. */
    function fmtK(n) {
      const value = Number(n)
      if (!Number.isFinite(value)) return '0'
      if (value < 1000) return String(Math.round(value))
      if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
      return `${(value / 1_000_000).toFixed(1)}M`
    }

    /** Group separators for request counts, where the exact number matters. */
    function fmtCount(n) {
      const value = Number(n)
      if (!Number.isFinite(value)) return T.usageNone
      return Math.round(value).toLocaleString(T.locale)
    }


    /** Icon for the global right-side panel list entry. */
    function Panel() {
      useLocaleTick()
      const [schedule, setSchedule] = useState(DEFAULT_SCHEDULE)
      const [status, setStatus] = useState({
        running: false, progress: null, lastResult: null, schedule: null, session: null,
      })
      const [logs, setLogs] = useState([])
      /** CC's own log accumulation, same seq protocol as the og log. */
      const [ccLogs, setCcLogs] = useState([])
      const ccCursorRef = useRef(0)
      const ccLogBoxRef = useRef(null)
      const ccStickRef = useRef(true)
      /** OpenDesign's own log accumulation, same seq protocol as the CC log. */
      const [odLogs, setOdLogs] = useState([])
      const odCursorRef = useRef(0)
      const odLogBoxRef = useRef(null)
      const odStickRef = useRef(true)
      const [error, setError] = useState('')
      // Set when the status poll has given up on an unreachable host. It is
      // separate from `error` (one user action failed) because the fix is
      // different: the whole panel is blind, and it needs a retry, not a
      // different action.
      const [pollError, setPollError] = useState('')
      // Bumping this re-arms the status poll after a give-up. An explicit
      // number rather than a callback ref keeps the effect's contract simple:
      // dep changed → cleanup (cancels the dead timer) → fresh poll.
      const [pollKick, setPollKick] = useState(0)
      const [intervalEditing, setIntervalEditing] = useState(false)
      const [intervalDraft, setIntervalDraft] = useState(String(DEFAULT_SCHEDULE.intervalMin))
      /** Detected providers and the reader's 1-3 selection. */
      const [providersInfo, setProvidersInfo] = useState({
        detected: PROVIDER_META.map((p) => ({ ...p, configured: false, key: null, baseURL: p.base, apiKeyEnv: '', modelCount: 0 })),
        selection: [...DEFAULT_SELECTION], min: 1, max: 3,
      })
      const [tab, setTab] = useState('refresh')
      const [selectionError, setSelectionError] = useState('')
      const [selectionBusy, setSelectionBusy] = useState(false)
      const selectionBusyRef = useRef(false)
      const selectionSeqRef = useRef(0)
      const selection = (providersInfo.selection || []).filter((id) => PROVIDER_META.some((p) => p.id === id))
      activeSelection = selection
      detectedProviders = Array.isArray(providersInfo.detected) ? providersInfo.detected : []
      // The NVIDIA page publishes its probe here so the button can live in the
      // card header (the slot the log page's refresh button occupies). The
      // report object crosses through a ref — its identity changes every
      // render — while the fields copied into state change rarely, so the
      // header re-renders only when a number the reader can see has moved.
      const nvAct = useRef(null)
      const [nvBusy, setNvBusy] = useState(false)
      const [nvProgress, setNvProgress] = useState(null)
      /** Usable-model count the NVIDIA page reports; rides the tab badge. */
      const [nvOkCount, setNvOkCount] = useState(0)
      /** Route or poll error the NVIDIA page reports; shows on the header line. */
      const [nvErr, setNvErr] = useState('')
      /** Usable ids and exclusions the NVIDIA page ships for the save button. */
      const [nvIds, setNvIds] = useState(null)
      const [nvExcluded, setNvExcluded] = useState([])
      /** Per-free-provider header reports (nv / amd / sn). */
      const [freeReports, setFreeReports] = useState({})
      const freeActs = useRef({})
      /** Bumped when a keep-checkbox flips, so the boxes repaint from cache. */
      const [keepTick, setKeepTick] = useState(0)
      const bumpKeep = () => setKeepTick((n) => n + 1)
      /** Measured decode rate per OG model id, from the local usage ledger. */
      const [ogSpeeds, setOgSpeeds] = useState({})
      /** Measured decode rate per Command Code model id. */
      const [ccSpeeds, setCcSpeeds] = useState({})
      /** Measured decode rate per OpenDesign model id. */
      const [odSpeeds, setOdSpeeds] = useState({})
      /** Fold the NVIDIA page's report into the header's render state. */
      const onNvReport = (report) => {
        if (!report || typeof report !== 'object') return
        setFreeReports((prev) => ({ ...prev, nv: report }))
        setNvBusy(report.busy === true)
        setNvProgress(report.busy && report.total > 0 ? { done: report.done, total: report.total } : null)
        setNvOkCount(Number(report.ok) || 0)
        setNvErr(report.err || '')
        if (Array.isArray(report.ids)) setNvIds(report.ids)
        if (Array.isArray(report.excluded)) setNvExcluded(report.excluded)
      }

      const onFreeReport = (id, report) => {
        if (!report || typeof report !== 'object') return
        setFreeReports((prev) => ({ ...prev, [id]: report }))
      }

      /** Reconcile the active tab whenever the selection changes. */
      const fixTabForSelection = (current, picked) => {
        if (current === 'refresh' || current === 'usage') return current
        if (current === 'log' && picked.includes('oc')) return current
        if (current === 'commandcode' && picked.includes('cc')) return current
        if (current === 'opendesign' && picked.includes('od')) return current
        if (['nv', 'amd', 'sn'].includes(current) && picked.includes(current)) return current
        return picked.includes('oc') ? 'log'
          : picked.includes('cc') ? 'commandcode' : 'refresh'
      }

      /** Load detected providers + persisted selection from the host. */
      useEffect(() => {
        let stopped = false
        const load = async () => {
          if (selectionBusyRef.current) return
          const seq = ++selectionSeqRef.current
          try {
            const api = apiOf()
            if (typeof api.providers !== 'function') return
            const info = unwrap(await api.providers(), 'providers')
            if (!stopped && seq === selectionSeqRef.current && info && Array.isArray(info.detected)
              && !selectionBusyRef.current) {
              setProvidersInfo(info)
              setSelectionError('')
              detectedProviders = info.detected
              if (Array.isArray(info.selection)) setTab((current) => fixTabForSelection(current, info.selection))
            }
          } catch { /* host may be older; keep defaults */ }
        }
        void load()
        return () => { stopped = true }
      }, [])

      /** Toggle one provider in the 1-3 selection; a full table shows a hint. */
      const toggleProvider = (id) => {
        if (selectionBusyRef.current) return
        if (selection.includes(id)) {
          if (selection.length <= 1) {
            setSelectionError(T.providerMin)
            return
          }
        } else if (selection.length >= 3) {
          setSelectionError(T.providerMax)
          return
        }
        setSelectionError('')
        setSelectionBusy(true)
        selectionBusyRef.current = true
        const seq = ++selectionSeqRef.current
        const next = selection.includes(id)
          ? selection.filter((x) => x !== id)
          : [...selection, id]
        void (async () => {
          try {
            const api = apiOf()
            const info = unwrap(await api.setSelection(next), 'setSelection')
            if (info && Array.isArray(info.detected) && seq === selectionSeqRef.current) {
              setProvidersInfo(info)
      if (Array.isArray(info.selection)) {
        setTab((current) => fixTabForSelection(current, info.selection))
        detectedProviders = Array.isArray(info.detected) ? info.detected : detectedProviders
        for (const gone of ['nv', 'amd', 'sn']) {
                  if (!info.selection.includes(gone)) {
                    delete freeActs.current[gone]
                    setFreeReports((prev) => { const copy = { ...prev }; delete copy[gone]; return copy })
                  }
                }
              }
            }
          } catch (e) {
            setSelectionError(`${e.message || String(e)} · ${T.providerRestartHint}`)
          } finally {
            selectionBusyRef.current = false
            setSelectionBusy(false)
          }
        })()
      }

      const logRef = useRef(null)
      const stickToBottomRef = useRef(true)
      const cursorRef = useRef(0)
      const epochRef = useRef(0)
      const runningRef = useRef(false)
      const sigRef = useRef('')
      const localEditUntil = useRef(0)

      // Incremental status poll. While a refresh runs we poll fast; otherwise
      // every 3s (6s when the window is hidden) and skip re-renders when the
      // signature is unchanged. Repeated failures back off and, past
      // POLL_FAIL_LIMIT, stop: a host that is gone must not be called every
      // few seconds until the window is closed, and the panel must say so
      // instead of sitting on "idle" forever.
      useEffect(() => {
        let stopped = false
        let timer = null
        let fails = 0
        const tick = async () => {
          if (stopped) return
          try {
            const api = apiOf()
            const snapshot = unwrap(await api.status(cursorRef.current, epochRef.current), 'status')
            if (!stopped && snapshot) {
              // The host answers again after a give-up: the retry succeeded.
              if (pollError) setPollError('')
              runningRef.current = snapshot.running === true
              const sig = JSON.stringify({
                r: snapshot.running,
                p: snapshot.progress,
                at: snapshot.lastResult && snapshot.lastResult.at,
                ok: snapshot.lastResult && snapshot.lastResult.ok,
                c: snapshot.lastResult && snapshot.lastResult.count,
                e: snapshot.lastResult && snapshot.lastResult.error,
                h: snapshot.session && snapshot.session.hits,
                la: snapshot.session && snapshot.session.lastAt,
                la2: snapshot.session && snapshot.session.lastModel,
                nf: snapshot.schedule && snapshot.schedule.nextFire,
                // The Command Code page renders from this same poll; without
                // these fields a finished CC pass would not repaint at all.
                cc: snapshot.commandcode
                  ? {
                      r: snapshot.commandcode.running,
                      p: snapshot.commandcode.progress,
                      at: snapshot.commandcode.lastRun && snapshot.commandcode.lastRun.at,
                      ok: snapshot.commandcode.lastRun && snapshot.commandcode.lastRun.ok,
                      n: snapshot.commandcode.counts && snapshot.commandcode.counts.ok,
                      t: snapshot.commandcode.counts && snapshot.commandcode.counts.total,
                      e: snapshot.commandcode.lastRun && snapshot.commandcode.lastRun.error,
                      re: snapshot.commandcode.routeError,
                      // A refreshed quota snapshot must repaint the CC page.
                      q: snapshot.commandcode.quota && snapshot.commandcode.quota.at,
                    }
                  : null,
                // The OpenDesign page renders from this same poll too.
                od: snapshot.opendesign
                  ? {
                      r: snapshot.opendesign.running,
                      p: snapshot.opendesign.progress,
                      at: snapshot.opendesign.lastRun && snapshot.opendesign.lastRun.at,
                      ok: snapshot.opendesign.lastRun && snapshot.opendesign.lastRun.ok,
                      n: snapshot.opendesign.counts && snapshot.opendesign.counts.ok,
                      t: snapshot.opendesign.counts && snapshot.opendesign.counts.total,
                      e: snapshot.opendesign.lastRun && snapshot.opendesign.lastRun.error,
                      re: snapshot.opendesign.routeError,
                    }
                  : null,
                sel: snapshot.selection,
                excluded: snapshot.excluded,
                counts: snapshot.counts,
                models: Array.isArray(snapshot.models) ? snapshot.models.map((m) => m.id) : null,
              })
              if (sig !== sigRef.current) {
                sigRef.current = sig
                setStatus(snapshot)
              }

              const incoming = Array.isArray(snapshot.logs) ? snapshot.logs : []
              if (snapshot.logReset) {
                setLogs(incoming.slice(-LOG_MAX))
              } else if (incoming.length > 0) {
                setLogs((prev) => {
                  const lastSeq = prev.length > 0 ? (prev[prev.length - 1].seq || 0) : 0
                  const add = incoming.filter((entry) => (entry.seq || 0) > lastSeq)
                  return add.length > 0 ? [...prev, ...add].slice(-LOG_MAX) : prev
                })
              }
              if (Number.isFinite(snapshot.logSeq)) cursorRef.current = snapshot.logSeq
              if (Number.isFinite(snapshot.logEpoch)) epochRef.current = snapshot.logEpoch

              // CC's log rides the same poll with the same seq protocol; a
              // shrunk host seq means the host restarted, so reset the copy.
              const ccSnapPoll = snapshot.commandcode || null
              const ccIncoming = ccSnapPoll && Array.isArray(ccSnapPoll.logs) ? ccSnapPoll.logs : []
              if (ccIncoming.length > 0 && ccIncoming[0].seq <= ccCursorRef.current) {
                setCcLogs(ccIncoming.slice(-200))
              } else if (ccIncoming.length > 0) {
                setCcLogs((prev) => {
                  const lastSeq = prev.length > 0 ? (prev[prev.length - 1].seq || 0) : ccCursorRef.current
                  const add = ccIncoming.filter((entry) => (entry.seq || 0) > lastSeq)
                  return add.length > 0 ? [...prev, ...add].slice(-200) : prev
                })
              }
              if (ccSnapPoll && Number.isFinite(ccSnapPoll.logSeq)) ccCursorRef.current = ccSnapPoll.logSeq

              // OpenDesign's log rides the same poll under the same protocol.
              const odSnapPoll = snapshot.opendesign || null
              const odIncoming = odSnapPoll && Array.isArray(odSnapPoll.logs) ? odSnapPoll.logs : []
              if (odIncoming.length > 0 && odIncoming[0].seq <= odCursorRef.current) {
                setOdLogs(odIncoming.slice(-200))
              } else if (odIncoming.length > 0) {
                setOdLogs((prev) => {
                  const lastSeq = prev.length > 0 ? (prev[prev.length - 1].seq || 0) : odCursorRef.current
                  const add = odIncoming.filter((entry) => (entry.seq || 0) > lastSeq)
                  return add.length > 0 ? [...prev, ...add].slice(-200) : prev
                })
              }
              if (odSnapPoll && Number.isFinite(odSnapPoll.logSeq)) odCursorRef.current = odSnapPoll.logSeq


              // Don't let a snapshot requested before a local edit clobber the
              // just-saved control state.
              if (snapshot.schedule && Date.now() >= localEditUntil.current) {
                const next = {
                  enabled: snapshot.schedule.enabled,
                  mode: snapshot.schedule.mode,
                  weekdays: snapshot.schedule.weekdays,
                  time: snapshot.schedule.time,
                  intervalMin: snapshot.schedule.intervalMin,
                  listOnly: snapshot.schedule.listOnly === true,
                }
                setSchedule((prev) => (sameSchedule(prev, next) ? prev : next))
              }
            }
          } catch (e) {
            // A failure is either "the host is not up yet" (keep trying, but
            // slower) or "the host is gone" (stop and say so). The count is
            // what separates the two; anything else reports a permanent
            // outage as an idle panel, which is the worst of both worlds.
            fails += 1
            if (fails >= POLL_FAIL_LIMIT) {
              setPollError(e && e.message ? e.message : T.hostUnavailable)
              return // no further tick: the reader gets a retry button
            }
          }
          // Historical decode speed for the two model lists (same source as NVIDIA).
          try {
            const ledger = unwrap(await apiOf().ledger(), 'ledger')
            if (!stopped && ledger && Array.isArray(ledger.models)) {
              const nextOg = {}
              const nextCc = {}
              const nextOd = {}
              for (const row of ledger.models) {
                if (!row || !Number.isFinite(row.tps)) continue
                if (row.provider === ROUTE_OG) nextOg[row.model] = row.tps
                else if (row.provider === CC_ROUTE) nextCc[row.model] = row.tps
                else if (row.provider === OD_ROUTE) nextOd[row.model] = row.tps
              }
              setOgSpeeds((prev) => (sameKeys(prev, nextOg) ? prev : nextOg))
              setCcSpeeds((prev) => (sameKeys(prev, nextCc) ? prev : nextCc))
              setOdSpeeds((prev) => (sameKeys(prev, nextOd) ? prev : nextOd))
            }
          } catch {
            // No measured history; speed columns stay "—".
          }
          if (!stopped) {
            const hidden = typeof document !== 'undefined' && document.hidden
            const base = runningRef.current ? 300 : (hidden ? 6000 : 3000)
            timer = window.setTimeout(tick, pollDelay(base, fails))
          }
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [pollKick])

      // Keep the numeric draft in sync while the user is not typing in it.
      useEffect(() => {
        if (!intervalEditing) setIntervalDraft(String(schedule.intervalMin))
      }, [schedule.intervalMin, intervalEditing])

      // Follow new entries only while the reader is already near the bottom;
      // scrolling back through history must not be interrupted by polling.
      useEffect(() => {
        const el = logRef.current
        if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight
      }, [logs.length])

      const api = () => apiOf()

      // Manual retry for a poll that gave up. Re-running the effect is the
      // retry: the old timer is cancelled by its cleanup, and the fresh run
      // starts with its failure count back at zero.
      const retryPoll = () => {
        setPollError('')
        setPollKick((n) => n + 1)
      }

      const doRefresh = async () => {
        if (status.running) return
        setError('')
        try {
          const started = unwrap(await api().refresh(true), 'refresh')
          if (started && started.started) {
            // Poll fast right away; otherwise the button stays enabled until
            // the next idle poll three seconds later.
            runningRef.current = true
            setStatus((prev) => ({ ...prev, running: true }))
          }
        } catch (e) {
          setError(e.message)
        }
      }

      /** The CC page's own refresh — it owns its route alone. */
      const doCcRefresh = async () => {
        setError('')
        try {
          const started = unwrap(await api().ccRun(true), 'ccRun')
          if (started && started.started) runningRef.current = true
        } catch (e) {
          setError(e.message)
        }
      }

      /** The OD page's own refresh — it owns its route alone. */
      const doOdRefresh = async () => {
        setError('')
        try {
          const started = unwrap(await api().odRun(), 'odRun')
          if (started && started.started) runningRef.current = true
        } catch (e) {
          setError(e.message)
        }
      }

      /** Write the checked ids back; unchecked usable ids leave the catalog. */
      const doApply = async (scope, rows, excluded) => {
        setError('')
        try {
          unwrap(await api().applyCatalog(scope, effectiveSelection(scope, rows, excluded)), 'applyCatalog')
          keepSelection[scope] = null
        } catch (e) {
          setError(e.message)
        }
      }

      const saveSchedule = async (next) => {
        const confirmed = schedule
        setSchedule(next) // optimistic
        localEditUntil.current = Date.now() + 2500
        setError('')
        try {
          const saved = unwrap(await api().setSchedule(next), 'setSchedule')
          if (saved) setSchedule({
            enabled: saved.enabled,
            mode: saved.mode,
            weekdays: saved.weekdays,
            time: saved.time,
            intervalMin: saved.intervalMin,
            listOnly: saved.listOnly === true,
          })
        } catch (e) {
          setError(e.message)
          // The host never accepted the change, so the optimistic value must
          // not survive it: leaving it up shows a schedule that will never
          // run, exactly the failure the sidebar switch already reverts.
          setSchedule(confirmed)
        }
      }

      const toggleDay = (v) => {
        const set = new Set(schedule.weekdays)
        if (set.has(v)) set.delete(v)
        else set.add(v)
        const days = [...set].sort((a, b) => a - b)
        void saveSchedule({ ...schedule, weekdays: days })
      }

      const commitInterval = () => {
        if (!intervalEditing) return
        setIntervalEditing(false)
        const raw = intervalDraft.trim()
        if (!raw) {
          setIntervalDraft(String(schedule.intervalMin))
          return
        }
        const n = Number(raw)
        if (!Number.isFinite(n)) {
          setIntervalDraft(String(schedule.intervalMin))
          return
        }
        const value = Math.max(5, Math.min(1440, Math.round(n)))
        setIntervalDraft(String(value))
        if (value !== schedule.intervalMin) void saveSchedule({ ...schedule, intervalMin: value })
      }

      const clear = async () => {
        setLogs([])
        try { unwrap(await api().clearLogs(), 'clearLogs') } catch (e) { setError(e.message) }
      }

      /** The CC page's own log clear — it owns its log alone. */
      const clearCc = async () => {
        setCcLogs([])
        try { unwrap(await api().ccClearLogs(), 'ccClearLogs') } catch (e) { setError(e.message) }
      }

      /** The OD page's own log clear — it owns its log alone. */
      const clearOd = async () => {
        setOdLogs([])
        try { unwrap(await api().odClearLogs(), 'odClearLogs') } catch (e) { setError(e.message) }
      }

      // CC's log box sticks to the bottom like the og one does.
      useEffect(() => {
        const el = ccLogBoxRef.current
        if (el && ccStickRef.current) el.scrollTop = el.scrollHeight
      })

      // OD's log box sticks to the bottom like the CC one does.
      useEffect(() => {
        const el = odLogBoxRef.current
        if (el && odStickRef.current) el.scrollTop = el.scrollHeight
      })

      const result = status.lastResult
      const progress = status.progress
      const hostSchedule = status.schedule
      const nextFireText = hostSchedule && hostSchedule.enabled
        ? fmtNextFire(hostSchedule.nextFire)
        : ''

      const stateTone = status.running
        ? 'working'
        : result ? (result.ok === false ? 'bad' : 'ok') : 'idle'
      const stateText = status.running
        ? T.statusWorking
        : result ? (result.ok === false ? T.statusFailed : T.statusReady) : T.statusIdle
      const session = status.session

      // CodeArts-style segmented tabs; one card, one active panel at a time. The
      // order is the order of use: what just happened, the other subscription
      // route kept by the same refresh, what is alive, how it is kept alive,
      // what it all cost. A badge carries each page's one-line answer onto the
      // tab itself, so switching is not the only way to know.
      // Each model page's usable count rides its tab: OG from this same
      // status poll, CC from the commandcode section of it, NV from the
      // page's own report (its data never crosses ogrefresh.status()).
      const ogOkBadge = status.counts ? Number(status.counts.ok) || 0 : 0
      const ccOkBadge = status.commandcode && status.commandcode.counts
        ? Number(status.commandcode.counts.ok) || 0
        : 0
      const odOkBadge = status.opendesign && status.opendesign.counts
        ? Number(status.opendesign.counts.ok) || 0
        : 0
      const freeBadge = (id) => {
        const r = freeReports[id]
        return r && Number.isFinite(r.ok) ? (Number(r.ok) || 0) || null : null
      }
      const tabItems = [
        selection.includes('oc') ? { id: 'log', label: T.tabLog, badge: ogOkBadge || null } : null,
        selection.includes('cc') ? { id: 'commandcode', label: T.tabCommandcode, badge: ccOkBadge || null } : null,
        selection.includes('od') ? { id: 'opendesign', label: T.tabOpendesign, badge: odOkBadge || null } : null,
        ...['nv', 'amd', 'sn'].filter((id) => selection.includes(id)).map((id) => ({
          id, label: id === 'nv' ? T.tabNvidia : PROVIDER_META.find((p) => p.id === id).label,
          badge: freeBadge(id),
        })),
        { id: 'refresh', label: T.tabRefresh },
        { id: 'usage', label: T.tabUsage },
      ].filter(Boolean)

      /** Provider-selection table at the very top of the Refresh page. */
      const providerTable = h('div', { className: 'ogr-providers' },
        h('div', { className: 'ogr-providerHead' },
          h('span', null, T.providerColVendor),
          h('span', null, T.providerColDetected),
          h('span', null, T.providerColKind),
          h('span', null, T.providerColPick),
        ),
        PROVIDER_META.map((p) => {
          const row = providersInfo.detected.find((d) => d.id === p.id) || p
          const picked = selection.includes(p.id)
          const kindLabel = p.kind === 'plan' ? T.providerKindPlan : T.providerKindFree
          return h('div', {
            key: p.id, className: 'ogr-providerRow', 'data-picked': picked ? '1' : '0',
          },
            h('span', { className: 'ogr-providerName', title: row.name || p.name }, p.name),
            h('span', { className: 'ogr-providerId ogr-mono', title: row.baseURL || p.base },
              row.configured ? `${p.label} · ${row.key || p.id}` : T.providerNotDetected),
            h('span', { className: 'ogr-providerKind', 'data-kind': p.kind }, kindLabel),
            h('button', {
              className: 'ogr-providerPick', 'data-on': picked ? '1' : '0',
            'aria-pressed': picked, disabled: selectionBusy,
            'aria-label': `${picked ? T.providerUnpick : T.providerPick}: ${p.name}`,
              title: picked ? T.providerUnpick : T.providerPick,
              onClick: () => toggleProvider(p.id),
            }, picked ? '✓' : ''),
          )
        }),
        selectionError
          ? h('div', { className: 'ogr-providerError' }, selectionError)
          : h('div', { className: 'ogr-providerHint' }, T.providerHint),
      )

      const refreshPage = h('div', null,
        providerTable,
        h('div', { className: 'ogr-notice', 'data-tone': error ? 'error' : undefined },
          status.running && progress
              ? (progress.phase === 'probing' ? T.probed(progress.done, progress.total) : T.writing)
              : null,

        ),
        h('div', { className: 'ogr-entry' },
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.autoRefresh),
            h(SwitchControl, {
              value: schedule.enabled,
              onChange: () => void saveSchedule({ ...schedule, enabled: !schedule.enabled }),
              label: T.autoRefresh, onText: T.autoOn, offText: T.autoOff,
            }),
          ),
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.listOnly),
            h(SwitchControl, {
              value: schedule.listOnly === true,
              onChange: () => void saveSchedule({ ...schedule, listOnly: !schedule.listOnly }),
              label: T.listOnly, onText: T.autoOn, offText: T.autoOff,
            }),
          ),
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.mode),
            h('select', {
              className: 'ogr-input', 'aria-label': T.mode, value: schedule.mode,
              onChange: (e) => void saveSchedule({ ...schedule, mode: e.target.value }),
            },
              h('option', { value: 'daily' }, T.modeDaily),
              h('option', { value: 'weekly' }, T.modeWeekly),
              h('option', { value: 'interval' }, T.modeInterval),
            ),
          ),
          schedule.mode === 'weekly'
            ? h('div', { className: 'ogr-row' },
              h('span', { className: 'ogr-label' }, T.weekdays),
              h('div', { className: 'ogr-days' },
                T.weekdaysShort.map((d) => h('button', {
                  key: d.v, className: 'ogr-day',
                  'data-on': schedule.weekdays.includes(d.v) ? '1' : '0',
                  'aria-pressed': schedule.weekdays.includes(d.v),
                  'aria-label': d.full, onClick: () => toggleDay(d.v),
                }, d.label)),
              ),
            )
            : null,
          schedule.mode !== 'interval'
            ? h('div', { className: 'ogr-row' },
              h('span', { className: 'ogr-label' }, T.refreshTime),
              h('input', {
                className: 'ogr-input', type: 'time', 'aria-label': T.refreshTime,
                value: schedule.time,
                onChange: (e) => void saveSchedule({ ...schedule, time: e.target.value }),
              }),
            )
            : null,
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.intervalMin),
            h('input', {
              className: 'ogr-input', type: 'number', 'aria-label': T.intervalMin,
              min: 5, max: 1440,
              value: intervalEditing ? intervalDraft : String(schedule.intervalMin),
              onFocus: () => {
                setIntervalEditing(true)
                setIntervalDraft(String(schedule.intervalMin))
              },
              onChange: (e) => setIntervalDraft(e.target.value),
              onBlur: commitInterval,
              onKeyDown: (e) => { if (e.key === 'Enter') e.currentTarget.blur() },
            }),
          ),
        ),
        // "When does this fire next" is the schedule's headline result, not a
        // footnote: it reads as a first-class row beside the controls, with the
        // disabled case as its own line instead of a hint bolted on the end.
        h('div', { className: 'ogr-row' },
          h('span', { className: 'ogr-label' }, T.nextFireTitle),
          h('span', { className: 'ogr-statusLine', 'data-tone': nextFireText ? 'ok' : 'idle' },
            h('span', { className: 'ogr-statusDot' }),
            nextFireText || T.scheduleHint),
        ),
        h('p', { className: 'ogr-hint', style: { marginTop: '8px' } }, T.shareRefreshHint),
      )

      const ogModels = Array.isArray(status.models) ? status.models : []
      const ogCounts = status.counts || { total: 0, ok: 0, dead: 0, slow: 0, excluded: 0, inConfig: 0 }
      const ogExcluded = Array.isArray(status.excluded) ? status.excluded : []
      const ogLastRun = status.lastRun || null
      const ogRouteError = status.routeError || null

      const logPage = h('div', null,

        ogLastRun && ogLastRun.error && !isCancelMessage(ogLastRun.error)
          ? h('div', { className: 'ogr-result-error', style: { marginTop: '8px' } }, ogLastRun.error)
          : null,

        h('div', { className: 'ogr-nvStats' },
          h('span', { className: 'ogr-nvStat', 'data-tone': 'ok' }, `${T.ogStateOk} ${ogCounts.ok}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'bad' }, `${T.ogStateDead} ${ogCounts.dead}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'warn' }, `${T.ogStateSlow} ${ogCounts.slow}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.ogStateExcluded} ${ogCounts.excluded || 0}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.ogInCatalog} ${ogCounts.inConfig}`),
          // The last-run time lives in the bottom summary; this slot is the
          // select-all toggle, which wants the top-right corner.
          keepAllButton('og', ogModels, ogExcluded, bumpKeep, status.running),
        ),

        h('div', { className: 'ogr-nvTablewrap' },
          ogModels.length === 0
            ? h('div', { className: 'ogr-nvEmpty' }, ogRouteError ? T.ogRouteUnavailable : T.ogEmpty)
            : h('table', { className: 'ogr-nvTable' },
              h('thead', null, h('tr', null,
                h('th', null, T.ogColModel),
                h('th', null, T.ogColState),
                h('th', { className: 'ogr-nvNum', title: T.ogColMs }, T.ogColMs),
                h('th', { className: 'ogr-nvNum', title: T.nvSpeedTip }, T.nvColSpeed),
                h('th', { className: 'ogr-nvKeep', title: T.keepHeader }, ''),
              )),
              h('tbody', null, ogModels.map((m) => h('tr', { key: m.id, 'data-kind': m.kind === 'carried' ? 'ok' : m.kind },
                h('td', null, h('div', { className: 'ogr-nvId', title: m.id }, shortModelName(m.id),
                  m.inConfig ? null : h('span', { className: 'ogr-nvIdTag' }, T.ogNotInCatalog))),
                h('td', null, h(OgBadge, { kind: m.kind, id: m.id })),
                h('td', { className: 'ogr-nvNum', title: m.status ? `HTTP ${m.status}` : undefined }, nvMs(m.ms)),
                h('td', { className: 'ogr-nvNum ogr-nvRate', title: Number.isFinite(ogSpeeds[m.id]) ? `${ogSpeeds[m.id]} tok/s` : undefined },
                  rateLabel(ogSpeeds[m.id])),
                keepCell('og', ogModels, ogExcluded, bumpKeep)(m),
              ))),
            ),
        ),

        result
          ? h('div', { className: 'ogr-summary', 'data-ok': result.ok !== false ? 'true' : 'false' },
            h('div', { className: 'ogr-sumtitle' }, T.lastRefresh),
            result.ok === false
              ? h('div', { className: 'ogr-result-error' }, T.failed(result.error))
              : h('div', null,
                h('div', { className: 'ogr-result-meta' },
                  T.resultMeta(fmtTime(result.at), result.count, result.elapsedMs)),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.added),
                  h('span', null, result.added && result.added.length
                    ? result.added.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'add' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.removed),
                  h('span', null, result.removed && result.removed.length
                    ? result.removed.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'rm' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
              ),
          )
          : null,

        h('details', { className: 'ogr-logDetails' },
          h('summary', { className: 'ogr-logSummary' },
            h('span', null, T.tabLogSection),
            h('span', { className: 'ogr-meta' }, T.logCount(logs.length)),
          ),
          h('div', { className: 'ogr-loghead' },
            h('span', { className: 'ogr-meta' }, T.logCount(logs.length)),
            h('button', {
              className: 'ogr-btn', disabled: logs.length === 0, onClick: clear,
            }, T.clear),
          ),
          h('div', {
            className: 'ogr-log', ref: logRef, role: 'log', 'aria-live': 'polite',
            onScroll: (e) => {
              const el = e.currentTarget
              stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
            },
          }, logs.length === 0
            ? h('div', { className: 'ogr-empty-state' }, T.logEmptyTitle)
            : logs.map((line, i) => h('div', {
              key: line.seq ?? `${line.at}-${i}`,
              className: 'ogr-line',
              style: { color: LEVEL_COLOR[line.level] || LEVEL_COLOR.info },
            },
              h('span', { className: 'ogr-ts', title: fmtTime(line.at) }, fmtAgo(line.at)),
              h('span', null, line.message),
            ))),
        ),
      )

      // ── Command Code page ────────────────────────────────────────────────
      // Deliberately the same shape as the opencode-go page and fed by the
      // same status poll: one refresh and one schedule own both subscription
      // routes, so this page has no button of its own — the shared refresh in
      // the header (and on the OpenCode Go page) is the way to update it.
      const ccSnap = status.commandcode || null
      const ccModels = ccSnap && Array.isArray(ccSnap.models) ? ccSnap.models : []
      const ccCounts = (ccSnap && ccSnap.counts)
        || { total: 0, ok: 0, dead: 0, slow: 0, excluded: 0, inConfig: 0 }
      const ccLastRun = ccSnap && ccSnap.lastRun ? ccSnap.lastRun : null
      const ccRouteError = ccSnap && ccSnap.routeError ? ccSnap.routeError : null
      const ccQuotaSnap = ccSnap && ccSnap.quota ? ccSnap.quota : null
      const ccExcluded = (ccSnap && Array.isArray(ccSnap.excluded)) ? ccSnap.excluded : []
      const ccRunning = !!(ccSnap && ccSnap.running)
      const ccPage = h('div', null,

        ccLastRun && ccLastRun.error && !isCancelMessage(ccLastRun.error)
          ? h('div', { className: 'ogr-result-error', style: { marginTop: '8px' } }, ccLastRun.error)
          : null,

        h('div', { className: 'ogr-nvStats' },
          h('span', { className: 'ogr-nvStat', 'data-tone': 'ok' }, `${T.ogStateOk} ${ccCounts.ok}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'bad' }, `${T.ogStateDead} ${ccCounts.dead}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'warn' }, `${T.ogStateSlow} ${ccCounts.slow}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.ogStateExcluded} ${ccCounts.excluded || 0}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.ccInCatalog} ${ccCounts.inConfig}`),
          keepAllButton('cc', ccModels, ccExcluded, bumpKeep, ccRunning),
        ),

        h('div', { className: 'ogr-nvTablewrap' },
          ccModels.length === 0
            ? h('div', { className: 'ogr-nvEmpty' }, ccRouteError ? T.ccRouteUnavailable : T.ccEmpty)
            : h('table', { className: 'ogr-nvTable' },
              h('thead', null, h('tr', null,
                h('th', null, T.ccColModel),
                h('th', null, T.ccColState),
                h('th', { className: 'ogr-nvNum', title: T.ccColMs }, T.ccColMs),
                h('th', { className: 'ogr-nvNum', title: T.nvSpeedTip }, T.nvColSpeed),
                h('th', { className: 'ogr-nvKeep', title: T.keepHeader }, ''),
              )),
              h('tbody', null, ccModels.map((m) => h('tr', { key: m.id, 'data-kind': m.kind === 'carried' ? 'ok' : m.kind },
                h('td', null, h('div', { className: 'ogr-nvId', title: m.id }, shortModelName(m.id),
                  m.inConfig ? null : h('span', { className: 'ogr-nvIdTag' }, T.ccNotInCatalog))),
                h('td', null, h(OgBadge, { kind: m.kind, id: m.id })),
                h('td', { className: 'ogr-nvNum', title: m.status ? `HTTP ${m.status}` : undefined }, nvMs(m.ms)),
                h('td', { className: 'ogr-nvNum ogr-nvRate', title: Number.isFinite(ccSpeeds[m.id]) ? `${ccSpeeds[m.id]} tok/s` : undefined },
                  rateLabel(ccSpeeds[m.id])),
                keepCell('cc', ccModels, ccExcluded, bumpKeep)(m),
              ))),
            ),
        ),



        ccLastRun && ccLastRun.at && !(ccLastRun.ok === false && isCancelMessage(ccLastRun.error))
          ? h('div', { className: 'ogr-summary', 'data-ok': ccLastRun.ok === false ? 'false' : 'true' },
            h('div', { className: 'ogr-sumtitle' }, T.lastRefresh),
            ccLastRun.ok === false
              ? h('div', { className: 'ogr-result-error' }, T.failed(ccLastRun.error))
              : h('div', null,
                h('div', { className: 'ogr-result-meta' },
                  T.resultMeta(fmtTime(ccLastRun.at), ccLastRun.count ?? ccLastRun.usable, ccLastRun.elapsedMs)),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.added),
                  h('span', null, ccLastRun.added && ccLastRun.added.length
                    ? ccLastRun.added.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'add' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.removed),
                  h('span', null, ccLastRun.removed && ccLastRun.removed.length
                    ? ccLastRun.removed.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'rm' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
              ),
          )
          : null,

        // CC's own refresh log, the same collapsed block the log page uses:
        // summary line, count, clear, relative timestamps.
        h('details', { className: 'ogr-logDetails' },
          h('summary', { className: 'ogr-logSummary' },
            h('span', null, T.tabLogSection),
            h('span', { className: 'ogr-meta' }, T.logCount(ccLogs.length)),
          ),
          h('div', { className: 'ogr-loghead' },
            h('span', { className: 'ogr-meta' }, T.logCount(ccLogs.length)),
            h('button', {
              className: 'ogr-btn', disabled: ccLogs.length === 0, onClick: clearCc,
            }, T.clear),
          ),
          h('div', {
            className: 'ogr-log', ref: ccLogBoxRef, role: 'log', 'aria-live': 'polite',
            onScroll: (e) => {
              const el = e.currentTarget
              ccStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
            },
          }, ccLogs.length === 0
            ? h('div', { className: 'ogr-empty-state' }, T.logEmptyTitle)
            : ccLogs.map((line, i) => h('div', {
              key: line.seq ?? `${line.at}-${i}`,
              className: 'ogr-line',
              style: { color: LEVEL_COLOR[line.level] || LEVEL_COLOR.info },
            },
              h('span', { className: 'ogr-ts', title: fmtTime(line.at) }, fmtAgo(line.at)),
              h('span', null, line.message),
            ))),
        ),

        // CC's own subscription balance — the OC windows live on the log page,
        // this page answers for the commandcode route only.
        ccQuotaSection(ccQuotaSnap, ccSnap && ccSnap.route),
      )

      // ── OpenDesign page ──────────────────────────────────────────────────
      // Same shape as the Command Code page and fed by the same status poll,
      // but with its own refresh button (odRun), because OpenDesign probes
      // are billed plan calls and must not fire on the shared auto-refresh
      // cadence by accident. There is no quota section on purpose: the
      // OpenDesign Router documents no balance endpoint, so this card shows
      // nothing it cannot know.
      const odSnap = status.opendesign || null
      const odModels = odSnap && Array.isArray(odSnap.models) ? odSnap.models : []
      const odCounts = (odSnap && odSnap.counts)
        || { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 }
      const odLastRun = odSnap && odSnap.lastRun ? odSnap.lastRun : null
      const odRouteError = odSnap && odSnap.routeError ? odSnap.routeError : null
      const odExcluded = (odSnap && Array.isArray(odSnap.excluded)) ? odSnap.excluded : []
      const odRunning = !!(odSnap && odSnap.running)
      const odPage = h('div', null,

        odLastRun && odLastRun.error && !isCancelMessage(odLastRun.error)
          ? h('div', { className: 'ogr-result-error', style: { marginTop: '8px' } }, odLastRun.error)
          : null,

        h('div', { className: 'ogr-nvStats' },
          h('span', { className: 'ogr-nvStat', 'data-tone': 'ok' }, `${T.ogStateOk} ${odCounts.ok}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'bad' }, `${T.ogStateDead} ${odCounts.dead}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'warn' }, `${T.ogStateSlow} ${odCounts.slow}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.ogStateExcluded} ${odCounts.excluded || 0}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.odInCatalog} ${odCounts.inConfig}`),
          keepAllButton('od', odModels, odExcluded, bumpKeep, odRunning),
        ),

        h('div', { className: 'ogr-nvTablewrap' },
          odModels.length === 0
            ? h('div', { className: 'ogr-nvEmpty' }, odRouteError ? T.odRouteUnavailable : T.odEmpty)
            : h('table', { className: 'ogr-nvTable' },
              h('thead', null, h('tr', null,
                h('th', null, T.ccColModel),
                h('th', null, T.ccColState),
                h('th', { className: 'ogr-nvNum', title: T.ccColMs }, T.ccColMs),
                h('th', { className: 'ogr-nvNum', title: T.nvSpeedTip }, T.nvColSpeed),
                h('th', { className: 'ogr-nvKeep', title: T.keepHeader }, ''),
              )),
              h('tbody', null, odModels.map((m) => h('tr', { key: m.id, 'data-kind': m.kind === 'carried' ? 'ok' : m.kind },
                h('td', null, h('div', { className: 'ogr-nvId', title: m.id }, shortModelName(m.id),
                  m.inConfig ? null : h('span', { className: 'ogr-nvIdTag' }, T.odNotInCatalog))),
                h('td', null, h(OgBadge, { kind: m.kind, id: m.id })),
                h('td', { className: 'ogr-nvNum', title: m.status ? `HTTP ${m.status}` : undefined }, nvMs(m.ms)),
                h('td', { className: 'ogr-nvNum ogr-nvRate', title: Number.isFinite(odSpeeds[m.id]) ? `${odSpeeds[m.id]} tok/s` : undefined },
                  rateLabel(odSpeeds[m.id])),
                keepCell('od', odModels, odExcluded, bumpKeep)(m),
              ))),
            ),
        ),

        odLastRun && odLastRun.at && !(odLastRun.ok === false && isCancelMessage(odLastRun.error))
          ? h('div', { className: 'ogr-summary', 'data-ok': odLastRun.ok === false ? 'false' : 'true' },
            h('div', { className: 'ogr-sumtitle' }, T.lastRefresh),
            odLastRun.ok === false
              ? h('div', { className: 'ogr-result-error' }, T.failed(odLastRun.error))
              : h('div', null,
                h('div', { className: 'ogr-result-meta' },
                  T.resultMeta(fmtTime(odLastRun.at), odLastRun.count ?? odLastRun.usable, odLastRun.elapsedMs)),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.added),
                  h('span', null, odLastRun.added && odLastRun.added.length
                    ? odLastRun.added.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'add' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.removed),
                  h('span', null, odLastRun.removed && odLastRun.removed.length
                    ? odLastRun.removed.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'rm' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
              ),
          )
          : null,

        // OD's own refresh log, the same collapsed block the other pages use.
        h('details', { className: 'ogr-logDetails' },
          h('summary', { className: 'ogr-logSummary' },
            h('span', null, T.tabLogSection),
            h('span', { className: 'ogr-meta' }, T.logCount(odLogs.length)),
          ),
          h('div', { className: 'ogr-loghead' },
            h('span', { className: 'ogr-meta' }, T.logCount(odLogs.length)),
            h('button', {
              className: 'ogr-btn', disabled: odLogs.length === 0, onClick: clearOd,
            }, T.clear),
          ),
          h('div', {
            className: 'ogr-log', ref: odLogBoxRef, role: 'log', 'aria-live': 'polite',
            onScroll: (e) => {
              const el = e.currentTarget
              odStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
            },
          }, odLogs.length === 0
            ? h('div', { className: 'ogr-empty-state' }, T.logEmptyTitle)
            : odLogs.map((line, i) => h('div', {
              key: line.seq ?? `${line.at}-${i}`,
              className: 'ogr-line',
              style: { color: LEVEL_COLOR[line.level] || LEVEL_COLOR.info },
            },
              h('span', { className: 'ogr-ts', title: fmtTime(line.at) }, fmtAgo(line.at)),
              h('span', null, line.message),
            ))),
        ),

        h('p', { className: 'ogr-hint', style: { marginTop: '8px' } }, T.odPlanNote),
      )

      // Compact form of the old session page: status, hits and the header on
      // the wire, three lines instead of six. It is context for the schedule
      // above it, not a page of its own.
      const sessionPage = h('div', { className: 'ogr-entry' },
        h('div', { className: 'ogr-row' },
          h('span', { className: 'ogr-label' }, T.statusLabel),
          h('span', {
            className: 'ogr-statusLine', 'data-tone': session && session.hits > 0 ? 'ok' : 'idle',
          },
            h('span', { className: 'ogr-statusDot' }),
            session && session.hits > 0 ? T.sessionRunning : T.sessionIdle,
          ),
          h('span', { className: 'ogr-meta', style: { marginLeft: 'auto' } },
            session && session.hits > 0
              ? T.sessionHits(session.hits, fmtTime(session.lastAt))
              : T.sessionEmpty),
        ),
        session && session.lastProvider
          ? h('div', { className: 'ogr-session-detail' },
            `${session.lastProvider} / ${session.lastModel}`)
          : null,
        // Show what actually goes on the wire. In uuid mode this is a random
        // value minted by the plugin; in session-id mode the host masks it.
        h('div', { className: 'ogr-session-detail ogr-mono' },
          session && session.lastHeader
            ? `${session.headerName}: ${session.lastHeader}`
            : T.headerPending),
      )

      // The header operations belong to the tab they act on. The schedule page
      // starts nothing — its rule fires on its own — so it carries no buttons;
      // the NVIDIA page starts a probe instead of a refresh; and on the usage
      // page there is nothing to start at all. Each route's button owns only
      // its route: the log page refreshes opencode-go, the CC page Command
      // Code, and the auto-refresh schedule covers both together.
      const onCommandcode = tab === 'commandcode'
      const onOpendesign = tab === 'opendesign'
      const onFree = ['nv', 'amd', 'sn'].includes(tab)
      const freeReport = onFree ? (freeReports[tab] || {}) : {}
      const freeBusy = freeReport.busy === true
      const freeProgress = freeBusy && freeReport.total > 0 ? { done: freeReport.done, total: freeReport.total } : null
      const onUsage = tab === 'usage'
      const showActions = tab === 'log' || onCommandcode || onOpendesign

      // While the status poll is blind, the header's job is the outage and
      // the way out of it — not an action that cannot reach the host and would
      // only fail a second time.
      const headActions = pollError
        ? h('div', { className: 'ogr-headActions' },
          h('span', { className: 'ogr-notice', 'data-tone': 'error' }, T.hostUnavailable),
          h('button', {
            className: 'ogr-btn', title: T.retryPoll, onClick: retryPoll,
          }, T.retryPoll))
        : onFree
          ? h('div', { className: 'ogr-headActions' },
            // One action for the page, in the slot the log page's refresh
            // button occupies — the same row, the same place on the screen.
            // While it runs the button text becomes the live count, so the
            // progress is visible from any tab without opening this one.
            h('button', {
              className: 'ogr-btn ogr-btn-primary',
              disabled: freeBusy,
              title: T.nvProbeHint,
              onClick: () => { const act = freeActs.current[tab]; if (act && !act.busy) void act.run() },
            }, h(Icon, { name: 'pulse', size: 14 }),
              freeBusy && freeProgress
                ? T.progressOf(freeProgress.done, freeProgress.total)
                : freeBusy ? T.nvProbingShort : T.nvProbeNow),
            h('button', {
              className: 'ogr-btn', title: T.saveHint,
              disabled: freeBusy || !Array.isArray(freeReport.ids) || freeReport.ids.length === 0,
              onClick: () => void doApply(tab, Array.isArray(freeReport.ids) ? freeReport.ids : [],
                Array.isArray(freeReport.excluded) ? freeReport.excluded : []),
            }, T.save))
        : showActions
            ? h('div', { className: 'ogr-headActions' },
              onOpendesign
                ? h('button', {
                  className: 'ogr-btn ogr-btn-primary', disabled: odRunning,
                  title: T.refreshHint, onClick: doOdRefresh,
                }, h(Icon, { name: 'refresh', size: 14 }), odRunning ? T.refreshing : T.refreshNow)
                : onCommandcode
                ? h('button', {
                  className: 'ogr-btn ogr-btn-primary', disabled: ccRunning,
                  title: T.refreshHint, onClick: doCcRefresh,
                }, h(Icon, { name: 'refresh', size: 14 }), ccRunning ? T.refreshing : T.refreshNow)
                : h('button', {
                  className: 'ogr-btn ogr-btn-primary', disabled: status.running,
                  title: T.refreshHint, onClick: doRefresh,
                }, h(Icon, { name: 'refresh', size: 14 }), status.running ? T.refreshing : T.refreshNow),
              // Save sits beside the refresh button: write the checked ids
              // back; unchecked usable ids leave the catalog (kept out by the
              // host's exclusion list).
              h('button', {
                className: 'ogr-btn', title: T.saveHint,
                disabled: onOpendesign ? odRunning : onCommandcode ? ccRunning : status.running,
                onClick: () => void (onOpendesign
                  ? doApply('od', odModels, odExcluded)
                  : onCommandcode
                  ? doApply('cc', ccModels, ccExcluded)
                  : doApply('og', ogModels, ogExcluded)),
              }, T.save),
            )
            : null

      // One line under the title, on every tab: live status only — progress
      // while a refresh or probe runs, nothing while idle. Page bodies do not
      // repeat that status, and the track below the line carries the numbers.
      const sharedBusy = status.running
      const liveBusy = sharedBusy || (onFree ? freeBusy : nvBusy)
      const live = sharedBusy ? progress : onFree ? freeProgress : nvBusy ? nvProgress : null
      const liveTotal = live && Number(live.total) > 0 ? Number(live.total) : 0
      const liveDone = live && Number(live.done) > 0 ? Number(live.done) : 0
      const liveKnown = liveBusy && liveTotal > 0
      const livePct = liveKnown ? Math.max(0, Math.min(100, (liveDone / liveTotal) * 100)) : 0
      // Errors outrank everything: a route that cannot be reached is the one
      // thing the reader needs on this line, whichever tab is open.
      const routeError = onCommandcode
        ? ccRouteError
        : onOpendesign
          ? odRouteError
        : onFree ? (freeReport.err || null)
        : onUsage ? null : ogRouteError
      const descText = error
        ? error
        : pollError
          ? T.hostDown
          : liveBusy
            ? (liveKnown ? T.probed(liveDone, liveTotal) : T.refreshing)
            : routeError
              ? routeError
              : ''

      return h('div', { className: 'ogr-root' },
        h('style', null, css),
        h('div', { className: 'ogr-card' },
          h('div', { className: 'ogr-head' },
            h('div', { className: 'ogr-headText' },
              h('h2', { className: 'ogr-name' }, T.title,
                status.version
                  ? h('span', { className: 'ogr-version' }, `v${status.version}`)
                  : null),
              h('p', {
                className: 'ogr-desc',
                'data-busy': liveBusy ? '1' : '0',
                'data-tone': error ? 'error' : undefined,
                title: descText,
              }, descText),
              h('div', {
                className: 'ogr-progress',
                'data-active': liveBusy ? '1' : '0',
                'data-indeterminate': liveBusy && !liveKnown ? '1' : '0',
                role: 'progressbar',
                'aria-label': T.progressLabel,
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-valuenow': liveKnown ? Math.round(livePct) : undefined,
              }, h('span', { className: 'ogr-progressFill', style: { width: `${liveKnown ? livePct.toFixed(2) : 0}%` } })),
            ),
            headActions,
          ),
          h('div', { className: 'ogr-body' },
            h('div', { className: 'ogr-tabs', role: 'tablist', 'aria-label': T.tabsLabel },
              tabItems.map((item) => h('button', {
                key: item.id, className: 'ogr-tab', role: 'tab',
                'data-active': tab === item.id ? '1' : '0',
                'aria-selected': tab === item.id,
                onClick: () => setTab(item.id),
              }, item.label,
                // The page's one-line answer, on the tab itself: each model
                // page shows how many models its last run marked usable, so
                // switching pages is not the only way to know the verdict.
                item.badge !== undefined && item.badge !== null && item.badge !== ''
                  ? h('span', { className: 'ogr-tabBadge' }, item.badge)
                  : null)),
            ),
            h('div', { className: 'ogr-tabPanel', role: 'tabpanel' },
              // The three balance windows sit under the log they explain, and
              // the sidebar switch moved to the refresh page with the rest of
              // the display controls.
              tab === 'log' ? h('div', null, logPage, h(QuotaCards)) : null,
              tab === 'commandcode' ? ccPage : null,
              tab === 'opendesign' ? odPage : null,
              // Mounted only while visible: a hidden tab must not poll, and the
              // host has no way to know which tab the user is on.
              onFree
                ? h(NvTab, {
                    key: tab, provider: tab,
                    actRef: { get current() { return freeActs.current[tab] }, set current(v) { freeActs.current[tab] = v } },
                    onBusy: (report) => onFreeReport(tab, report),
                  })
                : null,
              tab === 'refresh'
                ? h('div', null, refreshPage, sessionPage)
                : null,
              onUsage ? h(UsagePage) : null,
            ),
          ),
        ),
      )
    }

    function apply(ctx) {
      hostCtx = ctx
      // Follow the host's language preference; the browser tag was only the
      // initial fallback until this service becomes available.
      let stopLocale = null
      const localeSvc = ctx.locale
      if (localeSvc && typeof localeSvc.getLocale === 'function') {
        const sync = (snapshot) => {
          const snap = snapshot && snapshot.active !== undefined ? snapshot : localeSvc.getLocale()
          const next = String(snap?.active || '').toLowerCase().startsWith('zh') ? ZH : EN
          if (next === T) return
          T = next
          for (const fn of localeSubs) fn()
        }
        sync(localeSvc.getLocale())
        if (typeof localeSvc.subscribe === 'function') stopLocale = localeSvc.subscribe(sync)
        else if (typeof ctx.on === 'function') stopLocale = ctx.on('locale/change', sync)
      }
      ctx.effect(() => () => {
        if (typeof stopLocale === 'function') stopLocale()
        if (hostCtx === ctx) hostCtx = null
      })
      // The page is registered first and unconditionally: a page that renders
      // "宿主服务未挂载" is far better than a page that silently does not exist,
      // and a Remote mount failure must never remove the user's way in.
      const stops = []
      // Register under Settings (the gear dialog), as one section entry
      // alongside Account / General / Models / Agent presets.
      stops.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PANEL_ID,
        order: 25,
        label: () => T.title,
      }, Panel)))

      ctx.effect(() => () => { for (const stop of stops) if (typeof stop === 'function') stop() })

      // Mount both namespaces as ONE contribution (see MOUNT_CONTRIBUTION).
      // A rejection is logged, not thrown: `apply` returning a rejected promise
      // would roll the registrations above back.
      return Promise.resolve(ctx.remote.$mount(MOUNT_CONTRIBUTION))
        .then(() => {
          // Fail loudly in the console if the host and client method lists
          // drift; the alternative is a silent 404 from one of the panel calls.
          const report = (namespace, methods) => {
            try {
              const api = ctx.get(`remote.${namespace}`)
              const missing = methods.filter((m) => !api || typeof api[m] !== 'function')
              if (missing.length > 0) {
                console.warn(`[opencodego-buddy] remote ${namespace} 方法与宿主不一致：${missing.join(', ')}`)
              }
            } catch {
              // Remote not resolvable yet; the panel surfaces it as an error.
            }
          }
          report(NS, REMOTE_CONTRIBUTION.descriptors.map((d) => d.method))
          report(NV_NS, MOUNT_CONTRIBUTION.descriptors
            .filter((d) => d.namespace === NV_NS)
            .map((d) => d.method))
        })
        .catch((error) => {
          console.error('[opencodego-buddy] Remote 挂载失败，面板仍会显示但无法调用宿主：', error)
        })
    }

    return { apply, inject: ['remote', 'slots', 'locale'] }
  },
})
