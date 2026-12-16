# DEVELOPER.md — 开发、打包与发布流程

## 1. 运行面判断

本插件是 **host + client 双面 bundle**：

- **Host 半边**（`index.js`）：注册 HTTP 路由，进程内完成搜索（依赖 `webServer`/`sessionController`/`workspaceRegistry` 服务）
- **Client 半边**（`client.js`）：React 面板 + 快捷键，`fetch` 调用 Host 路由

规则：
- Host 能力且需要 Web 可视化 → host + client 双面
- `package.json` 必须同时有 `dsh.bundle.patch` 和 `dsh.client`（platform: web）
- Client 半边必须真实存在 `exports["./client"]`

## 2. 开发流程

### 2.1 修改与热更新边界

| 改动 | 生效方式 |
|---|---|
| `client.js` | HMR 自动推送（已打开页面自动重载模块） |
| `index.js`（Host 半边） | **必须重启 profile 服务**（`systemctl --user restart dsh-web.service`） |
| `package.json`（inject 列表） | **必须重启**——inject 在服务启动时读取 |
| `cordis.patch.yml` | 重启 |

**关键教训**：改 Host 半边后只刷新页面无效——浏览器拿到的是旧模块状态。必须重启服务让 Host 重新加载文件。

### 2.2 inject 声明（最常见的坑）

Client 半边的 `inject` 数组声明**服务名**，且每个命名空间单独声明：

```js
// client.js 模块级
inject: ['slots', 'locale', 'shortcuts', 'uiWorkspace', 'remote', 'remote.session']
```

- `ctx.remote` 是 Context 代理——`ctx.remote.session` 的命名空间访问需要 `'remote.session'` 单独 inject 项（只声明 `'remote'` 不够）
- Host 半边 `index.js` 的 `export const inject = ['webServer', 'sessionController', 'workspaceRegistry']` 声明 Host 服务名
- 未声明的属性访问被 Cordis 拦截：`cannot get property "X" without inject`

### 2.3 调试技术（本插件实战验证）

1. **版本标记**：面板输入框右侧显示 `PLUGIN_VERSION = 'vN-...'`，刷新后确认页面跑的是新代码（HMR/缓存导致旧代码残留是常态）
2. **notice 诊断**：把中间状态推到面板 notice 行（搜索每阶段、跳转错误），比 DevTools 可靠
3. **服务端日志**：`journalctl --user -u dsh-web.service | grep session-search`——Host 半边的关键日志（候选数、events 形状、失败原因）
4. **harness 测试**：Node 里 mock React + ctx + fetch 驱动 client.js 流程（`/tmp/dsh-test/harness*.mjs` 模式），验证逻辑无浏览器依赖
5. **curl 直测路由**：`curl "http://127.0.0.1:3080/session-search/query?query=...&token=<TOKEN>"`——token 从 `journalctl` 日志取

### 2.4 数据形状取证

DSH 消息事件两种形状（`extractText` 都要兼容）：
- `user/message`：`data.content`（数组）
- `assistant/message`：`data.message.content`（数组）

Host `sessionController.events()` 返回 `{ cursor, records, hasMore }`，records 是 `{ type: 'event', event: {...} }`；浏览器 RPC 返回 `{ ok, value }` 信封。

**跳转定位用的节点 key**：渲染层 `data-chat-node-key = conversationContextKey(kind, id) = \`${kind.length}:${kind}${id}\``（见 `dsh-client-ui-conversation/contract/conversation.ts`）。kind 来自 chat 节点定义：user→`input-message`（`id = event.data.id`）、assistant→`assistant-step`（`id = \`${data.turn}:${data.step}\``）。Host `index.js` 据此还原 `nodeKey` 随命中返回。注意：Chat 视图按轮次**懒加载**历史，命中若超出已加载窗口，节点根本不在 DOM 里——Client 必须先 `sessions.binding(id).session.loadThrough(seq)` 翻页，不能只靠轮询 DOM。

### 2.5 展开原文功能（已移除）

早期"展开原文"依赖 `remote.session.page` RPC 按需拉上下文，但该路径在服务端授权/seq 窗口下不稳定、常年失效，已整体删除；现在只保留"跳转到该消息"（见上）。不要再往这个方向加功能。

## 3. 打包

```bash
cd ~/works/dsh-plugin-hello/dsh-session-search
npm pack    # 生成 netaudio-dsh-session-search-1.1.0.tgz
```

`package.json` 的 `files` 字段必须与实际文件一致（本插件：`index.js`、`client.js`、`cordis.patch.yml`、`locale/*.json`、`docs`、`README.md`、`README.zh.md`、`icon.svg`）。**注意**：`files` 里的文件必须真实存在，否则 pack 失败或安装后缺文件。作用域名 `@netaudio/dsh-session-search` 经 `npm pack` 会生成去掉 `@`、`/` 换成 `-` 的 `netaudio-dsh-session-search-<version>.tgz`。

纯目录 bundle 无需构建——`exports` 直接指向源码文件（`.js`），不经过 tsdown/bundle 步骤。

## 4. 发布与安装

### 4.1 安装（用户侧）

```bash
# npm 公共源安装
npx -p @deepseek-ai/dsh dsh plugin --profile web add @netaudio/dsh-session-search

# link 模式（开发机）
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-session-search

# tarball（分发）
npm pack ./dsh-session-search
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./netaudio-dsh-session-search-1.1.0.tgz
```

安装后**重启 profile**（Host 半边在服务启动时加载路由）。

> 新发布的版本约 24h 内不会被自动取用：pnpm 的 minimum-release-age 会解析到「至少 24h 前」的最新版本。要立即装自己的新版本，锁定版本号——`@netaudio/dsh-session-search@1.1.0`。

### 4.2 验证矩阵（发布前）

- [ ] `node --check index.js && node --check client.js`——两端语法
- [ ] 全新 profile 安装：`--dump-config` 确认 bundle 层出现
- [ ] 快捷键打开面板、搜索出结果、跳转消息
- [ ] 跨工作区搜索（勾选复选框）
- [ ] Esc 关闭、重开面板状态保持
- [ ] 重启服务后功能正常（Host 半边重载）

### 4.3 升级注意

- Client HMR 只覆盖 `client.js`；`index.js`/`package.json`/`cordis.patch.yml` 变更需要重启 profile
- 插件禁用再启用**不会**重读 `package.json` 的 inject 列表——必须重启服务
- 官方 `session.search` RPC 在部分部署被禁用（`openAt "never"`）——Host 半边已有工作区枚举兜底，不要依赖该 RPC 可用

## 5. 常见故障速查

| 症状 | 根因 | 修复 |
|---|---|---|
| 面板打不开 | 快捷键与内置冲突（Web `session.fork` 占用 Cmd+Shift+F） | 用 `primary+alt` 组合 |
| `cannot get property "X" without inject` | inject 缺服务名/命名空间 | 补 inject 声明，重启 |
| 搜索永远空 | RPC 信封未解包 / 索引禁用 | 解包 `response.value`；Host 枚举兜底 |
| 跳转只切会话、定位不到消息 | Chat 视图按轮次懒加载历史，命中节点未挂载；或节点 key 还原错误 | Host 端用 `conversationContextKey` 还原 `nodeKey`（user←`data.id`、assistant←`data.turn:data.step`，见 `index.js`）；Client 端跳转先调 `sessions.binding(id).session.loadThrough(seq)` 翻页到位，再按 `nodeKey` 精确匹配 + Markdown 归一化文本回退，并揭示 `hidden="until-found"` 行后滚动 |
| 改了没生效 | HMR 不覆盖 Host 半边 | 重启 profile 服务 |
