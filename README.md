# Codex Context Controller

一个精简、零外部依赖的 **Codex 桌面端右侧面板插件**（MIT 原创实现），专注于解决**单对话与工作区上下文窗口的独立配置、参数校验与真实后端生效验证**。

不包含多余的 Skill、不包含额度监控，不修改任何官方客户端核心文件。

---

## 一、在 Codex 桌面端安装

1. 打开 Codex 桌面端 → **插件** → **添加** → **添加插件市场**
2. 填入仓库地址：
   - **来源**：`https://github.com/sunhongxin699-creator/codex-context-controller.git`
   - **Git 引用**：`main`
3. 安装 **Context Controller**（更新版本时请在插件市场点击 **刷新** 并重新安装，然后 **重启一次 Codex 桌面端**）
4. 在任意本机聊天的右侧面板标签页菜单（`+`）中打开 **Context Controller**

> **v0.2.0 更新**：
> - 新增 **项目/Worktree 信任状态检测**（自动读取 `~/.codex/config.toml` 的 `[projects.*] trust_level = "trusted"`，未信任时支持面板一键「信任此目录」）；
> - 全面重构作用域提示与文案：**默认推荐「当前项目」**，明确区分「当前项目（桌面端原生隔离）」「单对话 CLI（`codex resume`）」与「全局默认」；
> - 将「验证后端生效」更名为 **「测试模型上限」**，明确说明探测运行在临时分叉上、不修改原对话记录、也不会热改桌面端已打开窗口。

> 运行要求：本机需安装 Node.js `>= 22.5.0`（推荐 Node 24，使用内置 `node:sqlite`，零 npm 依赖）。

---

## 二、当前账号真实模型上下文档位（实测）

| 模型类型 | 默认 `context_window` | 硬上限 `max_context_window` | 有效比例 | 实际可用窗口（95%） |
| :--- | :---: | :---: | :---: | :--- |
| `gpt-6.3-astra` / `gpt-6.2-astra` / `gpt-6-astra` / `gpt-6-sol` / `gpt-6-luna` / `gpt-5.6-luna` | **272K** | **872K** | 95% | 默认 **258.4K** / 满血 **828.4K** |
| `gpt-6.2-sol` / `gpt-6.1-terra` / `gpt-6.1-sol` | **500K** | **872K** | 95% | 默认 **475K** / 满血 **828.4K** |

- 传入 `1M`（`1,000,000`）时会被 Codex 后端自动裁剪至模型上限 **`872K`**（有效 **`828.4K`**），本插件会在保存前明确校验并提示。

---

## 三、P0 底层实测结果（`gpt-6.3-astra` / `codex.exe 0.180.0-alpha.5.1`）

| 测试项 | 实测结果 | 后端 `modelContextWindow` | 历史保留 | 缓存命中 (`cachedInput`) | 结论 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| 双对话隔离创建 | Thread A=`272K` / Thread B=`500K` | A: **`258,400`** / B: **`475,000`** | ✅ | 11,648 / 11,648 | **PASS** |
| 热态直接 `resume(872K)` | 不卸载直接调用 | A: `258,400`（未变） | ✅ | 13,850 / 15,009 | 符合预期 |
| `unsubscribe`→卸载→同 ID `resume(872K)` | 卸载仅 **212 ms**，B 全程在线 | A: **`828,400`** / B: **`475,000`** | A: `ALPHA-272` / B: `BETA-500` | **15,006 / 15,037 (99.8%)** | **PASS** |
| 1M 上限裁剪 | 请求 `1,000,000` | **`828,400`** | — | — | **PASS** |
| 无 `config` 重载持久化 | 卸载后不传 `config` 恢复 | 回退 `258,400` | — | — | 需插件自存映射 |
| `thread/fork(500K)` 兜底 | Fork A → C | C: **`475,000`** | `ALPHA-272` | 11,648 | **PASS** |

可随时运行以下命令复现验证：

```bash
npm run verify:p0
```

---

## 四、三种作用域说明

由于 Codex 桌面端以私有子进程持有 `app-server`（未向外部插件开放控制 socket），插件提供三种清晰透明的作用域：

1. **当前对话（默认）**：写入插件本地 `~/.codex/context-controller/threads.json` 持久化映射，不影响其他对话或全局配置；支持一键 **「验证后端生效」**（通过 `codex app-server` 执行 `unsubscribe → resume(config)` 实测真实 `modelContextWindow` 与缓存命中率）以及 **「复制续聊命令」**（`codex resume <id> -c model_context_window=...`）。
2. **当前项目 / Worktree**：原子更新 `<cwd>/.codex/config.toml` 的顶层上下文键，保留注释、BOM、换行符及所有 `[table]`，支持撤销。
3. **全局默认**：原子更新 `~/.codex/config.toml` 的顶层上下文键，支持撤销。

---

## 五、本地测试

```bash
npm test
```

所有单元测试均在隔离临时目录运行，**绝不修改你的真实 `~/.codex/config.toml`**。

---

## 六、开源协议与致谢

- 本项目以 **MIT License** 开源，全部源码均为原创实现。
- 尾部倒序扫描本地会话 JSONL `token_count` 事件的只读思路参考自 MIT 协议项目 [KevinKE93/Codex-Monitor](https://github.com/KevinKE93/Codex-Monitor)。
