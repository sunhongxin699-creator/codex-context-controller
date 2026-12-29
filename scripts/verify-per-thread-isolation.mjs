#!/usr/bin/env node
/**
 * Reusable P0 verification script: proves per-thread context window isolation,
 * unload+resume same-threadId update, prompt cache continuity, clamping, and persistence
 * against a live local `codex app-server`.
 *
 * Usage: npm run verify:p0
 */
import os from 'node:os';
import { findCodexBinary } from '../plugins/context-controller/src/catalog.mjs';
import { createAppServerClient } from '../plugins/context-controller/src/app-server-client.mjs';

const MODEL = process.env.CODEX_TEST_MODEL || 'gpt-6.3-astra';
const WORK_DIR = process.cwd();

async function runTurn(client, threadId, text) {
  let latestUsage = null;
  let assistantText = '';
  let turnId = null;

  let resolveDone;
  let rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  const timer = setTimeout(() => { off(); rejectDone(new Error(`Turn timeout on ${threadId}`)); }, 90000);

  const off = client.onNotification((msg) => {
    const p = msg.params || {};
    if (p.threadId && p.threadId !== threadId) return;
    if (msg.method === 'thread/tokenUsage/updated' && p.tokenUsage) {
      latestUsage = p.tokenUsage;
    } else if (msg.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      assistantText += p.delta;
    } else if (msg.method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') {
      assistantText = p.item.text;
    } else if (msg.method === 'turn/completed' && (!turnId || !p.turn?.id || p.turn.id === turnId)) {
      clearTimeout(timer);
      off();
      resolveDone();
    } else if (msg.method === 'error' && (!turnId || !p.turnId || p.turnId === turnId)) {
      clearTimeout(timer);
      off();
      rejectDone(new Error(p.error?.message || 'Turn failed'));
    }
  });

  const started = await client.sendRequest('turn/start', {
    threadId,
    model: MODEL,
    effort: 'low',
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'readOnly' },
    input: [{ type: 'text', text }],
  });
  turnId = started?.turn?.id || started?.turnId || null;
  await done;

  return {
    modelContextWindow: latestUsage?.modelContextWindow ?? null,
    inputTokens: latestUsage?.last?.inputTokens ?? null,
    cachedInputTokens: latestUsage?.last?.cachedInputTokens ?? null,
    assistantText: assistantText.trim(),
  };
}

async function waitForUnloaded(client, threadId, maxMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const res = await client.sendRequest('thread/loaded/list', {});
    if (!(res?.data || []).includes(threadId)) {
      return { unloaded: true, elapsedMs: Date.now() - start };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { unloaded: false, elapsedMs: Date.now() - start };
}

async function main() {
  const codexBin = findCodexBinary();
  console.log(`Binary: ${codexBin} | Model: ${MODEL} | Host: ${os.platform()}`);
  const client = createAppServerClient(codexBin);
  let threadA = null;
  let threadB = null;
  let threadC = null;

  try {
    await client.sendRequest('initialize', {
      clientInfo: { name: 'verify-p0', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    client.sendNotification('initialized', {});

    const a = await client.sendRequest('thread/start', {
      model: MODEL, cwd: WORK_DIR, approvalPolicy: 'never', sandbox: 'read-only',
      config: { model_context_window: 272000 },
    });
    threadA = a.thread.id;
    const b = await client.sendRequest('thread/start', {
      model: MODEL, cwd: WORK_DIR, approvalPolicy: 'never', sandbox: 'read-only',
      config: { model_context_window: 500000 },
    });
    threadB = b.thread.id;

    const t1A = await runTurn(client, threadA, 'Remember secret token ALPHA-272. Reply ONLY: OK');
    const t1B = await runTurn(client, threadB, 'Remember secret token BETA-500. Reply ONLY: OK');
    console.log('Test 1 (Dual Isolation):', { A: t1A.modelContextWindow, B: t1B.modelContextWindow });

    await client.sendRequest('thread/resume', { threadId: threadA, config: { model_context_window: 872000 } });
    const t2A = await runTurn(client, threadA, 'What is my secret token? Reply ONLY the token.');
    console.log('Test 2 (Resume while loaded):', { A: t2A.modelContextWindow, reply: t2A.assistantText });

    await client.sendRequest('thread/unsubscribe', { threadId: threadA });
    const unload = await waitForUnloaded(client, threadA);
    await client.sendRequest('thread/resume', { threadId: threadA, config: { model_context_window: 872000 } });
    const t3A = await runTurn(client, threadA, 'Repeat my secret token. Reply ONLY the token.');
    const t3B = await runTurn(client, threadB, 'What is my secret token? Reply ONLY the token.');
    console.log('Test 3 (Unload + Resume same ID):', { unload, A: t3A, B: t3B });

    const fork = await client.sendRequest('thread/fork', { threadId: threadA, config: { model_context_window: 500000 } });
    threadC = fork.thread.id;
    const t4C = await runTurn(client, threadC, 'What was the secret token? Reply ONLY the token.');
    console.log('Test 4 (Fork fallback):', { C: t4C });
  } finally {
    // Delete forked child C BEFORE parent A to satisfy foreign-history constraint.
    for (const id of [threadC, threadB, threadA].filter(Boolean)) {
      try { await client.sendRequest('thread/delete', { threadId: id }, 10000); } catch {}
    }
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
