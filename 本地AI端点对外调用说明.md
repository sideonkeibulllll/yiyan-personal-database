# 记忆库本地端点 · 对外调用说明（给 AI / 其他应用看）

> 这份文件可以直接交给其他 AI 读。读完它，你就知道怎么调用「记忆库」App 的本地端点，查询与操作主人的卡片、待办、备忘录、长期记忆、Soul 事实、提示词库、作品文件等数据。
>
> 适用版本：**v7.5.0 及以上**。默认端口 **4127**（被占用时可能换成别的端口，以记忆库 App「设置 → AI → 本地 AI 端点」页面显示为准）。

---

## 0. 先看这里（最短路径）

**Base URL**：`http://127.0.0.1:4127/v1`（明文 HTTP，不能写 https；仅本机 127.0.0.1 可访问，同机其他 App 可以访问）

**鉴权**：所有请求都要带请求头

```
Authorization: Bearer <本地端点密钥>
```

（也接受 `x-api-key: <本地端点密钥>`；密钥在记忆库 App「设置 → AI → 本地 AI 端点」里查看，模型调用与工具调用共用同一把密钥。）

**端点需要开启**：记忆库 App 的「本地 AI 端点」开关必须打开，且 App 进程还活着（后台被系统清掉就连接失败）。

你有两种调用方式，按你的宿主应用能力选：

| 方式 | 怎么调 | 谁调模型 | 适合 |
|---|---|---|---|
| **方式一：Agent 模式** | `POST /v1/agent` | 记忆库自己调（TRAE）并执行工具 | 只需要「一句话进去，最终结果出来」的任何 App，不需要自己调模型、不需要写工具循环 |
| **方式二：MCP** | `POST /mcp`（JSON-RPC 2.0） | 你自己的 AI 调，工具由记忆库执行 | 你是 AI 助手/Agent，想自己决定调哪些工具并拿结构化结果 |

---

## 1. 方式一：Agent 模式（`POST /v1/agent`）

外部应用**不用传 `tools`、不用知道 tool_calls 长什么样**。只发一条对话消息，端点会自己用记忆库的 TRAE 凭据调用模型、自动注入本文件第 4 节列出的工具、自己执行工具并回填结果，循环直到模型给出最终答复，再把最终答复返回。

### 请求

```
POST http://127.0.0.1:4127/v1/agent
Authorization: Bearer <密钥>
Content-Type: application/json
```

```json
{
  "messages": [
    { "role": "user", "content": "帮我搜一下关于学习方法的卡片，然后建一条今晚 9 点的待办提醒我整理" }
  ],
  "stream": false
}
```

请求体字段（OpenAI 风格）：

| 字段 | 必填 | 说明 |
|---|---|---|
| `messages` | 是 | 标准 OpenAI messages 数组；端点**原样**作为模型上下文，不额外注入任何人格/Soul/长期记忆 |
| `model` | 否 | 不传用设置里 TRAE 当前模型；传的话用本应用模型列表里的名字（如 `deepseek-v4.1-flash`） |
| `stream` | 否 | `true` 返回 OpenAI SSE；默认 `false` |
| `session_id` | 否 | 字符串，用于区分同一应用的不同会话（影响「当前作品」等会话记忆；不传按密钥一条） |
| `temperature` / `top_p` / `max_tokens` / `reasoning_effort` / `thinking` | 否 | 透传给模型 |

注意：请求里即使带了 `tools` 也会被忽略（端点始终使用自己的一份对外工具目录）。

### 非流式响应

标准 OpenAI `chat.completion`：

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "created": 1766659200,
  "model": "deepseek-v4.1-flash",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "已经帮你搜到 3 条相关卡片，并新建了待办……" },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 1234, "completion_tokens": 88, "total_tokens": 1322 }
}
```

取 `choices[0].message.content` 就是最终答复。

### 流式响应

`stream: true` 时返回 OpenAI SSE（`data: {...}\n\n` 的 `chat.completion.chunk`，最后 `data: [DONE]`）。
最终轮正文可能一次性吐出（中间轮的工具调用过程不会发给客户端）；工具执行期间会每 10 秒发一行 SSE 注释 `: ping` 保活，客户端忽略以冒号开头的行即可。

### 错误

失败返回 `{ "error": { "message": "...", "type": "...", "code": ... } }`。
常见：`401` 密钥缺失/无效/全部停用；`400` 缺少 messages 或 model 或没有 TRAE 凭据；`502` 上游 TRAE 报错；`501` 当前版本没接对外工具。

---

## 2. 方式二：MCP 端点（`POST /mcp` 或 `POST /v1/mcp`）

标准 **MCP（Model Context Protocol）JSON-RPC 2.0 over HTTP**，传输为无状态 Streamable HTTP 子集：每次 POST 一条 JSON-RPC 消息，直接返回 `application/json`（不开 SSE 会话、不需要也不返回 `Mcp-Session-Id`）。

```
POST http://127.0.0.1:4127/mcp
Authorization: Bearer <密钥>
Content-Type: application/json
Accept: application/json, text/event-stream
```

支持的 JSON-RPC 方法：

| 方法 | 说明 |
|---|---|
| `initialize` | 握手，返回 `protocolVersion`（`2025-03-26`）、`capabilities.tools`、`serverInfo`、`instructions` |
| `notifications/initialized` | 通知（不带 `id`），返回 HTTP `202` 空体 |
| `ping` | 返回 `{}` |
| `tools/list` | 返回对外工具清单 `{ tools: [{ name, description, inputSchema }] }` |
| `tools/call` | `params: { name, arguments }`，执行工具并返回 MCP 标准 `content` 数组 |

### 调用序列（**每次 POST 只发一条 JSON-RPC 消息**）

```http
POST /mcp
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"my-app","version":"1.0.0"}}}
```

```http
POST /mcp
{"jsonrpc":"2.0","method":"notifications/initialized"}
```

```http
POST /mcp
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
```

```http
POST /mcp
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_cards","arguments":{"query":"学习方法","limit":5}}}
```

### `tools/call` 返回格式

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [
      { "type": "text", "text": "{\"success\":true,\"data\":{...}}" }
    ]
  }
}
```

- `content[].text` 里是 JSON 字符串：成功 `{ "success": true, "data": ... }`，失败 `{ "success": false, "error": "..." }`。
- 工具执行失败时 `result.isError` 为 `true`（`content` 仍带错误 JSON）。
- `view_image` 等图片结果会额外带 MCP 标准 `{ "type": "image", "data": "<base64>", "mimeType": "image/..." }` 内容块。
- 未知或未开放的工具（含删除类）返回 JSON-RPC error `-32602`。
- 方法不存在返回 `-32601`；请求不是合法 JSON 返回 HTTP 400 + `-32700`。

MCP 调用时工具作用域按密钥固定（`mcp:<密钥条目id>`），作品类工具请显式传 `work` 参数。

---

## 3. 其他端点

| 端点 | 方法 | 说明 |
|---|---|---|
| `GET /v1` | GET | 健康检查（**免鉴权**）。返回 `capabilities`（含 `agent`、`mcp`、`tools`）、`models` 数量、`keys` 启用密钥数量 |
| `GET /v1/tools/prompt` | GET | 返回最新的 Markdown 工具说明书（本文件第 4 节工具的完整参数 schema；动态生成，不会过期） |
| `POST /v1/chat/completions` | POST | 老接口：纯转发 OpenAI 对话（流式/非流式），不注入也不执行本应用工具 |
| `GET /v1/models` | GET | 可用模型列表 |
| `POST /v1/images/generations` | POST | 文生图 |

---

## 4. 对外工具清单（共 52 个）

> 完整参数 schema 请调 MCP `tools/list` 或读 `GET /v1/tools/prompt`；下面只是速查表。
> **删除类工具已全部移除**：`delete_card`、`delete_todo`、`delete_todo_tag`、`delete_memo`、`delete_ai_memory`、`delete_file`、`delete_work` 不存在；`update_soul` 也不支持 `retire`（废除/软删除）字段。需要删除数据时告诉用户回记忆库 App 手动操作。
> **所有写入/改写工具都会直接生效**，不再弹确认卡片，调用前想清楚。

### 数据卡片（10）
`create_card` 创建卡片 / `search_cards` 搜索卡片 / `list_tags` 列出标签 / `list_groups` 列出分组 / `edit_card` 编辑卡片 / `star_card` 设置星标 / `edit_group` 编辑分组 / `edit_tags` 编辑标签 / `link_cards` 连接卡片 / `get_card_links` 查询连线

### 待办事项（8）
`create_todo` 创建待办 / `search_todos` 搜索待办 / `get_today_todos` 今日待办 / `complete_todo` 完成待办 / `edit_todo` 编辑待办 / `list_todo_tags` 列出待办标签 / `create_todo_tag` 创建待办标签 / `update_todo_tag` 修改待办标签

### 备忘录（5）
`search_memos` 搜索备忘录 / `read_memo` 读取备忘录 / `create_memo` 新建备忘录 / `append_memo` 追加备忘录 / `update_memo` 覆写备忘录

### 长期记忆（3）
`save_ai_memory` 记住一条信息 / `list_ai_memories` 查看长期记忆 / `update_ai_memory` 修改长期记忆

### Soul 事实档案（2）
`list_soul_facts` 查看事实档案 / `update_soul` 更新事实档案（只支持 `add` 新增与 `update` 修改；不支持 `retire` 废除）

### 提示词库（3）
`list_prompts` 查看提示词库目录 / `get_prompt` 读取提示词全文 / `save_prompt` 保存提示词（命中已有条目会覆盖）

### 文件与作品（18）
`list_works` 查看作品列表 / `create_work` 新建作品 / `rename_work` 重命名作品 / `list_files` 列出作品文件 / `read_file` 读取文件 / `read_files` 批量读取文件 / `write_file` 写入文件 / `write_files` 批量写入文件 / `edit_file` 局部修改文件 / `search_in_work` 作品内搜索 / `read_upload` 读取上传文件 / `copy_file` 复制文件进作品 / `set_cover` 设置作品封面 / `build_catalog` 生成目录页 / `write_image` 写入图片 / `view_image` 查看图片 / `check_work_assets` 作品资源自检 / `render_music` 渲染音乐

> 作品类工具都要求传 `work`（作品名）；不确定有哪些作品时先调 `list_works`。

### 画图（1）
`draw_image` 后台文生图并保存进作品（约 8.8 积分/张）

### 联网（2）
`web_search` 联网搜索 / `web_fetch` 读取网页正文

---

## 5. 使用规则与注意事项

1. **鉴权**：除 `GET /v1` 外所有请求都要带 `Authorization: Bearer <密钥>`；密钥不要放进 URL。
2. **地址**：只监听 `127.0.0.1`（同机可用，局域网其他设备访问不到）；明文 HTTP，不要用 https。
3. **没有删除能力**：删除类工具不存在；不要尝试绕过（例如用 `write_file` 清空文件来冒充删除，除非用户明确要求改写文件内容）。
4. **没有确认步骤**：本端点面向的是主人自己的其他应用，写入直接生效。
5. **不注入人格**：方式一不会注入 Soul / 长期记忆 / 聊天提示词；需要长期记忆时由调用方自己调用 `list_ai_memories` / `list_soul_facts`。
6. **会话作用域**：方式一按 `session_id`（默认 `default`）隔离「当前作品」；不同应用用不同密钥就天然隔离。
7. **流式保活**：`/v1/agent` 跑工具循环可能超过 30 秒；流式请求会收到 `: ping` 注释帧，非流式请把客户端超时设到至少 5 分钟。
8. **端口**：默认 `4127`，被占用时不是 4127；以记忆库设置页显示为准。
