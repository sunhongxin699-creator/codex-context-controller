import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatTokens } from './validator.mjs';

export const STANDARD_PRESETS = [
  { id: '272k', label: '272K', tokens: 272_000 },
  { id: '500k', label: '500K', tokens: 500_000 },
  { id: '872k', label: '872K', tokens: 872_000 },
];

export function getCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function findNewestWindowsAppsCodex() {
  if (process.platform !== 'win32') return null;
  const root = 'C:\\Program Files\\WindowsApps';
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('OpenAI.Codex_'))
      .map((d) => path.join(root, d.name, 'app', 'resources', 'codex.exe'))
      .filter((p) => {
        try { return fs.statSync(p).isFile(); } catch { return false; }
      });
    if (entries.length === 0) return null;
    entries.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return entries[0];
  } catch {
    return null;
  }
}

export function findCodexBinary() {
  const explicit = process.env.CODEX_APP_RUNTIME_CLI_PATH || process.env.CODEX_CLI_PATH;
  if (explicit && fs.existsSync(explicit)) return explicit;

  const winApps = findNewestWindowsAppsCodex();
  if (winApps) return winApps;

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const binRoot = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      const bins = fs.readdirSync(binRoot)
        .map((sub) => path.join(binRoot, sub, 'codex.exe'))
        .filter((p) => fs.existsSync(p))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      if (bins.length > 0) return bins[0];
    } catch {}
  }

  return 'codex';
}

export function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    slug: raw.slug || raw.id || '',
    displayName: raw.display_name || raw.displayName || raw.slug || '',
    contextWindow: Number.isInteger(raw.context_window) ? raw.context_window : null,
    maxContextWindow: Number.isInteger(raw.max_context_window) ? raw.max_context_window : null,
    effectivePercent: Number.isInteger(raw.effective_context_window_percent)
      ? raw.effective_context_window_percent
      : 95,
    supportsExperimentalContext: Boolean(raw.supports_experimental_context),
    visibility: raw.visibility || 'list',
  };
}

export function loadModelsCatalog(codexHome = getCodexHome()) {
  const cachePath = path.join(codexHome, 'models_cache.json');
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.models) ? raw.models : []);
    return {
      source: 'models_cache.json',
      models: list.map(normalizeModelEntry).filter(Boolean),
    };
  } catch {}

  const bin = findCodexBinary();
  try {
    const out = execFileSync(bin, ['debug', 'models', '--bundled'], {
      encoding: 'utf8',
      timeout: 6000,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: bin === 'codex' && process.platform === 'win32',
    });
    const raw = JSON.parse(out);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.models) ? raw.models : []);
    return {
      source: 'bundled',
      models: list.map(normalizeModelEntry).filter(Boolean),
    };
  } catch {
    return { source: 'none', models: [] };
  }
}

export function getModelInfo(models, slug) {
  if (!slug || !Array.isArray(models)) return null;
  return models.find((m) => m.slug === slug) || null;
}

/**
 * Build the dynamic context window preset list for the UI.
 * Matches: 272K / 500K / 872K / 模型默认 (and adapts automatically if a model advertises a higher max).
 */
export function buildPresets(modelInfo) {
  const max = Number.isInteger(modelInfo?.maxContextWindow) ? modelInfo.maxContextWindow : null;
  const defaultWindow = Number.isInteger(modelInfo?.contextWindow) ? modelInfo.contextWindow : null;
  const percent = Number.isInteger(modelInfo?.effectivePercent) ? modelInfo.effectivePercent : 95;

  const base = STANDARD_PRESETS.map((p) => ({ ...p }));
  if (max !== null && max > 872_000) {
    base.push({ id: `max-${max}`, label: formatTokens(max), tokens: max });
  }

  const presets = base.map((item) => {
    const supported = max === null ? true : item.tokens <= max;
    const effective = Math.floor((Math.min(item.tokens, max ?? item.tokens) * percent) / 100);
    return {
      id: item.id,
      label: item.label,
      tokens: item.tokens,
      usableTokens: effective,
      usableLabel: formatTokens(effective),
      supported,
      isModelDefault: defaultWindow !== null && item.tokens === defaultWindow,
    };
  });

  const defaultUsable = defaultWindow !== null ? Math.floor((defaultWindow * percent) / 100) : null;
  presets.push({
    id: 'default',
    label: '模型默认',
    tokens: null,
    usableTokens: defaultUsable,
    usableLabel: defaultUsable !== null ? formatTokens(defaultUsable) : '默认',
    supported: true,
    isModelDefault: true,
  });

  return presets;
}
