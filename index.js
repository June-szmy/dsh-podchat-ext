/**
 * dsh-podchat-ext —— 让 DSH 的 agent 读 PodChat 群、以外部身份说话
 *
 * 九个工具。前三个是 v1.0 的设计稿（docs/design/DESIGN-20261202-dsh-plugin-draft.md v3 定稿）：
 *   podchat_chats        列群（含未读/最新/读到哪 + 自己叫什么 + 成员 + 三方开关）
 *   podchat_read         读消息（读前 ack since → advance=0 拉 → 读完 ack 本页末条）
 *   podchat_say          说一句（默认只插话；trigger='round' 才叫醒内部 agent）
 *
 * 后六个是 1.1.0 补的结构面（`docs/PLAN-20261206-tools.md`）：
 *   podchat_create_group 建群（幂等键 clientChatId；默认把用户拉进来）
 *   podchat_round        只开一轮、不发消息（和 podchat_say 的 round 不是一回事）
 *   podchat_stats        本群最近 N 天的聚合数（消息/发言/轮次/花费/成员）
 *   podchat_add_members  加 hosted agent（整包拒；加完 ≤ 8）
 *   podchat_leave        退自己（退完一个 agent 都不剩会被拒）
 *   podchat_set_rules    改群规则（只改传进来的键，null = 删键）
 *
 * ★ 后六个的口都在 PodChat v1.5 / v1.7 开好了，这里只是薄壳 —— 不做任何本地状态，
 *   一次调用一个请求，错误码翻成人话。要让 agent 不再手搓 HTTP、不再把 key 摆进会话。
 *
 * ★ 两条铁律（评审三人一起抓出来的）：
 *   ① **读的消息不能靠服务端偷偷推游标**：`GET /messages` 默认读尾部会推进 lastRead，
 *      fetch 成功、回执没进上下文时那批就永久被吞。这里一律显式 `since` + `advance=0`，
 *      游标由两次 `POST /read` 显式控制（读前确认 since、读完推进到本页末条）。
 *   ② **clientMsgId 不能按正文猜**：同文合法重发会被误去重。每次 execute 现生成；
 *      只有「结果不确定」（网络错/5xx/超时）才在 2 分钟内复用同一个 id，成功即清。
 *
 * key 只从凭据读（`keyRef`），配置、日志、工具回执里都没有明文。
 *
 * Created by Zhili
 * Executive Produced by June
 */

export const name = 'podchat-ext';
export const inject = ['tools', 'credentials'];

const RETRY_TTL_MS = 2 * 60_000;
const MAX_READ = 50;
const DEFAULT_READ = 20;
const TEXT_LIMIT = 800;
/** 单条上限与单次总量帽（v1.2.0）：8000 字 × 最多 50 条会撑爆回执 */
const MAX_CHARS = 8000;
const TOTAL_CHARS = 20_000;
const DEFAULT_WAIT_SEC = 60;
const MAX_WAIT_SEC = 240;

/** 未定稿/终态的状态位（服务端 v1.8 起给） */
const STATUS_TEXT = {
  queued: '（排队中）',
  streaming: '（正在写…）',
  interrupted: '（被中断）',
  aborted: '（本轮提前收束）',
  error: '（出错）',
};
/** 「这一轮产出了什么」的三态里，空得有人话的两种（`pass` 读不到，不写） */
const OUTCOME_TEXT = {
  empty_completion: '（空回复：模型没产出内容）',
  noop_with_trace: '（没说话，但调了工具/发了文件）',
};

/** 「结果不确定的发送」缓存：`chatId\u0000text\u0000replyTo` → { id, at } */
const pendingSends = new Map();

function loadDefineTool() {
  try {
    // 宿主可能把 defineTool 放在 dsh-tools 里；拿不到就退回等价实现
    return null;
  } catch {
    return null;
  }
}

/** 等价于宿主的 defineTool：把「简写参数」翻成 JSON Schema。 */
function fallbackDefineTool(o) {
  const props = {};
  const required = [];
  for (const [k, v] of Object.entries(o.parameters ?? {})) {
    const { optional, ...schema } = v ?? {};
    props[k] = schema;
    if (optional !== true) required.push(k);
  }
  return { ...o, parameters: { type: 'object', properties: props, ...(required.length ? { required } : {}) } };
}

// ---------------------------------------------------------------- 配置与凭据

function normalizeBase(baseUrl) {
  const s = String(baseUrl ?? '').trim() || 'http://127.0.0.1:2333';
  return s.replace(/\/+$/, '');
}

async function readKey(ctx, keyRef) {
  const ref = String(keyRef ?? '').trim() || 'PODCHAT_EXT_KEY';
  try {
    const credentials = ctx.get?.('credentials') ?? ctx.credentials;
    if (!credentials) return { ok: false, reason: 'no-credentials-service', ref };
    const hit = await credentials.resolve(ref);
    if (!hit || !hit.value) return { ok: false, reason: 'empty', ref };
    return { ok: true, value: hit.value, ref };
  } catch (e) {
    return { ok: false, reason: 'resolve-threw', ref, error: String(e && e.message ? e.message : e) };
  }
}

// ---------------------------------------------------------------- HTTP

async function callPodChat({ baseUrl, key, method = 'GET', path, body, timeoutMs = 15_000 }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: ctl.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data, raw: text };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

/** 把服务端错误翻成「下一步做什么」的人话。 */
function explain(status, data, raw) {
  const err = data && data.error ? String(data.error) : '';
  const reason = data && data.reason ? String(data.reason) : '';
  if (status === 0) return 'PodChat 没回：确认它在 2333 跑着（或改插件配置的 baseUrl）。';
  if (err === 'EXT_CHANNEL_OFF') return '外部通道没开。让用户在 PodChat 设置 →「外部」里打开通道。';
  if (err === 'EXT_UNAUTHORIZED') {
    if (reason === 'missing') return '请求没带 key：检查凭据是否配好。';
    if (reason === 'malformed' || reason === 'unknown') return 'key 不对。检查凭据里的值是不是 pk_ext_… 开头、有没有被撤销。';
    if (reason === 'agent_gone') return '这把 key 绑的 agent 已被删。让用户在 PodChat 设置 →「外部」里重新建一个并换 key。';
    if (reason === 'revoked') return '这把 key 被撤销了。让用户发一把新的。';
    if (reason === 'not_external') return '这把 key 绑的不是外部 agent。重新建一个外部 agent。';
    if (reason === 'agent_disabled') return '这个外部 agent 被禁用了。让用户在 PodChat 里启用它。';
    return `认证失败（${reason || 'unknown'}）。`;
  }
  if (err === 'EXT_NOT_MEMBER') return '你不在这个群。先调 podchat_chats 看自己在哪些群。';
  if (err === 'EXT_ARCHIVED') return '这个群已归档，只能读不能写。';
  if (err === 'EXT_NO_CHAT') return '没有这个群。先调 podchat_chats 拿正确的 id。';
  if (err === 'EXT_NO_ACTIVE_SESSION') return '这个群现在没有打开的会话段。让用户在 PodChat 里发一条消息或新开一段，再试。';
  if (err === 'EXT_RATE_LIMITED') return `请求太快了，${data?.retryAfterSec ?? 60} 秒后再试。`;
  if (err === 'EXT_BAD_REQUEST') return `参数不对（${data?.field ?? '?'}）。`;
  // ---- 1.1.0：结构面（建群 / 加成员 / 退自己 / 改规则 / 统计）----
  if (err === 'EXT_STRUCTURE_OFF') return '结构操作没开。让用户在 PodChat 设置 →「外部」里打开它。';
  if (err === 'EXT_ADMIN_OFF') return '辅助管理没开（设置 →「外部」）。统计与笔记都要它。';
  if (err === 'EXT_ADMIN_OFF_CHAT') return '这个群没开辅助管理：让用户在群设置里单独打开它。';
  if (err === 'EXT_BAD_MEMBER') {
    const unknown = Array.isArray(data?.unknown) && data.unknown.length ? data.unknown.join('、') : '';
    if (unknown) return `这些 id 不是可用的 agent（要 hosted 且启用）：${unknown}。id 从 podchat_chats 的成员表里抄。`;
    return `成员参数不对（${data?.field ?? 'members'}，${data?.count ?? '?'} 个）。`;
  }
  if (err === 'EXT_TOO_MANY_HOSTED') return `群里 hosted agent 到上限了（最多 ${data?.limit ?? 8}，现在 ${data?.hostedNow ?? '?'} 个）。`;
  if (err === 'EXT_TOO_MANY_IN_CHAT') return `这个群里的外部 agent 到上限了（最多 ${data?.max ?? 8} 个）。`;
  if (err === 'EXT_NOT_SELF') return '只能退自己：memberId 要填自己那一行。';
  if (err === 'EXT_LAST_AGENT') return '退不了：退了之后群里一个 agent 都不剩。先拉一个别的 agent 进来。';
  if (err === 'EXT_BAD_RULE') {
    const unknown = Array.isArray(data?.unknown) && data.unknown.length ? data.unknown.join('、') : '';
    if (unknown) return `规则里有不认的键：${unknown}。只认 7 个键（见 podchat_set_rules 的说明）。`;
    return `规则值不对（${data?.field ?? '?'}）。`;
  }
  /**
   * ★ 1.1.2（PodChat v1.7.1 起）：群在「跟随全局」时服务端直接拒写 ——
   *   以前是回 200 但值被全局盖住（本插件 1.1.1 靠比对回显喊「没生效」，那是旧服务端的兜底）。
   */
  if (err === 'EXT_RULES_INHERITED') {
    return '这个群是「跟随全局」模式，规则改不了：策略字段以全局为准。' +
      '要真改，让用户在 PodChat 群设置里把规则切成独立配置，再来。';
  }
  if (err === 'EXT_IDEMPOTENCY_CONFLICT') return '同一个 clientChatId 上次传的参数不一样。换个 clientChatId 再建。';
  if (err === 'EXT_CHAT_QUOTA') {
    const mins = Math.max(1, Math.ceil(Number(data?.retryAfterSec ?? 3600) / 60));
    return `今天建群额度用完了（上限 ${data?.limit ?? 0} 个/天），约 ${mins} 分钟后或明天再试。`;
  }
  if (status >= 500) return `PodChat 出错（HTTP ${status}）。过一会儿再试。`;
  return `失败（HTTP ${status}）：${(raw ?? '').slice(0, 160)}`;
}

// ---------------------------------------------------------------- 格式化

function clock(ts) {
  if (!ts) return '--:--';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** token 数的短写法（统计回执用）。 */
function fmtTokens(n) {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function senderLabel(sender) {
  if (!sender) return '某人';
  if (sender.kind === 'system') return '系统';
  const suffix = sender.external ? '·外部' : '';
  return `${sender.name ?? sender.id ?? '某人'}${suffix}`;
}

function renderMessage(m, maxChars = TEXT_LIMIT) {
  const who = senderLabel(m.sender);
  const parts = [];
  if (m.attachments?.length) {
    for (const a of m.attachments) {
      const isImg = String(a.mime ?? '').startsWith('image/');
      parts.push(isImg ? '[图]' : `[文件 ${a.name ?? '?'}]`);
    }
  }
  if (m.imageText?.length) parts.push('（图里：' + m.imageText.join('；') + '）');
  let text = String(m.text ?? '');
  if (text.length > maxChars) {
    const rest = text.length - maxChars;
    text = text.slice(0, maxChars) + `…（后面还有 ${rest} 字；要全文调大 maxChars）`;
  }
  if (text) parts.push(text);
  if (m.kind === 'sticker') parts.push('（表情）');
  /**
   * ★★ 1.2.0：**状态位排在「（空）」前面**。
   *
   *   服务端 v1.8 起给未定稿的占位带上 `status`（`queued` / `streaming`），给终态带
   *   `interrupted` / `aborted` / `error`；空正文 + `turnOutcome` 也有了人话。
   *   以前这四种情况和「模型真回了个空」全渲染成「（空）」，消费方分不开
   *   （小嘎 2026-12-08 就是被这个坑了两轮）。
   */
  const tag = STATUS_TEXT[m.status] ?? OUTCOME_TEXT[m.turnOutcome] ?? '';
  if (tag) parts.push(tag);
  const head = `#${m.seq} ${clock(m.createdAt)} ${who}：${parts.join(' ') || '（空）'}`;
  const lines = [head];
  if (m.kind === 'sticker') lines.push('        （发表情）');
  if (m.mentionsMe) lines.push('        ↳ 提到了你');
  return lines.join('\n');
}

// ---------------------------------------------------------------- 插件

export function apply(ctx, config = {}) {
  const baseUrl = normalizeBase(config.baseUrl);
  const keyRef = config.keyRef || 'PODCHAT_EXT_KEY';
  const defaultChatId = String(config.defaultChatId ?? '').trim();
  const defineTool = loadDefineTool() ?? fallbackDefineTool;
  const log = (msg) => {
    try {
      ctx.logger?.info?.(`[podchat-ext] ${msg}`);
    } catch {
      /* ignore */
    }
  };

  /** 统一入口：拿 key → 调用 → 出错时返回人话。 */
  async function run(handler) {
    const k = await readKey(ctx, keyRef);
    if (!k.ok) {
      return `没配 key。让用户在 DSH 设置 → 凭据里为 \`${k.ref}\` 填一把 PodChat 外部 key（PodChat 设置 →「外部」→ 发一把新钥匙）。`;
    }
    return handler(k.value);
  }

  /** 从 `GET /api/ext/chats` 里取某个群的**成员对象**（带名字）；拿不到返回 null。 */
  async function fetchChatMembers(key, chatId) {
    const list = await callPodChat({ baseUrl, key, path: '/api/ext/chats' });
    if (!list.ok) return null;
    const c = (list.data?.chats ?? []).find((x) => x.id === chatId);
    const ms = c?.members;
    return Array.isArray(ms) && ms.length && typeof ms[0] === 'object' ? ms : null;
  }

  // ---------------------------------------------------------------- chats

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_chats',
        description:
          '列出这个 agent 在 PodChat 里能被拉进的群：群 id、未读数、最新消息序号、自己读到哪，每个群后面还有成员表。' +
          '第一次接触 PodChat 或不确定该去哪个群时先调它。返回的第一行是自己在这边的身份，第二行是三方开关' +
          '（建群额度 / 结构操作 / 辅助管理）。建群与加人要用的 agent id 就在成员表里。',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute() {
          return run(async (key) => {
            const r = await callPodChat({ baseUrl, key, path: '/api/ext/me' });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const me = r.data?.agent ?? {};
            const channel = r.data?.channel ?? {};
            const list = await callPodChat({ baseUrl, key, path: '/api/ext/chats' });
            if (!list.ok) return explain(list.status, list.data, list.raw);
            const chats = list.data?.chats ?? [];
            const head = `这个身份在 PodChat 里叫【${me.name ?? '?'}】${me.handle ? `（@${me.handle}）` : ''}。`;
            /**
             * ★ 1.1.0：把「能做什么」直接说出来（`/api/ext/me` 的 `channel` 就是给这个用的）。
             *   以前没有这行，agent 只能试探着调一次结构口、吃一个 403 才知道开关是关的。
             */
            const quota = Number(channel.chatCreatePerDay ?? 0);
            /** ★ 1.1.3：PodChat v1.7.4 起 `0` 表示**不限**（此前是 0 = 禁建）。 */
            const createCap = Number.isFinite(quota) && quota > 0 ? `${quota}/天` : '不限';
            const caps = [
              `建群 ${createCap}`,
              `结构操作 ${channel.structureActions ? '开' : '关'}`,
              `辅助管理 ${channel.admin ? '开' : '关'}`,
            ].join(' · ');
            /**
             * ★ 1.2.0：**文件区自报**。以前「把材料放哪」只能靠翻文档猜（小嘎 2026-12-08 第 4 条：
             *   他把文件放在 D 盘老路径，agent 居然读到了 —— 事后才推断是额外只读区涵盖了它）。
             *   `root` 只有用户开了「显示本机路径」才有；没有就只说别名，够读不够拷。
             */
            const files = r.data?.files ?? {};
            const fileBits = [];
            if (files.shared?.virtual) fileBits.push(`${files.shared.virtual}（共享区只读）`);
            for (const e of files.extraReadOnly ?? []) {
              fileBits.push(`extra/${e.alias}${e.root ? ` = ${e.root}` : ''}（只读${e.root ? '' : '；本机路径未显示'}）`);
            }
            const fileLine = fileBits.length ? `文件：${fileBits.join(' · ')}` : '';
            if (!chats.length) return `${head}\n能力：${caps}\n${fileLine ? fileLine + '\n' : ''}还没被拉进任何群：让用户在 PodChat 里把这个外部 agent 加进群。`;
            /** 成员表是 `create_group` / `add_members` 取 id 的唯一入口（外部身份不能列全部 agent）。 */
            const renderMember = (m) => {
              const kind = m.kind ?? (m.external ? 'external' : 'hosted');
              const self = m.self ? '·自己' : '';
              const id = m.id && m.id !== m.name ? `(${m.id})` : '';
              return `${m.name ?? m.id ?? '?'}·${kind}${self}${id}`;
            };
            const lines = chats.map((c) => {
              const title = c.title || (c.kind === 'dm' ? '私聊' : c.id);
              const archived = c.archived ? '（已归档，只读）' : '';
              const row = `- ${title}${archived} (${c.id}) 未读 ${c.unread ?? 0} / 最新 #${c.latestSeq ?? 0} / 读到 #${c.lastRead ?? 0}`;
              const members = Array.isArray(c.members) ? c.members : [];
              return members.length ? `${row}\n    成员：${members.map(renderMember).join('、')}` : row;
            });
            return [
              head,
              `能力：${caps}`,
              ...(fileLine ? [fileLine] : []),
              ...lines,
              '',
              '读消息用 podchat_read，说话用 podchat_say，等一轮用 podchat_wait；',
              '成员的 id 就在上面的成员表里；**没同群过的 agent** 用 podchat_agents 查（建群/加人都要完整 id）。',
            ].join('\n');
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- read

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_read',
        description:
          '读某个 PodChat 群的消息。默认从「上次读到哪」往后读 20 条，读完把游标推到**已定稿**的最后一条。' +
          '只能看到最近 50 条可读消息，入群之前的看不到；看不到原图与附件本体。' +
          '★ 回执里的「（正在写…）」是占位：那个 agent 还没写完，用 podchat_wait 等它，别把「没新消息」当成「没人回」。',
        parameters: {
          chatId: { type: 'string', description: '群 id（先调 podchat_chats 拿）' },
          since: { type: 'number', optional: true, description: '从这条之后读（不给 = 服务端记录的「读到哪」）' },
          before: { type: 'number', optional: true, description: '往回翻（不推进游标，不能和 since 同时给）' },
          limit: { type: 'number', optional: true, description: `读几条，默认 ${DEFAULT_READ}，上限 ${MAX_READ}` },
          maxChars: { type: 'number', optional: true, description: `单条最多几字，默认 ${TEXT_LIMIT}、上限 ${MAX_CHARS}；回执总字数另有 ${TOTAL_CHARS} 的帽` },
          scope: { type: 'string', enum: ['all', 'session'], optional: true, description: "all = 整群（默认）；session = 只看最新一段会话" },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';
          if (args.since !== undefined && args.before !== undefined) return 'since 和 before 不能同时给：一个往后读、一个往回翻。';
          const limit = Math.max(1, Math.min(MAX_READ, Math.floor(Number(args.limit ?? DEFAULT_READ) || DEFAULT_READ)));
          const perMsg = Math.max(1, Math.min(MAX_CHARS, Math.floor(Number(args.maxChars ?? TEXT_LIMIT) || TEXT_LIMIT)));

          return run(async (key) => {
            // ① 显式 since：没给就查 chats 拿 lastRead（不另存本地状态，避免和服务端分叉）
            let since = args.since;
            if (since === undefined && args.before === undefined) {
              const list = await callPodChat({ baseUrl, key, path: '/api/ext/chats' });
              if (!list.ok) return explain(list.status, list.data, list.raw);
              const c = (list.data?.chats ?? []).find((x) => x.id === chatId);
              if (!c) return `不在这个群（${chatId}）。先调 podchat_chats 看自己在哪些群。`;
              since = c.lastRead ?? 0;
              // ② 读之前先确认「上次读到这」——这样 kill 窗口丢的只是这一批（seq > since），重读还在
              await callPodChat({ baseUrl, key, method: 'POST', path: `/api/ext/chats/${chatId}/read`, body: { seq: since } });
            }

            const q = new URLSearchParams();
            if (since !== undefined) q.set('since', String(since));
            if (args.before !== undefined) q.set('before', String(args.before));
            if (args.scope === 'session') q.set('scope', 'session');
            q.set('limit', String(limit));
            q.set('advance', '0'); // ★ 永远不让服务端偷偷推

            const r = await callPodChat({ baseUrl, key, path: `/api/ext/chats/${chatId}/messages?${q.toString()}` });
            if (!r.ok) return explain(r.status, r.data, r.raw);

            const msgs = r.data?.messages ?? [];
            const isBackward = args.before !== undefined;
            const isSession = args.scope === 'session';
            if (!msgs.length) {
              const pend = Number(r.data?.pending ?? 0);
              const tail = pend > 0 ? `（但还有 ${pend} 条在写：用 podchat_wait 等它写完）` : '';
              return isBackward ? '再往前没有更多消息了。' : `没有新消息。${tail}`;
            }

            /**
             * ★★ 1.2.0：ack **`cursorCap`**，不是 `messages[last].seq`。
             *
             *   服务端 v1.8 起 `cursorCap` = 「最早一条未定稿 - 1」（且不低于窗口底）。
             *   以前这里 ack 最后一条的 seq —— 最后一条正好是占位时，游标就推过了它，
             *   它写完了也永远读不到（小嘎 2026-12-08 误判两轮的那个事故）。
             *   ★ 老服务端不返回 `cursorCap` 时退回老口径（降级不炸）。
             */
            let ackNote = '';
            if (!isBackward && !isSession) {
              const lastSeq = msgs[msgs.length - 1].seq;
              const capRaw = Number(r.data?.cursorCap);
              const ackSeq = Number.isFinite(capRaw) ? capRaw : lastSeq;
              if (ackSeq > 0 && ackSeq < lastSeq) {
                ackNote = `（游标只推到 #${ackSeq}：后面还有在写的，没让它推过去）`;
              }
              const ack = await callPodChat({ baseUrl, key, method: 'POST', path: `/api/ext/chats/${chatId}/read`, body: { seq: ackSeq } });
              if (!ack.ok) ackNote = `（游标没推进：${explain(ack.status, ack.data, ack.raw)}）`;
            }

            const from = msgs[0].seq;
            const to = msgs[msgs.length - 1].seq;
            const title = isBackward ? `往回翻到 #${from}–#${to}` : `#${from}–#${to}，共 ${msgs.length} 条`;
            const lines = [`群 ${chatId}：${title}${ackNote}`, ''];
            let used = 0;
            for (const m of msgs) {
              const budget = Math.min(perMsg, Math.max(200, TOTAL_CHARS - used));
              const block = renderMessage(m, budget);
              used += block.length;
              lines.push(block);
              if (used >= TOTAL_CHARS) {
                lines.push('', `（回执到 ${TOTAL_CHARS} 字的上限了，后面还有消息没展开：调小 limit 或带 since 分段读）`);
                break;
              }
            }
            const pending = Number(r.data?.pending ?? 0);
            if (pending > 0) {
              lines.push('', `（还有 ${pending} 条在写：用 podchat_wait 等它写完，别把「没新消息」当成「没人回」）`);
            }
            if (r.data?.hasMore) lines.push('', '（还有更多：可以再调一次接着读）');
            return lines.join('\n');
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- wait（1.2.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_wait',
        description:
          '等这个群接下来的动静，**一次调用替代 sleep 轮询**。默认等到「这一轮跑完」才返回（untilQuiet 默认 true，此时 count 不起作用）；' +
          '想纯等 N 条新消息就把 untilQuiet 传 false。\n' +
          '★ 刚 podchat_say({trigger:"round"}) 或 podchat_round 过，把回执里的 roundToken 原样带上 —— 那样只认这一轮。\n' +
          '★ 返回时会把等到的消息按 podchat_read 的格式打出来，并说明「等到了什么」：一轮结束但 0 条发言也会明说（不是「没人回」）。\n' +
          '★ 超时不是错误：回执会说明是「没看到轮在跑」还是「这一轮还没跑完」。',
        parameters: {
          chatId: { type: 'string', optional: true, description: '群 id（不给就用插件配置的 defaultChatId）' },
          since: { type: 'number', optional: true, description: '从这条之后算新（不给 = 服务端记录的「读到哪」）' },
          count: { type: 'number', optional: true, description: 'untilQuiet=false 时：等够几条已定稿消息，默认 1' },
          timeoutSec: { type: 'number', optional: true, description: `最多等几秒，默认 ${DEFAULT_WAIT_SEC}、上限 ${MAX_WAIT_SEC}` },
          untilQuiet: { type: 'boolean', optional: true, description: '默认 true = 等到这一轮跑完；false = 只等 N 条消息' },
          roundToken: { type: 'string', optional: true, description: 'podchat_say / podchat_round 回执里的 roundToken（有就带上，只认那一轮）' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';
          const timeoutSec = Math.max(1, Math.min(MAX_WAIT_SEC, Math.floor(Number(args.timeoutSec ?? DEFAULT_WAIT_SEC) || DEFAULT_WAIT_SEC)));
          const untilQuiet = args.untilQuiet !== false;

          return run(async (key) => {
            // since 缺省和服务端一致：取「读到哪」。旧积压本来就该读，别为了等新一轮把它跳过去
            let since = args.since;
            if (since === undefined) {
              const list = await callPodChat({ baseUrl, key, path: '/api/ext/chats' });
              if (!list.ok) return explain(list.status, list.data, list.raw);
              const c = (list.data?.chats ?? []).find((x) => x.id === chatId);
              if (!c) return `不在这个群（${chatId}）。先调 podchat_chats 看自己在哪些群。`;
              since = c.lastRead ?? 0;
            }

            const q = new URLSearchParams();
            if (since !== undefined) q.set('since', String(since));
            if (args.count !== undefined) q.set('count', String(Math.max(1, Math.min(50, Math.floor(Number(args.count) || 1)))));
            q.set('timeoutSec', String(timeoutSec));
            q.set('untilQuiet', untilQuiet ? '1' : '0');
            const rt = String(args.roundToken ?? '').trim();
            if (rt) q.set('roundToken', rt);

            const r = await callPodChat({
              baseUrl,
              key,
              path: `/api/ext/chats/${chatId}/wait?${q.toString()}`,
              // 服务端最长会挂 timeoutSec，客户端要多留余量
              timeoutMs: timeoutSec * 1000 + 15_000,
            });
            if (!r.ok) return explain(r.status, r.data, r.raw);

            const d = r.data ?? {};
            const msgs = Array.isArray(d.messages) ? d.messages : [];
            const spoke = Number(d.spoke ?? 0);
            const secs = (Number(d.waitedMs ?? 0) / 1000).toFixed(1);
            const reasonText = {
              count: `收到 ${spoke} 条`,
              quiet: spoke > 0 ? `一轮结束了，收到 ${spoke} 条` : '一轮结束了，0 条发言（全员没说话或没被选中）',
              timeout: d.sawRound ? '这一轮还没跑完（有人在写），可以再来一次' : '没看到轮在跑，也没有新消息',
              round_gone: '那一轮已经结束了（token 不在注册表），下面是它之后的消息',
              interrupted: '这一轮被中断了（服务重启或崩溃），不是正常结束',
            }[d.reason] ?? `结束了（${d.reason ?? '?'}）`;

            // 拿到了就 ack 到 cursorCap（服务端算好的「不越过未定稿」的位置）
            let ackNote = '';
            if (msgs.length) {
              const capRaw = Number(d.cursorCap);
              const ackSeq = Number.isFinite(capRaw) ? capRaw : msgs[msgs.length - 1].seq;
              const ack = await callPodChat({ baseUrl, key, method: 'POST', path: `/api/ext/chats/${chatId}/read`, body: { seq: ackSeq } });
              if (!ack.ok) ackNote = `（游标没推进：${explain(ack.status, ack.data, ack.raw)}）`;
            }

            const lines = [`群 ${chatId}：等了 ${secs}s — ${reasonText}${ackNote}`, ''];
            let used = 0;
            for (const m of msgs) {
              const budget = Math.min(TEXT_LIMIT, Math.max(200, TOTAL_CHARS - used));
              const block = renderMessage(m, budget);
              used += block.length;
              lines.push(block);
              if (used >= TOTAL_CHARS) break;
            }
            const pending = Number(d.pending ?? 0);
            if (pending > 0) lines.push('', `（还有 ${pending} 条在写，可以再等一次）`);
            return lines.join('\n').trimEnd();
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- agents（1.2.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_agents',
        description:
          '列 PodChat 里**可以被拉进群**的 hosted agent（完整 id / 名字 / handle）。' +
          '建群或加人要的是 id，而 podchat_chats 只给「已在其中的群」的成员表 —— 没同群过的 agent 用它查。' +
          '需要设置里开着「外部 agent 建群」（structure_actions）。',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute() {
          return run(async (key) => {
            const r = await callPodChat({ baseUrl, key, path: '/api/ext/agents' });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const list = Array.isArray(r.data?.agents) ? r.data.agents : [];
            if (!list.length) return '没有可拉的 hosted agent（设置 → agent 里先建一个）。';
            const lines = [`可拉的 hosted agent（${r.data?.total ?? list.length}）：`];
            for (const a of list) lines.push(`- ${a.name ?? a.id}（${a.handle ? '@' + a.handle : '无 handle'}）\n  id=${a.id}`);
            lines.push('', '建群时把 id 填进 podchat_create_group 的 members；加人填进 podchat_add_members 的 agentIds。');
            return lines.join('\n');
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- say

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_say',
        description:
          '在 PodChat 群里说一句话。默认只是**插话**（trigger="none"），不会叫醒任何 agent。\n' +
          '★ **要内部 agent 回应，必须显式传 trigger="round"** —— 不传就没有人醒，这是最常见的踩坑点。\n' +
          '★ 传了 round 之后：那一轮由这条消息的内容选人（正文里 @handle 可直接点名）；\n' +
          '  受服务端冷却（默认 30s）与配额（每 5 分钟 5 次）约束，被挡会返回 trigger_cooldown / trigger_quota。\n' +
          '★ 只有「真的需要它干活/回答」才传 round；纯粹报个到、留句话，用默认的 none。',
        parameters: {
          chatId: { type: 'string', description: '群 id' },
          text: { type: 'string', description: '要说的话（1~4000 字）' },
          trigger: {
            type: 'string',
            enum: ['none', 'round'],
            optional: true,
            description: 'none（默认）=只插话不叫醒；round=开一轮，让内部 agent 回。要人回必须显式传 round。',
          },
          replyTo: { type: 'string', optional: true, description: '引用哪条消息的 id（podchat_read 里有）' },
          clientMsgId: {
            type: 'string',
            optional: true,
            description: '只在重发「结果不确定的上一条」时填回执里给的那个 id，别自己编',
          },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          const text = String(args.text ?? '').trim();
          if (!chatId) return '要给 chatId（先调 podchat_chats）。';
          if (!text) return '要说的话是空的。';
          if (text.length > 4000) return `太长了（${text.length} 字，上限 4000）。分成几条说。`;
          const replyTo = args.replyTo ? String(args.replyTo) : null;
          /**
           * ★★ v1.3.0（联调实测 + 评审选 A）：
           *
           *   以前这个工具**根本没有 trigger 参数**，服务端默认 `trigger:'none'`，
           *   于是「外部 agent @ 内部 agent」永远不会起轮 —— 库里 seq=16/17 两条
           *   `@某内部 agent 帮我查天气` 只有 `action:"say"` 审计、没有任何 pick_json，就是这条。
           *
           *   为什么选 A（插件加参数）而不是 B（服务端把 @ 当开轮）：
           *   B 的危险是**「引用也算叫醒」** —— agent 转述历史消息时正文里带 @xxx，
           *   `parseMentions` 对自由文本匹配，等于外部 key 每引用一次人就可能误开一轮。
           *   A 的语义边界干净：**传了 round 才是「我要它回」**。
           */
          const trigger = args.trigger === 'round' ? 'round' : 'none';

          return run(async (key) => {
            // 幂等键：每次现生成；只有「结果不确定」的发送才复用
            const cacheKey = `${chatId}\u0000${text}\u0000${replyTo ?? ''}`;
            const cached = pendingSends.get(cacheKey);
            const now = Date.now();
            let clientMsgId = String(args.clientMsgId ?? '').trim();
            if (!clientMsgId && cached && now - cached.at < RETRY_TTL_MS) clientMsgId = cached.id;
            const freshId = `dsh-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            if (!clientMsgId) clientMsgId = freshId;

            const r = await callPodChat({
              baseUrl,
              key,
              method: 'POST',
              path: `/api/ext/chats/${chatId}/messages`,
              // ★ v1.3.0：trigger 默认 none；传 round 才会开一轮
              body: { text, clientMsgId, trigger, ...(replyTo ? { replyTo } : {}) },
            });

            if (r.ok) {
              pendingSends.delete(cacheKey);
              const seq = r.data?.message?.seq;
              const deduped = r.data?.deduped ? '（这条之前已经发过，没重复发）' : '';
              /**
               * ★★ v1.3.0：**把起轮结果说出来**。
               *   以前回执只有「已发送 #N」，于是「传了 round 但被冷却挡掉」时
               *   调用方以为已经叫醒人了，实际什么都没发生 —— 这就是 12-03 那次
               *   「审计里出现 trigger_cooldown，但对话里没人知道」的翻版。
               */
              const t = r.data?.trigger ?? {};
              let trigNote = '';
              if (trigger === 'round') {
                if (t.started) {
                  const who = Array.isArray(t.speakers) && t.speakers.length ? `，叫到了 ${t.speakers.length} 个` : '';
                  trigNote = `\n已开一轮${who}（roundToken=${String(t.roundToken ?? '?').slice(-6)}）`;
                } else if (t.reason === 'trigger_cooldown') {
                  trigNote = `\n⚠ 这一轮**没开成**：冷却中，${t.retryAfterSec ?? '?'} 秒后再试（消息已送达，但没人被叫醒）`;
                } else if (t.reason === 'trigger_quota') {
                  trigNote = `\n⚠ 这一轮**没开成**：5 分钟配额用完了，${t.retryAfterSec ?? '?'} 秒后再试（消息已送达，但没人被叫醒）`;
                } else if (t.reason === 'no_speakers') {
                  trigNote = '\n⚠ 这一轮**没开成**：没有任何 agent 被选中（群里可能没配可发言的 agent）';
                } else if (t.reason === 'busy') {
                  trigNote = '\n⚠ 这一轮**没开成**：群里正有一轮在跑，等它结束后再发一次';
                } else if (t.reason === 'safe_mode') {
                  trigNote = '\n⚠ 这一轮**没开成**：这个群在刹车（safe_mode）';
                } else if (t.reason) {
                  trigNote = `\n⚠ 这一轮没开成：${t.reason}`;
                }
              }
              return `已发送${seq ? ` #${seq}` : ''}${deduped}${trigNote}。clientMsgId=${clientMsgId}`;
            }

            // 结果不确定 → 缓存 id，让下一次同参数重试复用（服务端幂等生效）
            const uncertain = r.status === 0 || r.status >= 500;
            if (uncertain) {
              pendingSends.set(cacheKey, { id: clientMsgId, at: now });
              return `发送结果不确定：${explain(r.status, r.data, r.raw)}\n如果重试，把 clientMsgId=${clientMsgId} 原样带上，服务端不会重复发。`;
            }
            return explain(r.status, r.data, r.raw);
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- create_group（1.1.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_create_group',
        description:
          '建一个 PodChat 群。成员的 id 从 podchat_chats 的成员表里抄（只收 hosted 且启用的 agent，1~8 个，不含自己）。\n' +
          '默认把用户拉进群（inviteUser=false 才不拉）；建群有每日额度，用完会返回配额错误。\n' +
          '重试时把同一个 clientChatId 带上，服务端不会建出两个群。',
        parameters: {
          members: { type: 'array', items: { type: 'string' }, description: '成员 agent id，1~8 个；混进一个非法 id 会被整包拒' },
          title: { type: 'string', optional: true, description: '群名，≤80 字（不给就是无标题群）' },
          rules: { type: 'object', additionalProperties: true, optional: true, description: '群规则，只认 7 个键（见 podchat_set_rules）' },
          inviteUser: { type: 'boolean', optional: true, description: '是否把用户拉进群，默认 true' },
          clientChatId: { type: 'string', optional: true, description: '幂等键，≤64 字：重试用同一个，服务端不会建两个群' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const raw = Array.isArray(args.members) ? args.members : [];
          const members = [...new Set(raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))];
          if (members.length < 1 || members.length > 8) return `members 要 1~8 个 agent id（现在 ${members.length} 个）。`;
          const title = typeof args.title === 'string' ? args.title.trim() : '';
          if (title.length > 80) return `群名太长（${title.length} 字，上限 80）。`;
          const clientChatId = String(args.clientChatId ?? '').trim();
          if (clientChatId.length > 64) return `clientChatId 太长（${clientChatId.length} 字，上限 64）。`;

          const body = { kind: 'group', members };
          if (title) body.title = title;
          if (clientChatId) body.clientChatId = clientChatId;
          if (args.inviteUser === false) body.inviteUser = false;
          if (args.rules && typeof args.rules === 'object' && !Array.isArray(args.rules)) body.rules = args.rules;

          return run(async (key) => {
            const r = await callPodChat({ baseUrl, key, method: 'POST', path: '/api/ext/chats', body });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const chat = r.data?.chat ?? {};
            /**
             * ★ 1.1.1：`POST /api/ext/chats` 回的 `members` 是 **id 字符串数组**（服务端 `listMembers`），
             *   而 `GET /api/ext/chats` 回的是成员对象（带 name/kind/self）。这里统一成对象；
             *   拿不到名字就只能显示 id（2026-12-07 真调时这里渲染成了 undefined）。
             */
            let ms = Array.isArray(chat.members) ? chat.members : [];
            if (ms.length && typeof ms[0] === 'string') {
              const named = await fetchChatMembers(key, chat.id);
              ms = named ?? ms.map((id) => ({ id }));
            }
            const who = ms.map((m) => `${m.name ?? m.id}${m.self ? '（自己）' : ''}`).join('、');
            const deduped = r.data?.deduped ? '\n（这个 clientChatId 之前建过：返回的是原来那个群，没有新建）' : '';
            return `已建群「${chat.title || '（无标题）'}」id=${chat.id}${deduped}\n成员 ${ms.length} 个：${who || '（无）'}`;
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- round（1.1.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_round',
        description:
          '只开一轮、不发消息：让群里的内部 agent 按规则自己接一轮。与 podchat_say 传 trigger="round" 的区别是不留一条消息。\n' +
          '返回 started:false 时看 reason：safe_mode / trigger_cooldown / trigger_quota / busy / no_speakers 都是「没开成」。',
        parameters: {
          chatId: { type: 'string', optional: true, description: '群 id（不给就用插件配置的 defaultChatId）' },
          reason: { type: 'string', optional: true, description: '开这一轮的原因，只进审计，≤200 字' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';
          const reason = String(args.reason ?? '').trim().slice(0, 200);

          return run(async (key) => {
            const r = await callPodChat({
              baseUrl,
              key,
              method: 'POST',
              path: `/api/ext/chats/${chatId}/round`,
              body: reason ? { reason } : {},
            });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const d = r.data ?? {};
            if (d.started) {
              const n = Array.isArray(d.speakers) ? d.speakers.length : 0;
              return `已开一轮：叫到 ${n} 个（roundToken=${String(d.roundToken ?? '?').slice(-6)}）。`;
            }
            const retry = d.retryAfterSec ? `，${d.retryAfterSec} 秒后再试` : '';
            const why = {
              safe_mode: '这个群在刹车（safe_mode）',
              trigger_cooldown: `冷却中${retry}`,
              trigger_quota: `5 分钟配额用完了${retry}`,
              busy: '群里正有一轮在跑，等它结束再试',
              no_speakers: '没有任何 agent 被选中（群里可能没配可发言的 agent）',
              internal: '服务端内部出错，过一会儿再试',
            }[d.reason];
            return `这一轮没开成：${why ?? d.reason ?? '未知原因'}。`;
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- stats（1.1.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_stats',
        description:
          '读本群最近 N 天的聚合统计：消息量与类型、谁说得最多、轮次来源（用户/外部/自动）、花费、成员数。' +
          '只回数字，不回任何原文。需要全局或本群开着辅助管理。',
        parameters: {
          chatId: { type: 'string', optional: true, description: '群 id（不给就用插件配置的 defaultChatId）' },
          days: { type: 'number', optional: true, description: '看最近几天，1~90，默认 7' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';
          const days = Math.max(1, Math.min(90, Math.floor(Number(args.days ?? 7) || 7)));

          return run(async (key) => {
            const r = await callPodChat({ baseUrl, key, path: `/api/ext/chats/${chatId}/stats?days=${days}` });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const d = r.data ?? {};
            const m = d.messages ?? {};
            const kinds =
              m.byKind && Object.keys(m.byKind).length
                ? Object.entries(m.byKind).map(([k, v]) => `${k} ${v}`).join(' / ')
                : '无';
            const speakers =
              (d.speakers ?? [])
                .slice(0, 6)
                .map((s) => `${s.name ?? s.agentId} ${s.count}`)
                .join('、') || '无';
            const rounds = d.rounds ?? {};
            const cost = d.cost ?? {};
            const cents = Number(cost.total ?? 0).toFixed(4);
            const money = cost.unpriced ? `$${cents}（有调用没配价，只算了能算的部分）` : `$${cents}`;
            const models =
              (cost.byModel ?? [])
                .slice(0, 3)
                .map((x) => `${x.model} ${fmtTokens(x.tokensIn)}/${fmtTokens(x.tokensOut)} $${Number(x.cost ?? 0).toFixed(4)}`)
                .join('；') || '';
            const mem = d.members ?? {};
            return [
              `群 ${chatId} 最近 ${days} 天：`,
              `- 消息 ${m.total ?? 0} 条（${kinds}）`,
              `- 发言最多：${speakers}`,
              `- 轮次：用户 ${rounds.user ?? 0} / 外部 ${rounds.external ?? 0} / 自动 ${rounds.auto ?? 0}`,
              `- 花费 ${money}${models ? `（${models}）` : ''}`,
              `- 成员：hosted ${mem.hosted ?? 0} / external ${mem.external ?? 0}`,
            ].join('\n');
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- add_members（1.1.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_add_members',
        description:
          '往群里加 hosted agent。整包拒：混进一个非法 id 就一个都不加。加完群里的 hosted agent 不能超过 8 个。' +
          '已经在群里的会进 skipped，不算失败。',
        parameters: {
          chatId: { type: 'string', optional: true, description: '群 id（不给就用插件配置的 defaultChatId）' },
          agentIds: { type: 'array', items: { type: 'string' }, description: '要加的 agent id，1~8 个' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';
          const raw = Array.isArray(args.agentIds) ? args.agentIds : [];
          const agentIds = [...new Set(raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))];
          if (agentIds.length < 1 || agentIds.length > 8) return `agentIds 要 1~8 个（现在 ${agentIds.length} 个）。`;

          return run(async (key) => {
            const r = await callPodChat({
              baseUrl,
              key,
              method: 'POST',
              path: `/api/ext/chats/${chatId}/members`,
              body: { agentIds },
            });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const added = Array.isArray(r.data?.added) ? r.data.added : [];
            const skipped = Array.isArray(r.data?.skipped) ? r.data.skipped : [];
            const nameOf = (id) => {
              const hit = (r.data?.members ?? []).find((m) => m.id === id);
              return hit ? `${hit.name ?? id}（${id}）` : id;
            };
            const parts = [`已加 ${added.length} 个：${added.map(nameOf).join('、') || '（无）'}`];
            if (skipped.length) parts.push(`本来就在群里 ${skipped.length} 个：${skipped.map(nameOf).join('、')}`);
            const members = Array.isArray(r.data?.members) ? r.data.members : [];
            parts.push(`现在成员 ${members.length} 个：${members.map((m) => `${m.name ?? m.id}${m.self ? '（自己）' : ''}`).join('、')}`);
            return parts.join('\n');
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- leave（1.1.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_leave',
        description:
          '退出这个群（只能退自己）。退完群里一个 agent 都不剩会被拒；退出后读不到这个群了。',
        parameters: {
          chatId: { type: 'string', optional: true, description: '群 id（不给就用插件配置的 defaultChatId）' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';

          return run(async (key) => {
            // ★ 只能退自己：自己的 id 从 /api/ext/me 取，不从参数来（参数来自模型，不能决定退谁）
            const meR = await callPodChat({ baseUrl, key, path: '/api/ext/me' });
            if (!meR.ok) return explain(meR.status, meR.data, meR.raw);
            const selfId = meR.data?.agent?.id;
            if (!selfId) return '拿不到自己在这个 PodChat 里的 id，不能退。';
            const r = await callPodChat({
              baseUrl,
              key,
              method: 'DELETE',
              path: `/api/ext/chats/${chatId}/members/${encodeURIComponent(selfId)}`,
            });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const left = (Array.isArray(r.data?.members) ? r.data.members : [])
              .filter((m) => !m.self)
              .map((m) => `${m.name ?? m.id}（${m.id}）`)
              .join('、');
            return `已退出群 ${chatId}。群里还剩：${left || '（没有别人了）'}`;
          });
        },
      }),
    ),
  );

  // ---------------------------------------------------------------- set_rules（1.1.0）

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'podchat_set_rules',
        description:
          '改群规则：只传要改的键、其余不动；值传 null 就是删掉这个键；空对象会被拒（避免「不改」和「清空」两种理解）。\n' +
          '白名单 7 键：speak_policy(mention|pooled) / pool_size(1~20) / max_speakers_per_round(1~20) / ' +
          'gate_mode(off|local|llm) / agent_can_pass(bool) / auto_continue(bool) / cooldown_seconds(0~3600)。',
        parameters: {
          chatId: { type: 'string', optional: true, description: '群 id（不给就用插件配置的 defaultChatId）' },
          rules: { type: 'object', additionalProperties: true, description: '要改的键值；null 表示删掉这个键' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute(args = {}) {
          const chatId = String(args.chatId ?? '').trim() || defaultChatId;
          if (!chatId) return '要给 chatId（先调 podchat_chats 看有哪些群）。';
          const rules = args.rules;
          if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return 'rules 要是一个对象（{键: 值}）。';
          if (Object.keys(rules).length === 0) return 'rules 是空的：要改哪个键就传哪个键；要删键就把它的值写成 null。';

          return run(async (key) => {
            const r = await callPodChat({
              baseUrl,
              key,
              method: 'PUT',
              path: `/api/ext/chats/${chatId}/rules`,
              body: { rules },
            });
            if (!r.ok) return explain(r.status, r.data, r.raw);
            const eff = r.data?.rules ?? {};
            const keys = Object.keys(rules);
            const now = Object.entries(eff)
              .map(([k, v]) => `${k}=${v}`)
              .join(' ');
            /**
             * ★★ 1.1.1（2026-12-07 真调抓到）：群默认 `rules_mode: 'inherit'`，此时
             *   `chatRules()` 回的是**全局规则**，本群 rules_json 里刚写的值被盖住 ——
             *   写成功、但行为不变，回显也永远是全局值。`rules_mode` 不在外部白名单里，
             *   所以外部身份改不动它。这里把「写了但没生效」说出来，别让人以为改成了。
             */
            const shadowed = Object.entries(rules)
              .filter(([, v]) => v !== null)
              .filter(([k, v]) => eff[k] !== v)
              .map(([k]) => k);
            const warn = shadowed.length
              ? `\n⚠ ${shadowed.join('、')} 写进去了但没生效：这个群在「跟随全局」模式，策略字段以全局规则为准` +
                '（外部身份改不了 rules_mode）。要真改，让用户在 PodChat 群设置里把规则切成独立配置。'
              : '';
            return `已改 ${keys.length} 个键（${keys.join('、')}）。现在的 7 个键：${now}${warn}`;
          });
        },
      }),
    ),
  );

  log(`已加载，baseUrl=${baseUrl}，keyRef=${keyRef}`);
}
