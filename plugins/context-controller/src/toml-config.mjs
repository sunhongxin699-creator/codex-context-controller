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
