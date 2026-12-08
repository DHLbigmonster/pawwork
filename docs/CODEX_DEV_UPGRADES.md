# PawWork Dev：保留 Codex OAuth 的升级方式

## 本次版本

- 原分支：`codex/chatgpt-login`，起点 `e40bc559c6425dfb4703f6e5342a0f662851072e`。
- 升级分支：`upgrade/dsh-0.2.2-rc.5`；从已保留 GPT 登录的 `upgrade/dsh-0.2.2-rc.3`（`37ac9ae0326922f559f054aac9700c0eef4a758e`）继续升级。
- 2026-12-08 核对 npm：`latest` / `next` 为 `0.2.2-rc.5`；`alpha` 为 `0.2.3-alpha.4`。本次使用 latest，而非实验 alpha。
- PawWork 官方主线：`90dc7d6578669f3a3c9d87bccb41be21ffaaddf0`。原定制分支已包含该提交；本次无官方 PawWork 提交需要合并。
- DSH：`0.2.1-rc.4` → `0.2.2-rc.3` → `0.2.2-rc.5`，仍为预发布版本。以 npm 实际发布产物为准，不直接照搬更超前的 master 迁移文档。
- rc.3 → rc.5：三个本地补丁涉及的上游源码逐字节一致，沿用已验证补丁并按新版本固定；不修改登录凭据、配置或会话目录。

## 必须保持的边界

1. 构建通道保持 `OPENCODE_CHANNEL=dev`，应用标识保持 `ai.pawwork.desktop.dev`。
2. DSH home 保持 `~/.pawwork/dsh-dev`；Electron 数据保持 `~/Library/Application Support/ai.pawwork.desktop.dev`。
3. 不删除或改写现有 `.credentials.yaml`。Codex 记录键仍为 `credentialKey('llm-pi-ai', 'openai-codex')`，记录仍是 `kind: grant`，payload 保持 `type/access/refresh/expires/accountId`。
4. 保留 `profiles/web` 中的模型路由和 bundle 列表；保留 ChatGPT 插件和对应的产品 bundle 挂载。
5. 不用官方正式版整包覆盖 Dev；正式版的标识和 home 不同，而且官方产物不会自动合并个人定制代码。
6. 不同时启动两套使用同一份复制 grant 的运行时。刷新 token 可能轮换；升级后不要用旧备份凭据覆盖更新后的实时凭据。

## 本次适配

- 新版已原生列出 Codex OAuth provider；不再保留旧的 provider 目录过滤补丁。
- 迁移取消授权写入防护、OpenCode 会话亲和头、DeepSeek 已保存模型别名补丁。
- 迁移默认 PawWork 工作目录和 MCP OAuth transport 补丁。
- `PROFILE_TEMPLATES` 改从新版 `dsh-official-bundles` 导入；对齐 Cordis group 和 Schemastery，并补足生产依赖。
- 上游停止发布 Exa provider 新版；保留有 MIT 授权的本地适配器，不混装旧版 Harness。无 key 的 Exa MCP 路径不变。
- 适配新版桌面侧栏零宽折叠和独立开关，避免原生窗口控件重叠。
- 自动化插件用新版 AgentRegistry 的已发布实例和 Session origin 判断根代理，替代已移除的 `roots()`；增加真实创建、落盘、释放和恢复回归，子代理仍不能获得自动化工具。
- 修复新版只读创建生命周期下的旧会话导入：先 announce 再写标题；用真实服务验证标题落盘和冷重开，不丢失旧会话标题。
- 替换新版 UI 已移除的日历定位接口，验证浮层边界、滚动跟随、键盘选日、Escape 和焦点恢复。
- 增加“旧格式合成凭据落盘后重新打开，无需再授权即可推理”的回归测试。所有 OAuth、刷新及推理请求均 mock，不使用用户真实账号。

## 后续升级流程

```sh
git fetch upstream
git switch -c upgrade/next-harness main
git merge upstream/main
# 在新分支固定同一 DSH 版本，逐个迁移 patches，更新锁文件。
pnpm install
pnpm peers check
pnpm typecheck
pnpm lint:ci
pnpm test
OPENCODE_CHANNEL=dev pnpm --filter @pawwork/desktop build
```

使用项目锁定的普通 Node 24.21.0 和 pnpm 11.23.0 构建；不要把桌面 App 自带的 Electron-as-Node 当作打包 CLI 的普通 Node（electron-builder 的参数识别不同）。小内存电脑可以用 `pnpm --filter @pawwork/desktop exec vitest run --maxWorkers=2` 降低并发；另外运行产品 Node 测试与仓库标签策略测试。

按个人构建工作流打包，再使用临时 home 执行 packaged smoke。Smoke 的子应用会清除继承的 `ELECTRON_RUN_AS_NODE`，且不得使用真实登录 home。只有通过后才替换 Dev App 本体。不要发布备份、用户目录、凭据或测试运行产生的数据。

## 2026-12-08 本地验证

- 普通 Node 24.21.0、pnpm 11.23.0；`typecheck`、`lint:ci`、`peers check` 通过。
- Vitest：60 个文件、627 个测试通过；产品 Node 测试 132 个通过，标签策略测试 10 个通过。
- 保留合成凭据冷重开、取消授权、MCP 刷新与旧会话迁移回归；未用真实账号执行测试请求。
- 修正 web-search 回归检查：rc.5 不再给 `searchProvider` 写入基础默认值，但 schema 仍支持显式选择；PawWork 的匿名 Exa 覆盖保持不变。
- 已构建并 ad-hoc 签名 Apple Silicon Dev App；隔离临时 home 的 packaged smoke 通过，包含 UI、内置技能、会话重启持久化、V1 会话与自动化迁移。
- 个人 `main` 与升级分支同步时只作快进，不覆盖旧历史；个人构建工作流在 `main` 推送后生成安装包。

## 安装与回滚

退出 Dev 后再替换 App；不要在正在运行的 app 内原地混换依赖。应用更新与数据清理是两回事，本次不清理任何账号或会话数据。

如果新版本启动异常，先退出新版本，仅恢复原来的 Dev App，再保留实时用户数据重新打开；不要默认恢复旧凭据快照。保留数据格式和定制实现可避免由本地更新导致的重新登录，但无法保证 OpenAI 服务端不会因到期、撤销或账号策略要求重新授权。
