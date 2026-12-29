import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CONTEXT_KEYS = [
  'model_context_window',
  'model_auto_compact_token_limit',
  'model_auto_compact_token_limit_scope',
];

const UTF8_BOM = '\uFEFF';

function computeRevision(rawText) {
  return crypto.createHash('sha256').update(rawText ?? '', 'utf8').digest('hex').slice(0, 16);
}

function findFirstTableLineIndex(lines) {
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[[^\]]+\](\s*#.*)?$/.test(trimmed)) {
      return i;
    }
  }
  return lines.length;
}

function parseRootKeyValue(line) {
  const match = line.match(/^(\s*)([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
  if (!match) return null;
  const key = match[2];
  let valueRaw = match[3].trim();
  // Strip trailing comment if not inside quotes
  if (valueRaw.startsWith('"')) {
    const endQuote = valueRaw.indexOf('"', 1);
    if (endQuote !== -1) {
      return { key, value: valueRaw.slice(1, endQuote), raw: valueRaw.slice(0, endQuote + 1) };
    }
  } else if (valueRaw.startsWith("'")) {
    const endQuote = valueRaw.indexOf("'", 1);
    if (endQuote !== -1) {
      return { key, value: valueRaw.slice(1, endQuote), raw: valueRaw.slice(0, endQuote + 1) };
    }
  } else {
    const hashIdx = valueRaw.indexOf('#');
    if (hashIdx !== -1) valueRaw = valueRaw.slice(0, hashIdx).trim();
    if (/^\d+$/.test(valueRaw)) {
      return { key, value: Number(valueRaw), raw: valueRaw };
    }
    return { key, value: valueRaw, raw: valueRaw };
  }
  return { key, value: valueRaw, raw: valueRaw };
}

function formatTomlValue(value) {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  throw new Error(`不支持的 TOML 值类型：${typeof value}`);
}

/**
 * Read only top-level (root) context settings from a Codex config.toml file.
 */
export function readRootContextSettings(filePath) {
  let exists = false;
  let rawBytes = null;
  try {
    rawBytes = fs.readFileSync(filePath);
    exists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const rawWithBom = exists ? rawBytes.toString('utf8') : '';
  const hasBom = rawWithBom.startsWith(UTF8_BOM);
  const rawText = hasBom ? rawWithBom.slice(1) : rawWithBom;
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
  const tableIdx = findFirstTableLineIndex(lines);

  const values = {
    model: null,
    model_context_window: null,
    model_auto_compact_token_limit: null,
    model_auto_compact_token_limit_scope: null,
  };

  for (let i = 0; i < tableIdx; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const kv = parseRootKeyValue(lines[i]);
    if (kv && Object.prototype.hasOwnProperty.call(values, kv.key)) {
      values[kv.key] = kv.value;
    }
  }

  return {
    filePath,
    exists,
    hasBom,
    eol,
    rawText,
    revision: computeRevision(rawWithBom),
    ...values,
  };
}

function acquireLock(lockPath, timeoutMs = 3000) {
  const start = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      fs.closeSync(fd);
      return () => {
        try { fs.unlinkSync(lockPath); } catch {}
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 15_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() - start > timeoutMs) {
        throw new Error('配置文件正在被其他进程修改，请稍后重试。');
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/**
 * Atomically update ONLY the root context keys in config.toml, preserving BOM, CRLF/LF, comments, and all [tables].
 */
export function updateRootContextSettings(filePath, patch, expectedRevision = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lockPath = path.join(path.dirname(filePath), '.context-controller.lock');
  const release = acquireLock(lockPath);

  try {
    const before = readRootContextSettings(filePath);
    if (expectedRevision && before.revision !== expectedRevision) {
      throw new Error('配置文件在预览后已被外部修改，请刷新状态后重试。');
    }

    const lines = before.rawText.length === 0 ? [] : before.rawText.split(/\r?\n/);
    let tableIdx = findFirstTableLineIndex(lines);

    for (const key of CONTEXT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const newVal = patch[key];
      const existingIndices = [];
      for (let i = 0; i < tableIdx; i++) {
        const kv = parseRootKeyValue(lines[i]);
        if (kv && kv.key === key) existingIndices.push(i);
      }

      if (newVal === null || newVal === undefined) {
        // Delete in reverse order so indices stay valid
        for (let j = existingIndices.length - 1; j >= 0; j--) {
          lines.splice(existingIndices[j], 1);
          tableIdx--;
        }
      } else {
        const rendered = `${key} = ${formatTomlValue(newVal)}`;
        if (existingIndices.length > 0) {
          lines[existingIndices[0]] = rendered;
          for (let j = existingIndices.length - 1; j >= 1; j--) {
            lines.splice(existingIndices[j], 1);
            tableIdx--;
          }
        } else {
          // Insert right before the first [table] (or before trailing blank lines prior to [table])
          let insertAt = tableIdx;
          while (insertAt > 0 && lines[insertAt - 1].trim() === '') {
            insertAt--;
          }
          lines.splice(insertAt, 0, rendered);
          tableIdx++;
        }
      }
    }

    const body = lines.join(before.eol);
    const finalText = (before.hasBom ? UTF8_BOM : '') + body + (body.length > 0 && !body.endsWith(before.eol) ? before.eol : '');
    const beforeFull = (before.hasBom ? UTF8_BOM : '') + before.rawText;
    const changed = finalText !== beforeFull;

    if (changed) {
      const tmpPath = path.join(
        path.dirname(filePath),
        `.context-controller-${process.pid}-${Date.now()}.tmp`
      );
      fs.writeFileSync(tmpPath, finalText, 'utf8');
      try {
        fs.renameSync(tmpPath, filePath);
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
      }
    }

    const after = readRootContextSettings(filePath);
    return {
      filePath,
      changed,
      before: {
        exists: before.exists,
        revision: before.revision,
        model_context_window: before.model_context_window,
        model_auto_compact_token_limit: before.model_auto_compact_token_limit,
        model_auto_compact_token_limit_scope: before.model_auto_compact_token_limit_scope,
      },
      after: {
        exists: after.exists,
        revision: after.revision,
        model_context_window: after.model_context_window,
        model_auto_compact_token_limit: after.model_auto_compact_token_limit,
        model_auto_compact_token_limit_scope: after.model_auto_compact_token_limit_scope,
      },
    };
  } finally {
    release();
  }
}

export function normalizeFsPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let cleaned = inputPath.replace(/^\\\\\?\\/, '');
  let resolved = path.resolve(cleaned);
  const root = path.parse(resolved).root;
  if (resolved.length > root.length) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Scan `[projects.'...']` and `[projects."..."]` tables in ~/.codex/config.toml for `trust_level = "trusted"`.
 */
export function readTrustedProjects(globalConfigPath) {
  const settings = readRootContextSettings(globalConfigPath);
  if (!settings.exists || !settings.rawText) return [];
  const lines = settings.rawText.split(/\r?\n/);
  const trusted = [];
  let currentPath = null;
  let currentTrusted = false;

  const flush = () => {
    if (currentPath !== null && currentTrusted) {
      trusted.push({
        rawPath: currentPath,
        normalizedPath: normalizeFsPath(currentPath),
      });
    }
    currentPath = null;
    currentTrusted = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const headerSingle = trimmed.match(/^\[projects\.'([^']*)'\](\s*#.*)?$/);
    const headerDouble = !headerSingle ? trimmed.match(/^\[projects\.("(?:\\.|[^"\\])*")\](\s*#.*)?$/) : null;
    if (headerSingle) {
      flush();
      currentPath = headerSingle[1];
      continue;
    }
    if (headerDouble) {
      flush();
      try {
        currentPath = JSON.parse(headerDouble[1]);
      } catch {
        currentPath = null;
      }
      continue;
    }
    if (/^\[[^\]]+\](\s*#.*)?$/.test(trimmed)) {
      flush();
      continue;
    }
    if (currentPath !== null && /^trust_level\s*=\s*("trusted"|'trusted')(\s*#.*)?$/.test(trimmed)) {
      currentTrusted = true;
    }
  }
  flush();
  return trusted;
}

/**
 * Check whether `projectCwd` is marked `trust_level = "trusted"` (exact or trusted parent directory).
 */
export function checkProjectTrust(globalConfigPath, projectCwd) {
  const targetNorm = normalizeFsPath(projectCwd);
  if (!targetNorm) return { trusted: false, exactMatch: false, matchedPath: null };
  const list = readTrustedProjects(globalConfigPath);
  for (const item of list) {
    if (item.normalizedPath === targetNorm) {
      return { trusted: true, exactMatch: true, matchedPath: item.rawPath };
    }
  }
  for (const item of list) {
    const sep = path.sep;
    const prefix = item.normalizedPath.endsWith(sep) ? item.normalizedPath : item.normalizedPath + sep;
    if (targetNorm.startsWith(prefix)) {
      return { trusted: true, exactMatch: false, matchedPath: item.rawPath };
    }
  }
  return { trusted: false, exactMatch: false, matchedPath: null };
}

/**
 * Safely append `[projects.'<cwd>']\ntrust_level = "trusted"` to ~/.codex/config.toml if not already trusted.
 */
export function ensureProjectTrusted(globalConfigPath, projectCwd) {
  const resolved = path.resolve(String(projectCwd).replace(/^\\\\\?\\/, ''));
  fs.mkdirSync(path.dirname(globalConfigPath), { recursive: true });
  const lockPath = path.join(path.dirname(globalConfigPath), '.context-controller.lock');
  const release = acquireLock(lockPath);
  try {
    const existing = checkProjectTrust(globalConfigPath, resolved);
    if (existing.exactMatch) {
      return { changed: false, alreadyTrusted: true, filePath: globalConfigPath, trustedPath: resolved };
    }
    const before = readRootContextSettings(globalConfigPath);
    const keyExpr = resolved.includes("'") ? JSON.stringify(resolved) : `'${resolved}'`;
    const section = `[projects.${keyExpr}]${before.eol}trust_level = "trusted"${before.eol}`;
    const separator = before.rawText.length === 0
      ? ''
      : before.rawText.endsWith(before.eol + before.eol)
        ? ''
        : before.rawText.endsWith(before.eol)
          ? before.eol
          : before.eol + before.eol;
    const finalText = (before.hasBom ? UTF8_BOM : '') + before.rawText + separator + section;
    const tmpPath = path.join(path.dirname(globalConfigPath), `.context-controller-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(tmpPath, finalText, 'utf8');
    try {
      fs.renameSync(tmpPath, globalConfigPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
    return { changed: true, alreadyTrusted: false, filePath: globalConfigPath, trustedPath: resolved };
  } finally {
    release();
  }
}
