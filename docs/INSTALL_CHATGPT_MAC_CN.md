# 个人版爪印：安装、辨认版本与同步

这个 fork 的 `main` 面向 Apple Silicon Mac；提供 ChatGPT / Codex 订阅登录。运行时、依赖补丁、可公开的模型清单和构建说明进 Git；登录、聊天、工作区和私人配置留在本机。这个 Dev 版不会随上游正式版自动升级。

## 安装与切换

1. 从[本仓库的个人构建](https://github.com/DHLbigmonster/pawwork/actions/workflows/build-personal-mac.yml)选择 `main` 上成功且提交符合预期的运行，下载 artifact。也可从[个人预发布列表](https://github.com/DHLbigmonster/pawwork/releases)下载明确标注 **PawWork ChatGPT · Apple Silicon** 的安装包；预发布不一定与 `main` 同步。
2. 在同一文件夹放置 DMG 和 `SHA256SUMS.txt`，运行 `shasum -a 256 -c SHA256SUMS.txt`。校验和用于发现下载损坏，不能代替确认仓库和提交来源。该构建为 ad-hoc 签名，没有 Apple Developer ID 签名或公证；请遵守设备安全策略，不要关闭 Gatekeeper。
3. 按 **⌘Q** 完全退出爪印，把 DMG 里的 **PawWork Dev.app** 拖到「应用程序」，再从 **Finder → 应用程序** 启动。搜索结果中的 `mac-arm64` 是构建副本，`original-install` 是旧备份，工作区文件夹则不是应用。不要在应用运行期间移动它，也不要同时启动两个副本操作同一个 Dev 配置。
4. 从爪印应用菜单打开「关于」。带本次构建标记的版本会显示构建编号和 Git 短提交；对照 [main 提交记录](https://github.com/DHLbigmonster/pawwork/commits/main/)。如果之后的提交只改文档或模型清单，二进制的提交号无需随之变化。

## 登录和模型更新

- 首次使用，在「设置 → ChatGPT / Codex」完成授权，在「模型」中启用 `openai-codex`。使用订阅不需要填写 API Key 或自定义 Base URL；已经登录的用户不必重新登录。
- 模型权限取决于账号。先核对 OpenAI 的账号模型列表，再对新增型号做最小真实请求；不要把 API 文档中的上下文或可用性直接当作订阅额度。
- [公共模型清单和同步命令](../tools/personal-models/README.md)可以单独更新。拉取 `main` 后先运行 `check`，确认差异再 `apply`；不会替换登录或修改你的默认模型。新设备仍然需要自己登录和授权。

## 为什么 Git 不存安装包

个人工作流只在 `main` 的桌面源码、打包输入或构建流程改变时自动打包。每次生成一份带提交标记的 DMG，不重复发布应用 ZIP；普通推送的 Actions artifact 保留 3 天。若要长期提供下载，手动 **Run workflow** 并勾选 `publish_release`；这次只发布 Release，不再上传一套相同的临时 artifact。已发布的旧版本不会被自动删除。

上游 PawWork、DSH 和社区 PR 走审查和测试，不自动合并。更改运行时依赖后，用冻结的锁文件重新安装依赖，运行类型检查、测试和独立测试配置的打包冒烟，再替换「应用程序」里的副本。不要提交整个本机 Dev 配置、凭据、构建目录或安装包。

## 本机开发

需要 Node.js 24 和 Git，Apple Silicon 打包在 macOS 上执行：

```bash
git clone --branch main https://github.com/DHLbigmonster/pawwork.git
cd pawwork
corepack enable
corepack prepare pnpm@11.23.0 --activate
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint:ci && pnpm test
```

开发模式 `pnpm dev:desktop` 不是安装步骤。如需打包，参照[个人 Mac 构建工作流](../.github/workflows/build-personal-mac.yml)的准备工具、编译、签名及测试步骤。`dist` 里有正在运行的旧构建时，必须将新包写到独立输出目录，不能原地覆盖它。
