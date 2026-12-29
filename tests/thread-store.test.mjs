import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPresets } from '../plugins/context-controller/src/catalog.mjs';
import {
  buildResumeCommand,
  deleteThreadOverride,
  readRolloutTokenTelemetry,
  readThreadOverrides,
  saveThreadOverride,
} from '../plugins/context-controller/src/thread-store.mjs';

test('buildPresets builds 272K / 500K / 872K / default with accurate 95% usable tokens', () => {
  const presets = buildPresets({ contextWindow: 272000, maxContextWindow: 872000, effectivePercent: 95 });
  assert.deepEqual(presets.map((p) => p.label), ['272K', '500K', '872K', '模型默认']);
  assert.equal(presets[0].usableTokens, 258400);
  assert.equal(presets[1].usableTokens, 475000);
  assert.equal(presets[2].usableTokens, 828400);
  assert.equal(presets[3].tokens, null);
});

test('thread override store CRUD works cleanly', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-store-'));
  try {
    assert.deepEqual(readThreadOverrides(home), {});
    saveThreadOverride(home, 't-1', { model_context_window: 500000 });
    assert.equal(readThreadOverrides(home)['t-1'].model_context_window, 500000);
    assert.equal(buildResumeCommand('t-1', { model_context_window: 500000 }), 'codex resume t-1 -c model_context_window=500000');
    assert.equal(deleteThreadOverride(home, 't-1'), true);
    assert.deepEqual(readThreadOverrides(home), {});
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('readRolloutTokenTelemetry extracts latest token_count event from JSONL tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-jsonl-'));
  const file = path.join(dir, 'session.jsonl');
  try {
    const lines = [
      JSON.stringify({ type: 'other', payload: {} }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 258400, last_token_usage: { input_tokens: 1000, cached_input_tokens: 800 }, total_token_usage: { total_tokens: 1200 } } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 828400, last_token_usage: { input_tokens: 2000, cached_input_tokens: 1900 }, total_token_usage: { total_tokens: 3500 } } } }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    const telemetry = readRolloutTokenTelemetry(file);
    assert.equal(telemetry.lastContextWindow, 828400);
    assert.equal(telemetry.lastInputTokens, 2000);
    assert.equal(telemetry.lastCachedInputTokens, 1900);
    assert.equal(telemetry.totalTokens, 3500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
