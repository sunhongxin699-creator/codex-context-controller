import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkProjectTrust,
  ensureProjectTrusted,
  readRootContextSettings,
  readTrustedProjects,
  updateRootContextSettings,
} from '../plugins/context-controller/src/toml-config.mjs';

test('updateRootContextSettings preserves BOM, CRLF, comments, and tables', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-toml-'));
  const file = path.join(dir, 'config.toml');
  try {
    const initial = '\uFEFF# user comment\r\nmodel = "gpt-6.3-astra"\r\n\r\n[projects."D:\\\\foo"]\r\ntrust_level = "trusted"\r\n';
    fs.writeFileSync(file, initial, 'utf8');

    const res = updateRootContextSettings(file, {
      model_context_window: 500000,
      model_auto_compact_token_limit: 420000,
    });
    assert.equal(res.changed, true);
    assert.equal(res.after.model_context_window, 500000);
    assert.equal(res.after.model_auto_compact_token_limit, 420000);

    const updatedRaw = fs.readFileSync(file, 'utf8');
    assert.ok(updatedRaw.startsWith('\uFEFF'), 'BOM preserved');
    assert.ok(updatedRaw.includes('# user comment'), 'comment preserved');
    assert.ok(updatedRaw.includes('[projects."D:\\\\foo"]\r\ntrust_level = "trusted"'), 'table preserved');

    // Optimistic lock conflict check
    assert.throws(() => updateRootContextSettings(file, { model_context_window: 272000 }, res.before.revision));

    // Delete restores cleanly
    const delRes = updateRootContextSettings(file, {
      model_context_window: null,
      model_auto_compact_token_limit: null,
    });
    assert.equal(delRes.after.model_context_window, null);
    assert.equal(delRes.after.model_auto_compact_token_limit, null);
    assert.equal(readRootContextSettings(file).model, 'gpt-6.3-astra');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updateRootContextSettings creates missing project .codex/config.toml atomically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-proj-'));
  const file = path.join(dir, '.codex', 'config.toml');
  try {
    const res = updateRootContextSettings(file, { model_context_window: 872000 });
    assert.equal(res.changed, true);
    assert.equal(fs.existsSync(file), true);
    assert.equal(readRootContextSettings(file).model_context_window, 872000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('project trust detection and ensureProjectTrusted work safely and idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-trust-'));
  const globalCfg = path.join(dir, 'config.toml');
  const trustedDir = path.join(dir, 'ws-a');
  const subDir = path.join(trustedDir, 'sub-pkg');
  const untrustedDir = path.join(dir, 'ws-b');
  try {
    const initial = `model = "gpt-6.3-astra"\n\n[projects.'${trustedDir}']\ntrust_level = "trusted"\n`;
    fs.writeFileSync(globalCfg, initial, 'utf8');

    const listed = readTrustedProjects(globalCfg);
    assert.equal(listed.length, 1);
    assert.equal(checkProjectTrust(globalCfg, trustedDir).trusted, true);
    assert.equal(checkProjectTrust(globalCfg, trustedDir).exactMatch, true);
    assert.equal(checkProjectTrust(globalCfg, subDir).trusted, true);
    assert.equal(checkProjectTrust(globalCfg, subDir).exactMatch, false);
    assert.equal(checkProjectTrust(globalCfg, untrustedDir).trusted, false);

    const added = ensureProjectTrusted(globalCfg, untrustedDir);
    assert.equal(added.changed, true);
    assert.equal(checkProjectTrust(globalCfg, untrustedDir).trusted, true);

    const second = ensureProjectTrusted(globalCfg, untrustedDir);
    assert.equal(second.changed, false);
    assert.equal(second.alreadyTrusted, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
