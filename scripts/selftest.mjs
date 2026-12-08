// dsh-podchat-ext 自检：假 fetch + 假 ctx，覆盖设计稿 §3.6 的 1/2/3/6/7/8
//
// 用法：node scripts/selftest.mjs
//
// Created by Zhili
// Executive Produced by June
import { apply } from '../index.js';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const BASE = 'http://127.0.0.1:2333';

/** 造一个假 ctx：记录注册的工具，credentials 可控。 */
function makeCtx({ key = 'pk_ext_' + 'a'.repeat(43), resolveThrows = false } = {}) {
  const tools = new Map();
  return {
    tools: {
      register(t) {
        tools.set(t.name, t);
        return () => tools.delete(t.name);
      },
    },
    credentials: {
      async resolve(ref) {
        if (resolveThrows) throw new Error('boom');
        if (!key) return undefined;
        return { value: key, source: 'store' };
      },
    },
    get(name) {
      return name === 'credentials' ? this.credentials : undefined;
    },
    effect(fn) {
      const cleanup = fn();
      return () => cleanup?.();
    },
    logger: { info() {} },
    toolsMap: tools,
  };
}

/** 假 fetch：按 URL 路由到预设响应，同时记录发出去的请求（验不带 URL 参数、带 advance=0 等）。 */
const calls = [];
function installFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers ?? {} });
    for (const [match, resp] of routes) {
      if (u.includes(match)) {
        const r = typeof resp === 'function' ? resp(init) : resp;
        return {
          ok: (r.status ?? 200) < 400,
          status: r.status ?? 200,
          async text() {
            return JSON.stringify(r.body ?? {});
          },
        };
      }
    }
    return { ok: false, status: 404, async text() { return JSON.stringify({ error: 'NOT_ROUTED' }); } };
  };
}

const okChats = {
  status: 200,
  body: {
    agent: { id: 'a1', name: '桌面知理', handle: 'desktop', kind: 'external' },
    key: { id: 'k1', prefix: 'pk_ext_aaa' },
    channel: { enabled: true, admin: true, structureActions: true, chatCreatePerDay: 5 },
    server: { version: '1.7.0' },
  },
};
const okList = {
  status: 200,
  body: {
    chats: [
      { id: 'g1', kind: 'group', title: '写代码的群', archived: false, latestSeq: 120, lastRead: 117, unread: 3,
        members: [
          { id: 'a1', name: '桌面知理', kind: 'external', external: true, self: true },
          { id: 'a2', name: '千问', kind: 'hosted', external: false, self: false },
          { id: 'user:june', name: '用户', kind: 'user', external: false, self: false },
        ] },
      { id: 'g2', kind: 'group', title: '闲聊群', archived: false, latestSeq: 88, lastRead: 88, unread: 0, members: [] },
    ],
  },
};
const okMsgs = {
  status: 200,
  body: {
    messages: [
      { id: 'm118', seq: 118, kind: 'text', sender: { kind: 'user', id: 'user:june', name: '用户', external: false }, text: '这个 bug 谁看下', createdAt: 1796000000000 },
      { id: 'm119', seq: 119, kind: 'text', sender: { kind: 'agent', id: 'a1', name: '桌面知理', external: true }, text: '我看下', createdAt: 1796000060000 },
      { id: 'm120', seq: 120, kind: 'text', sender: { kind: 'agent', id: 'a2', name: '千问', external: false }, text: '@desktop 你看下日志', mentions: ['a1'], mentionsMe: true, createdAt: 1796000120000 },
    ],
    hasMore: false,
  },
};

async function main() {
  console.log('\n=== dsh-podchat-ext 自检 ===\n');

  // ① 没配 key：三个工具仍然注册，但回「没配 key」
  console.log('--- ① 没配 key ---');
  {
    const ctx = makeCtx({ key: '' });
    apply(ctx, { baseUrl: BASE, keyRef: 'PODCHAT_EXT_KEY' });
    ok(
      '十一个工具都注册了',
      [
        'podchat_chats',
        'podchat_read',
        'podchat_say',
        'podchat_create_group',
        'podchat_round',
        'podchat_stats',
        'podchat_add_members',
        'podchat_leave',
        'podchat_set_rules',
        'podchat_wait',
        'podchat_agents',
      ].every((n) => ctx.toolsMap.has(n)),
      [...ctx.toolsMap.keys()].join(','),
    );
    const out = await ctx.toolsMap.get('podchat_chats').execute({});
    ok('★★ 回「没配 key」而不是 401 原文', /没配 key/.test(out) && !/401/.test(out), out.slice(0, 60));
    const out2 = await ctx.toolsMap.get('podchat_say').execute({ chatId: 'g1', text: '喂' });
    ok('★ 说话也一样先拦在 key 上', /没配 key/.test(out2), out2.slice(0, 40));
  }

  // ② 通道关：403 EXT_CHANNEL_OFF → 人话
  console.log('\n--- ② 通道关 ---');
  {
    installFetch([['/api/ext/me', { status: 403, body: { error: 'EXT_CHANNEL_OFF', message: '外部通道未开启' } }]]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const out = await ctx.toolsMap.get('podchat_chats').execute({});
    ok('★★ 回「外部通道没开」+ 指路', /外部通道没开/.test(out) && /设置/.test(out), out);
  }

  // ③ 正常读：mentionsMe、游标两次 ack、advance=0
  console.log('\n--- ③ 读消息 ---');
  {
    calls.length = 0;
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/messages', okMsgs],
      ['/api/ext/chats/g1/read', { status: 200, body: { ok: true, lastRead: 120, moved: true } }],
      ['/api/ext/chats', okList],
    ]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const out = await ctx.toolsMap.get('podchat_read').execute({ chatId: 'g1' });
    ok('★ 读到了三条 + seq 范围', /#118–#120/.test(out) && out.includes('这个 bug 谁看下') && out.includes('我看下'), out.split('\n')[1]);
    ok('★★ mentionsMe 渲染成「提到了你」', /↳ 提到了你/.test(out), '');
    ok('★ 外部发言人带「·外部」', /桌面知理·外部/.test(out), '');
    const msgCall = calls.find((c) => c.url.includes('/messages'));
    ok('★★ 读请求带 advance=0（不让服务端偷偷推游标）', /advance=0/.test(msgCall?.url ?? ''), msgCall?.url ?? 'no call');
    ok('★ 读请求显式带 since=117（= chats.lastRead）', /since=117/.test(msgCall?.url ?? ''), msgCall?.url ?? '');
    const acks = calls.filter((c) => c.url.includes('/read') && c.method === 'POST');
    ok('★★ 两次 ack：读前 117、读完 120', acks.length === 2 && acks[0].body.seq === 117 && acks[1].body.seq === 120, JSON.stringify(acks.map((a) => a.body)));
  }

  // ④ 往回翻：不 ack
  console.log('\n--- ④ 往回翻不推游标 ---');
  {
    calls.length = 0;
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/messages', okMsgs],
      ['/api/ext/chats/g1/read', { status: 200, body: { ok: true, moved: true } }],
      ['/api/ext/chats', okList],
    ]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    await ctx.toolsMap.get('podchat_read').execute({ chatId: 'g1', before: 119 });
    const acks = calls.filter((c) => c.url.includes('/read') && c.method === 'POST');
    ok('★★ before 翻页一次 ack 都没有（游标不倒退）', acks.length === 0, JSON.stringify(acks.map((a) => a.body)));
    ok('★ before 翻页也不查 chats（不需要 lastRead）', !calls.some((c) => c.url.endsWith('/api/ext/chats')), '');
  }

  // ⑤ say：新 id、成功清缓存
  console.log('\n--- ⑤ 说话与幂等 ---');
  {
    calls.length = 0;
    installFetch([['/api/ext/chats/g1/messages', { status: 200, body: { message: { seq: 129 }, deduped: false, trigger: { reason: 'none' } } }]]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const out = await ctx.toolsMap.get('podchat_say').execute({ chatId: 'g1', text: '我想说的是这句' });
    ok('★ 发送成功带 seq 和 clientMsgId', /已发送 #129/.test(out) && /clientMsgId=/.test(out), out);
    const sent = calls.find((c) => c.method === 'POST');
    ok('★ 请求体带 clientMsgId（服务端幂等靠它）', typeof sent?.body?.clientMsgId === 'string' && sent.body.clientMsgId.length > 8, sent?.body?.clientMsgId ?? '');
    ok('★★ 默认发 trigger:"none"（v1.3.0 起固定带这个字段）', sent?.body?.trigger === 'none', JSON.stringify(sent?.body));

    // 传 round 才是 round（默认不叫醒，显式才叫）
    calls.length = 0;
    installFetch([['/api/ext/chats/g1/messages', { status: 200, body: { message: { seq: 131 }, trigger: { started: false, reason: 'trigger_cooldown', retryAfterSec: 30 } } }]]);
    const outR = await ctx.toolsMap.get('podchat_say').execute({ chatId: 'g1', text: '叫一下', trigger: 'round' });
    const sentR = calls.find((c) => c.method === 'POST');
    ok('★★ 传 round 才发 trigger:"round"', sentR?.body?.trigger === 'round', JSON.stringify(sentR?.body));
    ok('★★ round 被冷却挡掉时说清「没开成」+ 秒数', /没开成/.test(outR) && /30 秒/.test(outR), outR.split('\n').pop());

    // 同一句话再发一次（合法重发）：应该是新 id，不是复用
    calls.length = 0;
    await ctx.toolsMap.get('podchat_say').execute({ chatId: 'g1', text: '我想说的是这句' });
    const sent2 = calls.find((c) => c.method === 'POST');
    ok('★★ 合法重发用新 clientMsgId（不按正文去重）', sent2?.body?.clientMsgId !== sent?.body?.clientMsgId, `${sent?.body?.clientMsgId} vs ${sent2?.body?.clientMsgId}`);
  }

  // ⑥ say：结果不确定 → 缓存 id，重试复用
  console.log('\n--- ⑥ 结果不确定的重试 ---');
  {
    calls.length = 0;
    installFetch([['/api/ext/chats/g1/messages', { status: 503, body: { error: 'boom' } }]]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const out1 = await ctx.toolsMap.get('podchat_say').execute({ chatId: 'g1', text: '这条会超时' });
    ok('★★ 5xx → 回「结果不确定」+ 给出 clientMsgId', /结果不确定/.test(out1) && /clientMsgId=/.test(out1), out1.split('\n')[0]);
    const id1 = (out1.match(/clientMsgId=(\S+)/) ?? [])[1];

    calls.length = 0;
    installFetch([['/api/ext/chats/g1/messages', { status: 200, body: { message: { seq: 130 }, deduped: true } }]]);
    const out2 = await ctx.toolsMap.get('podchat_say').execute({ chatId: 'g1', text: '这条会超时' });
    const sent = calls.find((c) => c.method === 'POST');
    ok('★★ 同参数重试复用同一个 id（服务端才认得出是重试）', sent?.body?.clientMsgId === id1, `${id1} vs ${sent?.body?.clientMsgId}`);
    ok('★ 命中幂等时明说「没重复发」', /没重复发/.test(out2), out2);
  }

  // ⑦ 认证类错误的人话
  console.log('\n--- ⑦ 认证错误 ---');
  {
    for (const [reason, expect] of [
      ['agent_gone', /agent 已被删/],
      ['revoked', /被撤销/],
      ['unknown', /key 不对/],
    ]) {
      installFetch([['/api/ext/me', { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason } }]]);
      const ctx = makeCtx();
      apply(ctx, { baseUrl: BASE });
      const out = await ctx.toolsMap.get('podchat_chats').execute({});
      ok(`★ ${reason} → 人话`, expect.test(out), out.slice(0, 70));
    }
  }

  // ⑧ 工具描述不带「你/我」
  console.log('\n--- ⑧ 描述口径 ---');
  {
    installFetch([['/api/ext/me', okChats], ['/api/ext/chats', okList]]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const descs = [...ctx.toolsMap.values()].map((t) => t.description).join('\n');
    const params = JSON.stringify([...ctx.toolsMap.values()].map((t) => t.parameters));
    ok('★★ 工具描述里没有「你」「我」', !/[你我]/.test(descs), descs.match(/[你我]/g)?.join('') ?? '');
    ok('★ 参数描述里也没有「你」「我」', !/[你我]/.test(params), '');
    ok('★ 全部工具都有 output.render', [...ctx.toolsMap.values()].every((t) => typeof t.output?.render === 'function'), '');
  }

  // ⑨ 结构面六个工具（1.1.0）
  console.log('\n--- ⑨ 结构面六个工具 ---');
  {
    // ① chats 输出带成员表与三方开关
    calls.length = 0;
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats', okList],
    ]);
    let ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const chatsOut = await ctx.toolsMap.get('podchat_chats').execute({});
    ok('★★ chats 列出成员（建群/加人取 id 的唯一入口）', /成员：/.test(chatsOut) && chatsOut.includes('a2'), chatsOut.split('\n')[3] ?? '');
    ok('★ chats 说出三方开关', /建群 5\/天/.test(chatsOut) && /结构操作 开/.test(chatsOut), chatsOut.split('\n')[1] ?? '');
    /**
     * ★ 1.1.3：PodChat v1.7.4 起 `chatCreatePerDay = 0` 是**不限**（此前 0 = 禁建）。
     *   老代码会把 0 显示成「建群 关」—— 那会让外部 agent 以为不能建群，实际能建。
     */
    installFetch([
      ['/api/ext/me', { status: 200, body: { ...okChats.body, channel: { ...okChats.body.channel, chatCreatePerDay: 0 } } }],
      ['/api/ext/chats', okList],
    ]);
    ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const zeroOut = await ctx.toolsMap.get('podchat_chats').execute({});
    ok('★ quota=0 显示「建群 不限」（不是「关」）', /建群 不限/.test(zeroOut) && !/建群 关/.test(zeroOut), zeroOut.split('\n')[1] ?? '');

    // ② create_group：路径 / body / 幂等键 / 回执
    calls.length = 0;
    installFetch([
      [
        '/api/ext/chats',
        (init) =>
          (init.method ?? 'GET') === 'POST'
            ? {
                status: 200,
                // ★ 2026-12-07 真调抓到的形状：建群口回的 members 是 **id 字符串数组**
                body: { chat: { id: 'g9', kind: 'group', title: '新群', rules: { pool_size: 4 }, members: ['a1', 'a2'] }, deduped: false },
              }
            : {
                status: 200,
                body: {
                  chats: [
                    {
                      id: 'g9',
                      members: [
                        { id: 'a1', name: '桌面知理', self: true },
                        { id: 'a2', name: '千问', kind: 'hosted' },
                      ],
                    },
                  ],
                },
              },
      ],
    ]);
    ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const cg = await ctx.toolsMap.get('podchat_create_group').execute({ members: ['a2'], title: '新群', clientChatId: 'c1' });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/ext/chats'));
    ok('★ create_group 打 POST /api/ext/chats、kind=group、members 原样', post?.body?.kind === 'group' && JSON.stringify(post?.body?.members) === '["a2"]', JSON.stringify(post?.body));
    ok('★ 幂等键原样带上', post?.body?.clientChatId === 'c1', String(post?.body?.clientChatId));
    ok('★ 回执带群 id', /id=g9/.test(cg), cg.split('\n')[0]);
    ok('★★ members 是 id 数组时补一次 GET 换名字（别渲染成 undefined）', !/undefined/.test(cg) && /千问/.test(cg), cg.split('\n')[1] ?? '');
    calls.length = 0;
    const cg0 = await ctx.toolsMap.get('podchat_create_group').execute({ members: [] });
    const cg9 = await ctx.toolsMap.get('podchat_create_group').execute({ members: Array.from({ length: 9 }, (_, i) => 'a' + i) });
    ok('★★ members 空或超 8 个本地就拒（一个请求都不发）', calls.length === 0 && /1~8/.test(cg0) && /1~8/.test(cg9), `${calls.length} calls`);

    // ③ add_members
    calls.length = 0;
    installFetch([
      [
        '/api/ext/chats/g1/members',
        {
          status: 200,
          body: {
            ok: true,
            added: ['a2'],
            skipped: ['a3'],
            members: [{ id: 'a1', name: '桌面知理', self: true }, { id: 'a2', name: '千问' }, { id: 'a3', name: '小克' }],
          },
        },
      ],
    ]);
    const am = await ctx.toolsMap.get('podchat_add_members').execute({ chatId: 'g1', agentIds: ['a2', 'a3'] });
    const amPost = calls.find((c) => c.method === 'POST');
    ok('★ add_members 打 /members、body 是 {agentIds}', amPost?.url.endsWith('/chats/g1/members') && Array.isArray(amPost?.body?.agentIds), JSON.stringify(amPost?.body));
    ok('★ 回执分清「已加」与「本来就在」', /已加 1 个/.test(am) && /本来就在群里 1 个/.test(am), am.replace(/\n/g, ' | '));

    // ④ leave：只能退自己
    calls.length = 0;
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/members/', { status: 200, body: { ok: true, members: [{ id: 'a2', name: '千问' }] } }],
    ]);
    const lv = await ctx.toolsMap.get('podchat_leave').execute({ chatId: 'g1' });
    const del = calls.find((c) => c.method === 'DELETE');
    ok('★★ leave 用 /me 拿到的 id 拼 DELETE（参数决定不了退谁）', del?.url.endsWith('/chats/g1/members/a1'), del?.url ?? 'no DELETE');
    ok('★ 退完说出还剩谁', /已退出/.test(lv) && /千问/.test(lv), lv);

    // ⑤ 退不掉：EXT_LAST_AGENT
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/members/', { status: 400, body: { error: 'EXT_LAST_AGENT', chatId: 'g1' } }],
    ]);
    const lastOut = await ctx.toolsMap.get('podchat_leave').execute({ chatId: 'g1' });
    ok('★★ EXT_LAST_AGENT → 说清「退了就一个不剩」', /退不了/.test(lastOut) && /不剩/.test(lastOut), lastOut);

    // ⑥ set_rules
    calls.length = 0;
    installFetch([['/api/ext/chats/g1/rules', { status: 200, body: { ok: true, rules: { speak_policy: 'pooled', pool_size: 4, gate_mode: 'off' } } }]]);
    const sr = await ctx.toolsMap.get('podchat_set_rules').execute({ chatId: 'g1', rules: { pool_size: 4 } });
    const put = calls.find((c) => c.method === 'PUT');
    ok('★ set_rules 打 PUT、body 是 {rules}', put?.url.endsWith('/chats/g1/rules') && put?.body?.rules?.pool_size === 4, JSON.stringify(put?.body));
    ok('★ 回显改后的键值', /pool_size=4/.test(sr), sr);
    ok('★ 值对得上时不报「没生效」', !/没生效/.test(sr), sr.split('\n').pop());
    // ★★ 2026-12-07 真调抓到：群在 inherit 模式时，写进去被全局规则盖住，回显是全局值
    calls.length = 0;
    installFetch([
      [
        '/api/ext/chats/g1/rules',
        {
          status: 200,
          body: {
            ok: true,
            rules: { speak_policy: 'mention', pool_size: 4, max_speakers_per_round: 9, gate_mode: 'llm', agent_can_pass: true, auto_continue: true, cooldown_seconds: 20 },
          },
        },
      ],
    ]);
    const shr = await ctx.toolsMap.get('podchat_set_rules').execute({ chatId: 'g1', rules: { pool_size: 2 } });
    ok('★★ 写了但被「跟随全局」盖住时必须说出来', /没生效/.test(shr) && /跟随全局/.test(shr) && /pool_size/.test(shr), shr.split('\n').pop());
    calls.length = 0;
    const emptyRules = await ctx.toolsMap.get('podchat_set_rules').execute({ chatId: 'g1', rules: {} });
    ok('★★ 空 rules 本地拒（不发请求）', calls.length === 0 && /空的/.test(emptyRules), emptyRules);

    // ⑦ round：没开成要说出原因与秒数
    calls.length = 0;
    installFetch([['/api/ext/chats/g1/round', { status: 200, body: { started: false, reason: 'trigger_cooldown', retryAfterSec: 12 } }]]);
    const rd = await ctx.toolsMap.get('podchat_round').execute({ chatId: 'g1' });
    ok('★★ round 没开成时明说 + 秒数（不能回「已开一轮」）', /没开成/.test(rd) && /12 秒/.test(rd) && !/已开一轮/.test(rd), rd);
    installFetch([['/api/ext/chats/g1/round', { status: 200, body: { started: true, roundToken: 'tok-123456', speakers: ['a2', 'a3'] } }]]);
    const rd2 = await ctx.toolsMap.get('podchat_round').execute({ chatId: 'g1' });
    ok('★ 真开了才说「已开一轮」+ 叫到几个', /已开一轮/.test(rd2) && /2 个/.test(rd2), rd2);

    // ⑧ stats：days 夹取 + 聚合渲染 + 未计价
    calls.length = 0;
    installFetch([
      [
        '/api/ext/chats/g1/stats',
        {
          status: 200,
          body: {
            chatId: 'g1',
            days: 7,
            messages: { total: 42, byKind: { text: 30, sticker: 12 }, perDay: [] },
            speakers: [{ agentId: 'a2', name: '千问', count: 20 }],
            rounds: { user: 5, external: 2, auto: 1 },
            cost: { total: 0.1234, byModel: [{ model: 'ds', tokensIn: 12345, tokensOut: 3000, cost: 0.1 }], unpriced: false },
            members: { hosted: 3, external: 1 },
          },
        },
      ],
    ]);
    const st = await ctx.toolsMap.get('podchat_stats').execute({ chatId: 'g1', days: 999 });
    ok('★ stats 的 days 夹到 90', calls.some((c) => /days=90/.test(c.url)), calls[0]?.url ?? '');
    ok('★ stats 有轮次与花费两行', /轮次：用户 5 \/ 外部 2 \/ 自动 1/.test(st) && /\$0\.1234/.test(st), st.replace(/\n/g, ' | '));
    installFetch([
      ['/api/ext/chats/g1/stats', { status: 200, body: { chatId: 'g1', days: 7, messages: { total: 1, byKind: {} }, speakers: [], rounds: {}, cost: { total: 0.02, byModel: [], unpriced: true }, members: {} } }],
    ]);
    const stU = await ctx.toolsMap.get('podchat_stats').execute({ chatId: 'g1' });
    ok('★ 有未计价调用时明说「只算了能算的部分」', /只算了能算的部分/.test(stU), (stU.split('\n').find((l) => l.includes('花费')) ?? '').trim());

    // ⑨ 结构口关（403）→ 指路设置
    installFetch([['/api/ext/chats/g1/rules', { status: 403, body: { error: 'EXT_STRUCTURE_OFF' } }]]);
    const offOut = await ctx.toolsMap.get('podchat_set_rules').execute({ chatId: 'g1', rules: { pool_size: 3 } });
    ok('★ EXT_STRUCTURE_OFF → 指路设置页', /结构操作没开/.test(offOut) && /设置/.test(offOut), offOut);

    // ⑨b PodChat v1.7.1 起：跟随全局的群直接拒写
    installFetch([['/api/ext/chats/g1/rules', { status: 400, body: { error: 'EXT_RULES_INHERITED', chatId: 'g1' } }]]);
    const inhOut = await ctx.toolsMap.get('podchat_set_rules').execute({ chatId: 'g1', rules: { pool_size: 2 } });
    ok('★★ EXT_RULES_INHERITED → 说清「跟随全局改不了」+ 怎么真改', /跟随全局/.test(inhOut) && /独立配置/.test(inhOut), inhOut);

    // ⑩ 非法成员 id 整包拒（服务端 400 带 unknown）
    installFetch([['/api/ext/chats/g1/members', { status: 400, body: { error: 'EXT_BAD_MEMBER', unknown: ['aX'] } }]]);
    const badOut = await ctx.toolsMap.get('podchat_add_members').execute({ chatId: 'g1', agentIds: ['a2'] });
    ok('★ EXT_BAD_MEMBER → 点名哪几个 id 不可用', /aX/.test(badOut) && /成员表/.test(badOut), badOut);
  }

  // ⑪ 1.2.0：未定稿的状态位（服务端 v1.8 起给 status / turnOutcome）
  console.log('\n--- ⑪ 未定稿与空回复的标注 ---');
  {
    const pendingMsgs = {
      status: 200,
      body: {
        messages: [
          { id: 'm121', seq: 121, kind: 'text', sender: { kind: 'agent', id: 'a2', name: '千问', external: false }, text: '', status: 'streaming', createdAt: 1796000180000 },
          { id: 'm122', seq: 122, kind: 'text', sender: { kind: 'agent', id: 'a2', name: '千问', external: false }, text: '', status: 'queued', createdAt: 1796000190000 },
        ],
        pending: 2,
        cursorCap: 120,
        hasMore: false,
      },
    };
    calls.length = 0;
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/messages', pendingMsgs],
      ['/api/ext/chats/g1/read', { status: 200, body: { ok: true, lastRead: 120, moved: false } }],
      ['/api/ext/chats', okList],
    ]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const out = await ctx.toolsMap.get('podchat_read').execute({ chatId: 'g1', since: 120 });

    ok('★★ 占位渲染成「（正在写…）」而不是「（空）」', /（正在写…）/.test(out), out.split('\n').slice(1, 3).join(' | '));
    ok('★ 排队中的占位渲染成「（排队中）」', /（排队中）/.test(out), '');
    ok('★★ 回执里没有裸「：（空）」', !/：（空）/.test(out), '');
    ok('★★ 提示「还有 N 条在写」', /还有 2 条在写/.test(out), '');
    const acks = calls.filter((c) => c.url.includes('/read') && c.method === 'POST');
    ok('★★ ack 用的是 cursorCap(120)，不是最后一条 seq(122)', acks.length === 1 && acks[0].body.seq === 120, JSON.stringify(acks.map((a) => a.body)));
    ok('★ ack 被夹时说清「没让它推过去」', /游标只推到 #120/.test(out), '');

    // turnOutcome 两种人话
    const outcomeMsgs = {
      status: 200,
      body: {
        messages: [
          { id: 'm130', seq: 130, kind: 'text', sender: { kind: 'agent', id: 'a2', name: '千问', external: false }, text: '', turnOutcome: 'empty_completion', createdAt: 1796000200000 },
          { id: 'm131', seq: 131, kind: 'text', sender: { kind: 'agent', id: 'a3', name: '小克', external: false }, text: '', turnOutcome: 'noop_with_trace', createdAt: 1796000210000 },
        ],
        pending: 0,
        cursorCap: 131,
      },
    };
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/messages', outcomeMsgs],
      ['/api/ext/chats/g1/read', { status: 200, body: { ok: true, lastRead: 131, moved: true } }],
      ['/api/ext/chats', okList],
    ]);
    const out2 = await ctx.toolsMap.get('podchat_read').execute({ chatId: 'g1', since: 129 });
    ok('★ 空回复 →「（空回复：模型没产出内容）」', /空回复：模型没产出内容/.test(out2), out2.split('\n').slice(2, 3).join(''));
    ok('★ 只调工具没说话 →「（没说话，但调了工具/发了文件）」', /没说话，但调了工具/.test(out2), '');

    // maxChars：单条截断 + 提示
    const longMsgs = {
      status: 200,
      body: { messages: [{ id: 'm140', seq: 140, kind: 'text', sender: { kind: 'agent', id: 'a2', name: '千问', external: false }, text: 'x'.repeat(3000), createdAt: 1796000220000 }], pending: 0, cursorCap: 140 },
    };
    installFetch([
      ['/api/ext/me', okChats],
      ['/api/ext/chats/g1/messages', longMsgs],
      ['/api/ext/chats/g1/read', { status: 200, body: { ok: true, lastRead: 140, moved: true } }],
      ['/api/ext/chats', okList],
    ]);
    const out3 = await ctx.toolsMap.get('podchat_read').execute({ chatId: 'g1', since: 139, maxChars: 500 });
    ok('★★ maxChars 生效（截断并提示调大）', /后面还有 2500 字.*maxChars/.test(out3), out3.slice(-90));
  }

  // ⑫ 1.2.0：podchat_wait 的四种回执人话
  console.log('\n--- ⑫ 等一轮 ---');
  {
    const waitBody = (extra) => ({ status: 200, body: { messages: [], spoke: 0, pending: 0, interrupted: 0, quiet: true, sawRound: true, reason: 'quiet', timedOut: false, waitedMs: 1500, cursorCap: 120, cursor: { lastRead: 120, latestSeq: 122 }, ...extra } });
    const runWait = async (body) => {
      calls.length = 0;
      installFetch([
        ['/api/ext/chats/g1/wait', body],
        ['/api/ext/chats/g1/read', { status: 200, body: { ok: true, lastRead: 120, moved: false } }],
        ['/api/ext/chats', okList],
      ]);
      const ctx = makeCtx();
      apply(ctx, { baseUrl: BASE });
      return { out: await ctx.toolsMap.get('podchat_wait').execute({ chatId: 'g1', since: 120 }), ctx, calls: [...calls] };
    };

    const q0 = await runWait(waitBody({}));
    ok('★★ 一轮结束 0 条发言 → 明说「0 条发言」（不是「没人回」）', /0 条发言/.test(q0.out) && /全员没说话或没被选中/.test(q0.out), q0.out.split('\n')[0]);
    ok('★★ wait 请求带 untilQuiet=1（默认就是等一轮）', /untilQuiet=1/.test(q0.calls.find((c) => c.url.includes('/wait'))?.url ?? ''), '');

    const gone = await runWait(waitBody({ reason: 'round_gone', sawRound: false, quiet: false }));
    ok('★ round_gone → 说「那一轮已经结束」', /已经结束/.test(gone.out), gone.out.split('\n')[0]);

    const cut = await runWait(waitBody({ reason: 'interrupted', interrupted: 1 }));
    ok('★ interrupted → 说「被中断，不是正常结束」', /被中断/.test(cut.out) && /不是正常结束/.test(cut.out), cut.out.split('\n')[0]);

    const to = await runWait(waitBody({ reason: 'timeout', timedOut: true, sawRound: false, quiet: true }));
    ok('★ 超时且没看到轮 → 说「没看到轮在跑」', /没看到轮在跑/.test(to.out), to.out.split('\n')[0]);

    const to2 = await runWait(waitBody({ reason: 'timeout', timedOut: true, sawRound: true }));
    ok('★ 超时但轮还在跑 → 说「还没跑完」', /还没跑完/.test(to2.out), to2.out.split('\n')[0]);

    // 有消息时：ack 到 cursorCap
    const withMsgs = await runWait(waitBody({ reason: 'count', messages: [{ id: 'm121', seq: 121, kind: 'text', sender: { kind: 'agent', id: 'a2', name: '千问', external: false }, text: '答完了', createdAt: 1796000230000 }], spoke: 1, cursorCap: 121 }));
    ok('★ 等到消息时打印正文', /答完了/.test(withMsgs.out), withMsgs.out.slice(0, 60));
    const wAcks = withMsgs.calls.filter((c) => c.url.includes('/read') && c.method === 'POST');
    ok('★★ 等到消息后 ack 到 cursorCap', wAcks.length === 1 && wAcks[0].body.seq === 121, JSON.stringify(wAcks.map((a) => a.body)));

    // untilQuiet=false 时带 count
    const cnt = await runWait(waitBody({ reason: 'count', messages: [], spoke: 2, cursorCap: 122 }));
    const ctx2 = makeCtx();
    apply(ctx2, { baseUrl: BASE });
    calls.length = 0;
    installFetch([['/api/ext/chats/g1/wait', waitBody({ reason: 'count', spoke: 2 })], ['/api/ext/chats/g1/read', { status: 200, body: { ok: true } }], ['/api/ext/chats', okList]]);
    await ctx2.toolsMap.get('podchat_wait').execute({ chatId: 'g1', since: 120, untilQuiet: false, count: 2, timeoutSec: 30 });
    const wUrl = calls.find((c) => c.url.includes('/wait'))?.url ?? '';
    ok('★ untilQuiet=false 时带 count=2 与 timeoutSec=30', /count=2/.test(wUrl) && /untilQuiet=0/.test(wUrl) && /timeoutSec=30/.test(wUrl), wUrl);
    void cnt;
  }

  // ⑬ 1.2.0：agent 目录 + chats 的文件行
  console.log('\n--- ⑬ agent 目录与文件区 ---');
  {
    calls.length = 0;
    installFetch([
      [
        '/api/ext/agents',
        {
          status: 200,
          body: {
            agents: [
              { id: '01M81RXKZP7EN4V5ZD5G06KC28', name: '小克', handle: 'claude', kind: 'hosted', enabled: true },
              { id: '01M8NT9BWWRMVBJPXWMDPX62GR', name: '小咪', handle: 'kimi', kind: 'hosted', enabled: true },
            ],
            total: 2,
          },
        },
      ],
    ]);
    const ctx = makeCtx();
    apply(ctx, { baseUrl: BASE });
    const out = await ctx.toolsMap.get('podchat_agents').execute({});
    ok('★★ 目录给出完整 id（建群/加人直接能用）', out.includes('01M81RXKZP7EN4V5ZD5G06KC28') && out.includes('01M8NT9BWWRMVBJPXWMDPX62GR'), out.split('\n')[0]);
    ok('★ 带名字与 handle', /小克/.test(out) && /@claude/.test(out), '');

    installFetch([['/api/ext/agents', { status: 403, body: { error: 'EXT_STRUCTURE_OFF' } }]]);
    const out2 = await ctx.toolsMap.get('podchat_agents').execute({});
    ok('★ 结构口关着 → 指路设置页（不是裸错误码）', /结构操作没开/.test(out2), out2);

    // chats 的文件行
    const meWithFiles = {
      status: 200,
      body: {
        agent: { id: 'a1', name: '桌面知理', handle: 'desktop', kind: 'external' },
        key: { id: 'k1', prefix: 'pk_ext_aaa' },
        channel: { enabled: true, admin: true, structureActions: true, chatCreatePerDay: 5, exposePaths: true },
        files: { shared: { virtual: 'shared/', root: 'D:\\PodChat\\data\\files\\shared' }, extraReadOnly: [{ alias: 'docs', root: 'D:\\podchat\\docs' }, { alias: '素材' }] },
        server: { version: '1.8.0' },
      },
    };
    installFetch([
      ['/api/ext/me', meWithFiles],
      ['/api/ext/chats', okList],
    ]);
    const out3 = await ctx.toolsMap.get('podchat_chats').execute({});
    ok('★★ chats 里报文件区（额外只读区的别名 + 路径）', /文件：/.test(out3) && /extra\/docs = D:\\podchat\\docs/.test(out3), out3.split('\n').slice(0, 3).join(' | '));
    ok('★ 没给 root 的只读区标「本机路径未显示」', /素材（只读；本机路径未显示）/.test(out3), '');
    ok('★ chats 尾部指到 podchat_agents', /podchat_agents/.test(out3), '');
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n摘要：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

await main();
