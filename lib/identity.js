/** Session-id prefixes and one place that decides what an agent is. */

export const WORKER_PREFIX = 'sa-worker-';

/** A session created by this plugin as a worker. */
export const isWorkerAgent = (agent) => String(agent?.id ?? '').startsWith(WORKER_PREFIX);

/**
 * One place that decides what an agent is:
 * router | foreman | worker | pro | child | other.
 * Delegation depth wins over everything: a subagent child is never a Router.
 * The recorded preset covers GUI-created sessions (their id carries no prefix).
 */
export const sessionKindOf = (agent, presetOverride) => {
  const id = String(agent?.id ?? '');
  const depth = Number(agent?.session?.header?.delegationDepth ?? 0);
  if (depth > 0) return 'child';
  const preset = String(presetOverride ?? agent?.session?.header?.agentPreset ?? '');
  if (id.startsWith('channel-') || preset === 'si-router') return 'router';
  if (preset === 'si-pro-advisor') return 'pro';
  if (preset === 'si-worker-sub') return 'child';
  if (preset.startsWith('si-foreman')) return 'foreman';
  if (preset.startsWith('si-worker')) return 'worker';
  if (id.startsWith(WORKER_PREFIX)) return 'worker';
  if (id.startsWith('foreman-')) return 'foreman';
  return 'other';
};

/** A chat-channel Router session (WeChat peer conversation). */
export const isChannelSession = (agent) => String(agent?.id ?? '').startsWith('channel-');

/** Team orchestration tools belong to the Router/Lead; executors never get them. */
export const TEAM_TOOLS = new Set([
  'spawn_teammate', 'send_message', 'interrupt_agent', 'wait_agent', 'list_agents',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
]);
