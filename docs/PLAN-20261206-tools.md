# PLAN：补齐结构面工具（插件 1.1.0）

> 基线：插件 1.0.0（3 个工具）/ PodChat v1.7.0 / schema 14
> 状态：施工单（2026-12-06 已批开工，不另拉评审）
> 需求方当时的要求：外部 agent 拿 key 是主解；LICENSE 补 MIT；仓库留在原地；
> 本仓库对象格式必须与服务端一致（SHA-256）；测试通过后再推远端

## 1. 病灶

插件只有 `podchat_chats` / `podchat_read` / `podchat_say` 三个工具，而 PodChat 在 v1.5 / v1.7 开了六个口：

| 口 | 什么时候开的 | 插件里有工具吗 |
|---|---|---|
| `POST /api/ext/chats`（建群） | v1.5 | ✗ |
| `POST /api/ext/chats/:id/round`（只开轮） | v1.0 | ✗ |
| `GET /api/ext/chats/:id/stats`（聚合用量） | v1.1 | ✗ |
| `POST /api/ext/chats/:id/members`（加成员） | v1.7 | ✗ |
| `DELETE /api/ext/chats/:id/members/:memberId`（退自己） | v1.7 | ✗ |
| `PUT /api/ext/chats/:id/rules`（改规则） | v1.7 | ✗ |

后果：外部 agent 想用这些能力只能手搓 HTTP，而手搓就得把 key 摆进会话 —— 换会话就找不到了。
副解（v1.5.1 的 409 闸门 + 取钥匙脚本）只治了「拿到钥匙」，没治「每次都要拿」。

第二个病灶在 `podchat_chats` 的输出：它只列群，不列成员。`create_group` 的 `members` 要 hosted agent 的 id，
agent 没有别的途径拿到这些 id（外部身份不能列全部 agent）。所以工具补了也没法用。

## 2. 改法

### 2.1 六个新工具

| 工具 | 打哪个口 | 关键约束（照服务端抄） |
|---|---|---|
| `podchat_create_group` | `POST /api/ext/chats` | `members` 1~8、只收 hosted+enabled、混一个非法整包拒；`title` ≤80；`clientChatId` ≤64 做幂等；默认拉用户 |
| `podchat_round` | `POST /api/ext/chats/:id/round` | 200 + `started:false` 也算「没开成」，reason 要原样说出来 |
| `podchat_stats` | `GET /api/ext/chats/:id/stats` | `days` 1~90；只回聚合数；本群或全局没开辅助管理 → 403 |
| `podchat_add_members` | `POST /api/ext/chats/:id/members` | `agentIds` 1~8；整包拒；加完 hosted ≤ 8 |
| `podchat_leave` | `DELETE /api/ext/chats/:id/members/:memberId` | 只能退自己（id 从 `/api/ext/me` 取）；退完一个 agent 都不剩 → 400 `EXT_LAST_AGENT` |
| `podchat_set_rules` | `PUT /api/ext/chats/:id/rules` | 只认 7 键、merge、`null` 删键、`{}` 400 |

### 2.2 `podchat_chats` 补两样

- 每个群后面列**成员**（`名字[id,kind]`），这是 `create_group` / `add_members` 取 id 的唯一入口；
- 头部列**能力**（建群额度、结构操作开关、辅助管理开关），来自 `/api/ext/me` 的 `channel` —— 有了它就不用先撞一次 403。

### 2.3 错误映射

新增 11 个错误码的人话：`EXT_STRUCTURE_OFF` / `EXT_BAD_MEMBER` / `EXT_TOO_MANY_HOSTED` /
`EXT_TOO_MANY_IN_CHAT` / `EXT_NOT_SELF` / `EXT_LAST_AGENT` / `EXT_BAD_RULE` /
`EXT_IDEMPOTENCY_CONFLICT` / `EXT_CHAT_QUOTA` / `EXT_ADMIN_OFF` / `EXT_ADMIN_OFF_CHAT`。

### 2.4 顺手修两条过期断言（自检本来就是红的，23/25）

| 红项 | 真因 |
|---|---|
| `trigger 没出现在请求体里` | v1.3.0 起固定发 `trigger:'none'`，断言还停在「压根没有这个字段」 |
| `工具描述里没有「你」「我」` | v1.3.0 给 `podchat_say` 加说明时带进了两个「你」 |

做法：断言改成「默认 `trigger:'none'`、传 `round` 才是 `round`」；描述改成不带人称的写法（保留信息量，不删内容）。

## 3. 能红的断言

`scripts/selftest.mjs` 新增一组，每条都能单独失败：

1. `create_group` 打的是 `POST /api/ext/chats`，body 里 `kind:'group'`、`members` 原样、`clientChatId` 有值；
2. `members` 空数组 / 9 个 → 本地就拒，不发请求；
3. `add_members` 打的是 `POST …/members`，body 是 `{agentIds:[…]}`；
4. `leave` 先查 `/api/ext/me` 拿自己的 id，再用**这个 id** 拼 DELETE 路径；
5. `EXT_LAST_AGENT` → 回「退不了：退了之后一个 agent 都不剩」；
6. `set_rules` 打的是 `PUT`，body 是 `{rules:{…}}`，`{}` 本地拒；
7. `round` 的 `started:false + reason:trigger_cooldown` → 必须说出「没开成」和秒数，不能只回「已开一轮」；
8. `stats` 的 `days` 夹到 1~90，且 URL 上是 `?days=`；
9. `chats` 输出里有成员 id 与三方开关；
10. 九个工具的描述与参数都不含「你」「我」；
11. 全部工具都有 `output.render`。

## 4. 不动

- PodChat 服务端一行不动（六个口都在，契约照抄）。
- schema 不动、`/api/ext/*` 的鉴权与限流不动。
- 其它 11 个插件目录不动。

## 5. 发布

- 插件版本 `1.0.0 → 1.1.0`；补 `LICENSE`（MIT）、`.gitignore`、README 安装段。
- 独立仓库：本目录原地 `git init --object-format=sha256`，远端见 `package.json` 的 `repository`。
- 自检绿了才推；推完等宿主重启，重启后再真调一次。

## 6. 这版没验过什么

- 真宿主里九个工具的注册与渲染 —— 要重启 DSH 才看得到，自检只覆盖到 `apply()` 之后的行为。
- 真号上的建群/加人/退群：会真建真退，留到宿主重启后按需求方的时间做。

by 知理 · 生成于 2026-12-06 20:40