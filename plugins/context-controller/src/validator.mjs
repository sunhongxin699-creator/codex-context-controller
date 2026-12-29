/**
 * Clean-room parameter parsing and validation for Codex context window settings.
 */

export const MIN_CONTEXT_WINDOW = 16_000;
export const MIN_AUTO_COMPACT_LIMIT = 8_000;
export const VALID_AUTO_COMPACT_SCOPES = new Set(['total', 'body_after_prefix']);

/**
 * Format a token count cleanly (e.g. 272000 -> "272K", 258400 -> "258.4K").
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatTokens(value) {
  if (value === null || value === undefined) return '模型默认';
  if (!Number.isFinite(value) || value <= 0) return String(value);
  if (value >= 1_000_000 && value % 1_000_000 === 0) {
    return `${value / 1_000_000}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    const formatted = Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, '');
    return `${formatted}K`;
  }
  return String(value);
}

/**
 * Parse a user-supplied token input such as null, "", "default", 272000, "272K", "1M", "320,000".
 * @param {string | number | null | undefined} input
 * @returns {number | null}
 */
export function parseTokenInput(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    if (!Number.isInteger(input) || input <= 0 || input >= Number.MAX_SAFE_INTEGER) {
      throw new Error(`无效的 Token 数值：${input}（必须是正整数）`);
    }
    return input;
  }
  if (typeof input !== 'string') {
    throw new Error('Token 参数必须是数字、字符串或 null。');
  }

  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed === 'default' || trimmed === 'null' || trimmed === 'model default' || trimmed === '模型默认') {
    return null;
  }

  const compact = trimmed.replaceAll(',', '').replaceAll('_', '');
  const match = compact.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
  if (!match) {
    throw new Error(`无法解析 Token 数值 "${input}"，请使用正整数或 K/M 后缀（如 272K、500K、872K）。`);
  }

  const num = Number(match[1]);
  const suffix = match[2];
  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  const result = Math.round(num * multiplier);
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new Error(`Token 数值超出安全范围："${input}"`);
  }
  return result;
}

/**
 * Validate and optionally clamp context window & auto-compaction settings against model limits.
 */
export function validateContextConfig({
  windowTokens = null,
  autoCompactTokenLimit = null,
  autoCompactScope = null,
  modelInfo = null,
} = {}) {
  const warnings = [];
  const parsedWindow = parseTokenInput(windowTokens);
  const maxContextWindow = Number.isInteger(modelInfo?.maxContextWindow) ? modelInfo.maxContextWindow : null;
  const defaultContextWindow = Number.isInteger(modelInfo?.contextWindow) ? modelInfo.contextWindow : null;
  const effectivePercent = Number.isInteger(modelInfo?.effectivePercent) ? modelInfo.effectivePercent : 95;

  let effectiveConfiguredWindow = parsedWindow;
  let clamped = false;

  if (parsedWindow !== null) {
    if (parsedWindow < MIN_CONTEXT_WINDOW) {
      throw new Error(`上下文窗口不能小于 ${formatTokens(MIN_CONTEXT_WINDOW)}（当前输入：${formatTokens(parsedWindow)}）。`);
    }
    if (maxContextWindow !== null && parsedWindow > maxContextWindow) {
      effectiveConfiguredWindow = maxContextWindow;
      clamped = true;
      warnings.push(
        `请求值 ${formatTokens(parsedWindow)} 超过当前模型上限 ${formatTokens(maxContextWindow)}，后端会自动裁剪至 ${formatTokens(maxContextWindow)}。`
      );
    }
  }

  const baseForUsable = effectiveConfiguredWindow ?? defaultContextWindow;
  const effectiveUsableWindow = baseForUsable !== null
    ? Math.floor((baseForUsable * effectivePercent) / 100)
    : null;

  const parsedCompactLimit = parseTokenInput(autoCompactTokenLimit);
  if (parsedCompactLimit !== null) {
    if (parsedCompactLimit < MIN_AUTO_COMPACT_LIMIT) {
      throw new Error(`自动压缩阈值不能小于 ${formatTokens(MIN_AUTO_COMPACT_LIMIT)}。`);
    }
    if (baseForUsable !== null && parsedCompactLimit > baseForUsable) {
      throw new Error(
        `自动压缩阈值 ${formatTokens(parsedCompactLimit)} 不能大于当前窗口上限 ${formatTokens(baseForUsable)}。`
      );
    }
  }

  let normalizedScope = null;
  if (autoCompactScope !== null && autoCompactScope !== undefined && String(autoCompactScope).trim() !== '') {
    const scopeStr = String(autoCompactScope).trim();
    if (!VALID_AUTO_COMPACT_SCOPES.has(scopeStr)) {
      throw new Error(`无效的自动压缩作用域 "${scopeStr}"，可选值：total、body_after_prefix。`);
    }
    normalizedScope = scopeStr;
  }

  return {
    requestedWindow: parsedWindow,
    effectiveConfiguredWindow,
    maxContextWindow,
    defaultContextWindow,
    effectivePercent,
    effectiveUsableWindow,
    clamped,
    autoCompactTokenLimit: parsedCompactLimit,
    autoCompactScope: normalizedScope,
    warnings,
  };
}
