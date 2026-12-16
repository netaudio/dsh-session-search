# @local/dsh-session-search

Web 端会话内容搜索：跨会话全文检索消息内容，命中高亮摘要、内联展开上下文、一键跳转消息。

## 功能

- **快捷键打开面板**：Web 默认 `Cmd/Ctrl+Alt+F`（Linux 浏览器 `Ctrl+Shift+.`，桌面 `Cmd/Ctrl+Shift+F`），可在设置→快捷键中重绑
- **全文搜索**：大小写不敏感、空格容错匹配；命中显示会话标题 + 高亮摘要
- **内联展开**：点「展开原文」看命中消息及其 ±2 条上下文
- **跳转消息**：当前会话平滑滚动并高亮；其他会话切换主视图后跳转
- **搜索范围**：所有注册工作区的会话（opt-in 复选框「搜索所有工作区」控制是否跨工作区）

## 架构

**匹配计算在服务端**——浏览器只下载命中结果，不下载整段会话历史：

```
浏览器面板 ──fetch──> Host 路由 /session-search/query
                        │
                        ├─ sessionController.search()   候选发现（Host 进程内）
                        ├─ workspaceRegistry.list()    工作区会话枚举（opt-in）
                        ├─ sessionController.events()  每会话历史分页（进程内，无 RPC 序列化）
                        └─ 本地匹配 matchQuery()      只回传命中的几 KB
```

- **Host 半边**（`index.js`）：注册 `GET /session-search/query` 路由；依赖 `webServer`、`sessionController`、`workspaceRegistry` 三个 Host 服务；搜索、加载、匹配全部在进程内完成
- **Client 半边**（`client.js`）：React 面板（`shell.overlay` 槽位）+ 快捷键注册；`fetch` 调用 Host 路由渲染命中；展开上下文按需 `remote.session.page` RPC 加载并本地缓存
- **降级**：Host 全文索引不可用时（部署配置 `openAt "never"`），Host 半边枚举全部工作区会话作为候选兜底

## 安装

```bash
# 开发机直接链接安装（link 模式）
cd ~/works/dsh-plugin-hello
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-session-search

# 或 tarball 发布安装
npm pack ./dsh-session-search
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-session-search-1.0.0.tgz
```

安装后重启 profile（Host 半边在服务启动时加载）：

```bash
systemctl --user restart dsh-web.service   # 或对应 profile 的服务
```

## 验证

1. 打开 Web GUI，按快捷键打开搜索面板
2. 输入关键词回车——命中应带高亮摘要出现
3. 点「展开原文」——上下文（前/中/后）正常显示
4. 点「跳转到该消息」——当前会话滚动定位；其他会话切换后定位
5. 勾选「搜索所有工作区」搜跨工作区关键词——其他工作区命中出现

## 目录

```
index.js               Host 半边（路由 + 进程内搜索）
client.js              Client 半边（面板 + 快捷键）
cordis.patch.yml       bundle patch 层
locale/en.json         插件元数据
locale/zh.json         插件元数据
docs/DETAIL.md         详情页文档
icon.svg               图标
```

## 开发

见 [DEVELOPER.md](./DEVELOPER.md)（开发、打包、发布流程）。
