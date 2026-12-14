# dsh-superagent-router

[中文](#中文) · [English](#english)

给 [DeepSeek Harness](https://github.com/deepseek-ai) 加一层「按工作区常驻工头 + 可复用角色 worker」的多智能体编排，让复杂项目有稳定的组织架构，而不是把所有事塞进一个会话。

![status](https://img.shields.io/badge/status-local--production-blue) ![license](https://img.shields.io/badge/license-MIT-green) ![dsh](https://img.shields.io/badge/dsh-%E2%89%A50.2.2--rc.1-lightgrey)

---

## 中文

### 为什么做这个

DSH 的插件生态里，大多数插件解决的是「加一个工具」或「加一个界面」。当一个人同时维护多个项目、多个工作区时，真正缺的是**组织层**：

- 每个工作区应该有一个懂上下文的常驻负责人（工头）；
- 执行应该由可复用的角色 worker 完成，而不是一次性子代理；
- 长任务必须异步跑，且**一个任务一个会话**——否则不相关的任务会互相污染上下文；
- 结果稳定，靠的是并发、CPU、成本的**治理机制**，不是提示词里写「请谨慎」；
- 需要升级到更强模型做深度分析时，按需调用，而不是全程用贵模型。

本插件就是这一层。

### 架构

```
Channel / GUI
  └─ Router（通道会话，read-only）
        │ 只做：闲聊判断、选工作区、转发、回传
        ├─ task_delegate ──► 任务 Worker（一任务一会话，独立上下文）
        └─ Foreman（每个工作区 1 个，常驻，read-only）
              ├─ ask_pro ──► 更强模型子代（只读、纯文本）
              ├─ worker_assign ──► 角色 Worker（按角色复用，flash，执行）
              │       └─ subagent（≤1，不能再派）
              └─ foreman_consult / foreman_assign（跨工作区，写操作需批准）
```

| 角色 | 默认权限 | 职责 | 生命周期 |
|---|---|---|---|
| Router | read-only | 判断闲聊/非闲聊、转发、汇总 | 通道会话本身 |
| 任务 Worker | 可配置 | 一个任务一次执行 | 任务结束即归档 |
| Foreman（工头） | read-only | 理解工作区、做计划、管理角色 worker | 每工作区常驻 |
| 角色 Worker | 可配置 | 按角色（backend/docs/test…）执行 | 同角色复用，最多 6 个 |
| PRO 子代 | read-only | 仅由 `ask_pro` 按需调用 | 一次性 |

### 暴露的能力

**工具（20 个）**

| 分组 | 工具 |
|---|---|
| 任务 | `task_delegate` `task_continue` `task_status` `task_stop` `task_progress` `task_recall` |
| 工头 | `foreman_call` `foreman_consult` `foreman_assign` `worker_assign` `worker_list` |
| 会话/上下文 | `session_list` `session_archive` `context_usage` `preset_status` `answer_question` |
| 通道 | `wechat_push` `send_file` `attachment_read` |
| 账户 | `account_balance` |

**命令**：`/task`（确定性列出/停止任务）、`/foreman`（创建或恢复当前工作区工头）。

`attachment_read` / `send_file` / `wechat_push` 需要本机装了微信通道插件并已登录；其余功能不依赖任何通道。

### 安装

```bash
git clone https://github.com/nickname-debug/dsh-superagent-router.git
dsh plugin add ./dsh-superagent-router
```

安装后在 GUI 或任意通道里：

1. 输入 `/foreman` 创建当前工作区的工头；
2. 把任务丢给工头：它会计划、派角色 worker，并在完成后回报；
3. 多工作区任务会先反问你以哪个工作区为主。

> 插件版本与 DSH 版本绑定（`engines.dsh`）。当前在 DSH Desktop 0.2.2 / 0.3.0-rc 系列上验证过。

### 配置（关键项）

完整默认值见 [cordis.patch.yml](./cordis.patch.yml)。

```yaml
- insert:
    - id: superagent-router
      name: 'dsh-superagent-router'
      config:
        workerPreset: standard        # 换成你自己的 agent preset
        foremanPreset: standard
        foremanPermission: read-only
        roleWorkerPermission: danger-full-access
        maxRoleWorkers: 6             # 每工作区角色池上限
        maxConcurrentTasks: 2         # 单工作区同时运行的 worker
        dedupeWindowMs: 600000        # 10 分钟内同任务指纹去重
        cpuGuard: true                # >65% 停派，<45% 恢复
        peakGuard: true               # 峰时排队，最多推迟 4h
        managedWorkspaces: []         # 空 = 所有工作区；填根路径则只托管这些
        workspaceHints: {}            # 关键词 → 工作区，先于模型判定
```

### 关键设计

1. **一任务一 Worker**：任务越多、上下文越长，越不能共享会话。曾有一个常驻 worker 被塞进 31 个任务、单条上下文 5.5 MB，直接破坏了隔离。
2. **Router 克制**：Router 只有分类与转发职责。用 4,946 条历史消息做过基准：确定性规则层 95.9% / 0 ms，本地 0.5B 模型 89.3% / 566 ms——所以路由不交给小模型，也不用它做复杂决策。
3. **决策协议**：worker 需要人类/工头拍板时，输出 `[ASK_FOREMAN]` 并结束本轮，而不是猜着往下走；工头答复后由 `answer_question` 续跑。
4. **护栏而非提醒**：身份判定（子代理不能派 worker）+ 并发上限 + 指纹去重 + 归档保留最近 10 个，构成「不繁殖 → 不堆积 → 可清理」闭环。
5. **权限分层**：规划角色一律只读，执行角色才给写权限；跨工作区写操作必须用户显式批准（`approvedWorkspaces`）。

### 已知限制

- 异步队列是内存态，插件重启会丢排队任务（会话与台账不丢）；
- 工头/worker 上下文随任务增长，建议配合 compaction；
- 跨区写审批用启发式动词判断，复杂表述可能误判；
- `send_file` 的文本转 PDF 需要本机 Python（markdown / PyMuPDF）与 Edge。

### 安全

- 不内置任何账号、token、凭据；不采集遥测；
- 所有状态写在 `stateDir` 下，不直接编辑 `~/.dsh` 的会话文件；
- 默认只读规划、按需授权执行。

## English

`dsh-superagent-router` adds an organisation layer to DeepSeek Harness. A channel session acts as a **Router** (classify and relay, read-only). Each workspace can host a persistent **Foreman** (plans, read-only) that dispatches to **role workers** (reusable, executing) or to a one-session-per-task **Worker** — the only construct that guarantees context isolation between unrelated tasks.

It ships 20 model-callable tools, DAG dependencies between tasks, an `[ASK_FOREMAN]` decision protocol, CPU and peak-hour governors, fan-out guards (concurrency, fingerprint dedupe, session archiving) and an optional WeChat relay. Everything is a Cordis plugin: no DSH source changes, no separate service.

## License

MIT
