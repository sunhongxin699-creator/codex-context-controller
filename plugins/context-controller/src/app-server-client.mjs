import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { findCodexBinary } from './catalog.mjs';

export function createAppServerClient(codexBin = findCodexBinary()) {
  const isShell = codexBin === 'codex' && process.platform === 'win32';
  const proc = spawn(codexBin, ['app-server', '--stdio', '-c', 'thread_unload_delay_secs=0'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: isShell,
    env: process.env,
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  const stderrTail = [];

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }

    if (Object.prototype.hasOwnProperty.call(msg, 'id') && !Object.prototype.hasOwnProperty.call(msg, 'method')) {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          waiter.reject(new Error(`RPC error (${msg.error.code}): ${msg.error.message}`));
        } else {
          waiter.resolve(msg.result);
        }
      }
      return;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'method') && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      proc.stdin.write(JSON.stringify({
        id: msg.id,
        error: { code: -32601, message: `Unsupported server request: ${msg.method}` },
      }) + '\n');
      return;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'method')) {
      for (const fn of listeners) {
        try { fn(msg); } catch {}
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    for (const l of chunk.toString('utf8').split(/\r?\n/)) {
      if (l.trim()) {
        stderrTail.push(l.trim());
        if (stderrTail.length > 40) stderrTail.shift();
      }
    }
  });

  proc.on('exit', (code, signal) => {
    for (const [, waiter] of pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`app-server exited (code=${code}, signal=${signal})`));
    }
    pending.clear();
  });

  function sendRequest(method, params, timeoutMs = 45000) {
    const id = nextId++;
    const payload = params === undefined ? { id, method } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  function sendNotification(method, params = {}) {
    proc.stdin.write(JSON.stringify({ method, params }) + '\n');
  }

  function onNotification(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  async function close() {
    try { proc.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { proc.kill(); } catch {}
        resolve();
      }, 2000);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return { sendRequest, sendNotification, onNotification, close, stderrTail };
}

async function waitForUnloaded(client, threadId, maxMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const res = await client.sendRequest('thread/loaded/list', {});
    const ids = res?.data || [];
    if (!ids.includes(threadId)) {
      return { unloaded: true, elapsedMs: Date.now() - start };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { unloaded: false, elapsedMs: Date.now() - start };
}

/**
 * Unload (if loaded) and resume the exact same threadId with per-thread config overrides.
 * When liveTurn=true, sends a minimal 1-word read-only ping turn to confirm the backend's actual modelContextWindow.
 */
export async function verifyAndApplyThreadContext({
  codexBin = findCodexBinary(),
  threadId,
  model = null,
  configOverrides = {},
  liveTurn = false,
} = {}) {
  const client = createAppServerClient(codexBin);
  try {
    await client.sendRequest('initialize', {
      clientInfo: { name: 'codex-context-controller', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    client.sendNotification('initialized', {});

    try {
      await client.sendRequest('thread/unsubscribe', { threadId });
    } catch {}
    const unload = await waitForUnloaded(client, threadId, 6000);

    const resumeParams = { threadId };
    if (Object.keys(configOverrides).length > 0) {
      resumeParams.config = configOverrides;
    }
    const resumed = await client.sendRequest('thread/resume', resumeParams);

    if (!liveTurn) {
      return {
        threadId,
        mode: 'resume_only',
        unloaded: unload.unloaded,
        unloadElapsedMs: unload.elapsedMs,
        model: resumed?.model || model,
        verifiedContextWindow: null,
        lastInputTokens: null,
        lastCachedInputTokens: null,
      };
    }

    let latestUsage = null;
    let turnId = null;
    let resolveDone;
    let rejectDone;
    const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
    const timer = setTimeout(() => { off(); rejectDone(new Error('验证 turn 超时。')); }, 60000);

    const off = client.onNotification((msg) => {
      const p = msg.params || {};
      if (p.threadId && p.threadId !== threadId) return;
      if (msg.method === 'thread/tokenUsage/updated' && p.tokenUsage) {
        latestUsage = p.tokenUsage;
      } else if (msg.method === 'turn/completed' && (!turnId || !p.turn?.id || p.turn.id === turnId)) {
        clearTimeout(timer);
        off();
        resolveDone();
      } else if (msg.method === 'error' && (!turnId || !p.turnId || p.turnId === turnId)) {
        clearTimeout(timer);
        off();
        rejectDone(new Error(p.error?.message || '验证 turn 失败'));
      }
    });

    const started = await client.sendRequest('turn/start', {
      threadId,
      ...(model ? { model } : {}),
      effort: 'low',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly' },
      input: [{ type: 'text', text: 'Context window verification ping. Reply ONLY: OK' }],
    });
    turnId = started?.turn?.id || started?.turnId || null;
    await done;

    const inputTokens = latestUsage?.last?.inputTokens ?? null;
    const cachedInputTokens = latestUsage?.last?.cachedInputTokens ?? null;
    return {
      threadId,
      mode: 'live_turn',
      unloaded: unload.unloaded,
      unloadElapsedMs: unload.elapsedMs,
      model: resumed?.model || model,
      verifiedContextWindow: latestUsage?.modelContextWindow ?? null,
      lastInputTokens: inputTokens,
      lastCachedInputTokens: cachedInputTokens,
      cacheHitRate: inputTokens && cachedInputTokens !== null
        ? Math.round((cachedInputTokens / inputTokens) * 1000) / 10
        : null,
    };
  } finally {
    await client.close();
  }
}
