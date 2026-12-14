/** Durable plugin state: task/push/balance store and handoff digests. */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** taskId -> task record; loaded from <stateDir>/tasks.json on construction. */
export function createTaskStore({ stateDir, logger }) {
  const stateFile = join(stateDir, 'tasks.json');
  const tasks = new Map();
  const pendingPushes = [];
  const balanceState = { lastCheckAt: 0, lastWarnAt: 0, lastWarnText: '' };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (Array.isArray(parsed?.tasks)) {
      for (const task of parsed.tasks) {
        if (typeof task?.id === 'string') tasks.set(task.id, { ...task, routerAgent: undefined });
      }
    }
    if (Array.isArray(parsed?.pendingPushes)) {
      for (const item of parsed.pendingPushes) {
        if (typeof item?.text === 'string' && item.text.trim() !== '') pendingPushes.push(item);
      }
    }
    if (typeof parsed?.balance === 'object' && parsed.balance !== null) {
      balanceState.lastCheckAt = Number(parsed.balance.lastCheckAt ?? 0);
      balanceState.lastWarnAt = Number(parsed.balance.lastWarnAt ?? 0);
      balanceState.lastWarnText = typeof parsed.balance.lastWarnText === 'string' ? parsed.balance.lastWarnText : '';
    }
  } catch {
    /* first run */
  }

  const save = () => {
    try {
      mkdirSync(stateDir, { recursive: true });
      const snapshot = [...tasks.values()].slice(-200).map(({ routerAgent, ...rest }) => rest);
      writeFileSync(stateFile, JSON.stringify({ version: 1, tasks: snapshot, pendingPushes, balance: balanceState }, null, 2), 'utf8');
    } catch (error) {
      logger?.warn?.(`superagent-router: cannot persist tasks: ${String(error)}`);
    }
  };

  return { tasks, pendingPushes, balanceState, save };
}

/** peer -> handoff digest, loaded from <stateDir>/handoff.json on construction. */
export function createHandoffStore({ stateDir, logger }) {
  const handoffFile = join(stateDir, 'handoff.json');
  const state = { sessions: {} };
  try {
    const parsed = JSON.parse(readFileSync(handoffFile, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && parsed.sessions !== null && typeof parsed.sessions === 'object') {
      for (const [key, value] of Object.entries(parsed.sessions)) {
        if (typeof value?.digest === 'string' && value.digest.trim() !== '') {
          state.sessions[key] = { digest: value.digest, at: Number(value.at ?? 0), generation: Number(value.generation ?? 0) };
        }
      }
    }
  } catch {
    /* first run */
  }

  const save = () => {
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(handoffFile, JSON.stringify(state, null, 2), 'utf8');
    } catch (error) {
      logger?.warn?.(`superagent-router: cannot persist handoff: ${String(error)}`);
    }
  };

  return { state, save };
}
