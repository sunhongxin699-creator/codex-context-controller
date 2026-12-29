import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';

const SERVER_PATH = path.resolve('plugins/context-controller/src/server.mjs');

function spawnMcp(env) {
  const proc = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let nextId = 1;
  const pending = new Map();
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });
  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  function close() {
    proc.stdin.end();
    proc.kill();
  }
  return { request, close };
}

test('MCP server supports initialize, thread entrypoint, panel resource, apply & undo in isolated temp home', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-mcp-home-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccc-mcp-proj-'));
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n', 'utf8');
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [{
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3-Astra',
      context_window: 272000,
      max_context_window: 872000,
      effective_context_window_percent: 95,
    }],
  }), 'utf8');

  const mcp = spawnMcp({ CODEX_HOME: codexHome });
  try {
    const init = await mcp.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'Context Controller');
    assert.equal(init.result.serverInfo.version, '0.2.0');
    assert.deepEqual(init.result.capabilities.extensions['io.modelcontextprotocol/ui'], {});
    assert.equal(init.result.capabilities.resources.subscribe, false);

    const templates = await mcp.request('resources/templates/list');
    assert.deepEqual(templates.result.resourceTemplates, []);

    const rootManifest = JSON.parse(fs.readFileSync(path.resolve('plugins/context-controller/plugin.json'), 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(rootManifest, 'mcpServers'), false);

    const tools = await mcp.request('tools/list');
    const opener = tools.result.tools.find((t) => t.name === 'open_controller');
    assert.ok(opener);
    assert.deepEqual(opener.inputSchema.properties, {});
    assert.deepEqual(opener._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);

    const res = await mcp.request('resources/read', { uri: 'ui://context-controller/panel.html' });
    assert.equal(res.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(res.result.contents[0].text.includes('Context Controller'));

    // Apply per-thread override
    const tApply = await mcp.request('tools/call', {
      name: 'apply_context_window',
      arguments: { scope: 'thread', threadId: 'thread-abc', cwd: projectDir, windowTokens: '500K' },
    });
    assert.equal(tApply.result.isError, false);
    assert.equal(tApply.result.structuredContent.scopes.thread.window, 500000);

    // Apply project override and undo
    const pApply = await mcp.request('tools/call', {
      name: 'apply_context_window',
      arguments: { scope: 'project', threadId: 'thread-abc', cwd: projectDir, windowTokens: '872K' },
    });
    assert.equal(pApply.result.isError, false);
    assert.equal(pApply.result.structuredContent.scopes.project.window, 872000);
    assert.equal(pApply.result.structuredContent.canUndo, true);

    const undone = await mcp.request('tools/call', { name: 'undo_last_config_change', arguments: {} });
    assert.equal(undone.result.isError, false);
    assert.equal(undone.result.structuredContent.canUndo, false);
  } finally {
    mcp.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
