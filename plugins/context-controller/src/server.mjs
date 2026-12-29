import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { verifyAndApplyThreadContext } from './app-server-client.mjs';
import { buildPresets, findCodexBinary, getCodexHome, getModelInfo, loadModelsCatalog } from './catalog.mjs';
import {
  buildResumeCommand,
  deleteThreadOverride,
  listRecentThreads,
  readRolloutTokenTelemetry,
  readThreadOverrides,
  saveThreadOverride,
} from './thread-store.mjs';
import { readRootContextSettings, updateRootContextSettings } from './toml-config.mjs';
import { formatTokens, validateContextConfig } from './validator.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PANEL_URI = 'ui://context-controller/panel.html';
export const SERVER_NAME = 'Context Controller';
export const SERVER_VERSION = '0.1.1';

let lastUndoSnapshot = null;

function readPanelHtml() {
  return fs.readFileSync(path.join(__dirname, 'ui', 'panel.html'), 'utf8');
}

function extractHostHints(meta) {
  if (!meta || typeof meta !== 'object') return {};
  return {
    threadId: meta.threadId || meta.thread_id || meta.conversationId || meta.conversation_id || null,
    cwd: meta.cwd || meta.workspaceRoot || meta.workspace_root || null,
    model: meta.model || null,
  };
}

function computeStateRevision(payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function resolveProjectConfigPath(cwd) {
  if (!cwd || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  return path.join(cwd, '.codex', 'config.toml');
}

async function buildControllerState(args = {}, meta = {}, message = '') {
  const codexHome = getCodexHome();
  const hints = extractHostHints(meta);
  const catalog = loadModelsCatalog(codexHome);
  const threads = await listRecentThreads(codexHome, 25);
  const overrides = readThreadOverrides(codexHome);
  const globalConfigPath = path.join(codexHome, 'config.toml');
  const globalSettings = readRootContextSettings(globalConfigPath);

  const requestedThreadId = args.threadId || hints.threadId || null;
  const activeThread = requestedThreadId
    ? (threads.find((t) => t.id === requestedThreadId) || { id: requestedThreadId, title: requestedThreadId.slice(0, 8), cwd: hints.cwd, model: hints.model, rolloutPath: null })
    : (threads[0] || null);

  const activeCwd = args.cwd || activeThread?.cwd || hints.cwd || null;
  const projectConfigPath = resolveProjectConfigPath(activeCwd);
  const projectSettings = projectConfigPath ? readRootContextSettings(projectConfigPath) : null;

  const activeModelSlug = activeThread?.model || hints.model || projectSettings?.model || globalSettings.model || null;
  const modelInfo = getModelInfo(catalog.models, activeModelSlug);
  const presets = buildPresets(modelInfo);

  const threadOverride = activeThread ? (overrides[activeThread.id] || null) : null;
  const telemetry = activeThread?.rolloutPath ? readRolloutTokenTelemetry(activeThread.rolloutPath) : null;

  const effectiveWindow = threadOverride?.model_context_window
    ?? projectSettings?.model_context_window
    ?? globalSettings.model_context_window
    ?? modelInfo?.contextWindow
    ?? null;

  const effectiveCompactLimit = threadOverride?.model_auto_compact_token_limit
    ?? projectSettings?.model_auto_compact_token_limit
    ?? globalSettings.model_auto_compact_token_limit
    ?? null;

  const effectiveCompactScope = threadOverride?.model_auto_compact_token_limit_scope
    ?? projectSettings?.model_auto_compact_token_limit_scope
    ?? globalSettings.model_auto_compact_token_limit_scope
    ?? null;

  const resumeCommand = activeThread
    ? buildResumeCommand(activeThread.id, {
        model_context_window: threadOverride?.model_context_window ?? null,
        model_auto_compact_token_limit: threadOverride?.model_auto_compact_token_limit ?? null,
        model_auto_compact_token_limit_scope: threadOverride?.model_auto_compact_token_limit_scope ?? null,
      })
    : null;

  const baseState = {
    codexHome,
    catalogSource: catalog.source,
    hostHints: hints,
    activeThread: activeThread
      ? {
          id: activeThread.id,
          title: activeThread.title,
          cwd: activeCwd,
          model: activeModelSlug,
          tokensUsed: activeThread.tokensUsed ?? 0,
          override: threadOverride,
          telemetry,
          resumeCommand,
        }
      : null,
    threads: threads.map((t) => ({
      id: t.id,
      title: t.title,
      cwd: t.cwd,
      model: t.model,
      overrideWindow: overrides[t.id]?.model_context_window ?? null,
      lastVerifiedWindow: overrides[t.id]?.lastVerifiedWindow ?? null,
    })),
    model: modelInfo || {
      slug: activeModelSlug,
      displayName: activeModelSlug || '未知模型',
      contextWindow: null,
      maxContextWindow: null,
      effectivePercent: 95,
    },
    presets,
    scopes: {
      thread: {
        window: threadOverride?.model_context_window ?? null,
        windowLabel: formatTokens(threadOverride?.model_context_window ?? null),
        autoCompactTokenLimit: threadOverride?.model_auto_compact_token_limit ?? null,
        autoCompactScope: threadOverride?.model_auto_compact_token_limit_scope ?? null,
        lastVerifiedWindow: threadOverride?.lastVerifiedWindow ?? null,
      },
      project: projectConfigPath
        ? {
            filePath: projectConfigPath,
            revision: projectSettings.revision,
            window: projectSettings.model_context_window,
            windowLabel: formatTokens(projectSettings.model_context_window),
            autoCompactTokenLimit: projectSettings.model_auto_compact_token_limit,
            autoCompactScope: projectSettings.model_auto_compact_token_limit_scope,
          }
        : null,
      global: {
        filePath: globalConfigPath,
        revision: globalSettings.revision,
        window: globalSettings.model_context_window,
        windowLabel: formatTokens(globalSettings.model_context_window),
        autoCompactTokenLimit: globalSettings.model_auto_compact_token_limit,
        autoCompactScope: globalSettings.model_auto_compact_token_limit_scope,
      },
    },
    effective: {
      window: effectiveWindow,
      windowLabel: formatTokens(effectiveWindow),
      usableWindow: effectiveWindow && modelInfo?.effectivePercent
        ? Math.floor((Math.min(effectiveWindow, modelInfo.maxContextWindow ?? effectiveWindow) * modelInfo.effectivePercent) / 100)
        : null,
      autoCompactTokenLimit: effectiveCompactLimit,
      autoCompactScope: effectiveCompactScope,
    },
    canUndo: Boolean(lastUndoSnapshot),
    undoLabel: lastUndoSnapshot ? `撤销上次修改（${path.basename(lastUndoSnapshot.filePath)}）` : null,
    message,
  };

  return {
    ...baseState,
    revision: computeStateRevision({
      threadId: baseState.activeThread?.id,
      threadOverride: baseState.scopes.thread.window,
      projectRev: baseState.scopes.project?.revision,
      globalRev: baseState.scopes.global.revision,
    }),
  };
}

function buildConfigOverrides(validated) {
  const out = {};
  if (validated.effectiveConfiguredWindow !== null) {
    out.model_context_window = validated.effectiveConfiguredWindow;
  }
  if (validated.autoCompactTokenLimit !== null) {
    out.model_auto_compact_token_limit = validated.autoCompactTokenLimit;
  }
  if (validated.autoCompactScope !== null) {
    out.model_auto_compact_token_limit_scope = validated.autoCompactScope;
  }
  return out;
}

const TOOLS = [
  {
    name: 'open_controller',
    title: 'Context Controller',
    description: '打开单对话与工作区上下文窗口控制器面板。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: PANEL_URI, visibility: ['app'] },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    },
  },
  {
    name: 'get_controller_state',
    title: 'Read context controller state',
    description: '读取当前对话、可用档位、单对话/项目/全局配置以及后端最近验证的上下文窗口。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'apply_context_window',
    title: 'Apply context window',
    description: '校验并应用上下文窗口设置（支持 thread / project / global 三种作用域）。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['thread', 'project', 'global'], default: 'thread' },
        threadId: { type: 'string' },
        cwd: { type: 'string' },
        windowTokens: { description: '正整数、K/M 字符串，或 null/"default" 恢复模型默认' },
        autoCompactTokenLimit: { description: '可选：自动压缩阈值' },
        autoCompactScope: { type: 'string', enum: ['total', 'body_after_prefix', ''] },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'verify_thread_context',
    title: 'Verify backend context window',
    description: '使用临时无痕分叉/探针验证后端真实生效的 modelContextWindow，不抢写锁且不污染原对话记录。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        cwd: { type: 'string' },
        windowTokens: { description: '可选：直接验证指定档位（如 500K、872K 或 null）' },
        autoCompactTokenLimit: { description: '可选：自动压缩阈值' },
        autoCompactScope: { type: 'string', enum: ['total', 'body_after_prefix', ''] },
        liveTurn: { type: 'boolean', default: true },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'undo_last_config_change',
    title: 'Undo last TOML config change',
    description: '撤销上一次对项目级或全局 config.toml 的上下文修改。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function toolOk(data, textSummary) {
  return {
    content: [{ type: 'text', text: textSummary || data?.message || 'OK' }],
    structuredContent: data,
    isError: false,
  };
}

function toolErr(message) {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { error: message },
    isError: true,
  };
}

async function handleToolCall(name, args = {}, meta = {}) {
  try {
    if (name === 'open_controller' || name === 'get_controller_state') {
      const state = await buildControllerState(args, meta);
      return toolOk(state, `当前模型：${state.model.displayName}，当前生效：${state.effective.windowLabel}`);
    }

    if (name === 'apply_context_window') {
      const scope = args.scope || 'thread';
      const current = await buildControllerState(args, meta);
      const validated = validateContextConfig({
        windowTokens: args.windowTokens ?? null,
        autoCompactTokenLimit: args.autoCompactTokenLimit ?? null,
        autoCompactScope: args.autoCompactScope || null,
        modelInfo: current.model,
      });

      const patch = {
        model_context_window: validated.effectiveConfiguredWindow,
        model_auto_compact_token_limit: validated.autoCompactTokenLimit,
        model_auto_compact_token_limit_scope: validated.autoCompactScope,
      };
      const warningText = validated.warnings.length ? `（${validated.warnings.join(' ')}）` : '';

      if (scope === 'thread') {
        const threadId = args.threadId || current.activeThread?.id;
        if (!threadId) return toolErr('未找到目标对话 ID，请先选择一个对话。');
        const codexHome = getCodexHome();
        if (
          patch.model_context_window === null &&
          patch.model_auto_compact_token_limit === null &&
          patch.model_auto_compact_token_limit_scope === null
        ) {
          deleteThreadOverride(codexHome, threadId);
        } else {
          saveThreadOverride(codexHome, threadId, patch);
        }
        const msg = `已保存当前对话配置：${formatTokens(patch.model_context_window)}${warningText}。可点击「验证后端生效」实测真实窗口，或复制续聊命令使用。`;
        const nextState = await buildControllerState({ threadId, cwd: args.cwd }, meta, msg);
        return toolOk(nextState, msg);
      }

      if (scope === 'project') {
        const projectCwd = args.cwd || current.activeThread?.cwd;
        const targetPath = resolveProjectConfigPath(projectCwd);
        if (!targetPath) return toolErr('当前对话没有关联本地工作区目录，无法写入项目级 .codex/config.toml。');
        const res = updateRootContextSettings(targetPath, patch);
        if (res.changed) {
          lastUndoSnapshot = {
            filePath: targetPath,
            patch: {
              model_context_window: res.before.model_context_window,
              model_auto_compact_token_limit: res.before.model_auto_compact_token_limit,
              model_auto_compact_token_limit_scope: res.before.model_auto_compact_token_limit_scope,
            },
          };
        }
        const msg = `已更新项目级配置 (${targetPath})：${formatTokens(patch.model_context_window)}${warningText}。`;
        const nextState = await buildControllerState({ threadId: args.threadId, cwd: projectCwd }, meta, msg);
        return toolOk(nextState, msg);
      }

      if (scope === 'global') {
        const globalPath = path.join(getCodexHome(), 'config.toml');
        const res = updateRootContextSettings(globalPath, patch);
        if (res.changed) {
          lastUndoSnapshot = {
            filePath: globalPath,
            patch: {
              model_context_window: res.before.model_context_window,
              model_auto_compact_token_limit: res.before.model_auto_compact_token_limit,
              model_auto_compact_token_limit_scope: res.before.model_auto_compact_token_limit_scope,
            },
          };
        }
        const msg = `已更新全局默认配置 (${globalPath})：${formatTokens(patch.model_context_window)}${warningText}。`;
        const nextState = await buildControllerState({ threadId: args.threadId, cwd: args.cwd }, meta, msg);
        return toolOk(nextState, msg);
      }

      return toolErr(`不支持的作用域：${scope}`);
    }

    if (name === 'verify_thread_context') {
      const codexHome = getCodexHome();
      const state = await buildControllerState(args, meta);
      const threadId = args.threadId || state.activeThread?.id || null;
      const overrides = readThreadOverrides(codexHome);
      const entry = threadId ? (overrides[threadId] || {}) : {};
      let configOverrides = {};
      let warningText = '';

      if (
        Object.prototype.hasOwnProperty.call(args, 'windowTokens') ||
        Object.prototype.hasOwnProperty.call(args, 'autoCompactTokenLimit') ||
        Object.prototype.hasOwnProperty.call(args, 'autoCompactScope')
      ) {
        const validated = validateContextConfig({
          windowTokens: args.windowTokens ?? null,
          autoCompactTokenLimit: args.autoCompactTokenLimit ?? null,
          autoCompactScope: args.autoCompactScope || null,
          modelInfo: state.model,
        });
        configOverrides = buildConfigOverrides(validated);
        if (validated.warnings.length) {
          warningText = `（${validated.warnings.join(' ')}）`;
        }
      } else {
        if (entry.model_context_window !== null && entry.model_context_window !== undefined) {
          configOverrides.model_context_window = entry.model_context_window;
        }
        if (entry.model_auto_compact_token_limit !== null && entry.model_auto_compact_token_limit !== undefined) {
          configOverrides.model_auto_compact_token_limit = entry.model_auto_compact_token_limit;
        }
        if (entry.model_auto_compact_token_limit_scope) {
          configOverrides.model_auto_compact_token_limit_scope = entry.model_auto_compact_token_limit_scope;
        }
      }

      const verifyRes = await verifyAndApplyThreadContext({
        codexBin: findCodexBinary(),
        threadId,
        cwd: args.cwd || state.activeThread?.cwd || null,
        model: state.activeThread?.model || null,
        configOverrides,
        liveTurn: args.liveTurn !== false,
      });

      if (threadId && verifyRes.verifiedContextWindow !== null) {
        saveThreadOverride(codexHome, threadId, {
          lastVerifiedWindow: verifyRes.verifiedContextWindow,
          lastVerifiedCacheHitRate: verifyRes.cacheHitRate,
          lastVerifiedMode: verifyRes.verificationMode,
          lastVerifiedAt: new Date().toISOString(),
        });
      }

      const modeLabel = verifyRes.verificationMode === 'ephemeral_fork' ? '无痕分叉验证' : '无痕探针验证';
      const msg = verifyRes.verifiedContextWindow !== null
        ? `${modeLabel}通过：后端实际生效 ${formatTokens(verifyRes.verifiedContextWindow)}（${verifyRes.verifiedContextWindow.toLocaleString()} tokens）${verifyRes.cacheHitRate !== null ? `，缓存命中率 ${verifyRes.cacheHitRate}%` : ''}${warningText}。未污染原对话聊天记录。`
        : `${modeLabel}已完成（未发送测试 turn）。`;
      const nextState = await buildControllerState({ threadId, cwd: args.cwd }, meta, msg);
      return toolOk({ ...nextState, verification: verifyRes }, msg);
    }

    if (name === 'undo_last_config_change') {
      if (!lastUndoSnapshot) return toolErr('当前没有可撤销的配置文件修改。');
      const snap = lastUndoSnapshot;
      updateRootContextSettings(snap.filePath, snap.patch);
      lastUndoSnapshot = null;
      const msg = `已撤销上次对 ${snap.filePath} 的修改。`;
      const nextState = await buildControllerState({}, meta, msg);
      return toolOk(nextState, msg);
    }

    return toolErr(`未知工具：${name}`);
  } catch (err) {
    return toolErr(err?.message || String(err));
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: {
          extensions: {
            'io.modelcontextprotocol/ui': {},
          },
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: PANEL_URI,
            name: 'Context Controller Panel',
            mimeType: 'text/html;profile=mcp-app',
          },
        ],
      },
    };
  }

  if (method === 'resources/templates/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { resourceTemplates: [] },
    };
  }

  if (method === 'resources/read') {
    if (params.uri !== PANEL_URI) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Resource not found: ${params.uri}` },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: PANEL_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: readPanelHtml(),
          },
        ],
      },
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    const result = await handleToolCall(params.name, params.arguments || {}, params._meta || {});
    return { jsonrpc: '2.0', id, result };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === null || msg.id === undefined) {
      // Notification (e.g. notifications/initialized)
      return;
    }
    const response = await handleRequest(msg);
    process.stdout.write(JSON.stringify(response) + '\n');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startStdioServer();
}
