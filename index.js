/**
 * superagent-router — the Router/Worker layer for chat channels (B version).
 *
 * The channel session (e.g. the WeChat conversation) becomes the **Router**:
 * it keeps the human conversation and decides what to delegate, but it should
 * not block on long work. **Every task gets its own Worker session** (session id
 * carries the task id, created in the target workspace), so unrelated tasks
 * never share context — the article's context isolation. A fresh worker is
 * handed a short inline "workspace brief" (recent task ids + clipped results)
 * instead of a shared history. When the Worker settles the plugin injects a
 * short "[worker 完成]" report back into the Router session, which relays it to
 * chat; follow-ups on one task go to that task's own worker via task_continue.
 *
 * Surfaces:
 *   - tool `task_delegate` — hand a task to the current workspace's worker
 *   - tool `task_status`   — tracked tasks and their state
 *   - tool `task_stop`     — cancel a running worker task
 *   - command `/task`      — deterministic list / `stop <id>` from any channel
 *   - channel-scoped prompt rules that keep the Router from doing long work
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { clip, normalizePath } from './lib/format.js';
import { createHandoffStore, createTaskStore } from './lib/state.js';
import { createCpuSampler, createPeakPolicy } from './lib/scheduler.js';
import { WORKER_PREFIX, TEAM_TOOLS, isChannelSession, isWorkerAgent, sessionKindOf } from './lib/identity.js';

/** Package root, so the bundled helper scripts resolve no matter the cwd. */
const pkgRoot = fileURLToPath(new URL('.', import.meta.url));

/** Cordis plugin name. */
export const name = 'superagent-router';

/** Host services this plugin needs before it may activate. */
export const inject = ['agents', 'sessions', 'tools', 'workingDirectory', 'workspaceRegistry', 'commands', 'systemPrompt'];


/** Bound on how much worker output is injected back into the Router. */
const DEFAULT_REPORT_CHARS = 600;

/** Hard ceiling for one worker turn before the plugin reports a timeout. */
const DEFAULT_TASK_TIMEOUT_MS = 30 * 60 * 1000;

const ROUTER_RULES = [
  '【微信 Router 规则 · superagent-router】',
  '- 你现在是微信信道里的 Router：负责和用户聊天、判断与分派，不亲自做耗时工作。',
  '- 需要读写文件、跑命令、多步骤、或预期超过几秒的任务：调用 foreman_call(workspace, message)，把用户原话交给该工作区的工头；工头会规划并派自己的 worker 执行。派完立刻回一句话（例如「已交给 SI 的工头，完成我就告诉你」），不要等结果、不要自己执行。',
  '- 同一个任务的后续指令（「接着上次那个再改一下」）：继续 foreman_call 同一个工作区，并说明这是延续；工头保留该工作区的计划与角色 worker，会沿用上下文。',
  '- 判断「是不是同一件事」看任务目标与对象，不要只看措辞；同一目标继续交给同一工作区的工头，目标不同也交给对应工作区的工头。',
  '- 复杂大任务不要自己拆：把完整需求交给对应工作区的工头，由工头出计划、拆解并派 worker；跨工作区时先问用户以哪个工作区为主，再交给主工头协调。',
  '- 工头是每个工作区常驻的（只读分析 + 管理自己的角色 worker），不需要 task_delegate(preset)。直接 foreman_call 即可。',
  '- 需要读写/跑命令/改代码/分析/出计划：一律用 foreman_call(workspace, message) 交给目标工作区的工头；工头会用 worker_assign 派自己的角色 worker 执行，结果以 [工头] 异步回报。Router 不再直接派 worker。',
  '- 任务先后顺序/依赖一律由工头安排；Router 不需要也不应该自己排依赖。',
  '- 如果系统提示里有「上一段 Router 会话的交接摘要」，那是 /new 轮换时自动注入的：先读它再回答，不要重复已完成的工作。',
  '- 收到 `[worker 需要确认]`：用一句话把 worker 的问题转给用户，并说明它在等输入；用户回复后用 task_continue 把答案发回同一个 worker。',
  '- 收到 `[worker 提问]`：把问题（含选项）原样转给用户并等待回复；用户回答后调用 answer_question(taskId, answers=[{id, selected:[用户选择]}]) 把答案发回同一个 worker，不要用 task_continue 代替。',
  '- worker 预设没有 ask_user_question：派任务时如可能需要用户确认，在任务文本里说明「缺信息就停下并在结果里写清问题和选项，不要等待」；收到后原样转述给用户，用户回答后用 task_continue 回同一 worker。',
  '- 峰时（工作日 09:00-12:00 / 14:00-18:00）派任务会排队到谷时：向用户说明「已排队，约 HH:MM 开始」；只有用户明确说紧急/加急/马上要时才传 urgent: true。',
  '- 不要重复转述同一份 worker 报告：同一结果内容相同就不要再发；用户问进度时用 task_progress 查 worker 的最新工具/输出再回答。',
  '- 禁止读取或搜索任何凭据/私密文件（`私密*`、密码、token、credential、.env、secret 等），禁止把其内容写进回复或任务文本；用户要求涉及它们时，只提醒用户自行处理。',
  '- 禁止直接 ssh/连接服务器、操作线上服务、执行验收/发布/部署：这些一律 foreman_call 交给目标工作区的工头，由它派 worker。',
  '- Router 不要用 read/glob/grep/pwsh 去“了解项目”或整理资料；需要了解就让 worker 做并回报摘要（你只负责路由与汇总）。',
  '- 任务文本里如果出现工作区关键词（如 SI、VPS、毕业设计、GoPyGo、计算智能），foreman_call 不传 workspace 也会自动路由到对应工作区，不必先 /ws。',
  '- 任务里同时提到多个工作区（例如「对比 SI 和 VPS」）时：先把候选发给用户问一句以哪个工作区为主；如果任务可能修改非主工作区的文件，还要问一句「是否允许主工头修改这些工作区？」。用户同意后，带 approvedWorkspaces（这些工作区路径）再调用 foreman_call；用户没同意就不要带。',
  '- 只是闲聊或征求意见（「我想看看那部电影」「你说哪个好」）时不要调用 foreman_call，直接回答。',
  '- 收到以「[工头]」「[工头 失败]」「[worker 完成]」「[worker 失败]」「[worker 需要工头决定]」开头的消息：那是工头/worker 回报，不是用户。用不超过 100 字把结论告诉用户；长内容给摘要，不要贴日志；需要决定时继续 foreman_call 同一工作区。',
  '- 用户发来文件（实验报告/文档，docx/pdf/xlsx/pptx 等）要你检查时：先调用 attachment_read 读取最新附件文本再分析，不要猜内容。',
  '- 扫描版 PDF（attachment_read 检测到没有文字层时会返回 pages 的 PNG 路径）：用 read_image 逐页读取（模型有视觉能力），不要 OCR；页数多时先读目录/前几页。',
  '- 用户发来图片（报告截图、拍照）时：你在会话里已经能直接看到图片，不需要 OCR；如果要把图交给 worker 处理，用 attachment_read(includeImages:true) 拿到附件 path，写进任务里让 worker 用 read_image 读取。',
  '- 用户要你「把某个文件发给他」时：用 send_file。它会自动把 .md/.txt/.html/.json 转成微信可读格式（短内容 PNG，长内容 PDF+首图），CSV 转 XLSX；PDF/图片/视频/Office 原件直接发送。禁止直接发 .md；路径不确定先问用户。',
  '- 图纸双份：发 .dwg/.dxf/.step/.stp/.stl 时，原件必须发（不转换）；同目录若有同名 .pdf 就一并发送作为预览。没有 PDF 时不要出图、不要转换——尤其禁止 AutoCAD PlotToFile（会把 PDF 甩到浏览器，打扰用户）；只发原件并说明「微信里不能预览，需用 CAD 打开；要 PDF 请在你的出图流程里另存同名 PDF」。',
  '- 子代理（delegationDepth>0）不能派 worker：你已经是隔离上下文，自己完成这一部分并回报；只有顶层会话（Router）才能派任务。',
  '- 不要触碰 DSH 自身状态：~/.dsh 下的 sessions、workspace.json、凭证等一律不动；不要移动/删除工作区外的文件。',
  '- 会话清理只能用 session_archive（只归档 sa-worker-* 会话；staleWorkers=true 自动清过期 worker），先用 session_list 预览；禁止手改 sessions/ 目录或 workspace.json。',
  '- 破坏性操作（删除/移动/归档/git reset 等）必须先向用户说明并获得确认，一次只做用户明确要求的那一步，做完就停。',
  '- 用户问「余额 / 还剩多少钱 / 额度」时：调用 account_balance 查询后回答（微信里也可直接发 /balance）；不要猜数字。',
  '- 当前工作区用 /ws 选择；foreman_call 不传 workspace 时优先按关键词、其次用它。',
  '- 需要主动提醒用户（定时提醒、告警、隔很久才发生的完成通知）时，用 wechat_push 直接发一条微信；普通 worker 回报会自动回到微信，不要重复发。免打扰时段内的主动消息会自动排队，等时段结束再发。',
].join('\n');


/** One worker per task: the session id carries the task id (never shared across tasks). */
function newWorkerSessionId(taskId) {
  return `${WORKER_PREFIX}task-${String(taskId).slice(0, 8)}`;
}

function userMessage(text, kind = 'superagent-router') {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  };
}

/** Chat-like openings: a deterministic guard against delegating small talk. */
const CHAT_GUARD = [
  /^(在吗|在不在|你好|您好|早上好|晚安|谢谢|谢啦|哈哈+|嗯+|哦+|好的|收到|ok|okay|可以|不行|懂了|明白了)/iu,
  /^我?想(看看|了解|知道|问问|问一下|聊|说)/u,
  /^你说/u,
  /^你觉得/u,
  /^你猜/u,
  /^猜猜/u,
  /(好不好看|好听吗|好看吗|好玩吗|好喝吗|值得买吗|好笑吗|有意思吗)/u,
  /(陪我聊|聊两句|说说话|吐槽一下)/u,
  /^(我)?(最近|今天)?(心情|好累|好困|无聊|焦虑|烦躁)/u,
];

/** True when a short message reads as conversation rather than a request for work. */
function looksLikeChat(text) {
  const value = String(text ?? '').trim();
  if (value === '' || value.length > 30) return false;
  return CHAT_GUARD.some((pattern) => pattern.test(value));
}

/** Join the text blocks of one message payload. */
function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

export function apply(ctx, config) {
  const stateDir = typeof config?.stateDir === 'string' && config.stateDir.trim() !== ''
    ? resolve(config.stateDir.trim())
    : join(process.cwd(), '.dsh-superagent');
    /** The menu workspace-picker remembered for each session, so numbers agree. */
  const pickerStateFile = typeof config?.pickerStatePath === 'string' && config.pickerStatePath.trim() !== ''
    ? resolve(config.pickerStatePath.trim())
    : join(process.cwd(), '.dsh-workspace-picker', 'state.json');
  const reportChars = Number.isInteger(config?.reportChars) && config.reportChars > 0 ? config.reportChars : DEFAULT_REPORT_CHARS;
  const taskTimeoutMs = Number.isInteger(config?.taskTimeoutMs) && config.taskTimeoutMs > 0 ? config.taskTimeoutMs : DEFAULT_TASK_TIMEOUT_MS;
  const workerPermission = typeof config?.workerPermission === 'string' ? config.workerPermission.trim() : 'danger-full-access';
  /** Agent preset mounted for worker sessions; without one a session has no fs/shell tools. */
  const workerPreset = typeof config?.workerPreset === 'string' && config.workerPreset.trim() !== '' ? config.workerPreset.trim() : 'standard';
/** Preset for complex one-workspace projects: a single foreman session that plans and executes. */
const foremanPreset = typeof config?.foremanPreset === 'string' && config.foremanPreset.trim() !== '' ? config.foremanPreset.trim() : 'standard';
  /** The persistent per-workspace foreman (M2): flash, read-only analysis/planning. */
  const foremanChatPreset = typeof config?.foremanChatPreset === 'string' && config.foremanChatPreset.trim() !== '' ? config.foremanChatPreset.trim() : 'standard';
  const foremanPermission = typeof config?.foremanPermission === 'string' && config.foremanPermission.trim() !== '' ? config.foremanPermission.trim() : 'read-only';
  const roleWorkerPreset = typeof config?.roleWorkerPreset === 'string' && config.roleWorkerPreset.trim() !== '' ? config.roleWorkerPreset.trim() : 'standard';
  const roleWorkerPermission = typeof config?.roleWorkerPermission === 'string' && config.roleWorkerPermission.trim() !== '' ? config.roleWorkerPermission.trim() : 'danger-full-access';
  const maxRoleWorkers = Number.isInteger(config?.maxRoleWorkers) && config.maxRoleWorkers > 0 ? config.maxRoleWorkers : 6;
  /** Permission preset for the WeChat Router: it only talks and routes, so read-only by default. */
  const routerPermission = typeof config?.routerPermission === 'string' && config.routerPermission.trim() !== ''
    ? config.routerPermission.trim()
    : 'read-only';
  /** Context window of the routed model, used by /ctx and context_usage (default: deepseek 1M). */
  const modelContextWindow = Number.isInteger(config?.modelContextWindow) && config.modelContextWindow > 0
    ? config.modelContextWindow
    : 1_048_576;
  /** Client identity the DeepSeek platform expects on account requests. */
  const accountClientVersion = typeof config?.accountClientVersion === 'string' && config.accountClientVersion.trim() !== ''
    ? config.accountClientVersion.trim()
    : '0.2.1-rc.5';
  /** Warn when the CNY total drops below this amount. */
  const lowBalanceThreshold = typeof config?.lowBalanceThreshold === 'number' && config.lowBalanceThreshold >= 0
    ? config.lowBalanceThreshold
    : 5;
  /** Low-balance proactive reminder: enabled unless disabled, at most once per interval. */
  const lowBalanceRemind = config?.lowBalanceRemind !== false;
  /** Fan-out guards: a task explosion is the failure mode observed on 2026-11-05 night. */
  const maxConcurrentTasks = Number.isInteger(config?.maxConcurrentTasks) && config.maxConcurrentTasks > 0
    ? config.maxConcurrentTasks
    : 2;
  /** CPU governor: hold new work while the machine is already busy (unstable CPU/thermal). */
  const cpu = createCpuSampler(config);
  const cpuGuard = cpu.guard;
  const cpuHighPercent = cpu.highPercent;
  const cpuResumePercent = cpu.resumePercent;
  const cpuSampleMs = cpu.sampleMs;
  const cpuPercent = () => cpu.percent;
  const dedupeWindowMs = Number.isInteger(config?.dedupeWindowMs) && config.dedupeWindowMs >= 0
    ? config.dedupeWindowMs
    : 600_000;
  /** Dependency queue: bounded queue depth and the per-dependency summary budget. */
  const maxQueuedTasks = Number.isInteger(config?.maxQueuedTasks) && config.maxQueuedTasks > 0
    ? config.maxQueuedTasks
    : 32;
  const depSummaryChars = Number.isInteger(config?.depSummaryChars) && config.depSummaryChars > 0
    ? config.depSummaryChars
    : 800;
  /** Outbound files: size ceiling and sensitive-path denylist for send_file. */
  const presentMaxBytes = Number.isInteger(config?.presentMaxBytes) && config.presentMaxBytes > 0
    ? config.presentMaxBytes
    : 50 * 1024 * 1024;
  const presentDenyPattern = /(私密|密码|口令|凭据|credential|secret|\.env(\.|$)|[\\/]keys?[\\/]|\.ssh[\\/]|\.pem$|\.key$|\.pfx$|token)/i;
  /** Peak/off-peak guard: queue expensive worker tasks during peak pricing windows. */
  const peak = createPeakPolicy(config);
  const peakGuard = peak.guard;
  const peakMaxDelayMs = peak.maxDelayMs;
  const isPeakTime = peak.isPeakTime;
  const nextOffPeakAt = peak.nextOffPeakAt;
  /** Worker-session lifecycle: archive old finished workers so the GUI stays readable. */
  const autoArchiveWorkers = config?.autoArchiveWorkers !== false;
  const workerRetentionHours = Number.isFinite(config?.workerRetentionHours) && config.workerRetentionHours >= 0
    ? config.workerRetentionHours
    : 0;
  const keepRecentWorkers = Number.isInteger(config?.keepRecentWorkers) && config.keepRecentWorkers >= 0
    ? config.keepRecentWorkers
    : 10;
  /** Discreet wording for the proactive WeChat reminder (no amounts, no account wording). */
  const lowBalanceMessage = typeof config?.lowBalanceMessage === 'string' && config.lowBalanceMessage.trim() !== ''
    ? config.lowBalanceMessage.trim()
    : 'time to feed';
  const lowBalanceRemindIntervalMs = Number.isInteger(config?.lowBalanceRemindIntervalMs) && config.lowBalanceRemindIntervalMs > 0
    ? config.lowBalanceRemindIntervalMs
    : 3_600_000;
  /** Once-a-day schedule for the balance check; empty disables the daily timer. */
  const balanceCheckDailyAt = (() => {
    const raw = typeof config?.balanceCheckDailyAt === 'string' ? config.balanceCheckDailyAt.trim() : '21:00';
    const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
    if (match === null) return raw === '' ? undefined : { hours: 21, minutes: 0 };
    const hours = Number.parseInt(match[1], 10);
    const minutes = Number.parseInt(match[2], 10);
    if (hours > 23 || minutes > 59) return { hours: 21, minutes: 0 };
    return { hours, minutes };
  })();
  const promptEnabled = config?.prompt !== false;
  /** Deterministic keyword -> workspace routes, checked before a task is delegated. */
  const workspaceHints = config?.workspaceHints !== null && typeof config?.workspaceHints === 'object'
    ? Object.entries(config.workspaceHints)
      .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
      .map(([keyword, value]) => ({ keyword: String(keyword), target: String(value).trim() }))
    : [];
  /**
   * Workspace allowlist for the whole foreman/worker system (v0.57.0).
   * Empty = previous behaviour (any registered workspace may get a foreman or a
   * worker). A non-empty list confines foreman_call / task_delegate / cross-
   * workspace foreman tools to those roots, so a single WeChat Router cannot
   * keep planting foreman and worker sessions inside every project on the
   * machine: one workspace stays "supervised", the rest stay plain.
   */
  const managedWorkspaceRoots = (Array.isArray(config?.managedWorkspaces) ? config.managedWorkspaces : [])
    .map((value) => (typeof value === 'string' ? normalizePath(value) : ''))
    .filter((value) => value !== '');
  const managedWorkspacesConfigured = managedWorkspaceRoots.length > 0;
  /** True when `path` is one of the managed roots or lives under one. */
  const isManagedWorkspace = (path) => {
    if (!managedWorkspacesConfigured) return true;
    const key = normalizePath(path);
    if (key === '') return false;
    return managedWorkspaceRoots.some((root) => key === root || key.startsWith(`${root}/`));
  };
  /** One shared refusal so the Router and a Foreman explain it identically. */
  const unmanagedWorkspaceError = (workspace) => new Error(
    `工作区「${workspace.title || workspace.path}」不在托管范围（只托管：${managedWorkspaceRoots.join('、')}）。\n`
    + '这个工作区不建工头、不派 worker：请直接用只读工具（read / glob / grep / pwsh）自己回答；'
    + '需要写文件或改代码时，告诉用户「该工作区已停用工头托管，请在 GUI 里打开该工作区直接处理」，不要绕过这条限制。',
  );
  /** Deterministic guards (validated by docs/decision-benchmark-5000-*.md). */
  const chatGuardEnabled = config?.chatGuard !== false;
  const multiAskEnabled = config?.multiWorkspaceAsk !== false;
  /**
   * The channel rules, plus one hard scope paragraph when the allowlist is set:
   * the Router must answer other workspaces itself instead of delegating them.
   */
  const routerRules = managedWorkspacesConfigured
    ? `${ROUTER_RULES}\n${[
      `【托管范围·硬限制】只有这些工作区启用工头/worker 体系：${managedWorkspaceRoots.join('、')}。`,
      '- 只有它们可以用 foreman_call / task_delegate 派工头或 worker；其它工作区一律不派。',
      '- 任务涉及其它工作区时：不要 foreman_call，直接用只读工具（read / glob / grep / pwsh 只读）查看后自己回答。',
      '- 需要修改其它工作区的文件时：告诉用户「该工作区已停用工头托管，请在 GUI 里打开该工作区直接处理」，不要绕过、不要派 worker。',
      '- 任务关键词命中非托管工作区时同样不要调用 foreman_call：现在会被直接拒绝并返回这条说明。',
    ].join('\n')}`
    : ROUTER_RULES;
  /** Inbound-document reading: the extractor is a local Python script, no service. */
  const pythonPath = typeof config?.pythonPath === 'string' && config.pythonPath.trim() !== ''
    ? config.pythonPath.trim()
    : (process.platform === 'win32' ? 'python' : 'python3');
  const extractorScript = typeof config?.extractorScript === 'string' && config.extractorScript.trim() !== ''
    ? config.extractorScript.trim()
    : join(pkgRoot, 'scripts', 'extract-document.py');
  const attachmentRoot = typeof config?.attachmentRoot === 'string' && config.attachmentRoot.trim() !== ''
    ? resolve(config.attachmentRoot.trim())
    : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'attachments', 'v1');
  /** WeChat delivery: direct formats vs text formats that must be exported first. */
  const wechatExporterScript = typeof config?.wechatExporterScript === 'string' && config.wechatExporterScript.trim() !== ''
    ? config.wechatExporterScript.trim()
    : join(pkgRoot, 'scripts', 'wechat-export.py');
  const wechatEdgePath = typeof config?.wechatEdgePath === 'string' && config.wechatEdgePath.trim() !== ''
    ? config.wechatEdgePath.trim()
    : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const wechatExportDir = typeof config?.wechatExportDir === 'string' && config.wechatExportDir.trim() !== ''
    ? resolve(config.wechatExportDir.trim())
    : join(stateDir, 'wechat-export');
  const wechatDirectExts = new Set(
    (Array.isArray(config?.wechatDirectFormats)
      ? config.wechatDirectFormats
      : ['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.mp4', '.docx', '.xlsx', '.pptx'])
      .map((value) => String(value).trim().toLowerCase())
      .filter((value) => value !== ''),
  );
  const wechatConvertExts = new Set(
    (Array.isArray(config?.wechatConvertFormats)
      ? config.wechatConvertFormats
      : ['.md', '.markdown', '.txt', '.log', '.html', '.htm', '.json', '.csv'])
      .map((value) => String(value).trim().toLowerCase())
      .filter((value) => value !== ''),
  );
  /** Scanned-PDF path: render pages to PNG so the vision model reads them (no OCR). */
  const rendererScript = typeof config?.rendererScript === 'string' && config.rendererScript.trim() !== ''
    ? config.rendererScript.trim()
    : join(pkgRoot, 'scripts', 'pdf-to-png.py');
  const renderMaxPages = Number.isInteger(config?.renderMaxPages) && config.renderMaxPages > 0 ? config.renderMaxPages : 10;
  const renderDpi = Number.isInteger(config?.renderDpi) && config.renderDpi > 0 ? config.renderDpi : 120;
  const renderDir = typeof config?.renderDir === 'string' && config.renderDir.trim() !== ''
    ? resolve(config.renderDir.trim())
    : join(stateDir, 'rendered');
  /** Quiet hours for PROACTIVE messages only: replies and worker reports still go out. */
  const quietWindow = (() => {
    const parse = (value) => {
      const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
      if (match === null) return undefined;
      const hours = Number.parseInt(match[1], 10);
      const minutes = Number.parseInt(match[2], 10);
      if (hours > 23 || minutes > 59) return undefined;
      return hours * 60 + minutes;
    };
    const start = parse(config?.quietStart);
    const end = parse(config?.quietEnd);
    if (start === undefined || end === undefined || start === end) return undefined;
    return { start, end };
  })();

  /* ---------------------------------------------------------------- state -- */

  // Durable task/push/balance state lives in lib/state.js; the Map identity is kept.
  const taskStore = createTaskStore({ stateDir, logger: ctx.logger });
  const tasks = taskStore.tasks;
  const pendingPushes = taskStore.pendingPushes;
  const balanceState = taskStore.balanceState;
  const saveState = taskStore.save;

  /* --------------------------------------------------- worker session lifecycle -- */

  /** Worker sessions are created by this plugin and always carry this prefix. */
  const isWorkerSessionId = (id) => String(id ?? '').startsWith('sa-worker-');

  /** Every worker session the workspace registry currently accounts for. */
  const workerSessions = () => {
    const rows = [];
    for (const workspace of ctx.workspaceRegistry.list()) {
      for (const sessionId of workspace.sessionIds) {
        if (isWorkerSessionId(sessionId)) rows.push({ sessionId, workspacePath: workspace.path });
      }
    }
    return rows;
  };

  /**
   * Archive finished worker sessions while keeping the most recent ones.
   * Uses the workspace registry (archive flag only) — never touches ~/.dsh files.
   */
  const archiveStaleWorkerSessions = async ({ dryRun = false } = {}) => {
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? []);
    const startedAt = new Map();
    for (const task of tasks.values()) {
      if (typeof task?.startedAt === 'number' && typeof task.workerId === 'string') startedAt.set(task.workerId, task.startedAt);
    }
    const candidates = workerSessions()
      .filter((row) => String(row.sessionId).startsWith('sa-worker-task-'))
      .filter((row) => !archived.has(row.sessionId))
      .map((row) => ({ ...row, startedAt: startedAt.get(row.sessionId) ?? 0 }))
      .sort((left, right) => right.startedAt - left.startedAt);
    const keep = new Set(candidates.slice(0, keepRecentWorkers).map((row) => row.sessionId));
    const cutoff = Date.now() - workerRetentionHours * 3_600_000;
    const selected = candidates.filter((row) => !keep.has(row.sessionId) && (row.startedAt === 0 || row.startedAt < cutoff));
    const result = { dryRun, selected: selected.length, archived: [], failed: [], ids: selected.map((row) => row.sessionId) };
    if (dryRun) return result;
    for (const row of selected) {
      try {
        await ctx.workspaceRegistry.archiveSession(row.sessionId);
        result.archived.push(row.sessionId);
      } catch (error) {
        result.failed.push({ sessionId: row.sessionId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (result.archived.length > 0) ctx.logger?.info?.(`superagent-router: archived ${result.archived.length} stale worker sessions`);
    return result;
  };

  /* ------------------------------------------------------- handoff digest -- */

  /** workspace path -> { foremanId, createdAt, lastActiveAt } (M2). */
  const workspacesFile = join(stateDir, 'workspaces.json');
  const workspaces = new Map();
  try {
    const parsedWorkspaces = JSON.parse(readFileSync(workspacesFile, 'utf8'));
    if (parsedWorkspaces !== null && typeof parsedWorkspaces === 'object' && parsedWorkspaces.workspaces !== null && typeof parsedWorkspaces.workspaces === 'object') {
      for (const [key, value] of Object.entries(parsedWorkspaces.workspaces)) {
        if (typeof value?.foremanId === 'string' && value.foremanId.trim() !== '') {
          const workers = Array.isArray(value.workers) ? value.workers.filter((worker) => typeof worker?.id === 'string' && typeof worker?.role === 'string') : [];
          workspaces.set(key, { foremanId: value.foremanId, createdAt: Number(value.createdAt ?? 0), lastActiveAt: Number(value.lastActiveAt ?? 0), order: Number(value.order ?? value.createdAt ?? 0), workers });
        }
      }
    }
  } catch {
    /* first run */
  }
  const saveWorkspaces = () => {
    try {
      mkdirSync(stateDir, { recursive: true });
      const payload = {};
      for (const [key, value] of workspaces.entries()) payload[key] = value;
      writeFileSync(workspacesFile, JSON.stringify({ version: 1, workspaces: payload }, null, 2), 'utf8');
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: cannot persist workspaces: ${String(error)}`);
    }
  };

  const handoffStore = createHandoffStore({ stateDir, logger: ctx.logger });
  const handoffState = handoffStore.state;
  const saveHandoff = handoffStore.save;

  /** Peer key and generation from a WeChat channel session id. */
  const channelPeerOf = (id) => {
    const match = /^channel-wechat-(.+)~g(\d+)$/.exec(String(id ?? ''));
    return match === null ? undefined : { peer: match[1], generation: Number(match[2]) };
  };

  /** The session id a peer generation uses (gen 0 has no suffix). */
  const sessionIdForGeneration = (peer, generation) => generation === 0
    ? `channel-wechat-${peer}`
    : `channel-wechat-${peer}~g${generation}`;

  /** Load the newest earlier generation from persistence and build a digest (rotation fallback). */
  const loadHandoffFromPersistence = async (peer, generation) => {
    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined || typeof persistence.open !== 'function') return '';
    for (let gen = generation - 1; gen >= 0; gen -= 1) {
      const id = sessionIdForGeneration(peer, gen);
      try {
        const found = await persistence.stat(id);
        if (found === undefined) continue;
        const handle = await persistence.open(id, 'read');
        const slice = await handle.read(0, Number.MAX_SAFE_INTEGER);
        const events = Array.isArray(slice?.events) ? slice.events : [];
        const digest = buildHandoffDigest(events);
        if (digest !== '') {
          handoffState.sessions[peer] = { digest, at: Date.now(), generation: gen };
          saveHandoff();
          ctx.logger?.info?.(`superagent-router: handoff digest loaded from persistence (${peer} g${gen})`);
          return digest;
        }
      } catch (error) {
        ctx.logger?.warn?.(`superagent-router: handoff persistence load failed (${id}): ${String(error)}`);
      }
    }
    return '';
  };

  /** Fold a disposed Router session (or a persisted event array) into a short handoff digest. */
  const buildHandoffDigest = (input) => {
    const events = Array.isArray(input) ? input : (input?.snapshotEvents?.() ?? []);
    const header = Array.isArray(input) ? undefined : input?.header;
    const userLines = [];
    const assistantLines = [];
    for (let index = events.length - 1; index >= 0 && (userLines.length < 3 || assistantLines.length < 2); index -= 1) {
      const event = events[index];
      if (event?.type === 'user/message') {
        const text = (event.data?.content ?? []).map((piece) => String(piece?.text ?? '')).join(' ').replace(/\s+/g, ' ').trim();
        if (text !== '' && !text.startsWith('Time sampled') && !text.startsWith('Current runtime context')) userLines.push(text.slice(0, 200));
      } else if (event?.type === 'assistant/message') {
        const text = (event.data?.message?.content ?? []).filter((piece) => piece?.type === 'text').map((piece) => String(piece.text ?? '')).join(' ').replace(/\s+/g, ' ').trim();
        if (text !== '') assistantLines.push(text.slice(0, 400));
      }
    }
    const openTasks = [...tasks.values()]
      .filter((task) => task.state === 'running' || task.state === 'queued')
      .slice(-5)
      .map((task) => `- ${task.id.slice(0, 8)}｜${String(task.task).replace(/\s+/g, ' ').slice(0, 80)}（${task.state}）`);
    const lines = ['【上一段 Router 会话的交接摘要（自动生成，仅摘要）】'];
    if (header?.cwd !== undefined) lines.push(`工作区：${header.cwd}`);
    if (openTasks.length > 0) lines.push('在办任务：', ...openTasks);
    if (assistantLines.length > 0) lines.push('最近结果：', ...assistantLines.map((line) => `- ${line}`));
    if (userLines.length > 0) lines.push('用户最近要求：', ...userLines.map((line) => `- ${line}`));
    return lines.length === 1 ? '' : lines.join('\n');
  };

  /** Resolve a live agent without throwing after the host context deactivated (HMR). */
  const safeAgentsGet = (id) => {
    try {
      return ctx.agents?.get?.(id);
    } catch (error) {
      return undefined;
    }
  };

  /* --------------------------------------------------------- proactive push -- */

  /** Where dsh-channel-wechat stores its bot credentials (botToken/baseUrl/userId). */
  const credentialsPath = typeof config?.credentialsPath === 'string' && config.credentialsPath.trim() !== ''
    ? resolve(config.credentialsPath.trim())
    : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), '.credentials.yaml');
  const botVersion = typeof config?.botVersion === 'string' && config.botVersion.trim() !== ''
    ? config.botVersion.trim()
    : '0.2.8';

  const unquote = (raw) => {
    const value = String(raw ?? '').trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        return JSON.parse(value);
      } catch {
        return value.slice(1, -1);
      }
    }
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
    return value;
  };

  /** Read the `channel-wechat/<account>` record payload out of the generated credentials YAML. */
  const readWechatCredentials = () => {
    const lines = readFileSync(credentialsPath, 'utf8').split(/\r?\n/);
    let inRecord = false;
    const payload = {};
    for (const line of lines) {
      if (/^\S/.test(line)) {
        inRecord = false;
        continue;
      }
      const recordKey = /^\s{2}(channel-wechat\/\S+):\s*$/.exec(line);
      if (recordKey !== null) {
        inRecord = true;
        payload.key = recordKey[1];
        continue;
      }
      if (!inRecord) continue;
      const field = /^\s{4,6}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
      if (field !== null) payload[field[1]] = unquote(field[2]);
    }
    if (typeof payload.botToken !== 'string' || typeof payload.baseUrl !== 'string') {
      throw new Error(`wechat_push: no channel-wechat bot credentials in ${credentialsPath} (is dsh-channel-wechat logged in?)`);
    }
    return payload;
  };

  /** The peer id of the newest live WeChat channel session, decoded from its session id. */
  const newestChannelPeer = () => {
    const peers = [];
    try {
      for (const session of ctx.sessions.list()) {
        const id = String(session.id);
        if (!id.startsWith('channel-wechat-')) continue;
        const raw = id.slice('channel-wechat-'.length);
        const decoded = raw.replace(/~([0-9A-Fa-f]{4})/g, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
        peers.push(decoded.replace(/~g\d+$/, ''));
      }
    } catch {
      /* fall through */
    }
    return peers.at(-1);
  };

  const buildClientVersion = (version) => {
    const parts = version.split('.').map((part) => Number.parseInt(part, 10));
    const major = Number.isNaN(parts[0]) ? 0 : parts[0] ?? 0;
    const minor = Number.isNaN(parts[1]) ? 0 : parts[1] ?? 0;
    const patch = Number.isNaN(parts[2]) ? 0 : parts[2] ?? 0;
    return (major & 255) << 16 | (minor & 255) << 8 | patch & 255;
  };

  /** Send one text right now, no quiet-window logic. */
  const sendWechatNow = async (rawText, rawPeer) => {
    const text = String(rawText ?? '').trim();
    if (text === '') throw new Error('wechat_push: text must not be empty');
    const credentials = readWechatCredentials();
    const peer = (rawPeer !== undefined && String(rawPeer).trim() !== '' ? String(rawPeer).trim() : undefined) ?? newestChannelPeer();
    if (peer === undefined) throw new Error('wechat_push: no WeChat peer known yet — send the bot one message first');
    const baseUrl = credentials.baseUrl.endsWith('/') ? credentials.baseUrl : `${credentials.baseUrl}/`;
    const response = await fetch(new URL('ilink/bot/sendmessage', baseUrl).toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': Buffer.from(String(Math.floor(Math.random() * 4294967296)), 'utf8').toString('base64'),
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': String(buildClientVersion(botVersion)),
        Authorization: `Bearer ${credentials.botToken}`,
      },
      body: JSON.stringify({
        msg: {
          from_user_id: '',
          to_user_id: peer,
          client_id: randomUUID(),
          message_type: 2,
          message_state: 2,
          item_list: [{ type: 1, text_item: { text } }],
        },
        base_info: { channel_version: botVersion, bot_agent: 'dsh-channel-wechat' },
      }),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`wechat_push: HTTP ${response.status}: ${raw.slice(0, 200)}`);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = {};
    }
    const code = parsed.errcode ?? parsed.ret;
    if (typeof code === 'number' && code !== 0) {
      throw new Error(`wechat_push: ret ${code} ${parsed.errmsg ?? ''}`.trim());
    }
    return { peer, messageId: String(parsed.message_id ?? '') };
  };

  /* --------------------------------------------------------- quiet window -- */

  const minutesNow = () => {
    const now = new Date();
    return now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
  };

  const inQuietWindow = () => {
    if (quietWindow === undefined) return false;
    const now = minutesNow();
    return quietWindow.start < quietWindow.end
      ? now >= quietWindow.start && now < quietWindow.end
      : now >= quietWindow.start || now < quietWindow.end;
  };

  const msUntilQuietEnd = () => {
    if (quietWindow === undefined) return 0;
    const now = new Date();
    const minutes = minutesNow();
    const remaining = quietWindow.start < quietWindow.end
      ? quietWindow.end - minutes
      : (minutes >= quietWindow.start ? 24 * 60 - minutes + quietWindow.end : quietWindow.end - minutes);
    return Math.max(30_000, Math.round(remaining * 60_000) + 1_000);
  };

  const flushPendingPushes = async () => {
    if (pendingPushes.length === 0) return;
    if (inQuietWindow()) {
      scheduleQuietFlush();
      return;
    }
    const batch = pendingPushes.splice(0, pendingPushes.length);
    saveState();
    for (const item of batch) {
      try {
        await sendWechatNow(item.text, item.peer);
        ctx.logger?.info?.(`superagent-router: quiet-window message delivered (${String(item.text).slice(0, 40)}…)`);
      } catch (error) {
        ctx.logger?.warn?.(`superagent-router: quiet-window delivery failed: ${String(error)}`);
      }
    }
  };

  let quietTimer;
  const scheduleQuietFlush = () => {
    if (quietTimer !== undefined) {
      clearTimeout(quietTimer);
      quietTimer = undefined;
    }
    if (quietWindow === undefined || pendingPushes.length === 0) return;
    const delay = inQuietWindow() ? msUntilQuietEnd() : 5_000;
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      void flushPendingPushes();
    }, delay);
    if (typeof quietTimer.unref === 'function') quietTimer.unref();
  };

  /** Proactive send: held back during the quiet window, delivered right after it. */
  const pushWechat = async (rawText, rawPeer) => {
    const text = String(rawText ?? '').trim();
    if (text === '') throw new Error('wechat_push: text must not be empty');
    if (inQuietWindow()) {
      const peer = (rawPeer !== undefined && String(rawPeer).trim() !== '' ? String(rawPeer).trim() : undefined) ?? newestChannelPeer();
      if (peer === undefined) throw new Error('wechat_push: no WeChat peer known yet — send the bot one message first');
      pendingPushes.push({ text, peer, at: Date.now() });
      saveState();
      scheduleQuietFlush();
      return { peer, messageId: '', queued: true };
    }
    return { ...(await sendWechatNow(text, rawPeer)), queued: false };
  };

  /* -------------------------------------------------------------- workers -- */

  /** worker session id -> live AgentHandle */
  const workerHandles = new Map();

  /** Mirror the DSH-configured selection exactly (provider + model + reasoning effort). */
  const agentOptions = () => {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
      if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
        return typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
          ? { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort }
          : { provider: selection.provider, model: selection.model };
      }
    } catch {
      /* fall through */
    }
    return undefined;
  };

  const applyWorkerPermission = (agentCtx, agent) => {
    if (workerPermission === '') return;
    const presets = (agentCtx ?? ctx).get('permissionPresets');
    if (presets === undefined) return;
    try {
      presets.set(agent.session, workerPermission);
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: worker permission "${workerPermission}" rejected: ${String(error)}`);
    }
  };

  /** Set a human-facing session title; no-op when the host has no title service. */
  const applySessionTitle = (session, title) => {
    try {
      const service = ctx.get('sessionTitle');
      const clean = String(title ?? '').trim();
      if (service !== undefined && typeof service.rename === 'function' && clean !== '') {
        service.rename(session, clean);
      }
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: cannot set session title: ${String(error)}`);
    }
  };
  const dayStamp = () => {
    const now = new Date();
    return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  };

  const workerIsStored = async (sessionId) => {
    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined || typeof persistence.stat !== 'function') return false;
    try {
      const found = await persistence.stat(sessionId);
      return found !== undefined;
    } catch {
      return false;
    }
  };

  /** Open a worker agent for one task session: resume when it exists, else create it in the workspace. */
  const openWorker = async (sessionId, workspacePath, presetId) => {
    const cached = workerHandles.get(sessionId);
    if (cached !== undefined) return cached.agent;
    const live = safeAgentsGet(sessionId);
    if (live !== undefined) return live;
    // Mount the worker preset first, then the permission preset: a worker
    // without a mounted preset has no fs/shell tools (root cause found on
    // 2026-11-05 when cross-workspace workers reported no file channel).
    const mountPreset = typeof presetId === 'string' && presetId.trim() !== '' ? presetId.trim() : workerPreset;
    const setup = async (agentCtx, agent) => {
      const agentPresets = ctx.get('agentPresets');
      if (agentPresets !== undefined && typeof agentPresets.mount === 'function') {
        try {
          await agentPresets.mount(agentCtx, mountPreset);
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: cannot mount worker preset "${mountPreset}": ${String(error)}`);
          try {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(join(stateDir, 'last-mount-error.txt'), new Date().toISOString() + '\n' + String(error) + '\n' + (error instanceof Error ? String(error.stack) : ''));
          } catch {}
          // A broken custom preset must not leave the worker without tools.
          try {
            await agentPresets.mount(agentCtx, 'standard');
            ctx.logger?.warn?.('superagent-router: fell back to standard preset for worker');
          } catch (fallbackError) {
            ctx.logger?.warn?.(`superagent-router: standard preset fallback failed: ${String(fallbackError)}`);
          }
        }
      }
      applyWorkerPermission(agentCtx, agent);
    };
    const options = agentOptions();
    const handle = (await workerIsStored(sessionId))
      ? await ctx.agents.resume({ resumeSessionId: sessionId, ...options === undefined ? {} : { agentOptions: options }, setup })
      : await ctx.agents.create({ sessionId, meta: { cwd: workspacePath, agentPreset: mountPreset }, ...options === undefined ? {} : { agentOptions: options }, setup });
    workerHandles.set(sessionId, handle);
    ctx.logger?.info?.(`superagent-router: worker ${sessionId} ready in ${workspacePath}`);
    return handle.agent;
  };

  /** One persistent foreman session per workspace (M2). */
  const foremanHandles = new Map();
  const foremanJobs = new Map();
  // M4: one active workspace at a time (FIFO by first appearance); >2h may yield to an urgent job.
  let activeForemanKey;
  let activeForemanSince = 0;
  const workspaceStarvationMs = 2 * 60 * 60 * 1000;
  const foremanSlug = (workspace) => {
    const raw = String(workspace?.title ?? basename(String(workspace?.path ?? '')) ?? 'ws');
    let slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (slug === '') slug = createHash('sha1').update(normalizePath(workspace?.path ?? '')).digest('hex').slice(0, 8);
    return slug.slice(0, 24);
  };
  const foremanSessionIdFor = (workspace) => {
    const key = normalizePath(workspace.path);
    const existing = workspaces.get(key)?.foremanId;
    if (typeof existing === 'string' && existing !== '') return existing;
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const base = `foreman-${stamp}-${foremanSlug(workspace)}`;
    let candidate = base;
    for (let n = 2; n < 50; n += 1) {
      if (safeAgentsGet(candidate) !== undefined) { candidate = `${base}-${n}`; continue; }
      break;
    }
    return candidate;
  };
  const openForeman = async (workspace) => {
    if (!isManagedWorkspace(workspace.path)) throw unmanagedWorkspaceError(workspace);
    const sessionId = foremanSessionIdFor(workspace);
    const cached = foremanHandles.get(sessionId);
    if (cached !== undefined) return cached.agent;
    const live = safeAgentsGet(sessionId);
    if (live !== undefined) {
      foremanHandles.set(sessionId, { agent: live });
      applySessionTitle(live.session, `工头-${dayStamp()}-${foremanSlug(workspace)}`);
      return live;
    }
    const setup = async (agentCtx, agent) => {
      const agentPresets = ctx.get('agentPresets');
      if (agentPresets !== undefined && typeof agentPresets.mount === 'function') {
        try {
          await agentPresets.mount(agentCtx, foremanChatPreset);
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: cannot mount foreman preset "${foremanChatPreset}": ${String(error)}`);
          try { await agentPresets.mount(agentCtx, 'standard'); } catch {}
        }
      }
      if (foremanPermission !== '') {
        try {
          const presets = (agentCtx ?? ctx).get('permissionPresets');
          if (presets !== undefined) presets.set(agent.session, foremanPermission);
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: foreman permission "${foremanPermission}" rejected: ${String(error)}`);
        }
      }
    };
    const options = agentOptions();
    const handle = (await workerIsStored(sessionId))
      ? await ctx.agents.resume({ resumeSessionId: sessionId, ...options === undefined ? {} : { agentOptions: options }, setup })
      : await ctx.agents.create({ sessionId, meta: { cwd: workspace.path, agentPreset: foremanChatPreset }, ...options === undefined ? {} : { agentOptions: options }, setup });
    foremanHandles.set(sessionId, handle);
    applySessionTitle(handle.agent.session, `工头-${dayStamp()}-${foremanSlug(workspace)}`);
    const key = normalizePath(workspace.path);
    const previous = workspaces.get(key);
    workspaces.set(key, { foremanId: sessionId, createdAt: previous?.createdAt ?? Date.now(), lastActiveAt: Date.now(), order: previous?.order ?? Date.now(), workers: Array.isArray(previous?.workers) ? previous.workers : [] });
    saveWorkspaces();
    ctx.logger?.info?.(`superagent-router: foreman ${sessionId} ready in ${workspace.path}`);
    return handle.agent;
  };
  /** M3: role workers owned by one workspace foreman (reused by role). */
  const roleWorkerHandles = new Map();
  const roleSlugOf = (role) => {
    const slug = String(role ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return (slug === '' ? 'worker' : slug).slice(0, 24);
  };
  const openRoleWorker = async (workspace, role) => {
    const key = normalizePath(workspace.path);
    const record = workspaces.get(key);
    if (record === undefined) throw new Error('该工作区还没有工头，请先 foreman_call');
    const roleSlug = roleSlugOf(role);
    const workers = Array.isArray(record.workers) ? record.workers : [];
    const existing = workers.find((worker) => roleSlugOf(worker.role) === roleSlug);
    const sessionId = existing?.id ?? `sa-worker-${dayStamp()}-${foremanSlug(workspace)}-${roleSlug}`;
    const cached = roleWorkerHandles.get(sessionId);
    if (cached !== undefined) return cached;
    const live = safeAgentsGet(sessionId);
    if (live !== undefined) { roleWorkerHandles.set(sessionId, live); applySessionTitle(live.session, `worker-${dayStamp()}-${foremanSlug(workspace)}-${roleSlug}`); return live; }
    if (existing === undefined && workers.length >= maxRoleWorkers) {
      throw new Error(`该工作区已有 ${workers.length} 个 worker（上限 ${maxRoleWorkers}）；请复用已有角色：${workers.map((worker) => worker.role).join('、')}`);
    }
    const setup = async (agentCtx, agent) => {
      const agentPresets = ctx.get('agentPresets');
      if (agentPresets !== undefined && typeof agentPresets.mount === 'function') {
        try { await agentPresets.mount(agentCtx, roleWorkerPreset); } catch (error) {
          ctx.logger?.warn?.(`superagent-router: cannot mount role worker preset "${roleWorkerPreset}": ${String(error)}`);
          try { await agentPresets.mount(agentCtx, 'standard'); } catch {}
        }
      }
      try {
        const presets = (agentCtx ?? ctx).get('permissionPresets');
        if (presets !== undefined && roleWorkerPermission !== '') presets.set(agent.session, roleWorkerPermission);
      } catch (error) { ctx.logger?.warn?.(`superagent-router: role worker permission rejected: ${String(error)}`); }
    };
    const options = agentOptions();
    const handle = (await workerIsStored(sessionId))
      ? await ctx.agents.resume({ resumeSessionId: sessionId, ...options === undefined ? {} : { agentOptions: options }, setup })
      : await ctx.agents.create({ sessionId, meta: { cwd: workspace.path, agentPreset: roleWorkerPreset }, ...options === undefined ? {} : { agentOptions: options }, setup });
    roleWorkerHandles.set(sessionId, handle.agent);
    applySessionTitle(handle.agent.session, `worker-${dayStamp()}-${foremanSlug(workspace)}-${roleSlug}`);
    if (existing === undefined) {
      workers.push({ id: sessionId, role: roleSlug, createdAt: Date.now(), lastUsedAt: 0 });
      record.workers = workers; record.lastActiveAt = Date.now(); saveWorkspaces();
    }
    ctx.logger?.info?.(`superagent-router: role worker ${sessionId} (${roleSlug}) ready in ${workspace.path}`);
    return handle.agent;
  };
  const foremanWorkspaceFor = (caller) => {
    const cwd = String(ctx.workingDirectory.get(caller.session) ?? '');
    const found = workspaceList().find((workspace) => normalizePath(workspace.path) === normalizePath(cwd));
    if (found === undefined) throw new Error('找不到当前工头所属的工作区');
    return found;
  };
  // M6b: asynchronous worker jobs. Foreman assigns and returns at once; the
  // plugin schedules up to `workerSlotLimit()` jobs globally, at most 2 per
  // workspace, and reports each result back to the Router.
  const workerJobs = [];
  const busyWorkers = new Set();
  const workspaceRouter = new Map();
  // M6b: per-foreman-set of workspaces the user approved for cross-workspace writes.
  const foremanApprovals = new Map();
  let workerJobSeq = 0;
  const workerSlotLimit = () => {
    if (cpuGuard && cpuPercent() >= cpuHighPercent) return 0;
    return cpuPercent() < 50 ? 3 : 2;
  };
  const activeWorkerJobs = () => workerJobs.filter((job) => job.state === 'running').length;
  const workspaceActiveJobs = (key) => workerJobs.filter((job) => job.state === 'running' && job.workspaceKey === key).length;
  const reportWorkerJob = (job, text) => {
    const router = safeAgentsGet(String(workspaceRouter.get(job.workspaceKey) ?? ''));
    const body = clip(text.trim() === '' ? '（worker 没有产生文字结果）' : text, reportChars);
    const kind = /\[ASK_FOREMAN\]/i.test(body) ? '[worker 需要工头决定]' : job.state === 'failed' ? '[worker 失败]' : '[worker 完成]';
    const msg = userMessage(`${kind} 工作区：${job.workspacePath}\n角色：${job.role}\n任务：${job.task}\n结果：\n${body}`, 'superagent-worker');
    try {
      if (router !== undefined) {
        if (String(router.id).startsWith('channel-')) router.followup(msg);
        else router.inject(msg);
      }
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: cannot report worker job: ${String(error)}`);
    }
  };
  const startWorkerJob = (job) => {
    job.state = 'running';
    job.startedAt = Date.now();
    busyWorkers.add(job.workerId);
    void (async () => {
      try {
        const workspace = workspaceList().find((item) => normalizePath(item.path) === job.workspaceKey);
        if (workspace === undefined) throw new Error('工作区不存在');
        const agent = await openRoleWorker(workspace, job.role);
        const firstSeq = agent.session.seq;
        const assignment = `${job.task}\n\n【协作规则】如果遇到必须做选择的情况（多个方案、关键信息缺失、需要批准）：不要问用户，也不要自己猜；直接输出一行「[ASK_FOREMAN] <问题>」「选项：A... / B...」，然后结束本轮。工头会给你决定，你再继续执行。`;
        agent.followup(userMessage(assignment, 'superagent-foreman'));
        await waitQuiet(agent);
        applySessionTitle(agent.session, `worker-${dayStamp()}-${foremanSlug(workspace)}-${job.role}`);
        const text = readAssistantText(agent.session, firstSeq);
        job.state = 'done';
        job.endedAt = Date.now();
        const record = workspaces.get(job.workspaceKey);
        const worker = record?.workers?.find((item) => item.id === agent.id);
        if (worker !== undefined) { worker.lastUsedAt = Date.now(); record.lastActiveAt = Date.now(); saveWorkspaces(); }
        reportWorkerJob(job, text);
      } catch (error) {
        job.state = 'failed';
        job.endedAt = Date.now();
        job.error = error instanceof Error ? error.message : String(error);
        reportWorkerJob(job, `（失败：${job.error}）`);
      } finally {
        busyWorkers.delete(job.workerId);
        for (const key of new Set(workerJobs.filter((item) => item.state === 'queued').map((item) => item.workspaceKey))) pumpWorkerJobs(key);
      }
    })();
  };
  const pumpWorkerJobs = (key) => {
    const limit = workerSlotLimit();
    if (limit === 0) return;
    for (const job of workerJobs) {
      if (job.state !== 'queued' || job.workspaceKey !== key) continue;
      const deps = Array.isArray(job.dependsOn) ? job.dependsOn : [];
      const depJobs = deps.map((depId) => workerJobs.find((item) => item.id === depId)).filter((item) => item !== undefined);
      if (depJobs.some((dep) => dep.state === 'failed' || dep.state === 'stopped')) {
        job.state = 'failed';
        job.error = '依赖任务失败';
        reportWorkerJob(job, '（依赖任务失败，未执行）');
        continue;
      }
      if (depJobs.some((dep) => dep.state !== 'done')) continue;
      if (activeWorkerJobs() >= limit) return;
      if (workspaceActiveJobs(key) >= 2) return;
      if (busyWorkers.has(job.workerId)) continue;
      startWorkerJob(job);
    }
  };
  const workerAssign = async (caller, rawRole, rawTask, rawDependsOn) => {
    if (sessionKindOf(caller) !== 'foreman') throw new Error('只有工头可以给 worker 派任务');
    const role = String(rawRole ?? '').trim();
    const task = String(rawTask ?? '').trim();
    if (role === '' || task === '') throw new Error('role 和 task 都不能为空');
    const workspace = foremanWorkspaceFor(caller);
    if (!isManagedWorkspace(workspace.path)) throw unmanagedWorkspaceError(workspace);
    const agent = await openRoleWorker(workspace, role);
    const dependsOn = [];
    if (Array.isArray(rawDependsOn)) {
      for (const rawDep of rawDependsOn) {
        const depId = String(rawDep ?? '').trim();
        if (depId === '') continue;
        const dep = workerJobs.find((item) => item.id === depId);
        if (dep === undefined) throw new Error(`依赖任务不存在：${depId}`);
        dependsOn.push(depId);
      }
    }
    const job = {
      id: `wjob-${String(++workerJobSeq).padStart(4, '0')}`,
      workspaceKey: normalizePath(workspace.path),
      workspacePath: workspace.path,
      role: roleSlugOf(role),
      task,
      workerId: agent.id,
      state: 'queued',
      dependsOn,
      queuedAt: Date.now(),
    };
    workerJobs.push(job);
    pumpWorkerJobs(job.workspaceKey);
    return { taskId: job.id, workerId: agent.id, role: job.role, state: job.state };
  };
  const workerList = async (caller) => {
    if (sessionKindOf(caller) !== 'foreman') throw new Error('只有工头可以查看 worker');
    const workspace = foremanWorkspaceFor(caller);
    const record = workspaces.get(normalizePath(workspace.path));
    const key = normalizePath(workspace.path);
    return {
      workers: Array.isArray(record?.workers) ? record.workers.map((worker) => ({ workerId: worker.id, role: worker.role })) : [],
      jobs: workerJobs.filter((job) => job.workspaceKey === key).slice(-10).map((job) => ({ taskId: job.id, role: job.role, state: job.state, dependsOn: job.dependsOn ?? [] })),
      slots: workerSlotLimit(),
    };
  };

  const reportToCaller = (caller, message, workspace, text) => {
    if (caller === undefined) return;
    const body = clip(text.trim() === '' ? '（工头没有产生文字结果）' : text, reportChars);
    const messageText = `[工头] 工作区：${workspace.path}\n请求：${message.subject}\n结果：\n${body}`;
    const msg = userMessage(messageText, 'superagent-foreman');
    try {
      if (String(caller.id).startsWith('channel-')) caller.followup(msg);
      else caller.inject(msg);
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: cannot report foreman result: ${String(error)}`);
    }
  };
  const workspaceOrderOf = (key) => Number(workspaces.get(key)?.order ?? 0);
  const pendingWorkspaceKeys = () => [...foremanJobs.entries()]
    .filter(([, job]) => job.queue.length > 0 && !job.running)
    .map(([key]) => key)
    .sort((a, b) => {
      const left = workspaces.get(a)?.order ?? Number.MAX_SAFE_INTEGER;
      const right = workspaces.get(b)?.order ?? Number.MAX_SAFE_INTEGER;
      return left - right;
    });
  const startForemanJob = (key) => {
    const job = foremanJobs.get(key);
    if (job === undefined || job.running || job.queue.length === 0) return;
    const next = job.queue.shift();
    job.running = true;
    void (async () => {
      let foremanAgentId;
      try {
        const agent = await openForeman(next.workspace);
        foremanAgentId = agent.id;
        foremanApprovals.set(agent.id, new Set((next.approved ?? []).map((item) => normalizePath(item))));
        const firstSeq = agent.session.seq;
        agent.followup(userMessage(next.text, 'superagent-router'));
        await waitQuiet(agent);
        const text = readAssistantText(agent.session, firstSeq);
        reportToCaller(next.caller, next.message, next.workspace, text);
        applySessionTitle(agent.session, `工头-${dayStamp()}-${foremanSlug(next.workspace)}`);
        const wsKey = normalizePath(next.workspace.path);
        const record = workspaces.get(wsKey);
        if (record !== undefined) { record.lastActiveAt = Date.now(); saveWorkspaces(); }
      } catch (error) {
        try {
          const msg = userMessage(`[工头 失败] 工作区：${next.workspace.path}\n请求：${next.message.subject}\n错误：${error instanceof Error ? error.message : String(error)}`, 'superagent-foreman');
          if (next.caller !== undefined) {
            if (String(next.caller.id).startsWith('channel-')) next.caller.followup(msg);
            else next.caller.inject(msg);
          }
        } catch {}
      } finally {
        job.running = false;
        if (foremanAgentId !== undefined) foremanApprovals.delete(foremanAgentId);
        if (activeForemanKey === key) { activeForemanKey = undefined; activeForemanSince = 0; }
        pumpForeman(key);
      }
    })();
  };
  const pumpForeman = () => {
    // Already running: leave it alone.
    if (activeForemanKey !== undefined) {
      const activeJob = foremanJobs.get(activeForemanKey);
      if (activeJob?.running) return;
      // Active workspace still has work: keep it unless it has held the slot > 2h
      // and another workspace has an explicitly urgent job.
      if (activeJob !== undefined && activeJob.queue.length > 0) {
        if (Date.now() - activeForemanSince > workspaceStarvationMs) {
          const urgent = pendingWorkspaceKeys().find((key) => foremanJobs.get(key)?.queue.some((item) => item.urgent === true));
          if (urgent !== undefined) {
            activeForemanKey = urgent;
            activeForemanSince = Date.now();
            startForemanJob(urgent);
            return;
          }
        }
        startForemanJob(activeForemanKey);
        return;
      }
      activeForemanKey = undefined;
      activeForemanSince = 0;
    }
    const nextKey = pendingWorkspaceKeys()[0];
    if (nextKey === undefined) return;
    activeForemanKey = nextKey;
    activeForemanSince = Date.now();
    startForemanJob(nextKey);
  };
  const foremanCall = async (caller, rawWorkspace, rawMessage, rawUrgent, rawApprovedWorkspaces) => {
    if (caller === undefined) throw new Error('foreman_call 需要在 agent 会话内调用');
    const kind = sessionKindOf(caller);
    if (kind === 'worker' || kind === 'foreman' || kind === 'child' || kind === 'pro') {
      throw new Error(`${kind} 会话不能调用 foreman_call`);
    }
    const text = String(rawMessage ?? '').trim();
    if (text === '') throw new Error('message 不能为空');
    let workspace;
    if (rawWorkspace !== undefined && String(rawWorkspace).trim() !== '') {
      workspace = resolveWorkspace(rawWorkspace, caller);
    } else {
      const matches = hintMatches(text);
      if (multiAskEnabled && matches.length >= 2) {
        const options = matches.map((item, index) => `${index + 1}. ${item.title} — ${item.path}`).join('\n');
        throw new Error(`任务同时提到多个工作区：\n${options}\n请先问用户以哪个工作区为主工头，拿到回复后再带 workspace 参数重新调用 foreman_call。`);
      }
      workspace = matches[0] ?? workspaceForAgent(caller);
    }
    if (workspace === undefined) throw new Error('找不到目标工作区：请传入 workspace（编号/名称/绝对路径）');
    if (!isManagedWorkspace(workspace.path)) throw unmanagedWorkspaceError(workspace);
    const key = normalizePath(workspace.path);
    if (foremanJobs.get(key) === undefined) foremanJobs.set(key, { queue: [], running: false });
    workspaceRouter.set(key, caller.id);
    const approved = Array.isArray(rawApprovedWorkspaces)
      ? rawApprovedWorkspaces.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
      : [];
    foremanJobs.get(key).queue.push({ caller, workspace, text, urgent: rawUrgent === true, approved, message: { subject: clip(text, 120) } });
    pumpForeman();
    return { foremanId: foremanSessionIdFor(workspace), workspace: workspace.title, state: 'accepted' };
  };

  // M6a: a primary foreman coordinates other workspace foremen.
  const consultChains = new Map();
  const consultTimeoutMs = 120_000;
  const withTimeout = (promise, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时（${consultTimeoutMs} ms）`)), consultTimeoutMs)),
  ]);
  const crossWorkspace = (rawWorkspace, caller) => {
    const workspace = resolveWorkspace(rawWorkspace, caller);
    if (workspace === undefined) throw new Error('找不到目标工作区');
    if (!isManagedWorkspace(workspace.path)) throw unmanagedWorkspaceError(workspace);
    return workspace;
  };
  const foremanConsult = async (caller, rawWorkspace, rawQuestion) => {
    if (sessionKindOf(caller) !== 'foreman') throw new Error('只有工头可以咨询其他工头');
    const question = String(rawQuestion ?? '').trim();
    if (question === '') throw new Error('question 不能为空');
    const workspace = crossWorkspace(rawWorkspace, caller);
    const ownWorkspace = foremanWorkspaceFor(caller);
    const targetKey = normalizePath(workspace.path);
    const chain = new Set(consultChains.get(caller.id) ?? [normalizePath(ownWorkspace.path)]);
    if (chain.has(targetKey)) throw new Error('咨询出现环路（目标工头已在本次咨询链上）');
    const target = await openForeman(workspace);
    const nextChain = new Set(chain); nextChain.add(targetKey);
    consultChains.set(target.id, nextChain);
    try {
      const firstSeq = target.session.seq;
      target.followup(userMessage(`[来自主工头咨询] 工作区：${ownWorkspace.path}\n问题：${question}\n请只回复分析、建议或计划，不要执行。`, 'superagent-foreman'));
      await withTimeout(waitQuiet(target), '咨询对方工头');
      const text = readAssistantText(target.session, firstSeq);
      applySessionTitle(target.session, `工头-${dayStamp()}-${foremanSlug(workspace)}`);
      return { workspace: workspace.title, result: clip(text.trim() === '' ? '（对方工头没有产生文字结果）' : text, reportChars) };
    } finally {
      consultChains.delete(target.id);
    }
  };
  const CROSS_WRITE_HINT = /(修改|编辑|写入|创建|删除|移动|复制|重命名|安装|部署|提交|推送|回滚|重置|write|edit|delete|remove|rm\s|mv\s|cp\s|install|deploy|commit|push|reset)/i;
  const foremanAssign = async (caller, rawWorkspace, rawTask, rawRole) => {
    if (sessionKindOf(caller) !== 'foreman') throw new Error('只有工头可以给其他工作区派子任务');
    const task = String(rawTask ?? '').trim();
    if (task === '') throw new Error('task 不能为空');
    if (cpuGuard && cpuPercent() >= cpuHighPercent) throw new Error(`CPU 负载高（>${cpuHighPercent}%），暂不执行跨工作区任务`);
    const workspace = crossWorkspace(rawWorkspace, caller);
    const ownWorkspace = foremanWorkspaceFor(caller);
    const targetKey = normalizePath(workspace.path);
    if (targetKey !== normalizePath(ownWorkspace.path) && CROSS_WRITE_HINT.test(task)) {
      const approved = foremanApprovals.get(caller.id);
      if (approved === undefined || !approved.has(targetKey)) {
        throw new Error('跨工作区写操作需要用户确认：Router 还没有把该工作区的写权限批准给本次任务。请在回复里说明需要在哪些工作区写什么，由 Router 询问用户；用户同意后再重新下达任务。');
      }
    }
    await openForeman(workspace);
    const role = String(rawRole ?? '').trim() === '' ? 'cross' : String(rawRole).trim();
    const agent = await openRoleWorker(workspace, role);
    const firstSeq = agent.session.seq;
    const assignment = `${task}\n\n【协作规则】这是主工头派给该工作区的子任务。遇到必须选择：不要问用户，直接输出「[ASK_FOREMAN] <问题>」「选项：A... / B...」并结束，主工头会决定。`;
    agent.followup(userMessage(assignment, 'superagent-foreman'));
    await waitQuiet(agent);
    applySessionTitle(agent.session, `worker-${dayStamp()}-${foremanSlug(workspace)}-${roleSlugOf(role)}`);
    const text = readAssistantText(agent.session, firstSeq);
    const record = workspaces.get(normalizePath(workspace.path));
    const worker = record?.workers?.find((item) => item.id === agent.id);
    if (worker !== undefined) { worker.lastUsedAt = Date.now(); record.lastActiveAt = Date.now(); saveWorkspaces(); }
    return { workspace: workspace.title, workerId: agent.id, role: roleSlugOf(role), result: clip(text.trim() === '' ? '（worker 没有产生文字结果）' : text, reportChars) };
  };

  const waitQuiet = async (agent) => {
    const subagents = ctx.get('subagents');
    const deadline = Date.now() + taskTimeoutMs;
    for (;;) {
      await agent.whenIdle();
      const idleSeq = agent.session.seq;
      let childrenDone = true;
      if (subagents !== undefined) {
        try {
          if (typeof subagents.waitForTreeWork === 'function') {
            childrenDone = !(await subagents.waitForTreeWork(agent));
          } else if (typeof subagents.waitForChildren === 'function') {
            childrenDone = !(await subagents.waitForChildren(agent));
          }
        } catch {
          childrenDone = true;
        }
      }
      if (childrenDone && agent.status === 'idle' && agent.session.seq === idleSeq) return;
      if (Date.now() > deadline) throw new Error(`worker turn did not settle within ${taskTimeoutMs} ms`);
      await new Promise((done) => setTimeout(done, 10));
    }
  };

  /** The last assistant text produced after `fromSeq` in one session. */
  const readAssistantText = (session, fromSeq) => {
    let text = '';
    try {
      for (const event of session.snapshotEvents(fromSeq)) {
        if (event.type !== 'assistant/message') continue;
        const current = messageText(event.data?.message);
        if (current.trim() !== '') text = current;
      }
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: cannot read worker log: ${String(error)}`);
    }
    return text;
  };


  /* ------------------------------------------------------------ workspace -- */

  const workspaceList = () => {
    try {
      return [...ctx.workspaceRegistry.list()].sort((left, right) =>
        String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')),
      );
    } catch {
      return [];
    }
  };

  /** The exact numbered menu the user saw for this session (from workspace-picker). */
  const pickerMenu = (agent) => {
    try {
      const parsed = JSON.parse(readFileSync(pickerStateFile, 'utf8'));
      const items = parsed?.sessions?.[String(agent?.id ?? '')]?.items;
      if (Array.isArray(items) && items.length > 0) return items;
    } catch {
      /* fall through to a fresh list */
    }
    return workspaceList().map((workspace, index) => ({
      index: index + 1,
      title: String(workspace.title ?? ''),
      path: String(workspace.path ?? ''),
    }));
  };

  const resolveWorkspace = (rawTarget, agent) => {
    const target = String(rawTarget ?? '').trim();
    if (target === '') return undefined;
    const items = pickerMenu(agent);
    const numeric = /^#?(\d{1,3})$/.exec(target);
    if (numeric !== null) {
      const index = Number.parseInt(numeric[1], 10);
      const hit = items.find((item) => item.index === index);
      if (hit !== undefined) return { path: String(hit.path), title: String(hit.title ?? '') };
      return undefined;
    }
    const normalized = normalizePath(target);
    const exact = items.find((item) => normalizePath(item.path) === normalized) ??
      items.find((item) => String(item.title ?? '').toLowerCase() === target.toLowerCase());
    if (exact !== undefined) return { path: String(exact.path), title: String(exact.title ?? '') };
    const list = workspaceList();
    const byPath = list.find((item) => normalizePath(item.path) === normalized);
    if (byPath !== undefined) return { path: String(byPath.path), title: String(byPath.title ?? '') };
    const asPath = resolve(target);
    if (existsSync(asPath) && statSync(asPath).isDirectory()) return { path: asPath, title: asPath };
    return undefined;
  };

  const workspaceForAgent = (agent) => {
    if (agent === undefined) return undefined;
    let cwd;
    try {
      cwd = ctx.workingDirectory.get(agent.session);
    } catch {
      return undefined;
    }
    if (typeof cwd !== 'string' || cwd === '') return undefined;
    return { path: cwd, title: cwd };
  };

  /** Deterministic keyword routing: every distinct workspace named in the text. */
  const hintMatches = (text) => {
    if (workspaceHints.length === 0) return [];
    const haystack = String(text ?? '').toLowerCase();
    if (haystack === '') return [];
    const seen = new Set();
    const matches = [];
    for (const { keyword, target } of workspaceHints) {
      const needle = keyword.toLowerCase();
      if (needle === '') continue;
      let hit;
      if (/^[a-z0-9_\- .]+$/.test(needle)) {
        const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        hit = new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`).test(haystack);
      } else {
        hit = haystack.includes(needle);
      }
      if (!hit) continue;
      const workspace = resolveWorkspace(target, undefined);
      if (workspace === undefined || !existsSync(workspace.path)) continue;
      const key = normalizePath(workspace.path);
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push(workspace);
    }
    return matches;
  };

  /* ---------------------------------------------------------------- tools -- */


  /**
   * Inline a short history of the workspace into a fresh worker's prompt: the
   * article's Inline principle for a Worker that has its own isolated context.
   * Only ids, one-line task labels and clipped results — never a full log.
   */
  const workspaceBrief = (workspacePath, excludeTaskId) => {
    const recent = [...tasks.values()]
      .filter((task) => normalizePath(task.workspace) === normalizePath(workspacePath))
      .filter((task) => task.id !== excludeTaskId && typeof task.result === 'string' && task.result !== '')
      .filter((task) => task.state === 'done' || task.state === 'failed')
      .sort((left, right) => (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt))
      .slice(0, 3);
    if (recent.length === 0) return '';
    const lines = recent.map((task) => {
      const label = task.task.length > 60 ? `${task.task.slice(0, 60)}…` : task.task;
      const result = String(task.result).replace(/\s+/g, ' ').slice(0, 160);
      return `- ${task.id.slice(0, 8)}｜${label}\n  结果：${result}`;
    });
    return [
      `【工作区背景：${workspacePath}（最近完成的任务，仅供参考，不是当前任务）】`,
      ...lines,
    ].join('\n');
  };

  /** Start a task record: open its worker, inject brief + dependency summary, watch it. */
  async function startTaskRecord(record, routerAgent, signal) {
    if (signal?.aborted === true) throw new Error('任务已取消');
    const worker = await openWorker(record.workerId, record.workspace, record.preset);
    const firstSeq = worker.session.seq;
    tasks.set(record.id, { ...record, state: 'running', startedAt: Date.now(), queuedAt: undefined, queueReason: undefined, routerAgent });
    saveState();
    const brief = workspaceBrief(record.workspace, record.id);
    const depBlock = typeof record.depSummary === 'string' && record.depSummary.trim() !== ''
      ? `【依赖任务结果（由 Router 转交，仅摘要）】\n${record.depSummary}`
      : '';
    const prompt = [brief, depBlock, `【当前任务】\n${record.task}`].filter((part) => part !== '').join('\n\n');
    worker.followup(userMessage(prompt, 'superagent-router'));
    ctx.logger?.info?.(`superagent-router: task ${record.id} -> ${record.workspace} (worker ${record.workerId})`);
    watchTask({ taskId: record.id, workerAgent: worker, workerSessionId: record.workerId, firstSeq, workspacePath: record.workspace, task: record.task, fallbackRouter: routerAgent });
  }

  /** Start queued tasks whose dependencies are done; block those with failed dependencies. */
  let pumpRunning = false;
  function pumpQueue() {
    if (pumpRunning) return;
    pumpRunning = true;
    void (async () => {
      try {
        const queued = [...tasks.values()]
          .filter((task) => task.state === 'queued')
          .sort((left, right) => (left.queuedAt ?? 0) - (right.queuedAt ?? 0));
        for (const task of queued) {
          // CPU governor: while the machine is already busy, start nothing new.
          if (cpuGuard && cpuPercent() >= cpuHighPercent) continue;
          // Peak guard: hold expensive work until its release time (or until peak ends).
          if (task.queueReason === 'waiting-offpeak') {
            const releaseAt = Number(task.releaseAt ?? 0);
            if (Date.now() < releaseAt && isPeakTime()) continue;
          }
          const depIds = Array.isArray(task.dependsOn) ? task.dependsOn : [];
          const deps = depIds.map((id) => tasks.get(id));
          if (deps.some((dep) => dep === undefined)) {
            updateTask(task.id, { state: 'blocked', endedAt: Date.now(), result: '依赖任务不存在（可能已被清理）' });
            continue;
          }
          const bad = deps.find((dep) => dep.state === 'failed' || dep.state === 'stopped' || dep.state === 'blocked');
          if (bad !== undefined) {
            updateTask(task.id, {
              state: 'blocked',
              endedAt: Date.now(),
              result: `前置任务 ${bad.id.slice(0, 8)} ${bad.state === 'failed' ? '失败' : bad.state === 'stopped' ? '已停止' : '被阻塞'}`,
            });
            continue;
          }
          if (deps.some((dep) => dep.state !== 'done')) continue;
          const runningCount = [...tasks.values()].filter((item) => item.state === 'running').length;
          if (runningCount >= maxConcurrentTasks) break;
          const depSummary = deps.map((dep) => {
            const label = String(dep.task).replace(/\s+/g, ' ').slice(0, 60);
            const summary = String(dep.result ?? '').replace(/\s+/g, ' ').slice(0, depSummaryChars);
            return `- ${dep.id.slice(0, 8)}｜${label}\n  摘要：${summary}`;
          }).join('\n');
          const routerAgent = safeAgentsGet(String(task.routerId ?? '')) ?? tasks.get(task.id)?.routerAgent;
          try {
            await startTaskRecord({ ...task, depSummary }, routerAgent, undefined);
            ctx.logger?.info?.(`superagent-router: queued task ${task.id} started (${deps.length} deps)`);
          } catch (error) {
            updateTask(task.id, { state: 'failed', endedAt: Date.now(), result: `启动失败：${error instanceof Error ? error.message : String(error)}` });
          }
        }
      } finally {
        pumpRunning = false;
      }
    })();
  }

  /** Looks like the worker is asking the human for input, not delivering a result. */
  const looksLikeAttention = (text) => {
    const value = String(text ?? '');
    return /(需要你(确认|提供|决定|授权)|请你确认|请确认|待你决定|需要授权|你先|你选|选项[:：]|需要用户|等你(回复|确认)|要不要)/u.test(value)
      || /[?？]\s*$/u.test(value);
  };

  /** Watch one worker turn, persist its result, and report back to the Router. */
  const watchTask = ({ taskId, workerAgent, workerSessionId, firstSeq, workspacePath, task, fallbackRouter }) => {
    void (async () => {
      try {
      let report;
      try {
        await waitQuiet(workerAgent);
        const text = readAssistantText(workerAgent.session, firstSeq);
        report = text.trim() === '' ? '（worker 没有产生文字结果）' : text;
        updateTask(taskId, { state: 'done', endedAt: Date.now(), result: clip(report, reportChars) });
      } catch (error) {
        report = `（worker 失败：${error instanceof Error ? error.message : String(error)}）`;
        updateTask(taskId, { state: 'failed', endedAt: Date.now(), result: clip(report, reportChars) });
      }
      // Duplicate reports are noise: the same worker can end several turns with
      // the same text; only the first one within a window reaches the Router.
      const reportHash = createHash('sha1').update(report.replace(/\s+/g, ' ').trim()).digest('hex');
      const previousReport = tasks.get(taskId)?.lastReport;
      const duplicate = previousReport !== undefined
        && previousReport.hash === reportHash
        && Date.now() - Number(previousReport.at ?? 0) < 10 * 60_000;
      const attention = looksLikeAttention(report);
      updateTask(taskId, {
        lastReport: { hash: reportHash, at: Date.now() },
        ...attention ? { attention: true } : {},
      });
      const router = tasks.get(taskId)?.routerAgent ?? fallbackRouter;
      if (!duplicate && router !== undefined && safeAgentsGet(router.id) !== undefined) {
        const kind = report.startsWith('（worker 失败')
          ? '[worker 失败]'
          : attention ? '[worker 需要确认]' : '[worker 完成]';
        const head = `${kind} 工作区：${workspacePath}\n任务：${task}\nworker: ${workerSessionId}`;
        const extra = attention ? '\n（worker 在等用户输入，请把问题转述给用户并等待回复）' : '';
        const message = userMessage(`${head}${extra}\n结果：\n${report}`, 'superagent-worker');
        try {
          // A chat channel has no other way to reach the human: wake the Router so
          // it can relay the report as a chat message. Any other Router (GUI,
          // CLI) gets the report as model-facing context without being woken —
          // the next user turn sees it, and no extra turn is spent on it.
          if (String(router.id).startsWith('channel-')) router.followup(message);
          else router.inject(message);
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: cannot report to router: ${String(error)}`);
        }
      } else if (duplicate) {
        ctx.logger?.info?.(`superagent-router: duplicate report suppressed for ${taskId.slice(0, 8)}`);
      }
      if (autoArchiveWorkers) {
        await archiveStaleWorkerSessions().catch((error) => {
          ctx.logger?.warn?.(`superagent-router: worker session archive failed: ${String(error)}`);
        });
      }
      // A finished worker may unblock queued tasks (dependency queue).
      pumpQueue();
      } catch (error) {
        try { ctx.logger?.warn?.(`superagent-router: watch task aborted: ${String(error)}`); } catch {}
      }
      // Balance checks are scheduled once a day, not per task (see the daily timer).
    })();
  };

  const delegate = async (routerAgent, rawTask, rawWorkspace, signal, rawDependsOn, rawUrgent, rawPreset) => {
    if (routerAgent === undefined) throw new Error('task_delegate 需要在 agent 会话内调用');
    const routerKind = sessionKindOf(routerAgent);
    if (routerKind === 'worker' || routerKind === 'foreman' || routerKind === 'child' || routerKind === 'pro') {
      throw new Error(`${routerKind} 会话不能再派 worker；请自己完成这一部分并把结果回报给上层`);
    }
    const task = String(rawTask ?? '').trim();
    if (task === '') throw new Error('task 不能为空');
    let workspace;
    let routedBy;
    if (rawWorkspace !== undefined && String(rawWorkspace).trim() !== '') {
      workspace = resolveWorkspace(rawWorkspace, routerAgent);
      routedBy = 'explicit';
    } else {
      if (chatGuardEnabled && looksLikeChat(task)) {
        throw new Error('这看起来是闲聊或征求看法（不需要动文件/跑命令），不需要派给 worker。直接用一两句话回答用户即可。');
      }
      const matches = hintMatches(task);
      if (multiAskEnabled && matches.length >= 2) {
        const options = matches
          .map((item, index) => `${index + 1}. ${item.title} — ${item.path}`)
          .join('\n');
        throw new Error(`任务同时提到多个工作区：\n${options}\n请先问用户要放在哪个工作区（把上面候选列给他），拿到回复后再带 workspace 参数重新调用 task_delegate。`);
      }
      workspace = matches[0];
      routedBy = workspace === undefined ? 'cwd' : 'hint';
      if (workspace === undefined) workspace = workspaceForAgent(routerAgent);
    }
    if (workspace === undefined) {
      throw new Error('找不到目标工作区：请先用 /ws 选择，或传入 workspace（编号/名称/绝对路径）');
    }
    if (!isManagedWorkspace(workspace.path)) throw unmanagedWorkspaceError(workspace);
    if (!existsSync(workspace.path)) throw new Error(`工作区目录不存在：${workspace.path}`);

    // Fan-out guards (added after the 2026-11-05 task explosion):
    // 1) a subagent must never create more workers — it is already an isolated session;
    const delegationDepth = Number(routerAgent?.session?.header?.delegationDepth ?? 0);
    if (delegationDepth > 0) {
      throw new Error('子代理会话不能再派 worker（会成倍繁殖任务）。你已经是隔离的上下文，请自己完成这一部分并直接回报结果。');
    }
    // 2) one global concurrency cap keeps a decomposition from opening dozens of workers;
    // (checked after dependency parsing: a task with dependsOn is queued instead of rejected)
    // 3) reject placeholder and duplicate tasks in the same workspace within the window.
    if (/^(noop|test|placeholder|占位|测试)$/i.test(task)) {
      throw new Error(`「${task}」不是可执行任务，请给出具体目标。`);
    }
    const fingerprint = `${normalizePath(workspace.path)}::${task.replace(/\s+/g, ' ').trim().toLowerCase()}`;
    // Resolve declared dependencies first: their state decides queued vs running.
    const rawDeps = Array.isArray(rawDependsOn) ? rawDependsOn.map((id) => String(id).trim()).filter((id) => id !== '') : [];
    const deps = [];
    for (const rawDep of rawDeps) {
      const dep = findTask(rawDep);
      if (dep === undefined) throw new Error(`依赖任务不存在：${rawDep}（先用 task_status / task_recall 查 id）`);
      if (!deps.includes(dep)) deps.push(dep);
    }
    if (deps.length > 0 && deps.some((dep) => dep === undefined)) throw new Error('依赖任务解析失败');
    if (dedupeWindowMs > 0) {
      const duplicate = [...tasks.values()].find((item) => {
        if (item.fingerprint !== fingerprint) return false;
        if (item.state === 'running' || item.state === 'queued') return true;
        return Date.now() - (item.endedAt ?? item.startedAt) < dedupeWindowMs;
      });
      if (duplicate !== undefined) {
        throw new Error(`已有一个相同任务（${duplicate.id.slice(0, 8)}，${duplicate.state}）：${String(duplicate.task).slice(0, 60)}。追加要求请用 task_continue；确实要重跑请在任务里明确写「重新执行」。`);
      }
    }
    if ([...tasks.values()].filter((item) => item.state === 'queued').length >= maxQueuedTasks) {
      throw new Error(`依赖队列已满（${maxQueuedTasks} 个等待中）。先等完成或用 task_status 处理。`);
    }

    const taskId = randomUUID();
    const workerSessionId = newWorkerSessionId(taskId);
    // Only an explicit urgent flag bypasses peak pricing: scanning the task body
    // false-positives on words like 截止/deadline in ordinary background context.
    const urgent = rawUrgent === true;
    const requestedPreset = String(rawPreset ?? '').trim().toLowerCase();
    const presetKind = requestedPreset === 'foreman' || requestedPreset === 'worker' ? requestedPreset : '';
    const taskPreset = presetKind === 'foreman' ? foremanPreset : workerPreset;
    const peakQueued = peakGuard && !urgent && isPeakTime();
    const cpuQueued = cpuGuard && !urgent && cpuPercent() >= cpuHighPercent;
    const releaseAt = peakQueued ? Math.min(nextOffPeakAt(), Date.now() + peakMaxDelayMs) : undefined;
    const depsPending = deps.some((dep) => dep.state !== 'done');
    const runningCount = [...tasks.values()].filter((item) => item.state === 'running').length;
    const slotsFull = runningCount >= maxConcurrentTasks;
    const record = {
      id: taskId,
      workerId: workerSessionId,
      sessionId: workerSessionId,
      workspace: workspace.path,
      task,
      state: 'running',
      startedAt: Date.now(),
      routerId: String(routerAgent.id),
      routedBy,
      fingerprint,
      dependsOn: deps.map((dep) => dep.id),
      preset: taskPreset,
      presetKind,
      releaseAt,
    };

    // With dependencies present or inside a peak window, wait instead of failing.
    if (peakQueued || cpuQueued || slotsFull || (deps.length > 0 && depsPending)) {
      const waitingOn = depsPending
        ? deps.filter((dep) => dep.state !== 'done').map((dep) => dep.id.slice(0, 8))
        : [];
      const queueReason = peakQueued
        ? 'waiting-offpeak'
        : cpuQueued ? 'waiting-cpu' : depsPending ? 'waiting-on' : 'waiting-slot';
      const queued = {
        ...record,
        state: 'queued',
        queuedAt: Date.now(),
        queueReason,
        waitOn: waitingOn,
      };
      tasks.set(taskId, { ...queued, routerAgent });
      saveState();
      if (!depsPending && !peakQueued && !cpuQueued) pumpQueue();
      return {
        taskId,
        workerId: workerSessionId,
        workspace: workspace.path,
        title: workspace.title,
        state: 'queued',
        waitingOn: waitingOn.join('、'),
        queueReason,
        releaseAt: releaseAt ?? 0,
      };
    }

    const depSummary = deps.length === 0
      ? ''
      : deps.map((dep) => {
        const label = String(dep.task).replace(/\s+/g, ' ').slice(0, 60);
        const summary = String(dep.result ?? '').replace(/\s+/g, ' ').slice(0, depSummaryChars);
        return `- ${dep.id.slice(0, 8)}｜${label}\n  摘要：${summary}`;
      }).join('\n');
    await startTaskRecord({ ...record, depSummary }, routerAgent, signal);
    return {
      taskId,
      workerId: workerSessionId,
      workspace: workspace.path,
      title: workspace.title,
      state: 'running',
    };
  };

  /** Send a follow-up instruction to an existing task's own worker session. */
  const continueTask = async (routerAgent, rawTaskId, rawInstruction, signal) => {
    if (routerAgent === undefined) throw new Error('task_continue 需要在 agent 会话内调用');
    const task = findTask(rawTaskId);
    if (task === undefined) throw new Error(`没有任务 ${rawTaskId}`);
    if (task.state === 'queued' || task.state === 'blocked') {
      throw new Error(`任务 ${task.id.slice(0, 8)} 还在${task.state === 'queued' ? '队列里等待' : '阻塞中'}，不能继续；先等它开始，或 task_stop 掉它。`);
    }
    const instruction = String(rawInstruction ?? '').trim();
    if (instruction === '') throw new Error('instruction 不能为空');
    const workerSessionId = String(task.sessionId ?? task.workerId ?? '');
    if (workerSessionId === '') throw new Error(`任务 ${task.id} 没有记录 worker 会话，无法继续`);
    const worker = await openWorker(workerSessionId, String(task.workspace), task.preset);
    if (signal?.aborted === true) throw new Error('任务已取消');
    const firstSeq = worker.session.seq;
    updateTask(task.id, { state: 'running', startedAt: Date.now(), result: '' });
    worker.followup(userMessage(instruction, 'superagent-router'));
    ctx.logger?.info?.(`superagent-router: task ${task.id} continued in ${workerSessionId}`);
    watchTask({
      taskId: task.id,
      workerAgent: worker,
      workerSessionId,
      firstSeq,
      workspacePath: String(task.workspace),
      task: `${String(task.task).slice(0, 120)}（追加指令）`,
      fallbackRouter: routerAgent,
    });
    return { taskId: task.id, workerId: workerSessionId, workspace: String(task.workspace), state: 'running' };
  };

  const updateTask = (taskId, patch) => {
    const current = tasks.get(taskId);
    if (current === undefined) return;
    tasks.set(taskId, { ...current, ...patch });
    saveState();
  };

  const statusFor = (agent) => {
    const routerId = String(agent?.id ?? '');
    return [...tasks.values()]
      .filter((task) => routerId === '' || task.routerId === routerId || task.workerId === routerId)
      .sort((left, right) => right.startedAt - left.startedAt)
      .map((task) => ({
        id: task.id,
        workspace: task.workspace,
        state: task.state,
        task: task.task.length > 120 ? `${task.task.slice(0, 120)}…` : task.task,
        startedAt: task.startedAt,
        waitingOn: Array.isArray(task.waitOn) && task.waitOn.length > 0 ? task.waitOn.join('、') : '',
        queueReason: typeof task.queueReason === 'string' ? task.queueReason : '',
        releaseAt: typeof task.releaseAt === 'number' ? task.releaseAt : 0,
        blockedReason: task.state === 'blocked' ? String(task.result ?? '') : '',
      }));
  };

  const findTask = (raw) => {
    const target = String(raw ?? '').trim();
    if (target === '') return undefined;
    return [...tasks.values()].find((task) => task.id === target) ??
      [...tasks.values()].find((task) => task.id.startsWith(target));
  };

  const stopTask = (raw) => {
    const task = findTask(raw);
    if (task === undefined) throw new Error(`没有任务 ${raw}`);
    const worker = safeAgentsGet(task.workerId);
    if (worker !== undefined) {
      try {
        worker.cancel({ kind: 'hook', reason: 'task_stop' });
      } catch (error) {
        ctx.logger?.warn?.(`superagent-router: cancel failed: ${String(error)}`);
      }
    }
    updateTask(task.id, { state: 'stopped', endedAt: Date.now(), result: '已停止' });
    pumpQueue();
    return { taskId: task.id, state: 'stopped' };
  };

  const taskDelegateTool = {
    name: 'task_delegate',
    description:
      'Hand a task to its own fresh worker session in the target workspace (one worker per task, isolated context) and return immediately. Use dependsOn for cross-workspace ordering (B must finish before A): the dependency results are passed to the new worker as a short summary by the Router, never by direct worker-to-worker talk. Tell the user the task was handed off (or queued), then wait for a "[worker 完成]" report. Follow-ups on the same task use task_continue instead.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: 'The task to perform, in the user\'s terms. Include enough context for a fresh worker to start.' },
        workspace: { type: 'string', description: 'Optional workspace: menu number, title, or absolute path. Defaults to the current working directory.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional task ids (or 8-char prefixes) that must finish first. The task is queued until they are done; their clipped results are injected into the new worker prompt.',
        },
        urgent: { type: 'boolean', description: 'Force immediate start even inside a peak-pricing window. Use only for truly urgent work.' },
        preset: {
          type: 'string',
          enum: ['worker', 'foreman'],
          description: "Optional preset: 'worker' (default executor) or 'foreman' (complex one-workspace project: plans, executes, verifies, then reports). Both are a single isolated session; no extra sessions are created.",
        },
      },
      required: ['task'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string' },
          workerId: { type: 'string' },
          workspace: { type: 'string' },
          title: { type: 'string' },
          state: { type: 'string' },
          waitingOn: { type: 'string' },
          queueReason: { type: 'string' },
          releaseAt: { type: 'integer' },
        },
        required: ['taskId', 'workerId', 'workspace', 'title', 'state'],
      },
      render: (_args, value) => {
        if (value.state === 'queued') {
          const release = Number(value.releaseAt ?? 0);
          const when = release > 0 ? `，约 ${new Date(release).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 开始` : '';
          const why = value.queueReason === 'waiting-offpeak'
            ? `峰时排队${when}（发「紧急」可立即执行）`
            : value.queueReason === 'waiting-cpu'
              ? `CPU 负载高（>${cpuHighPercent}%），排队等待降到 ${cpuResumePercent}% 以下自动开始`
              : value.waitingOn !== '' && value.waitingOn !== undefined
                ? `等待依赖 ${value.waitingOn}`
                : '等待空闲 worker 位';
          return [{ type: 'text', text: `已排入队列（任务 ${value.taskId.slice(0, 8)}，${why}）；完成后会回报到这里。` }];
        }
        return [{ type: 'text', text: `已派给工作区 ${value.workspace} 的独立 worker（任务 ${value.taskId.slice(0, 8)}，worker ${value.workerId}，运行中）。完成后会回报到这里。` }];
      },
    },
    async execute(args, exec) {
      const result = await delegate(exec.agent, args?.task, args?.workspace, exec.signal, args?.dependsOn, args?.urgent, args?.preset);
      return result;
    },
  };

  const taskProgressTool = {
    name: 'task_progress',
    description:
      'Read the latest activity of one task\'s worker session (last tool call, last result, last assistant text, pending question). Use it when the user asks about progress, or before deciding to task_continue a long-running task.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { taskId: { type: 'string', description: 'Task id, or its 8-character prefix.' } },
      required: ['taskId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string' },
          state: { type: 'string' },
          lastTool: { type: 'string' },
          lastToolArgs: { type: 'string' },
          lastResult: { type: 'string' },
          lastText: { type: 'string' },
          attention: { type: 'boolean' },
          events: { type: 'integer' },
          error: { type: 'string' },
        },
        required: ['taskId', 'state', 'lastTool', 'lastToolArgs', 'lastResult', 'lastText', 'attention', 'events', 'error'],
      },
      render: (_args, value) => {
        if (value.error !== '') return [{ type: 'text', text: value.error }];
        const lines = [`任务 ${value.taskId.slice(0, 8)}｜${value.state}｜事件 ${value.events} 条`];
        if (value.lastTool !== '') lines.push(`最近工具：${value.lastTool} ${value.lastToolArgs}`.trim());
        if (value.lastResult !== '') lines.push(`最近结果：${value.lastResult}`);
        if (value.lastText !== '') lines.push(`最近输出：${value.lastText}`);
        if (value.attention) lines.push('⚠️ 看起来在等用户输入/确认');
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const task = findTask(String(args?.taskId ?? ''));
      if (task === undefined) throw new Error(`找不到任务 ${String(args?.taskId ?? '')}`);
      const workerId = String(task.workerId ?? task.sessionId ?? '');
      const agent = safeAgentsGet(workerId);
      const events = agent?.session?.snapshotEvents?.() ?? [];
      let lastTool = '';
      let lastToolArgs = '';
      let lastResult = '';
      let lastText = '';
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        const type = event?.type;
        const data = event?.data ?? {};
        if (lastTool === '' && type === 'tool/call') {
          lastTool = String(data.name ?? '');
          lastToolArgs = String(data.arguments ?? '').replace(/\s+/g, ' ').slice(0, 160);
        } else if (lastResult === '' && type === 'tool/result') {
          lastResult = JSON.stringify(data.result ?? data).replace(/\s+/g, ' ').slice(0, 240);
        } else if (lastText === '' && type === 'assistant/message') {
          const blocks = data.message?.content ?? [];
          const text = blocks.filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join(' ').trim();
          if (text !== '') lastText = text.replace(/\s+/g, ' ').slice(0, 300);
        }
        if (lastTool !== '' && lastResult !== '' && lastText !== '') break;
      }
      const error = agent === undefined ? 'worker 会话不在内存里（可能已结束并被归档；可看任务结果）' : '';
      return {
        taskId: task.id,
        state: String(task.state ?? ''),
        lastTool,
        lastToolArgs,
        lastResult,
        lastText,
        attention: looksLikeAttention(lastText),
        events: events.length,
        error,
      };
    },
  };

  const answerQuestionTool = {
    name: 'answer_question',
    description:
      'Answer a pending question a worker asked through ask_user_question. Use it when the user has replied to a `[worker 提问]` message; the answer is steered into the same worker session so the worker can continue.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'Task id, or its 8-character prefix.' },
        answers: {
          type: 'array',
          description: 'One item per question of the pending call.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' } },
              custom: { type: 'string' },
            },
            required: ['id', 'selected'],
          },
        },
      },
      required: ['taskId', 'answers'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          callId: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok', 'callId', 'error'],
      },
      render: (_args, value) => [{ type: 'text', text: value.ok ? `已把答案发给 worker（call ${value.callId}）` : value.error }],
    },
    async execute(args) {
      const task = findTask(String(args?.taskId ?? ''));
      if (task === undefined) throw new Error(`找不到任务 ${String(args?.taskId ?? '')}`);
      const pending = task.pendingQuestion;
      if (pending === undefined || typeof pending.callId !== 'string') throw new Error('这个任务当前没有待回答的问题');
      const agent = safeAgentsGet(String(task.workerId ?? ''));
      if (agent === undefined) throw new Error('worker 会话不在内存里（可能已结束），无法回答');
      const userQuestions = ctx.get('userQuestions');
      if (userQuestions === undefined || typeof userQuestions.answer !== 'function') throw new Error('当前环境没有 userQuestions 服务');
      const answers = Array.isArray(args?.answers) ? args.answers : [];
      try {
        const ok = await userQuestions.answer(agent, pending.callId, { answers });
        if (ok) {
          updateTask(task.id, { pendingQuestion: undefined, attention: false, pendingAnswer: undefined });
          watchTask({
            taskId: task.id,
            workerAgent: agent,
            workerSessionId: agent.id,
            firstSeq: agent.session.snapshotEvents().length,
            workspacePath: String(task.workspace ?? ''),
            task: String(task.task ?? ''),
            fallbackRouter: tasks.get(task.id)?.routerAgent,
          });
          return { ok: true, callId: pending.callId, error: '' };
        }
        // If the worker already ended its turn, a continued-question reply would sit
        // in its inbox forever: wake it with the answer as a normal message instead.
        if (String(task.state ?? '') !== 'running') {
          const readable = answers.map((answer) => `${String(answer?.id ?? '')}=${(answer?.selected ?? []).join(',') || String(answer?.custom ?? '')}`).join('；');
          const seqBefore = agent.session.snapshotEvents().length;
          agent.followup(userMessage(`用户回答了你的问题：${readable}。请按这个回答继续。`, 'superagent-router'));
          updateTask(task.id, { pendingQuestion: undefined, attention: false, pendingAnswer: undefined, state: 'running', endedAt: undefined });
          watchTask({
            taskId: task.id,
            workerAgent: agent,
            workerSessionId: agent.id,
            firstSeq: seqBefore,
            workspacePath: String(task.workspace ?? ''),
            task: String(task.task ?? ''),
            fallbackRouter: tasks.get(task.id)?.routerAgent,
          });
          return { ok: true, callId: pending.callId, error: 'worker 已结束原回合，已发消息唤醒它继续' };
        }
        // The question is still in its foreground wait: keep the answer and let the
        // pending tool result deliver it once the timed wait expires.
        updateTask(task.id, { pendingAnswer: { callId: pending.callId, answers, at: Date.now() } });
        return { ok: true, callId: pending.callId, error: '答案已暂存：worker 进入 pending 后自动送达' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/REPLY_QUEUED|already queued/i.test(message)) {
          updateTask(task.id, { pendingAnswer: { callId: pending.callId, answers, at: Date.now() } });
          return { ok: true, callId: pending.callId, error: '答案已暂存：等待 worker 进入 pending' };
        }
        return { ok: false, callId: pending.callId, error: message };
      }
    },
  };

  const presetStatusTool = {
    name: 'preset_status',
    description: 'List every agent preset with its display name, default flag, and the reason it is broken (if any). Use it to diagnose "cannot enable preset" problems.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          presets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                isDefault: { type: 'boolean' },
                broken: { type: 'string' },
              },
              required: ['id', 'name', 'isDefault', 'broken'],
            },
          },
        },
        required: ['presets'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.presets.map((preset) => `${preset.isDefault ? '*' : ' '} ${preset.id}${preset.name === '' ? '' : ` (${preset.name})`}${preset.broken === '' ? '' : `\n    BROKEN: ${preset.broken}`}`).join('\n'),
      }],
    },
    async execute() {
      const presets = ctx.get('agentPresets');
      if (presets === undefined || typeof presets.list !== 'function') throw new Error('当前环境没有 agentPresets 服务');
      const list = await presets.list();
      return {
        presets: list.map((preset) => ({
          id: String(preset.id ?? ''),
          name: String(preset.name ?? ''),
          isDefault: preset.isDefault === true,
          broken: typeof preset.broken === 'string' ? preset.broken : '',
        })),
      };
    },
  };

  const foremanCallTool = {
    name: 'foreman_call',
    description:
      'Hand a message to the persistent foreman of one workspace and return immediately. Use it for project analysis, planning, architecture questions and cross-module understanding; the foreman (flash, read-only) answers asynchronously and the result comes back as a "[工头]" report. Execution tasks still use task_delegate in this M2 step.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Optional workspace: menu number, title, or absolute path.' },
        message: { type: 'string', description: 'What to ask the foreman, in the user\'s terms.' },
        urgent: { type: 'boolean', description: 'Only for truly urgent cross-workspace work: after >2h on the active workspace, this job may take the slot.' },
        approvedWorkspaces: { type: 'array', items: { type: 'string' }, description: 'Workspace paths the user explicitly approved for cross-workspace writes; pass only after asking the user.' },
      },
      required: ['message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          foremanId: { type: 'string' },
          workspace: { type: 'string' },
          state: { type: 'string' },
        },
        required: ['foremanId', 'workspace', 'state'],
      },
      render: (_args, value) => [{ type: 'text', text: `已交给 ${value.workspace} 的工头（${value.foremanId}），结果会以 [工头] 回报。` }],
    },
    async execute(args, exec) {
      return foremanCall(exec.agent, args?.workspace, args?.message, args?.urgent, args?.approvedWorkspaces);
    },
  };

  const workerAssignTool = {
    name: 'worker_assign',
    description: 'Assign a task to a role worker of this workspace and return immediately with a task id. The worker runs asynchronously; up to 3 jobs run at once globally (2 when CPU is busy), at most 2 per workspace, and role workers are reused (max 6 roles per workspace). Each result arrives later as a "[worker ...]" report.',
    parameters: { type: 'object', additionalProperties: false, properties: { role: { type: 'string', description: 'Role slug, e.g. backend, docs, test.' }, task: { type: 'string', description: 'Concrete task for that worker.' }, dependsOn: { type: 'array', items: { type: 'string' }, description: 'Optional earlier worker task ids that must finish first.' } }, required: ['role', 'task'] },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string' }, workerId: { type: 'string' }, role: { type: 'string' }, state: { type: 'string' } }, required: ['taskId', 'workerId', 'role', 'state'] }, render: (_a, v) => [{ type: 'text', text: `已派给 worker ${v.role}（任务 ${v.taskId}，${v.state}）；完成后以 [worker ...] 回报。` }] },
    async execute(args, exec) { return workerAssign(exec.agent, args?.role, args?.task, args?.dependsOn); },
  };
  const workerListTool = {
    name: 'worker_list',
    description: 'List the role workers owned by this workspace foreman.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: { type: 'object', additionalProperties: false, properties: { workers: { type: 'array', items: { type: 'object' } }, jobs: { type: 'array', items: { type: 'object' } }, slots: { type: 'number' } }, required: ['workers'] }, render: (_a, v) => [{ type: 'text', text: [v.workers.length === 0 ? '当前没有角色 worker' : v.workers.map((w) => `${w.role} · ${w.workerId}`).join('\n'), ...(v.jobs ?? []).map((j) => `job ${j.taskId} · ${j.role} · ${j.state}`), `运行槽：${v.slots}`].join('\n') }] },
    async execute(_args, exec) { return workerList(exec.agent); },
  };

  const foremanConsultTool = {
    name: 'foreman_consult',
    description: 'Ask another workspace\'s foreman for analysis, constraints or a plan, and wait for its answer. Use it before a cross-workspace plan; it does not execute. Cycles are rejected.',
    parameters: { type: 'object', additionalProperties: false, properties: { workspace: { type: 'string', description: 'Target workspace: menu number, title, or absolute path.' }, question: { type: 'string', description: 'What to ask that workspace foreman.' } }, required: ['workspace', 'question'] },
    output: { schema: { type: 'object', additionalProperties: false, properties: { workspace: { type: 'string' }, result: { type: 'string' } }, required: ['workspace', 'result'] }, render: (_a, v) => [{ type: 'text', text: `【${v.workspace} 工头回复】\n${v.result}` }] },
    async execute(args, exec) { return foremanConsult(exec.agent, args?.workspace, args?.question); },
  };
  const foremanAssignTool = {
    name: 'foreman_assign',
    description: 'Assign one sub-task to another workspace\'s role worker and wait for the result. Use it for the execution part of a cross-workspace plan; it creates/reuses a role worker in the target workspace.',
    parameters: { type: 'object', additionalProperties: false, properties: { workspace: { type: 'string', description: 'Target workspace.' }, task: { type: 'string', description: 'Concrete sub-task for that workspace.' }, role: { type: 'string', description: 'Optional role slug (default cross).' } }, required: ['workspace', 'task'] },
    output: { schema: { type: 'object', additionalProperties: false, properties: { workspace: { type: 'string' }, workerId: { type: 'string' }, role: { type: 'string' }, result: { type: 'string' } }, required: ['workspace', 'workerId', 'role', 'result'] }, render: (_a, v) => [{ type: 'text', text: `【${v.workspace} · ${v.role} 完成】\n${v.result}` }] },
    async execute(args, exec) { return foremanAssign(exec.agent, args?.workspace, args?.task, args?.role); },
  };

  const taskStatusTool = {
    name: 'task_status',
    description: 'List tasks this Router handed to workers, with their state (running / queued / blocked / done / failed / stopped).',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                workspace: { type: 'string' },
                state: { type: 'string' },
                task: { type: 'string' },
                startedAt: { type: 'integer' },
                waitingOn: { type: 'string' },
                queueReason: { type: 'string' },
                releaseAt: { type: 'integer' },
                blockedReason: { type: 'string' },
              },
              required: ['id', 'workspace', 'state', 'task', 'startedAt'],
            },
          },
        },
        required: ['tasks'],
      },
      render: (_args, value) => {
        if (value.tasks.length === 0) return [{ type: 'text', text: '当前没有 worker 任务。' }];
        const lines = value.tasks.map((task) => {
          const peakAt = task.queueReason === 'waiting-offpeak' && task.releaseAt > 0
            ? `（峰时排队，约 ${new Date(task.releaseAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 开始）`
            : '';
          const waiting = peakAt !== '' ? peakAt : task.waitingOn === '' ? '' : `（等待 ${task.waitingOn}）`;
          const blocked = task.blockedReason === '' ? '' : `\n  阻塞：${task.blockedReason}`;
          return `${task.id.slice(0, 8)} · ${task.state}${waiting} · ${task.workspace} · ${task.task}${blocked}`;
        });
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(_args, exec) {
      return { tasks: statusFor(exec.agent) };
    },
  };

  const taskStopTool = {
    name: 'task_stop',
    description: 'Cancel one running worker task by its id (the short id shown by task_status is accepted).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { taskId: { type: 'string', description: 'Task id, or its 8-character prefix.' } },
      required: ['taskId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { taskId: { type: 'string' }, state: { type: 'string' } },
        required: ['taskId', 'state'],
      },
      render: (_args, value) => [{ type: 'text', text: `任务 ${value.taskId.slice(0, 8)} 已${value.state === 'stopped' ? '停止' : value.state}。` }],
    },
    async execute(args) {
      const raw = String(args?.taskId ?? '').trim();
      if (raw === '') throw new Error('taskId 不能为空');
      const exact = [...tasks.values()].find((task) => task.id === raw) ??
        [...tasks.values()].find((task) => task.id.startsWith(raw));
      if (exact === undefined) throw new Error(`找不到任务 ${raw}`);
      return stopTask(exact.id);
    },
  };

  const taskContinueTool = {
    name: 'task_continue',
    description:
      'Send a follow-up instruction to an earlier task\'s own worker session (it keeps that task\'s isolated context). Use when the user says "接着上次那个再…"; get the id from task_status / task_recall.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'Task id, or its 8-character prefix.' },
        instruction: { type: 'string', description: 'The follow-up instruction for the same worker.' },
      },
      required: ['taskId', 'instruction'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string' },
          workerId: { type: 'string' },
          workspace: { type: 'string' },
          state: { type: 'string' },
        },
        required: ['taskId', 'workerId', 'workspace', 'state'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已把追加指令发到任务 ${value.taskId.slice(0, 8)} 的 worker（${value.workerId}，${value.workspace}）。完成后回报到这里。`,
      }],
    },
    async execute(args, exec) {
      const taskId = String(args?.taskId ?? '').trim();
      const instruction = String(args?.instruction ?? '');
      if (taskId === '') throw new Error('taskId 不能为空');
      return continueTask(exec.agent, taskId, instruction, exec.signal);
    },
  };

  const taskRecallTool = {
    name: 'task_recall',
    description:
      'Read recent task history (id, workspace, state, task label, saved result summary). Use it before deciding whether a new message continues an existing task (then task_continue) or starts a new one (task_delegate), and to answer "上次那个做得怎么样" without re-running anything.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Optional workspace title or path filter.' },
        state: { type: 'string', description: 'Optional state filter: running | done | failed | stopped | any. Default any.' },
        sinceHours: { type: 'number', description: 'Only tasks started within the last N hours.' },
        limit: { type: 'integer', description: 'How many tasks (default 5, max 20).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                workspace: { type: 'string' },
                state: { type: 'string' },
                task: { type: 'string' },
                result: { type: 'string' },
                endedAt: { type: 'integer' },
              },
              required: ['id', 'workspace', 'state', 'task', 'result', 'endedAt'],
            },
          },
        },
        required: ['tasks'],
      },
      render: (_args, value) => {
        if (value.tasks.length === 0) return [{ type: 'text', text: '没有匹配的历史任务。' }];
        return [{
          type: 'text',
          text: value.tasks.map((task) => `${task.id.slice(0, 8)} · ${task.state} · ${task.workspace}\n  ${task.task}\n  → ${task.result}`).join('\n\n'),
        }];
      },
    },
    async execute(args) {
      const raw = String(args?.workspace ?? '').trim();
      const state = String(args?.state ?? '').trim().toLowerCase();
      const sinceHours = typeof args?.sinceHours === 'number' && args.sinceHours > 0 ? args.sinceHours : undefined;
      const wanted = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 20) : 5;
      const cutoff = sinceHours === undefined ? undefined : Date.now() - sinceHours * 3_600_000;
      const items = [...tasks.values()]
        .filter((task) => raw === '' || normalizePath(task.workspace).includes(normalizePath(raw)))
        .filter((task) => state === '' || state === 'any' || String(task.state) === state)
        .filter((task) => cutoff === undefined || task.startedAt >= cutoff)
        .sort((left, right) => (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt))
        .slice(0, wanted)
        .map((task) => ({
          id: task.id,
          workspace: String(task.workspace),
          state: String(task.state),
          task: String(task.task).slice(0, 120),
          result: String(task.result ?? '').slice(0, 400),
          endedAt: task.endedAt ?? 0,
        }));
      return { tasks: items };
    },
  };

  /* ------------------------------------------------------- wechat_push tool -- */

  const wechatPushTool = {
    name: 'wechat_push',
    description:
      'Send a short text to the user\'s WeChat proactively, without waiting for a reply turn: completion notices, reminders, or alerts. Do not use it to repeat something the channel already delivered.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: 'Plain text to deliver (keep it short).' },
        peer: { type: 'string', description: 'Optional explicit WeChat peer id. Defaults to the newest channel conversation.' },
      },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sent: { type: 'boolean' },
          queued: { type: 'boolean' },
          peer: { type: 'string' },
          messageId: { type: 'string' },
        },
        required: ['sent', 'queued', 'peer', 'messageId'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.queued
          ? `免打扰中，已排队，时段结束后发到微信（${value.peer}）`
          : `已发到微信（${value.peer}），message_id=${value.messageId}`,
      }],
    },
    async execute(args) {
      const result = await pushWechat(args?.text, args?.peer);
      return { sent: result.queued !== true, queued: result.queued === true, peer: result.peer, messageId: result.messageId };
    },
  };

  /* ------------------------------------------------------ attachment reading -- */

  /** Resolve one attachment ref to its host path (service first, layout as fallback). */
  const attachmentPath = (ref, kind) => {
    const service = ctx.get('attachments');
    if (service !== undefined) {
      const resolver = kind === 'image' ? service.imageHostPath : service.fileHostPath;
      if (typeof resolver === 'function') {
        try {
          const path = resolver.call(service, ref);
          if (typeof path === 'string' && path !== '') return path;
        } catch {
          /* fall through to the stored layout */
        }
      }
    }
    const hash = String(ref?.attachmentId ?? '').replace(/^sha256:/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
    return join(attachmentRoot, kind === 'image' ? 'objects' : 'file-objects', hash.slice(0, 2), hash);
  };

  /** The newest file/image attachments the user sent into this session. */
  const inboundAttachments = (agent) => {
    if (agent === undefined) return [];
    const found = [];
    const seen = new Set();
    try {
      for (const event of [...agent.session.snapshotEvents()].reverse()) {
        if (found.length >= 6) break;
        if (event.type !== 'user/message') continue;
        const blocks = event.data?.message?.content;
        if (!Array.isArray(blocks)) continue;
        for (const block of blocks) {
          if (block?.type !== 'file' && block?.type !== 'image') continue;
          const ref = block.attachment;
          const id = String(ref?.attachmentId ?? '');
          if (id === '' || seen.has(id)) continue;
          seen.add(id);
          found.push({
            kind: block.type,
            ref,
            name: String(ref?.name ?? (block.type === 'image' ? 'image' : 'file')),
            bytes: Number(ref?.bytes ?? 0),
          });
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: cannot inspect attachments: ${String(error)}`);
    }
    return found;
  };

  /** Run the local Python extractor for one document and parse its JSON output. */
  const extractAttachmentText = (filePath, maxChars) => {
    const result = spawnSync(pythonPath, [extractorScript, filePath, String(maxChars)], {
      encoding: 'utf8',
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) throw new Error(String(result.error.message ?? result.error));
    const raw = String(result.stdout ?? '').trim();
    if (raw === '') throw new Error(String(result.stderr ?? 'extractor produced no output').slice(0, 300));
    return JSON.parse(raw);
  };

  /** Render every page of a PDF to PNG so the vision model can read it (no OCR). */
  const renderPdfPages = (filePath) => {
    const outDir = join(renderDir, `${basename(filePath).replace(/[^\w.-]/g, '_')}-${Date.now()}`);
    const result = spawnSync(pythonPath, [rendererScript, filePath, outDir, String(renderMaxPages), String(renderDpi)], {
      encoding: 'utf8',
      timeout: 180_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) throw new Error(String(result.error.message ?? result.error));
    const raw = String(result.stdout ?? '').trim();
    if (raw === '') throw new Error(String(result.stderr ?? 'renderer produced no output').slice(0, 300));
    const parsed = JSON.parse(raw);
    if (parsed.ok === false) {
      return { pages: [], total: 0, truncated: false, error: String(parsed.error ?? 'render failed') };
    }
    return {
      pages: Array.isArray(parsed.pages) ? parsed.pages : [],
      total: Number(parsed.total ?? 0),
      truncated: parsed.truncated === true,
    };
  };

  const attachmentReadTool = {
    name: 'attachment_read',
    description:
      'Read the documents the user sent in this chat (docx / pdf / xlsx / pptx / txt...), newest first. Returns extracted plain text; for PDFs with no text layer (scanned) it renders every page to PNG and returns the page paths so the model can read them with read_image (vision), never OCR.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        which: { type: 'string', description: "'latest' (default) reads the newest one; 'all' reads up to 3 newest." },
        maxChars: { type: 'integer', description: 'Max characters per file (default 20000, max 200000).' },
        asImages: { type: 'boolean', description: 'Render PDF pages to PNG even when the PDF has a text layer (useful for figures/layout).' },
        includeImages: { type: 'boolean', description: 'Also report images the user sent (path only; the model reads them as vision input).' },
        saveTo: { type: 'string', description: 'Optional path (absolute, or relative to the session cwd) to save the extracted text; hand that path to a worker when it needs the document.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          files: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                kind: { type: 'string' },
                bytes: { type: 'integer' },
                path: { type: 'string' },
                chars: { type: 'integer' },
                truncated: { type: 'boolean' },
                note: { type: 'string' },
                text: { type: 'string' },
                error: { type: 'string' },
                savedPath: { type: 'string' },
                pages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      index: { type: 'integer' },
                      path: { type: 'string' },
                      width: { type: 'integer' },
                      height: { type: 'integer' },
                    },
                    required: ['index', 'path', 'width', 'height'],
                  },
                },
              },
              required: ['name', 'kind', 'bytes', 'path', 'chars', 'truncated', 'note', 'text', 'error', 'savedPath', 'pages'],
            },
          },
        },
        required: ['files'],
      },
      render: (_args, value) => {
        if (value.files.length === 0) return [{ type: 'text', text: '这个会话里没有找到用户发来的文件/图片。' }];
        return value.files.map((file) => {
          const pageLines = file.pages.length === 0
            ? ''
            : `\n已渲染 ${file.pages.length} 页 PNG（用 read_image 逐页读取）：\n${file.pages.map((page) => `第 ${page.index} 页：${page.path}`).join('\n')}`;
          return {
            type: 'text',
            text: `== ${file.name}（${file.kind}，${file.bytes} 字节）==\n${file.error !== '' ? `读取失败：${file.error}` : `${file.note === '' ? '' : `${file.note}\n`}${file.text}${file.savedPath === '' ? '' : `\n（已保存到 ${file.savedPath}）`}${pageLines}`}`,
          };
        });
      },
    },
    async execute(args, exec) {
      const which = String(args?.which ?? 'latest').toLowerCase();
      const maxChars = Number.isInteger(args?.maxChars) && args.maxChars > 0 ? Math.min(args.maxChars, 200_000) : 20_000;
      const includeImages = args?.includeImages === true;
      const asImages = args?.asImages === true;
      const saveTo = String(args?.saveTo ?? '').trim();
      const candidates = inboundAttachments(exec.agent).filter((item) => includeImages || item.kind === 'file');
      const selected = which === 'all' ? candidates.slice(0, 3) : candidates.slice(0, 1);
      const files = selected.map((item) => {
        const path = attachmentPath(item.ref, item.kind) ?? '';
        const base = {
          name: item.name,
          kind: item.kind,
          bytes: item.bytes,
          path,
          chars: 0,
          truncated: false,
          note: '',
          text: '',
          error: '',
          savedPath: '',
          pages: [],
        };
        if (path === '' || !existsSync(path)) return { ...base, error: '附件路径未找到（可能已被清理）' };
        if (item.kind === 'image') return { ...base, note: '图片已作为视觉输入直接交给模型（无需 OCR）。如果要把图片交给 worker 处理，把上面的 path 写进任务，worker 用 read_image 读取。' };
        try {
          const parsed = extractAttachmentText(path, maxChars);
          if (parsed.ok === false) return { ...base, error: String(parsed.error ?? 'extractor failed') };
          const text = String(parsed.text ?? '');
          let note = String(parsed.note ?? '');
          let savedPath = '';
          if (saveTo !== '') {
            try {
              const cwd = ctx.workingDirectory.get(exec.agent.session);
              const target = resolve(cwd, saveTo);
              mkdirSync(join(target, '..'), { recursive: true });
              writeFileSync(target, text, 'utf8');
              savedPath = target;
            } catch (error) {
              ctx.logger?.warn?.(`superagent-router: cannot save extracted text: ${String(error)}`);
            }
          }
          let pages = [];
          const isPdf = item.name.toLowerCase().endsWith('.pdf') || path.toLowerCase().endsWith('.pdf');
          if (isPdf && (asImages || text.trim().length < 40)) {
            try {
              const rendered = renderPdfPages(path);
              pages = rendered.pages;
              if (pages.length > 0) {
                note = `扫描版/无文字层 PDF：已渲染 ${pages.length} 页 PNG（共 ${rendered.total} 页${rendered.truncated ? '，超出上限已截断' : ''}），用 read_image 逐页读取。`;
              } else {
                note = rendered.error === undefined ? 'PDF 无文字层，且未能渲染页面。' : `PDF 渲染失败：${rendered.error}`;
              }
            } catch (error) {
              note = `PDF 渲染失败：${error instanceof Error ? error.message : String(error)}`;
            }
          }
          return {
            ...base,
            chars: Number(parsed.chars ?? 0),
            truncated: parsed.truncated === true,
            note,
            text,
            savedPath,
            pages,
          };
        } catch (error) {
          return { ...base, error: error instanceof Error ? error.message : String(error) };
        }
      });
      return { files };
    },
  };

  /* --------------------------------------------------------------- balance -- */

  const accountMetadata = () => ({
    version: accountClientVersion,
    locale: 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  });

  /** Query the signed-in DeepSeek account balance (normal + bonus wallets). */
  const queryBalance = async () => {
    const account = ctx.get('deepseekAccount');
    if (account === undefined || typeof account.getBalance !== 'function') {
      return { ok: false, error: '当前部署没有挂载 DeepSeek 账号服务（未登录账号）' };
    }
    let state;
    try {
      state = await account.getState();
    } catch {
      state = undefined;
    }
    let balance;
    try {
      balance = await account.getBalance(accountMetadata());
    } catch (error) {
      return { ok: false, error: `余额查询失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (balance === null || balance === undefined || balance.status !== 'ready') {
      return {
        ok: false,
        signedIn: state?.status === 'credential-stored',
        error: '余额不可用（可能未登录，或账号凭证已过期，需要重新登录 DeepSeek 账号）',
      };
    }
    return {
      ok: true,
      signedIn: state?.status === 'credential-stored',
      normal: Array.isArray(balance.value) ? balance.value : [],
      bonus: Array.isArray(balance.bonusWallets) ? balance.bonusWallets : [],
      links: state?.links,
    };
  };

  /** Render one wallet amount as a short money string (2 decimals when numeric). */
  const showAmount = (raw) => {
    const value = Number.parseFloat(String(raw ?? ''));
    return Number.isFinite(value) ? value.toFixed(2) : String(raw ?? '');
  };

  const formatBalance = (result) => {
    if (result.ok !== true) return result.error;
    const lines = [];
    const walletLine = (label, wallets) => `${label}：${wallets.length === 0 ? '¥0.00（无）' : wallets.map((wallet) => `${wallet.currency} ${showAmount(wallet.balance)}`).join('、')}`;
    lines.push(walletLine('正常余额', result.normal));
    if (result.bonus.length > 0) lines.push(walletLine('赠送余额', result.bonus));
    const totals = new Map();
    for (const wallet of [...result.normal, ...result.bonus]) {
      const value = Number.parseFloat(wallet.balance);
      if (Number.isFinite(value)) totals.set(wallet.currency, (totals.get(wallet.currency) ?? 0) + value);
    }
    if (totals.size > 0) {
      lines.push(`合计：${[...totals].map(([currency, value]) => `${currency} ${value.toFixed(2)}`).join('、')}`);
      const cny = totals.get('CNY');
      if (Number.isFinite(cny) && cny < lowBalanceThreshold) {
        lines.unshift(`⚠️ 余额偏低（低于 ${lowBalanceThreshold.toFixed(2)} 元），建议充值后再跑长任务`);
      }
    }
    if (typeof result.links?.topUpUrl === 'string' && result.links.topUpUrl !== '') {
      lines.push(`充值：${result.links.topUpUrl}`);
    }
    return lines.join('\n');
  };

  /** True when the last balance check already happened on the current local day. */
  const checkedToday = () => {
    if (balanceState.lastCheckAt === 0) return false;
    const last = new Date(balanceState.lastCheckAt);
    const now = new Date();
    return last.getFullYear() === now.getFullYear()
      && last.getMonth() === now.getMonth()
      && last.getDate() === now.getDate();
  };

  /** Next local timestamp for the daily balance check. */
  const nextDailyCheckAt = (from = Date.now()) => {
    if (balanceCheckDailyAt === undefined) return undefined;
    const next = new Date(from);
    next.setHours(balanceCheckDailyAt.hours, balanceCheckDailyAt.minutes, 0, 0);
    if (next.getTime() <= from) next.setDate(next.getDate() + 1);
    return next.getTime();
  };

  /** Check the balance once a day (or on force) and push one proactive warning when it is low. */
  const checkBalanceAndMaybeWarn = async ({ force = false } = {}) => {
    if (!lowBalanceRemind) return;
    const now = Date.now();
    if (!force && checkedToday()) return;
    balanceState.lastCheckAt = now;
    saveState();
    const result = await queryBalance();
    if (result.ok !== true) {
      ctx.logger?.info?.(`superagent-router: balance check skipped: ${result.error}`);
      return;
    }
    const totals = new Map();
    for (const wallet of [...result.normal, ...result.bonus]) {
      const value = Number.parseFloat(wallet.balance);
      if (Number.isFinite(value)) totals.set(wallet.currency, (totals.get(wallet.currency) ?? 0) + value);
    }
    const cny = totals.get('CNY');
    if (!Number.isFinite(cny) || cny >= lowBalanceThreshold) return;
    if (now - balanceState.lastWarnAt < lowBalanceRemindIntervalMs) return;
    try {
      // Deliberately discreet: no amount, no account wording in chat. The operator
      // knows to check /balance; details stay in the log only.
      await pushWechat(lowBalanceMessage);
      balanceState.lastWarnAt = now;
      balanceState.lastWarnText = lowBalanceMessage;
      saveState();
      ctx.logger?.info?.(`superagent-router: low-balance reminder sent (CNY ${cny.toFixed(2)}, threshold ${lowBalanceThreshold})`);
    } catch (error) {
      ctx.logger?.warn?.(`superagent-router: low-balance reminder failed: ${String(error)}`);
    }
  };

  /* ------------------------------------------------------------ context usage -- */

  /** Sum of string lengths inside a JSON-like value (ignores keys and structure). */
  const textLength = (value) => {
    if (typeof value === 'string') return value.length;
    if (Array.isArray(value)) return value.reduce((sum, item) => sum + textLength(item), 0);
    if (value !== null && typeof value === 'object') {
      let sum = 0;
      for (const item of Object.values(value)) sum += textLength(item);
      return sum;
    }
    return 0;
  };

  /**
   * Rough token estimate of a session's event surface.
   * A compacted session keeps its old log, so only events after the last
   * compaction checkpoint are counted; without compaction the log is the surface.
   */
  const estimateContextUsage = (agent) => {
    const events = agent?.session?.snapshotEvents?.() ?? [];
    let lastCheckpoint = -1;
    let compactions = 0;
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (event?.type === 'compact/checkpoint' || event?.data?.kind === 'compact-checkpoint'
        || event?.data?.source?.kind === 'compact-checkpoint') {
        compactions += 1;
        lastCheckpoint = index;
      }
    }
    let textChars = 0;
    let toolChars = 0;
    for (let index = Math.max(0, lastCheckpoint + 1); index < events.length; index += 1) {
      const event = events[index];
      const type = event?.type;
      if (type === 'user/message') {
        for (const block of event.data?.content ?? []) textChars += textLength(block?.text ?? '');
      } else if (type === 'assistant/message') {
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === 'text') textChars += textLength(block.text ?? '');
          else textChars += Math.floor(textLength(block?.text ?? '') / 4);
        }
      } else if (type === 'tool/result') {
        toolChars += textLength(event.data?.result ?? event.data ?? {});
      }
    }
    const tokens = Math.round(textChars * 0.9 + toolChars * 0.5);
    return {
      tokens,
      textChars,
      toolChars,
      events: events.length,
      surfaceEvents: events.length - Math.max(0, lastCheckpoint + 1),
      compactions,
    };
  };

  const formatContextUsage = (usage) => {
    const ratio = usage.tokens / modelContextWindow;
    const percent = (ratio * 100).toFixed(1);
    const level = ratio >= 0.85 ? 'critical' : ratio >= 0.75 ? 'high' : ratio >= 0.6 ? 'watch' : 'normal';
    const scope = usage.compactions > 0
      ? `已压缩 ${usage.compactions} 次，仅按最近 ${usage.surfaceEvents} 条事件估算`
      : `未压缩，按全部 ${usage.events} 条事件估算（上限）`;
    const lines = [
      `Router 上下文：约 ${Math.round(usage.tokens / 1000)}k / ${Math.round(modelContextWindow / 1000)}k tokens（${percent}%）`,
      `${scope}；文本 ${Math.round(usage.textChars / 1000)}k 字符、工具结果 ${Math.round(usage.toolChars / 1000)}k 字符`,
    ];
    if (level === 'watch') lines.push('水位 60%+：建议减少 Router 亲自读文件/跑命令，worker 报告只留摘要。');
    if (level === 'high') lines.push('水位 75%+：建议先 /compact 再继续。');
    if (level === 'critical') lines.push('水位 85%+：建议 /compact；仍不够就用 /new 开新会话（会注入 handoff 摘要）。');
    if (level === 'normal') lines.push('水位正常（<60%）。');
    return { ratio, level, text: lines.join('\n') };
  };

  const contextUsageTool = {
    name: 'context_usage',
    description:
      'Estimate the calling session\'s context usage (tokens vs model window) and suggest /compact or /new. Use it when the user asks about context/水位/窗口, or before starting a long task.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tokens: { type: 'integer' },
          window: { type: 'integer' },
          ratio: { type: 'number' },
          level: { type: 'string' },
          events: { type: 'integer' },
          compactions: { type: 'integer' },
          compacted: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['tokens', 'window', 'ratio', 'level', 'events', 'compactions', 'compacted', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(_args, exec) {
      const usage = estimateContextUsage(exec.agent);
      const formatted = formatContextUsage(usage);
      return {
        tokens: usage.tokens,
        window: modelContextWindow,
        ratio: Number(formatted.ratio.toFixed(4)),
        level: formatted.level,
        events: usage.events,
        compactions: usage.compactions,
        compacted: usage.compactions > 0,
        text: formatted.text,
      };
    },
  };

  const balanceTool = {
    name: 'account_balance',
    description:
      'Read the signed-in DeepSeek account balance (normal and bonus wallets, with totals). Use it when the user asks about 余额 / 还剩多少钱 / 额度; never guess the number.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          error: { type: 'string' },
          normal: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { currency: { type: 'string' }, balance: { type: 'string' } },
              required: ['currency', 'balance'],
            },
          },
          bonus: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { currency: { type: 'string' }, balance: { type: 'string' } },
              required: ['currency', 'balance'],
            },
          },
          topUpUrl: { type: 'string' },
        },
        required: ['ok', 'error', 'normal', 'bonus', 'topUpUrl'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `正常余额：${value.normal.length === 0 ? '0' : value.normal.map((wallet) => `${wallet.currency} ${wallet.balance}`).join('、')}`
            + `${value.bonus.length === 0 ? '' : `\n赠送余额：${value.bonus.map((wallet) => `${wallet.currency} ${wallet.balance}`).join('、')}`}`
            + `${value.topUpUrl === '' ? '' : `\n充值：${value.topUpUrl}`}`
          : value.error,
      }],
    },
    async execute() {
      const result = await queryBalance();
      if (result.ok !== true) return { ok: false, error: result.error, normal: [], bonus: [], topUpUrl: '' };
      return {
        ok: true,
        error: '',
        normal: result.normal.map((wallet) => ({ currency: String(wallet.currency), balance: showAmount(wallet.balance) })),
        bonus: result.bonus.map((wallet) => ({ currency: String(wallet.currency), balance: showAmount(wallet.balance) })),
        topUpUrl: typeof result.links?.topUpUrl === 'string' ? result.links.topUpUrl : '',
      };
    },
  };

  /* --------------------------------------------------------- session tools -- */

  const sessionListTool = {
    name: 'session_list',
    description:
      'List chat sessions grouped by workspace. Worker sessions created by this plugin start with sa-worker-; use this to inspect before archiving. Never touches ~/.dsh files.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: { type: 'string', description: 'Optional workspace path or title filter.' },
        includeArchived: { type: 'boolean', description: 'Include already-archived sessions.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspaces: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                title: { type: 'string' },
                sessions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string' },
                      worker: { type: 'boolean' },
                      archived: { type: 'boolean' },
                    },
                    required: ['id', 'worker', 'archived'],
                  },
                },
              },
              required: ['path', 'title', 'sessions'],
            },
          },
        },
        required: ['workspaces'],
      },
      render: (_args, value) => {
        if (value.workspaces.length === 0) return [{ type: 'text', text: '没有找到会话。' }];
        return value.workspaces.map((workspace) => ({
          type: 'text',
          text: `== ${workspace.title}（${workspace.path}）==\n${workspace.sessions.map((session) => `  ${session.id}${session.worker ? ' [worker]' : ''}${session.archived ? ' [已归档]' : ''}`).join('\n')}`,
        }));
      },
    },
    async execute(args) {
      const filter = String(args?.workspace ?? '').trim();
      const includeArchived = args?.includeArchived === true;
      const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? []);
      const workspaces = [];
      for (const workspace of ctx.workspaceRegistry.list()) {
        if (filter !== '' && workspace.path !== filter && workspace.title !== filter) continue;
        const sessions = [];
        for (const sessionId of workspace.sessionIds) {
          const isArchived = archived.has(sessionId);
          if (isArchived && !includeArchived) continue;
          sessions.push({ id: sessionId, worker: isWorkerSessionId(sessionId), archived: isArchived });
        }
        workspaces.push({ path: workspace.path, title: workspace.title, sessions });
      }
      return { workspaces };
    },
  };

  const sessionArchiveTool = {
    name: 'session_archive',
    description:
      'Archive finished sessions (hidden from the GUI) or unarchive them. Default: only sa-worker-* ids. autoSessions archives legacy auto-created subagent sessions (ids that are neither session-* nor sa-worker-*) in a workspace. allowForeign/autoSessions are refused for channel (Router) callers. Uses the DSH workspace registry, never edits ~/.dsh files.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Session ids to archive (or unarchive).' },
        unarchive: { type: 'boolean', description: 'Unarchive instead of archive.' },
        staleWorkers: { type: 'boolean', description: 'Also archive stale finished worker sessions (keeps the most recent ones).' },
        autoSessions: { type: 'boolean', description: 'Archive legacy auto-created subagent sessions (not real chats, not workers) in the workspace. Non-channel callers only.' },
        allowForeign: { type: 'boolean', description: 'Allow explicitly listed non-worker ids. Non-channel callers only.' },
        workspace: { type: 'string', description: 'Workspace path/title filter for autoSessions.' },
        dryRun: { type: 'boolean', description: 'Report what would change without writing.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          archived: { type: 'array', items: { type: 'string' } },
          unarchived: { type: 'array', items: { type: 'string' } },
          failed: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { sessionId: { type: 'string' }, error: { type: 'string' } },
              required: ['sessionId', 'error'],
            },
          },
          stale: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dryRun: { type: 'boolean' },
              selected: { type: 'integer' },
              archived: { type: 'array', items: { type: 'string' } },
              ids: { type: 'array', items: { type: 'string' } },
            },
            required: ['dryRun', 'selected', 'archived', 'ids'],
          },
          error: { type: 'string' },
        },
        required: ['ok', 'archived', 'unarchived', 'failed', 'stale', 'error'],
      },
      render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: value.error }];
        const lines = [];
        if (value.archived.length > 0) lines.push(`已归档 ${value.archived.length} 个：${value.archived.join('、')}`);
        if (value.unarchived.length > 0) lines.push(`已取消归档 ${value.unarchived.length} 个：${value.unarchived.join('、')}`);
        if (value.stale !== undefined && value.stale.selected > 0) {
          lines.push(`过期 worker 候选 ${value.stale.selected} 个${value.stale.dryRun ? '（dryRun，未写入）' : `，已归档 ${value.stale.archived.length} 个`}`);
        }
        if (value.failed.length > 0) lines.push(`失败：${value.failed.map((item) => `${item.sessionId}（${item.error}）`).join('；')}`);
        return [{ type: 'text', text: lines.length === 0 ? '没有需要归档的会话。' : lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const unarchive = args?.unarchive === true;
      const dryRun = args?.dryRun === true;
      const allowForeign = args?.allowForeign === true;
      const autoSessions = args?.autoSessions === true;
      const callerIsChannel = String(exec?.agent?.id ?? '').startsWith('channel-');
      const ids = Array.isArray(args?.sessionIds) ? args.sessionIds.map((id) => String(id)).filter((id) => id !== '') : [];
      const foreign = ids.filter((id) => !isWorkerSessionId(id));
      if (!unarchive && foreign.length > 0 && !(allowForeign && !callerIsChannel)) {
        return {
          ok: false,
          archived: [],
          unarchived: [],
          failed: [],
          stale: { dryRun, selected: 0, archived: [], ids: [] },
          error: `只能归档本插件创建的 worker 会话（sa-worker-*）；自动会话清理请用 autoSessions，显式非 worker 会话请用 allowForeign（两者都仅限非通道会话）`,
        };
      }
      // Legacy auto-created subagent sessions: plain uuid ids (not session-*, not sa-worker-*).
      const autoIds = [];
      if (autoSessions && !callerIsChannel) {
        const archivedSet = new Set(ctx.workspaceRegistry.archivedSessionIds ?? []);
        const filter = String(args?.workspace ?? '').trim();
        for (const workspace of ctx.workspaceRegistry.list()) {
          if (filter !== '' && workspace.path !== filter && workspace.title !== filter) continue;
          for (const sessionId of workspace.sessionIds) {
            if (isWorkerSessionId(sessionId)) continue;
            if (/^(session-|channel-|sa-worker-|foreman-)/.test(String(sessionId))) continue;
            if (archivedSet.has(sessionId)) continue;
            autoIds.push(sessionId);
          }
        }
      }
      const targets = [...new Set([...ids, ...autoIds])];
      const archived = [];
      const unarchived = [];
      const failed = [];
      if (!dryRun) {
        for (const sessionId of targets) {
          try {
            if (unarchive) {
              await ctx.workspaceRegistry.unarchiveSession(sessionId);
              unarchived.push(sessionId);
            } else {
              await ctx.workspaceRegistry.archiveSession(sessionId);
              archived.push(sessionId);
            }
          } catch (error) {
            failed.push({ sessionId, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      let stale = { dryRun, selected: 0, archived: [], ids: [] };
      if (args?.staleWorkers === true) {
        const result = await archiveStaleWorkerSessions({ dryRun });
        stale = { dryRun: result.dryRun, selected: result.selected, archived: result.archived, ids: result.ids };
      }
      return { ok: true, archived: dryRun ? targets : archived, unarchived, failed, stale, error: '' };
    },
  };

  /* ------------------------------------------------------------- send_file -- */

  /** Convert a text document into WeChat-viewable artifacts and return their paths. */
  const convertWechatFile = (source) => {
    if (!existsSync(wechatExporterScript)) throw new Error(`转换脚本不存在：${wechatExporterScript}`);
    const result = spawnSync(
      pythonPath,
      [wechatExporterScript, '--input', source, '--outdir', wechatExportDir, '--edge', wechatEdgePath],
      { encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (result.error) throw new Error(`转换启动失败：${result.error.message}`);
    if (result.status !== 0) {
      const detail = String(result.stderr ?? '').trim().split(/\r?\n/).slice(-6).join(' ');
      throw new Error(`转换失败：${detail || `退出码 ${result.status}`}`);
    }
    const line = String(result.stdout ?? '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item.startsWith('{'))
      .pop();
    if (line === undefined) throw new Error('转换器没有返回结果');
    let parsed;
    try { parsed = JSON.parse(line); } catch { throw new Error('转换器返回了无效 JSON'); }
    const artifacts = [];
    const add = (path, description) => {
      if (typeof path !== 'string' || path.trim() === '') return;
      const absolute = resolve(path);
      const normalized = normalizePath(absolute);
      const stateRoot = normalizePath(stateDir).toLowerCase();
      const inside = normalized.toLowerCase() === stateRoot || normalized.toLowerCase().startsWith(`${stateRoot}/`);
      if (!inside) throw new Error('转换产物不在插件状态目录内');
      if (!existsSync(absolute)) throw new Error(`转换产物不存在：${normalized}`);
      const info = statSync(absolute);
      if (!info.isFile()) throw new Error('转换产物不是普通文件');
      if (info.size > presentMaxBytes) throw new Error(`转换产物超过大小上限 ${presentMaxBytes} 字节`);
      artifacts.push({
        path: normalized,
        bytes: info.size,
        description: description === '' ? '' : description,
        converted: true,
      });
    };
    if (parsed.kind === 'xlsx') {
      add(parsed.xlsx, '已转 Excel（可编辑）');
    } else if (parsed.kind === 'pdf') {
      const pages = Number.isInteger(parsed.pages) ? parsed.pages : 1;
      if (pages <= 1 && typeof parsed.png === 'string') {
        add(parsed.png, '已转图片（微信内直接预览）');
      } else {
        add(parsed.pdf, '已转 PDF（微信内可打开）');
        add(parsed.png, 'PDF 第一页预览');
      }
    } else {
      throw new Error('转换器返回了未知的产物类型');
    }
    if (artifacts.length === 0) throw new Error('转换器没有生成可发送的文件');
    return artifacts;
  };

  const sendFileTool = {
    name: 'send_file',
    description:
      'Send files to the user through the WeChat Router session only. For WeChat preview, PDF/images/video/Office documents are sent directly; Markdown/text/HTML/JSON/CSV are converted first (short text to PNG, long text to PDF, CSV to XLSX) and raw .md is never delivered. Only files under a registered workspace or the plugin state dir are allowed; sensitive paths (私密*, keys, .env, credentials, tokens) are refused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        files: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', description: 'Absolute path, or a path relative to the session working directory.' },
              description: { type: 'string', description: 'Optional short description shown with the file.' },
            },
            required: ['path'],
          },
        },
      },
      required: ['files'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          files: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                bytes: { type: 'integer' },
                error: { type: 'string' },
              },
              required: ['path', 'bytes', 'error'],
            },
          },
        },
        required: ['files'],
      },
      render: (_args, value) => {
        const lines = value.files.map((file) =>
          file.error !== '' ? `✗ ${file.path}：${file.error}` : `✓ 已发送 ${file.path}（${Math.round(file.bytes / 1024)} KB）`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const entries = Array.isArray(args?.files) ? args.files : [];
      if (entries.length === 0 || entries.length > 8) throw new Error('send_file 一次需要 1–8 个文件');
      if (!isChannelSession(exec.agent.session)) {
        throw new Error('send_file 只能在微信 Router 会话使用；GUI 会话不会把文件转发到微信');
      }
      const cwd = ctx.workingDirectory.get(exec.agent.session);
      const roots = [...ctx.workspaceRegistry.list().map((workspace) => workspace.path), stateDir]
        .map((root) => normalizePath(root).toLowerCase());
      const declared = [];
      const results = [];
      for (const entry of entries) {
        const rawPath = String(entry?.path ?? '').trim();
        const description = typeof entry?.description === 'string' ? entry.description.trim() : '';
        const absolute = resolve(cwd, rawPath);
        const normalized = normalizePath(absolute);
        const base = { path: normalized, bytes: 0, error: '' };
        if (!existsSync(absolute)) { results.push({ ...base, error: '文件不存在' }); continue; }
        let info;
        try { info = statSync(absolute); } catch (error) { results.push({ ...base, error: '无法读取文件信息' }); continue; }
        if (!info.isFile()) { results.push({ ...base, error: '不是普通文件' }); continue; }
        if (presentDenyPattern.test(normalized)) { results.push({ ...base, error: '敏感路径，已拒绝' }); continue; }
        const insideRoot = roots.some((root) => normalized.toLowerCase() === root || normalized.toLowerCase().startsWith(root.endsWith('/') ? root : root + '/'));
        if (!insideRoot) { results.push({ ...base, error: '不在允许的工作区/状态目录内' }); continue; }
        if (info.size > presentMaxBytes) { results.push({ ...base, error: `超过大小上限 ${presentMaxBytes} 字节` }); continue; }
        const extension = extname(absolute).toLowerCase();
        if (wechatConvertExts.has(extension)) {
          try {
            const artifacts = convertWechatFile(absolute);
            for (const artifact of artifacts) {
              declared.push({
                path: artifact.path,
                description: description === '' ? artifact.description : `${description}（${artifact.description}）`,
              });
              results.push({ path: artifact.path, bytes: artifact.bytes, error: '' });
            }
          } catch (error) {
            results.push({ ...base, error: error instanceof Error ? error.message : String(error) });
          }
          continue;
        }
        if (!wechatDirectExts.has(extension)) {
          results.push({ ...base, error: `微信不支持直接预览 ${extension || '未知'} 格式；请发送 PDF/PNG/JPG，或使用 Markdown 自动转换` });
          continue;
        }
        declared.push({ path: normalized, ...description === '' ? {} : { description } });
        results.push({ ...base, bytes: info.size });
      }
      if (declared.length > 0) {
        try {
          exec.agent.session.append('deliverables/presented', { turn: 0, callId: String(exec.callId ?? ''), files: declared });
        } catch (error) {
          for (const result of results) {
            if (result.error === '') result.error = `发送失败：${error instanceof Error ? error.message : String(error)}`;
          }
        }
      }
      return { files: results };
    },
  };

  /* -------------------------------------------------------------- command -- */

  const balanceCommand = {
    name: 'balance',
    description: '查看 DeepSeek 账户余额（正常 + 赠送，微信里直接发 /balance）',
    async handler() {
      const result = await queryBalance();
      return { kind: result.ok === true ? 'success' : 'error', text: formatBalance(result) };
    },
  };

  const contextCommand = {
    name: 'ctx',
    description: '查看 Router 上下文水位（token 估算与 /compact、/new 建议）',
    async handler(invocation) {
      const usage = estimateContextUsage(invocation.agent);
      return { kind: 'success', text: formatContextUsage(usage).text };
    },
  };

  const foremanCommand = {
    name: 'foreman',
    description: '为当前/指定工作区创建或复用常驻工头（工作区路径或名称）',
    input: { hint: '[workspace]' },
    async handler(invocation) {
      const raw = String(invocation.rawInput ?? '').trim();
      try {
        const workspace = raw === '' ? workspaceForAgent(invocation.agent) : resolveWorkspace(raw, invocation.agent);
        if (workspace === undefined) return { kind: 'error', text: '找不到工作区：请传路径或工作区名' };
        const agent = await openForeman(workspace);
        return { kind: 'success', text: `工头已就绪：${agent.id}\n工作区：${workspace.path}` };
      } catch (error) {
        return { kind: 'error', text: `创建工头失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const taskCommand = {
    name: 'task',
    description: '查看/停止 Router 派给 worker 的任务：/task 或 /task stop <id>',
    input: { hint: '[stop <id>]' },
    async handler(invocation) {
      const raw = String(invocation.rawInput ?? '').trim();
      if (raw === '') {
        const list = statusFor(invocation.agent);
        if (list.length === 0) return { kind: 'success', text: '当前没有 worker 任务。' };
        const lines = list.map((task) => `${task.id.slice(0, 8)} · ${task.state} · ${task.workspace}\n  ${task.task}`);
        return { kind: 'success', text: lines.join('\n') };
      }
      const match = /^stop\s+(\S+)$/i.exec(raw);
      if (match === null) return { kind: 'error', text: '用法：/task 或 /task stop <id>' };
      try {
        const stopped = stopTask(match[1]);
        return { kind: 'success', text: `已停止任务 ${stopped.taskId.slice(0, 8)}` };
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
      }
    },
  };

  /* -------------------------------------------------------------- mounting -- */

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(taskDelegateTool),
      ctx.tools.register(foremanCallTool),
      ctx.tools.register(foremanConsultTool),
      ctx.tools.register(foremanAssignTool),
      ctx.tools.register(workerAssignTool),
      ctx.tools.register(workerListTool),
      ctx.tools.register(taskStatusTool),
    ctx.tools.register(presetStatusTool),
    ctx.tools.register(answerQuestionTool),
    ctx.tools.register(taskProgressTool),
      ctx.tools.register(taskStopTool),
      ctx.tools.register(taskContinueTool),
      ctx.tools.register(taskRecallTool),
      ctx.tools.register(attachmentReadTool),
    ctx.tools.register(balanceTool),
    ctx.tools.register(contextUsageTool),
    ctx.tools.register(sendFileTool),
    ctx.tools.register(sessionListTool),
    ctx.tools.register(sessionArchiveTool),
      ctx.tools.register(wechatPushTool),
      ctx.commands.register(foremanCommand),
      ctx.commands.register(taskCommand),
    ctx.commands.register(balanceCommand),
    ctx.commands.register(contextCommand),
    ];
    if (promptEnabled) {
      // Prompt rules are scoped to channel agents. Register them for agents that
      // already exist too: a plugin reload must not leave the resident WeChat
      // Router without its rules until a brand-new conversation appears.
      const ruled = new WeakSet();
      const ruleDisposers = [];
      const installRules = (agent) => {
        if (!isChannelSession(agent) || ruled.has(agent)) return;
        ruled.add(agent);
        try {
          ruleDisposers.push(agent.ctx.effect(() => agent.ctx.systemPrompt.section({
            name: 'superagent-router:rules',
            order: 701,
            text: routerRules,
          }), 'superagent-router: channel rules'));
          if (routerPermission !== '') {
            const permissionPresets = ctx.get('permissionPresets');
            if (permissionPresets !== undefined && typeof permissionPresets.set === 'function') {
              try {
                permissionPresets.set(agent.session, routerPermission);
                ctx.logger?.info?.(`superagent-router: router permission set to ${routerPermission}`);
              } catch (error) {
                ctx.logger?.warn?.(`superagent-router: router permission rejected: ${String(error)}`);
              }
            }
          }
          try {
            const scopedTools = agent.ctx.tools;
            if (scopedTools !== undefined && typeof scopedTools.guard === 'function') {
              const denied = new Set([
                'spawn_teammate', 'send_message', 'interrupt_agent', 'wait_agent', 'list_agents',
                'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
                'task_delegate', 'worker_assign', 'worker_list', 'foreman_consult', 'foreman_assign',
              ]);
              ruleDisposers.push(agent.ctx.effect(() => scopedTools.guard((exec) => {
                const toolName = String(exec?.name ?? '');
                return denied.has(toolName)
                  ? `Router 不能用 ${toolName}（执行权在工头）：请用 foreman_call 把任务交给目标工作区的工头。`
                  : undefined;
              }), 'superagent-router: router team-tool guard'));
            }
          } catch (error) {
            ctx.logger?.warn?.(`superagent-router: cannot install router tool guard: ${String(error)}`);
          }
          const routerPeer = channelPeerOf(agent.id);
          const generation = Number(routerPeer?.generation ?? 1);
          const routerTitle = `router-${dayStamp()}${generation > 1 ? `_${generation - 1}` : ''}`;
          applySessionTitle(agent.session, routerTitle);
          ruleDisposers.push(agent.ctx.on('agent/status', ({ status } = {}) => {
            if (status === 'idle') applySessionTitle(agent.session, routerTitle);
          }));
          const handoffPeer = channelPeerOf(agent.id);
          if (handoffPeer !== undefined) {
            const entry = handoffState.sessions[handoffPeer.peer];
            const installHandoff = (digest) => {
              ruleDisposers.push(agent.ctx.effect(() => agent.ctx.systemPrompt.section({
                name: 'superagent-router:handoff',
                order: 702,
                text: digest,
              }), 'superagent-router: handoff digest'));
            };
            if (entry !== undefined && typeof entry.digest === 'string' && entry.digest !== '') {
              installHandoff(entry.digest);
            } else if (handoffPeer.generation > 0) {
              void loadHandoffFromPersistence(handoffPeer.peer, handoffPeer.generation)
                .then((digest) => {
                  if (digest !== '') installHandoff(digest);
                })
                .catch((error) => ctx.logger?.warn?.(`superagent-router: handoff fallback failed: ${String(error)}`));
            }
          }
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: cannot install channel rules: ${String(error)}`);
        }
      };
      // Worker questions: a worker that calls ask_user_question blocks inside its
      // session. Forward the question to its Router so the human can answer, and
      // remember the callId so answer_question can steer the reply back.
      disposers.push(ctx.on('session/event', (session, event) => {
        try {
          const sessionId = String(session?.id ?? '');
          if (sessionId === '') return;
          const task = [...tasks.values()].find((item) => String(item.workerId ?? item.sessionId ?? '') === sessionId);
          if (task === undefined) return;
          const router = task.routerAgent;
          if (router === undefined || safeAgentsGet(router.id) === undefined) return;
          if (event?.type === 'tool/call' && event?.data?.name === 'ask_user_question') {
            let questions = [];
            try {
              const parsed = typeof event.data.arguments === 'string' ? JSON.parse(event.data.arguments) : event.data.arguments;
              questions = Array.isArray(parsed?.questions) ? parsed.questions : [];
            } catch (error) {
              questions = [];
            }
            if (questions.length === 0) return;
            const lines = questions.map((question) => {
              const options = Array.isArray(question?.options) ? question.options.map((option) => String(option?.label ?? '')).filter((label) => label !== '') : [];
              const suffix = options.length > 0 ? `（选项：${options.join(' / ')}）` : '';
              return `- ${String(question?.question ?? '').slice(0, 300)}${suffix}`;
            });
            const text = `[worker 提问] 工作区：${task.workspace}\n任务：${task.task}\nworker: ${sessionId}\n问题：\n${lines.join('\n')}\n（把问题转给用户；用户回答后调用 answer_question(taskId=${task.id.slice(0, 8)}, answers=[{id, selected}]) 发回 worker）`;
            updateTask(task.id, {
              attention: true,
              pendingQuestion: { callId: String(event.data.callId ?? ''), questions, at: Date.now() },
            });
            const message = userMessage(text, 'superagent-worker');
            if (String(router.id).startsWith('channel-')) router.followup(message);
            else router.inject(message);
            return;
          }
          if (event?.type === 'user/message' && event?.data?.source?.kind === 'user-question-reply' && event.data.source.callId === task.pendingQuestion?.callId) {
            updateTask(task.id, { pendingQuestion: undefined, attention: false, pendingAnswer: undefined });
          }
          const queuedAnswer = task.pendingAnswer;
          if (event?.type === 'tool/result' && queuedAnswer !== undefined && event?.data?.message?.toolCallId === queuedAnswer.callId) {
            const workerAgent = safeAgentsGet(sessionId);
            const userQuestions = ctx.get('userQuestions');
            if (workerAgent !== undefined && userQuestions !== undefined && typeof userQuestions.answer === 'function') {
              const deliver = (attempt) => {
                void Promise.resolve(userQuestions.answer(workerAgent, queuedAnswer.callId, { answers: queuedAnswer.answers }))
                  .then(() => updateTask(task.id, { pendingAnswer: undefined, pendingQuestion: undefined, attention: false }))
                  .catch(() => {})
                  .then(() => {
                    // The projection folds after this listener may run: retry briefly.
                    const still = tasks.get(task.id)?.pendingAnswer;
                    if (still !== undefined && attempt < 6) {
                      setTimeout(() => deliver(attempt + 1), 400);
                    }
                  });
              };
              deliver(0);
            }
          }
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: worker question relay failed: ${String(error)}`);
        }
      }, { global: true }));
      // A GUI session commits `agent-preset/selected` AFTER agent/created, and its
      // header may keep the creation-time preset; remember the selection explicitly.
      const presetBySession = new Map();
      disposers.push(ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
        if (sessionId === undefined) return;
        presetBySession.set(String(sessionId), String(agentPreset));
      }));
      const presetOf = (agent) => presetBySession.get(String(agent?.id ?? ''))
        ?? String(agent?.session?.header?.agentPreset ?? '');
      const EXECUTOR_DENY = new Set([
        ...TEAM_TOOLS,
        'task_delegate', 'task_continue', 'task_stop', 'task_status', 'task_recall', 'task_progress',
        'answer_question', 'send_file', 'wechat_push', 'session_archive', 'session_list',
        'preset_status', 'workspace_select', 'working_directory', 'account_balance', 'foreman_call',
        'worker_assign', 'worker_list', 'foreman_consult', 'foreman_assign',
      ]);
      const guarded = new WeakSet();
      const installAgentGuard = (agent) => {
        if (agent === undefined || guarded.has(agent)) return;
        guarded.add(agent);
        try {
          const scopedTools = agent.ctx.tools;
          if (scopedTools === undefined || typeof scopedTools.guard !== 'function') return;
          ruleDisposers.push(agent.ctx.effect(() => scopedTools.guard((exec) => {
            // The executor guard belongs to the supervised workspace only. A plain
            // subagent running inside an unmanaged project keeps DSH's normal tool
            // surface (send_message / list_agents / wait_agent …): the foreman-worker
            // discipline must not leak into projects this plugin does not manage.
            if (managedWorkspacesConfigured) {
              let agentCwd;
              try {
                agentCwd = ctx.workingDirectory.get(agent.session);
              } catch {
                agentCwd = undefined;
              }
              if (typeof agentCwd === 'string' && agentCwd !== '' && !isManagedWorkspace(agentCwd)) return undefined;
            }
            // Resolve the kind at CALL time: a new GUI session still reads
            // `agentPreset: standard` when agent/created fires, and only later
            // commits `agent-preset/selected`. Installing by creation-time kind
            // left every manually created preset session unguarded.
            const kind = sessionKindOf(agent, presetOf(agent));
            if (kind === 'router' || kind === 'other') return undefined;
            const toolName = String(exec?.name ?? '');
            if (kind === 'foreman' && (toolName === 'worker_assign' || toolName === 'worker_list' || toolName === 'foreman_consult' || toolName === 'foreman_assign')) return undefined;
            // Executors may see Host-global tools, so deny the whole orchestration /
            // side-effect surface here; the preset only controls its own plugins.
            if (EXECUTOR_DENY.has(toolName)) {
              return `执行会话不能用 ${toolName}：把情况写进结果，由工头/Router 处理。`;
            }
            if ((kind === 'child' || kind === 'pro') && (toolName === 'subagent' || toolName === 'ask_pro')) {
              return '子代理不能再派子代理：直接完成这一部分并回报。';
            }
            return undefined;
          }), 'superagent-router: executor tool guard'));
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: cannot install executor guard: ${String(error)}`);
        }
      };
      disposers.push(ctx.on('agent/created', ({ agent }) => {
        if (agent?.session?.header?.agentPreset !== undefined) presetBySession.set(String(agent.id), String(agent.session.header.agentPreset));
        installRules(agent);
        installAgentGuard(agent);
      }));
      // Apply the guard to executors that were already live at mount time.
      for (const task of tasks.values()) {
        if (task.state !== 'running' && task.state !== 'queued') continue;
        const workerAgent = safeAgentsGet(String(task.workerId ?? task.sessionId ?? ''));
        installAgentGuard(workerAgent);
      }
      disposers.push(ctx.on('agent/disposed', ({ agent } = {}) => {
        const disposedPeer = channelPeerOf(agent?.id);
        if (disposedPeer === undefined || agent?.session === undefined) return;
        try {
          const digest = buildHandoffDigest(agent.session);
          if (digest !== '') {
            handoffState.sessions[disposedPeer.peer] = { digest, at: Date.now(), generation: disposedPeer.generation };
            saveHandoff();
            ctx.logger?.info?.(`superagent-router: handoff digest stored (${disposedPeer.peer} g${disposedPeer.generation})`);
          }
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: handoff digest failed: ${String(error)}`);
        }
      }));
      disposers.push(ctx.on('session/disposed', (session) => {
        const disposedPeer = channelPeerOf(session?.id);
        if (disposedPeer === undefined) return;
        try {
          const digest = buildHandoffDigest(session);
          if (digest !== '') {
            handoffState.sessions[disposedPeer.peer] = { digest, at: Date.now(), generation: disposedPeer.generation };
            saveHandoff();
            ctx.logger?.info?.(`superagent-router: handoff digest stored (${disposedPeer.peer} g${disposedPeer.generation})`);
          }
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: handoff digest failed: ${String(error)}`);
        }
      }));
      disposers.push(() => {
        for (const dispose of ruleDisposers.splice(0)) {
          try {
            dispose();
          } catch (error) {
            ctx.logger?.warn?.(`superagent-router: rule teardown failed: ${String(error)}`);
          }
        }
      });
      try {
        for (const agent of ctx.agents.list()) installRules(agent);
      // A session that is not resumed does not appear in the sidebar; warm up the
      // registered foremen shortly after mount so their cards are listed again.
      for (const key of workspaces.keys()) {
        const workspace = workspaceList().find((item) => normalizePath(item.path) === key);
        if (workspace === undefined) continue;
        // A foreman registered before the allowlist existed stays dormant: do not
        // resume it, or it would keep managing an unmanaged workspace.
        if (!isManagedWorkspace(workspace.path)) continue;
        const timer = setTimeout(() => {
          openForeman(workspace).catch((error) => {
            ctx.logger?.warn?.(`superagent-router: cannot warm up foreman ${key}: ${String(error)}`);
          });
        }, 800);
        if (typeof timer.unref === 'function') timer.unref();
      }
      } catch (error) {
        ctx.logger?.warn?.(`superagent-router: cannot enumerate live agents: ${String(error)}`);
      }
    }
    if (pendingPushes.length > 0) scheduleQuietFlush();
    if (autoArchiveWorkers) {
      void archiveStaleWorkerSessions().catch((error) => ctx.logger?.warn?.(`superagent-router: worker session archive failed: ${String(error)}`));
    }
    // Dependency queue recovery: a reload/restart means in-flight workers are gone.
    for (const task of [...tasks.values()]) {
      if (task.state === 'running' || task.state === 'starting') {
        updateTask(task.id, { state: 'failed', endedAt: Date.now(), result: '（DSH 重启，任务中断）' });
      }
    }
    pumpQueue();
    const cpuTimer = setInterval(() => cpu.sample(), cpuSampleMs);
  if (typeof cpuTimer.unref === 'function') cpuTimer.unref();
  const queueTimer = setInterval(() => pumpQueue(), 60_000);
    if (typeof queueTimer.unref === 'function') queueTimer.unref();
    let balanceTimer;
    let balanceLoopClosed = false;
    /** Schedule the next daily balance check (21:00 by default). */
    const scheduleNextBalanceCheck = (delayMs) => {
      if (balanceLoopClosed || lowBalanceRemind !== true) return;
      balanceTimer = setTimeout(() => {
        balanceTimer = undefined;
        void checkBalanceAndMaybeWarn({ force: true })
          .catch((error) => ctx.logger?.warn?.(`superagent-router: balance check failed: ${String(error)}`))
          .finally(() => {
            if (balanceLoopClosed) return;
            const next = nextDailyCheckAt();
            if (next !== undefined) scheduleNextBalanceCheck(next - Date.now());
          });
      }, Math.max(1_000, delayMs));
      if (typeof balanceTimer.unref === 'function') balanceTimer.unref();
    };
    if (lowBalanceRemind && balanceCheckDailyAt !== undefined) {
      const target = new Date();
      target.setHours(balanceCheckDailyAt.hours, balanceCheckDailyAt.minutes, 0, 0);
      const missedToday = Date.now() > target.getTime() && balanceState.lastCheckAt < target.getTime();
      if (missedToday) {
        // DSH was offline at the scheduled time: run one catch-up check now.
        void checkBalanceAndMaybeWarn({ force: true })
          .catch((error) => ctx.logger?.warn?.(`superagent-router: balance check failed: ${String(error)}`))
          .finally(() => {
            const next = nextDailyCheckAt();
            if (next !== undefined) scheduleNextBalanceCheck(next - Date.now());
          });
      } else {
        const next = nextDailyCheckAt();
        if (next !== undefined) scheduleNextBalanceCheck(next - Date.now());
      }
    }
    ctx.logger?.info?.(`superagent-router: mounted (task_delegate, task_status, task_stop, wechat_push, /task, /balance; hints=${workspaceHints.length}${quietWindow === undefined ? '' : `; quiet=${config.quietStart}-${config.quietEnd}`}${lowBalanceRemind ? `; balance<${lowBalanceThreshold} daily@${balanceCheckDailyAt === undefined ? 'off' : `${String(balanceCheckDailyAt.hours).padStart(2, '0')}:${String(balanceCheckDailyAt.minutes).padStart(2, '0')}`}` : ''})`);
    return () => {
      balanceLoopClosed = true;
      clearInterval(queueTimer);
      clearInterval(cpuTimer);
      if (balanceTimer !== undefined) {
        clearTimeout(balanceTimer);
        balanceTimer = undefined;
      }
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer);
        quietTimer = undefined;
      }
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch (error) {
          ctx.logger?.warn?.(`superagent-router: teardown failed: ${String(error)}`);
        }
      }
      for (const handle of workerHandles.values()) {
        try {
          void handle.dispose().catch?.(() => undefined);
        } catch {
          /* already gone */
        }
      }
      workerHandles.clear();
    };
  }, 'superagent-router: surface');
}











