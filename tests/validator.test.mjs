import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTokens, parseTokenInput, validateContextConfig } from '../plugins/context-controller/src/validator.mjs';

test('parseTokenInput parses integers, K/M suffixes, commas, and default', () => {
  assert.equal(parseTokenInput(null), null);
  assert.equal(parseTokenInput(''), null);
  assert.equal(parseTokenInput('default'), null);
  assert.equal(parseTokenInput('模型默认'), null);
  assert.equal(parseTokenInput(272000), 272000);
  assert.equal(parseTokenInput('272K'), 272000);
  assert.equal(parseTokenInput('500k'), 500000);
  assert.equal(parseTokenInput('1M'), 1000000);
  assert.equal(parseTokenInput('320,000'), 320000);
  assert.throws(() => parseTokenInput(0));
  assert.throws(() => parseTokenInput(-100));
  assert.throws(() => parseTokenInput('abc'));
});

test('validateContextConfig clamps above maxContextWindow and warns', () => {
  const res = validateContextConfig({
    windowTokens: '1M',
    modelInfo: { contextWindow: 272000, maxContextWindow: 872000, effectivePercent: 95 },
  });
  assert.equal(res.clamped, true);
  assert.equal(res.effectiveConfiguredWindow, 872000);
  assert.equal(res.effectiveUsableWindow, 828400);
  assert.equal(res.warnings.length, 1);
});

test('validateContextConfig validates minimum floor and auto-compaction settings', () => {
  assert.throws(() => validateContextConfig({ windowTokens: '10K' }));
  assert.throws(() => validateContextConfig({ windowTokens: '272K', autoCompactTokenLimit: '300K', modelInfo: { maxContextWindow: 872000 } }));
  assert.throws(() => validateContextConfig({ windowTokens: '272K', autoCompactScope: 'invalid' }));
  const ok = validateContextConfig({
    windowTokens: '500K',
    autoCompactTokenLimit: '420K',
    autoCompactScope: 'body_after_prefix',
    modelInfo: { contextWindow: 272000, maxContextWindow: 872000, effectivePercent: 95 },
  });
  assert.equal(ok.effectiveConfiguredWindow, 500000);
  assert.equal(ok.autoCompactTokenLimit, 420000);
  assert.equal(ok.autoCompactScope, 'body_after_prefix');
});

test('formatTokens formats neatly', () => {
  assert.equal(formatTokens(null), '模型默认');
  assert.equal(formatTokens(272000), '272K');
  assert.equal(formatTokens(258400), '258.4K');
  assert.equal(formatTokens(1000000), '1M');
});
