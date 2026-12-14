/** Pure text/path helpers shared by the plugin modules. */

/** Normalize a workspace or file path for comparison (case-insensitive, forward slashes). */
export function normalizePath(value) {
  return String(value ?? '')
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/g, '')
    .toLowerCase();
}

/** Clip text for a model-facing report and say how much was kept. */
export function clip(text, limit) {
  const value = String(text ?? '').trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n…（已截断，共 ${value.length} 字；worker 会话里保留完整输出）`;
}
