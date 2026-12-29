import fs from 'node:fs';
import path from 'node:path';
import { getCodexHome } from './catalog.mjs';

export function getThreadStorePath(codexHome = getCodexHome()) {
  return path.join(codexHome, 'context-controller', 'threads.json');
}

export function readThreadOverrides(codexHome = getCodexHome()) {
  const storePath = getThreadStorePath(codexHome);
  try {
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data;
    }
  } catch {}
  return {};
}

export function saveThreadOverride(codexHome, threadId, entry) {
  if (!threadId || typeof threadId !== 'string') {
    throw new Error('缺少有效的 threadId。');
  }
  const storePath = getThreadStorePath(codexHome);
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const current = readThreadOverrides(codexHome);
  current[threadId] = {
    ...(current[threadId] || {}),
    ...entry,
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, storePath);
  return current[threadId];
}

export function deleteThreadOverride(codexHome, threadId) {
  const storePath = getThreadStorePath(codexHome);
  const current = readThreadOverrides(codexHome);
  if (!Object.prototype.hasOwnProperty.call(current, threadId)) return false;
  delete current[threadId];
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, storePath);
  return true;
}

/**
 * Read-only tail scan of a Codex session JSONL rollout file to inspect the latest token_count event.
 * Clean-room implementation inspired by MIT-licensed Codex-Monitor.
 */
export function readRolloutTokenTelemetry(rolloutPath, maxBytes = 1024 * 1024) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return null;
  let fd;
  try {
    const stat = fs.statSync(rolloutPath);
    const readSize = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    fd = fs.openSync(rolloutPath, 'r');
    fs.readSync(fd, buffer, 0, readSize, startOffset);
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.includes('token_count')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const info = row?.payload?.info || row?.info;
      if (!info || typeof info !== 'object') continue;
      const last = info.last_token_usage || info.last || null;
      const total = info.total_token_usage || info.total || null;
      return {
        lastContextWindow: Number.isInteger(info.model_context_window) ? info.model_context_window : null,
        lastInputTokens: Number.isInteger(last?.input_tokens) ? last.input_tokens : null,
        lastCachedInputTokens: Number.isInteger(last?.cached_input_tokens) ? last.cached_input_tokens : null,
        totalTokens: Number.isInteger(total?.total_tokens) ? total.total_tokens : null,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * List recent non-archived threads read-only from Codex state_5.sqlite (via built-in node:sqlite).
 * Falls back cleanly to session_index.jsonl if SQLite is unavailable.
 */
export async function listRecentThreads(codexHome = getCodexHome(), limit = 25) {
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const uri = `file:${dbPath.replace(/\\/g, '/')}?mode=ro&immutable=1`;
      db = new DatabaseSync(uri, { readOnly: true });
      const stmt = db.prepare(
        'SELECT id, title, name, cwd, model, tokens_used, rollout_path, updated_at, history_mode FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT ?'
      );
      const rows = stmt.all(limit);
      return rows.map((row) => ({
        id: row.id,
        title: row.name || row.title || row.id.slice(0, 8),
        cwd: row.cwd || null,
        model: row.model || null,
        tokensUsed: Number.isInteger(row.tokens_used) ? row.tokens_used : 0,
        rolloutPath: row.rollout_path || null,
        updatedAt: row.updated_at || null,
        historyMode: row.history_mode || null,
      }));
    } catch {
      // Fall through to session_index.jsonl fallback
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  const indexPath = path.join(codexHome, 'session_index.jsonl');
  if (!fs.existsSync(indexPath)) return [];
  try {
    const lines = fs.readFileSync(indexPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const items = [];
    for (let i = lines.length - 1; i >= 0 && items.length < limit; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj?.id) {
          items.push({
            id: obj.id,
            title: obj.thread_name || obj.title || obj.id.slice(0, 8),
            cwd: obj.cwd || null,
            model: obj.model || null,
            tokensUsed: 0,
            rolloutPath: null,
            updatedAt: obj.updated_at || null,
            historyMode: null,
          });
        }
      } catch {}
    }
    return items;
  } catch {
    return [];
  }
}

export function buildResumeCommand(threadId, overrides = {}) {
  const parts = ['codex', 'resume', threadId];
  if (overrides.model_context_window !== null && overrides.model_context_window !== undefined) {
    parts.push('-c', `model_context_window=${overrides.model_context_window}`);
  }
  if (overrides.model_auto_compact_token_limit !== null && overrides.model_auto_compact_token_limit !== undefined) {
    parts.push('-c', `model_auto_compact_token_limit=${overrides.model_auto_compact_token_limit}`);
  }
  if (overrides.model_auto_compact_token_limit_scope) {
    parts.push('-c', `model_auto_compact_token_limit_scope="${overrides.model_auto_compact_token_limit_scope}"`);
  }
  return parts.join(' ');
}
