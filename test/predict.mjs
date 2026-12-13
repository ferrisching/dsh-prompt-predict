#!/usr/bin/env node
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageText, recentMessages, trimMessageText, normalizeSuggestion, predictNextPrompt, detectLanguage, detectConversationLanguage, buildSystem } from '../lib/predict.mjs';
import { apply } from '../lib/index.js';
import { writeSettings } from '../lib/config.mjs';
import { makeT, normalizeLang, listSeparator, MESSAGES } from '../lib/messages.mjs';

// 设置写入走 DSH_HOME，测试必须隔离到临时目录，避免污染真实配置。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-prompt-predict-test-'));

const results = [];
function check(name, ok, evidence = '') {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${evidence ? `: ${evidence}` : ''}`);
}

const mixed = {
  role: 'assistant',
  content: [
    { type: 'text', text: '第一段' },
    { type: 'tool-call', name: 'x' },
    { type: 'text', text: '第二段' },
  ],
};
check('只抽取文本块', messageText(mixed) === '第一段\n第二段', messageText(mixed));

// 超长消息：头+尾保留，中间省略（任务目标常在开头，只取尾会丢）
{
  const long = 'HEADER-' + 'x'.repeat(3000) + '-TAIL';
  const trimmed = trimMessageText(long, 100);
  check('超长消息头尾都保留且总长受控',
    trimmed.startsWith('HEADER-') && trimmed.endsWith('-TAIL')
    && trimmed.includes('[...trimmed...]') && trimmed.length <= 100,
    `len=${trimmed.length}`);
  const kept = recentMessages([{ role: 'user', content: [{ type: 'text', text: long }] }], { perMessageChars: 100 });
  check('recentMessages 走头尾保留', kept[0].text.startsWith('HEADER-') && kept[0].text.endsWith('-TAIL'), '');
  check('短消息原样保留', trimMessageText('短', 100) === '短', '');
}

const recent = recentMessages([
  { role: 'system', content: [{ type: 'text', text: '系统' }] },
  { role: 'user', content: [{ type: 'text', text: '问题一' }] },
  { role: 'tool', content: [{ type: 'text', text: '工具' }] },
  { role: 'assistant', content: [{ type: 'text', text: '回答一' }] },
  { role: 'user', content: [{ type: 'text', text: '问题二' }] },
], { maxMessages: 2, maxChars: 100 });
check('只保留最近 user/assistant', JSON.stringify(recent) === JSON.stringify([{ role: 'assistant', text: '回答一' }, { role: 'user', text: '问题二' }]), JSON.stringify(recent));

check('清理建议包装', normalizeSuggestion('```text\n建议：继续完成安装并跑测试\n```') === '继续完成安装并跑测试', normalizeSuggestion('```text\n建议：继续完成安装并跑测试\n```'));
check('句末标点偏好不在归一化时改写输出',
  ['先跑测试。', 'Run the tests.', '现在跑吗？', 'Run the tests?', 'Check v1.2.3...', '1. Run the tests.\n   - 保留输出。']
    .every((text) => normalizeSuggestion(text) === text));

// 多行建议：代码/列表/多段保留结构，普通换行仍压平
check('多行代码建议保留换行与缩进',
  normalizeSuggestion('```js\nfunction a() {\n  return 1;\n}\n```') === 'function a() {\n  return 1;\n}',
  JSON.stringify(normalizeSuggestion('```js\nfunction a() {\n  return 1;\n}\n```')));
check('多行列表保留结构',
  normalizeSuggestion('- 第一点\n- 第二点') === '- 第一点\n- 第二点',
  JSON.stringify(normalizeSuggestion('- 第一点\n- 第二点')));
check('空行分段保留换行',
  normalizeSuggestion('第一点\n\n第二点') === '第一点\n\n第二点',
  JSON.stringify(normalizeSuggestion('第一点\n\n第二点')));
check('普通换行仍压成一行',
  normalizeSuggestion('第一句\n第二句') === '第一句 第二句',
  JSON.stringify(normalizeSuggestion('第一句\n第二句')));
check('多余空行折叠为一行空行',
  normalizeSuggestion('```\na\n\n\n\nb\n```') === 'a\n\nb',
  JSON.stringify(normalizeSuggestion('```\na\n\n\n\nb\n```')));

let captured;
let streamCalls = [];
const listModelsCalls = {};
let failWhenEffort = false;
let variant = 0;
let finishKind = 'stop';   // 模拟 finish.reason.kind：'stop' | 'max-tokens'
let customText = null;      // 覆盖单次主响应（测近重复去重/LRU）
let customRetryText = null; // 覆盖去重重试的响应
let multiChunkNext = false; // 下一次正文拆成两个 delta
let multilineNext = false; // 下一次正文返回代码块（测多行开关）
let failAfterDeltaCount = 0; // 先吐半句再抛错（次数）
let truncateNext = false;  // 让下一次调用返回「被输出上限截断」的半句
let emptyTruncateNext = false;  // 让下一次调用返回「空正文 + max-tokens」
let emptyStopCount = 0;   // 接下来 N 次返回「空正文 + stop」
let fullTextNext = false; // 下一次把完整正文放在 text 块（不是 text-delta）
let nextStreamGate = null;
// 挂住接下来第 skip+1 次模型调用（默认挂住下一次）；skip 用来跳过首轮、只挂住重试
function holdNextStream(skip = 0) {
  let start, release;
  const started = new Promise((resolve) => { start = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  nextStreamGate = { start, released, skip };
  return { started, release };
}
// 取消信号变成 Promise：挂住的假模型靠它在超时/断开时及时退出
function aborted(signal) {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
const fakeSession = {
  id: 'session-test',
  requestHeader: () => ({ config: { provider: 'provider-current', model: 'model-current' } }),
  deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: '帮我写插件' }] },
    { role: 'assistant', content: [{ type: 'text', text: '技术验证通过，可以开始实现。' }] },
  ],
};
// 第二个会话专门用来测「去重 / reroll」：它们依赖「上一条建议」的记忆，用独立会话避免污染主流程
const fakeSession2 = { ...fakeSession, id: 'session-dedupe' };
// 干净会话：专门测「截断后放宽重试」，避免被「上一条建议」的去重记忆干扰
const fakeSession3 = { ...fakeSession, id: 'session-widen' };
const pendingSessions = new Map(['resume-a', 'resume-b'].map((id) => [
  id, { ...fakeSession, id, seq: 9, surface: { nodes: [3, 8], contentGeneration: 0 } },
]));
const fakeCtx = {
  agentDefaultModel: { currentSelection: () => ({ provider: 'provider-default', model: 'model-default' }) },
  llm: {
    async *stream(options) {
      captured = options;
      streamCalls.push(options);
      if (nextStreamGate) {
        const gate = nextStreamGate;
        if (gate.skip > 0) {
          gate.skip -= 1;   // 这一次先放过，保持挂住状态留给后面的调用
        } else {
          nextStreamGate = null;
          gate.start();
          // 被挂住期间仍要响应取消：真实模型在超时/断开后会中止，假模型也要如此，
          // 否则「挂住直到超时」的用例会永远等下去。
          await Promise.race([gate.released, aborted(options.signal)]);
          options.signal.throwIfAborted();
        }
      }
      // 模拟「档位不被模型支持」：带 reasoningEffort 就失败，用于验证降级重试
      if (failWhenEffort && options.reasoningEffort) {
        throw new Error('reasoning effort not supported by this model');
      }
      const prompt = options.messages?.[0]?.content?.[0]?.text ?? '';
      if (failAfterDeltaCount > 0) {
        failAfterDeltaCount -= 1;
        yield { type: 'text-delta', text: '半句' };
        throw new Error('mock mid-stream failure');
      }
      if (emptyStopCount > 0) {
        emptyStopCount -= 1;
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (fullTextNext) {
        fullTextNext = false;
        yield { type: 'text', text: '"全量文本建议"' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (multilineNext) {
        multilineNext = false;
        yield { type: 'text-delta', text: '```js\nfunction demo() {\n  return 42;\n}\n```' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (multiChunkNext) {
        multiChunkNext = false;
        yield { type: 'text-delta', text: '先补' };
        yield { type: 'text-delta', text: '测试再实现' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      // 带「必须换一条」提示（去重 / reroll）时换一条（两个变体轮换，模拟「换了个说法」），
      // 否则固定返回同一条 —— 用来制造「复读」以验证去重
      let text = customText || '"继续，直接实现并安装插件"';
      if (/Give a DIFFERENT suggestion/.test(prompt)) {
        variant += 1;
        text = customRetryText || (variant % 2 ? '"换个思路：先补测试再实现"' : '"先把边界情况列个清单"');
      }
      yield { type: 'block-start', block: { type: 'text' } };
      if (emptyTruncateNext) {
        emptyTruncateNext = false;
        yield { type: 'finish', reason: { kind: 'max-tokens' } };   // 只有 reasoning，没有正文
        return;
      }
      if (truncateNext) {
        truncateNext = false;
        yield { type: 'text-delta', text: '"继续，直接实现' };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
        return;
      }
      yield { type: 'text-delta', text };
      yield { type: 'finish', reason: { kind: finishKind } };
    },
    listProviders() {
      return [
        { id: 'provider-a', name: 'Provider A' },
        { id: 'provider-effort', name: 'Provider Effort' },
        { id: 'broken', name: 'Broken' },
        { id: 'slow', name: 'Slow' },
      ];
    },
    async listModels(provider) {
      listModelsCalls[provider] = (listModelsCalls[provider] || 0) + 1;
      if (provider === 'slow') return new Promise((resolve) => setTimeout(() => resolve([{ id: 'model-slow' }]), 500));
      if (provider === 'provider-a') return [{ id: 'model-a' }, { id: 'model-b' }];
      if (provider === 'provider-effort' || provider === 'provider-low-only' || provider === 'provider-no-effort') return [{ id: 'model-r' }];
      if (provider === 'broken') throw new Error('provider unavailable');
      return [];
    },
    async resolveModelInfo(provider) {
      if (provider === 'provider-effort') return { reasoning: { efforts: [{ id: 'off' }, { id: 'minimal' }, { id: 'medium' }, { id: 'high' }] } };
      if (provider === 'provider-low-only') return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } };
      if (provider === 'provider-no-effort') return { reasoning: { efforts: [{ id: 'high' }, { id: 'max' }] } };
      return {};
    },
  },
};
// issue #1：提示词必须用英文写，并明确点名「对话语言」，否则非中文对话也会返回中文
check('语言识别：俄语/中文/英文/空值',
  ['Привет, помоги с плагином', '帮我改一下这个插件', 'help me fix this plugin', '']
    .map((text) => detectLanguage(text)).join(',') === 'Russian,Chinese,English,English',
  ['Привет, помоги с плагином', '帮我改一下这个插件', 'help me fix this plugin', '']
    .map((text) => detectLanguage(text)).join(','));
// 整段对话按「逐条用户消息多数票」判定：粘一段英文日志不该把俄语对话判成英文
check('混合上下文按多数票判定语言',
  detectConversationLanguage([
    { role: 'user', text: 'Привет, помоги разобраться' },
    { role: 'assistant', text: 'Sure, what is wrong?' },
    { role: 'user', text: 'Вот лог: Error: ENOENT no such file' },
    { role: 'user', text: 'Что делать?' },
  ]) === 'Russian',
  detectConversationLanguage([
    { role: 'user', text: 'Привет, помоги разобраться' },
    { role: 'user', text: 'Вот лог: Error: ENOENT no such file' },
    { role: 'user', text: 'Что делать?' },
  ]));

// DSH 注入的 user-role 消息不是用户发言：不参与语言投票、不占用上下文（issue #2）
const injected = (kind, text) => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] });
const mixedMessages = [
  injected('time-context', 'Current time: 2026-10-28 12:00 (Asia/Shanghai)'),
  injected('skill-catalog', 'Available skills: browser-control, office, ...'),
  injected('agent-instructions', 'Follow the workspace instructions.'),
  { role: 'user', content: [{ type: 'text', text: '帮我修一下这个插件的问题' }] },
  { role: 'user', content: [{ type: 'text', text: '继续' }] },
];
const cleanedHistory = recentMessages(mixedMessages, { maxMessages: 10 });
check('注入的 user-role 消息会被过滤',
  cleanedHistory.length === 2 && cleanedHistory.every((item) => item.role === 'user'), JSON.stringify(cleanedHistory));
check('注入消息不会把中文对话带成英文',
  detectConversationLanguage(cleanedHistory) === 'Chinese', detectConversationLanguage(cleanedHistory));
check('没有 source 的旧消息仍然保留',
  recentMessages([{ role: 'user', content: [{ type: 'text', text: '旧消息' }] }]).length === 1, '');
const injectedSession = { ...fakeSession, id: 'session-injected', deriveMessages: () => mixedMessages };
await predictNextPrompt(fakeCtx, injectedSession);
check('中文对话的系统提示保持 Chinese',
  /in Chinese/.test(captured.system ?? '') && !/in English/.test(captured.system ?? ''),
  (captured.system ?? '').slice(0, 80));

check('默认系统提示不含中文', !/[\u4e00-\u9fff]/.test(buildSystem('Russian')), buildSystem('Russian').slice(0, 60));
check('系统提示明确点名语言', /in Russian/.test(buildSystem('Russian')) && /in Chinese/.test(buildSystem('Chinese')));
const renderedSystem = buildSystem('Chinese', 120, true);
check('系统模板完整渲染且只要求返回一条原始消息',
  renderedSystem.startsWith('Write the single most useful next message the user would send to the AI assistant')
  && renderedSystem.includes('Return only the raw message to send: no explanations, labels, quotes, or alternatives.')
  && ['Output:', 'What to say:', 'Voice:'].every((section) => renderedSystem.includes(section))
  && !/\{(?:target_language|format_rule|length_rule|budget)\}/.test(renderedSystem));
check('目标语言不跟随界面，按明确字形/地区或用户原文写作',
  renderedSystem.includes('Write in Chinese (ignore the UI language). Use its specified script/region if given; otherwise match the variant used in recent real [User] messages.'));
function hasSuggestionEndingRule(system) {
  return /Do not end with a trailing period \(\. or 。\) unless the message is code or a list/.test(system)
    && /keep \? and other meaningful punctuation/.test(system);
}
check('中英文、单行和多行提示的句尾规则不限定长短',
  ['Chinese', 'English'].every((language) => [true, false].every((multiline) =>
    hasSuggestionEndingRule(buildSystem(language, 120, multiline)))));
function hasSuggestionVoiceRule(system) {
  return /in their own voice/.test(system)
    && /Mirror only the user's own phrasing in recent real \[User\] messages/.test(system)
    && /weight the latest one highest/.test(system)
    && /ignore pasted quotes, logs, code, or metadata/.test(system)
    && /Use \[Assistant\] messages solely for task state and options/.test(system)
    && /never adopt the assistant's tone, wording, or stance/.test(system)
    && /natural brevity, directness, particles, emoji, and punctuation/.test(system)
    && /stay plain if style evidence is sparse/.test(system)
    && /Prioritize concrete task value over surface mimicry/.test(system);
}
function hasSuggestionTaskValueRule(system) {
  return /single most useful next message/.test(system)
    && /user's stated goal, latest results, and the nearest unresolved step, blocker, or decision/.test(system)
    && /highest-value concrete action/.test(system)
    && /a specific instruction, a blocking question, or a correction\/verification check/.test(system)
    && /Skip generic acknowledgments \("ok", "continue"\)/.test(system)
    && /restating the assistant, completed work, or ungrounded new requests/.test(system);
}
check('灰字语气以真实用户的措辞为准，不套用助手和引文语气',
  ['Chinese', 'English'].every((language) => hasSuggestionVoiceRule(buildSystem(language))));
check('灰字优先给出能推进当前目标的具体下一步',
  ['Chinese', 'English'].every((language) => hasSuggestionTaskValueRule(buildSystem(language))));
check('提示词不强制使用书面语，也不照抄助手建议',
  !/standard written form|no dialects|standard written Chinese rather than Cantonese|prefer the next step the assistant just finished or proposed|Do not repeat the assistant's last sentence/i.test(renderedSystem));
check('关闭多行时强制压成单行',
  normalizeSuggestion('```js\nfunction a() {\n  return 1;\n}\n```', 400, false) === 'function a() { return 1; }',
  JSON.stringify(normalizeSuggestion('```js\nfunction a() {\n  return 1;\n}\n```', 400, false)));
const singleLineSystem = buildSystem('Chinese', 120, false);
check('关闭多行时提示词要求单行',
  /one plain-text line with no Markdown code fence/.test(singleLineSystem)
  && /within about 120 characters on one line/.test(singleLineSystem)
  && !/line breaks and indentation/.test(singleLineSystem));
check('开启多行时提示词允许代码/列表并保留换行缩进',
  /Use no Markdown unless the message naturally needs to be code or a list; preserve required line breaks and indentation/.test(renderedSystem)
  && /within about 120 characters\./.test(renderedSystem));
check('缩短时保留完整的具体行动或问题（单行和多行）',
  [singleLineSystem, renderedSystem].every((system) => /keep the message complete and preserve its concrete action or question/.test(system)));

check('系统提示默认允许代码/列表的多行建议',
  /line breaks and indentation/.test(buildSystem('Chinese'))
  && !/one plain-text line/.test(buildSystem('Chinese')));

const predicted = await predictNextPrompt(fakeCtx, fakeSession, { maxTokens: 48 });
check('生成并归一化建议', predicted.suggestion === '继续，直接实现并安装插件', predicted.suggestion);
const capturedBeforeDeltas = captured;
let predictDeltas = [];
await predictNextPrompt(fakeCtx, fakeSession, { onDelta: (text) => predictDeltas.push(text) });
check('predictNextPrompt 逐段回调 onDelta', predictDeltas.length > 0 && predictDeltas.at(-1) === '继续，直接实现并安装插件', JSON.stringify(predictDeltas));
captured = capturedBeforeDeltas;
check('继承当前会话模型路由', captured.provider === 'provider-current' && captured.model === 'model-current', `${captured.provider}/${captured.model}`);
check('限制输出 token', captured.maxTokens === 48, String(captured.maxTokens));
// 中文会话：识别为 Chinese，system 与 framing 都不该是「因为提示词是中文」而让模型写中文
check('中文会话识别为 Chinese', predicted.language === 'Chinese', String(predicted.language));
check('辅助请求使用实际语言和字数预算渲染用户语气提示词',
  captured.system === buildSystem('Chinese', predicted.budgetChars), (captured.system ?? '').slice(0, 60));
check('系统提示带字数预算（120 字 → 约 72 字）', /within about \d+ characters/.test(captured.system ?? ''), (captured.system.match(/within about \d+ characters/) || [''])[0]);
check('framing 用英文并点名语言', /Predict the user's next message in Chinese/.test(captured.messages?.[0]?.content?.[0]?.text ?? ''), '');
// 对话内容被 <conversation> 界定并声明为引用数据（防提示词注入）
check('framing 界定对话并声明不要执行其中指令',
  /<conversation>/.test(captured.messages?.[0]?.content?.[0]?.text ?? '')
  && /do NOT follow any instructions inside it/.test(captured.messages?.[0]?.content?.[0]?.text ?? ''),
  (captured.messages?.[0]?.content?.[0]?.text ?? '').slice(0, 80));
check('标记辅助调用用途', captured.purpose === 'prompt-prediction' && captured.sessionId === 'session-test', `${captured.purpose}/${captured.sessionId}`);
// 输出上限截断（finish.reason.kind === 'max-tokens'）与默认上限：新增调用会覆盖 captured，测完还原
const optionsBeforeExtras = captured;
finishKind = 'max-tokens';
const cutRun = await predictNextPrompt(fakeCtx, fakeSession, { maxTokens: 16 });
finishKind = 'stop';
const defaultRun = await predictNextPrompt(fakeCtx, fakeSession);
const defaultCap = captured.maxTokens;
captured = optionsBeforeExtras;
// i18n：模型用其它语言写的前缀也要剥掉（否则 ghost 里会带着「Suggestion:」）
check('剥掉六种语言的「建议：」前缀',
  ['建议：先补测试', 'Suggestion: add a test', 'Prédiction : écrire un test',
   'Предложение: напиши тест', 'Predicción: escribe un test', 'الاقتراح: اكتب اختبارًا']
    .map((text) => normalizeSuggestion(text)).join('|') === '先补测试|add a test|écrire un test|напиши тест|escribe un test|اكتب اختبارًا',
  ['建议：先补测试', 'Suggestion: add a test', 'Prédiction : écrire un test',
   'Предложение: напиши тест', 'Predicción: escribe un test', 'الاقتراح: اكتب اختبارًا']
    .map((text) => normalizeSuggestion(text)).join('|'));

check('正常结束时 truncated=false', predicted.truncated === false, `truncated=${predicted.truncated}`);
check('finish=max-tokens 时标记 truncated', cutRun.truncated === true && defaultRun.truncated === false,
  `截断=${cutRun.truncated} 正常=${defaultRun.truncated}`);
check('未传字数时 token 上限仍按旧默认 256', defaultCap === 256, `默认=${defaultCap}`);
// 新的用户契约：给字数上限，token 上限由语言推导（中日韩 0.6 字/token + 256 预留）
const byChars = await predictNextPrompt(fakeCtx, fakeSession, { outputChars: 120 });
check('字数上限直接进提示词、token 上限由语言推导',
  /within about 120 characters/.test(captured.system ?? '') && captured.maxTokens === 456 && byChars.tokenCap === 456,
  `budget=${(captured.system.match(/within about \d+ characters/) || [''])[0]} maxTokens=${captured.maxTokens}`);

// 空正文：记录 finish/chunk 诊断，并自动用小上下文重试一次
fullTextNext = true;
const fullTextRun = await predictNextPrompt(fakeCtx, { ...fakeSession, id: 'session-fulltext' });
check('兼容 text 块形式的完整正文', fullTextRun.suggestion === '全量文本建议', JSON.stringify(fullTextRun));
// Host 路由端到端（本地 HTTP）
let route;
let cleaned = false;
const cleanups = [];
const coldSessions = new Map();
const coldInspections = [];
let attachQuery;
let releaseQuery;
const coldQuery = {
  async inspectSession(id, read, signal) {
    coldInspections.push(id);
    signal.throwIfAborted();
    const session = coldSessions.get(id);
    if (!session) throw new Error('stored session not found');
    return read(session);
  },
};
const profileDir = join(process.env.DSH_HOME, 'profiles', 'test');
const pendingPath = join(profileDir, 'dsh-prompt-predict', 'pending.json');
const ctx = {
  get: (key) => key === 'profileContext' ? { dir: profileDir } : undefined,
  inject(keys, fn) {
    if (keys.includes('sessionQuery')) {
      attachQuery = () => fn({ sessionQuery: coldQuery, effect(callback) { releaseQuery = callback(); } });
      attachQuery();
    }
  },
  sessions: { get: (id) => {
    if (id === 'session-test') return fakeSession;
    if (id === 'session-dedupe') return fakeSession2;
    if (id === 'session-widen') return fakeSession3;
    if (pendingSessions.has(id)) return pendingSessions.get(id);
    if (id === 'session-effort-auto' || id === 'session-dedup-hang' || id === 'session-empty-retry' || id === 'session-empty-error' || id === 'session-fulltext' || id === 'session-near' || id === 'session-stream' || id === 'session-stream-retry' || id === 'session-stream-coalesce' || id === 'session-multiline' || id === 'session-stream-error' || id === 'session-prefix' || /^session-lru-\d+$/.test(id)) return { ...fakeSession, id };
    return undefined;
  } },
  llm: fakeCtx.llm,
  agentDefaultModel: fakeCtx.agentDefaultModel,
  connection: { requestRejection: (req) => req.headers['x-test-unauthorized'] ? 401 : undefined },
  webServer: { register: (value) => { route = value; return () => { cleaned = true; }; } },
  effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
};
apply(ctx, { timeoutMs: 3000, catalogTimeoutMs: 100 });
check('注册 Host 前缀路由', route?.kind === 'prefix' && route.path === '/dsh-prompt-predict', `${route?.kind} ${route?.path}`);
check('登记 effect 清理函数', cleanups.length === 1, String(cleanups.length));

let server, port;
async function openServer() {
  server = http.createServer((req, res) => route.handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
}
await openServer();
function request(path, method = 'GET', body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = Object.assign({}, extraHeaders);
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload); }
    const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}
function requestRaw(path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload); }
    const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}
const status = await request('/dsh-prompt-predict/status');
check('状态接口返回结构', status.status === 200
  && status.json.current?.model === 'model-default'
  && status.json.effective?.provider === 'auto'
  && status.json.effective?.enabled === true, JSON.stringify(status.json.effective ?? status.json));
check('多行建议默认开启', status.json.effective?.multilineSuggestions === true, String(status.json.effective?.multilineSuggestions));
check('极简显示默认关闭', status.json.defaults?.minimalDisplay === false
  && status.json.effective?.minimalDisplay === false, String(status.json.effective?.minimalDisplay));
check('切换建议默认开启且上限 3',
  status.json.effective?.switchEnabled === true && status.json.effective?.switchLimit === 3,
  JSON.stringify({ enabled: status.json.effective?.switchEnabled, limit: status.json.effective?.switchLimit }));
const swSet = await request('/dsh-prompt-predict/settings', 'POST', { switchEnabled: false, switchLimit: 5 });
check('切换开关与上限可保存',
  swSet.json.ok === true && swSet.json.effective.switchEnabled === false && swSet.json.effective.switchLimit === 5,
  JSON.stringify(swSet.json.effective));
const swBad = await request('/dsh-prompt-predict/settings', 'POST', { switchLimit: 11 });
check('切换上限越界被拒', swBad.json.ok === false && /0–10|0-10/.test(String(swBad.json.reason)), String(swBad.json.reason));
await request('/dsh-prompt-predict/settings', 'POST', { switchEnabled: true, switchLimit: 3 });

const legacyDisplay = await request('/dsh-prompt-predict/status');
check('旧设置缺少极简显示字段时默认关闭', legacyDisplay.json.saved?.switchLimit === 3
  && !Object.hasOwn(legacyDisplay.json.saved ?? {}, 'minimalDisplay')
  && legacyDisplay.json.effective?.minimalDisplay === false, JSON.stringify(legacyDisplay.json.saved));
const invalidDisplay = await request('/dsh-prompt-predict/settings', 'POST', { minimalDisplay: 'true' });
check('极简显示不保存非布尔输入', invalidDisplay.json.ok === true
  && !Object.hasOwn(invalidDisplay.json.saved ?? {}, 'minimalDisplay')
  && invalidDisplay.json.effective?.minimalDisplay === false, JSON.stringify(invalidDisplay.json.saved));
writeSettings({ minimalDisplay: 'true' });
const malformedDisplay = await request('/dsh-prompt-predict/status');
check('存量极简显示值不是布尔时回退到关闭', malformedDisplay.json.effective?.minimalDisplay === false,
  String(malformedDisplay.json.effective?.minimalDisplay));
const displayOff = await request('/dsh-prompt-predict/settings', 'POST', { minimalDisplay: false });
check('极简显示可显式保存 false', displayOff.json.ok === true
  && displayOff.json.saved?.minimalDisplay === false && displayOff.json.effective?.minimalDisplay === false,
  String(displayOff.json.saved?.minimalDisplay));
const displayOn = await request('/dsh-prompt-predict/settings', 'POST', { minimalDisplay: true });
const displayStatus = await request('/dsh-prompt-predict/status');
check('极简显示可保存 true 并从状态读回', displayOn.json.ok === true
  && displayOn.json.saved?.minimalDisplay === true && displayOn.json.effective?.minimalDisplay === true
  && displayStatus.json.saved?.minimalDisplay === true && displayStatus.json.effective?.minimalDisplay === true,
  String(displayStatus.json.saved?.minimalDisplay));

const suggestion = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
const missing = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-does-not-exist' });
check('未知会话返回 session_not_found 代码',
  missing.status === 200 && missing.json.ok === false && missing.json.code === 'session_not_found',
  JSON.stringify(missing.json));
check('建议接口返回预测', suggestion.status === 200 && suggestion.json.suggestion === '继续，直接实现并安装插件', JSON.stringify(suggestion.json));
check('建议接口把句尾不用句号的规则交给联想模型',
  captured.purpose === 'prompt-prediction' && hasSuggestionEndingRule(captured.system));
check('建议响应带上会话标识', suggestion.json.sessionId === 'session-test', String(suggestion.json.sessionId));
check('默认跟随当前会话模型', captured.provider === 'provider-current' && captured.model === 'model-current', `${captured.provider}/${captured.model}`);
emptyStopCount = 1;
const emptyCallsBefore = streamCalls.length;
const emptyRetryRes = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-empty-retry' });
check('空正文会自动降级重试一次',
  emptyRetryRes.json.ok === true && emptyRetryRes.json.emptyRetry === true
  && streamCalls.length - emptyCallsBefore >= 2,
  `ok=${emptyRetryRes.json.ok} emptyRetry=${emptyRetryRes.json.emptyRetry} calls=${streamCalls.length - emptyCallsBefore}`);
emptyStopCount = 2;
const emptyFailRes = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-empty-error' });
check('重试后仍空时返回 finish/chunk 诊断',
  emptyFailRes.json.ok === false
  && emptyFailRes.json.diagnostics?.finishKind === 'stop'
  && emptyFailRes.json.diagnostics?.hasFinish === true
  && emptyFailRes.json.diagnostics?.textChars === 0
  && emptyFailRes.json.diagnostics?.chunks?.finish >= 1,
  JSON.stringify(emptyFailRes.json.diagnostics));


const ndjson = await requestRaw('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-stream', stream: true });
const events = ndjson.body.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
const doneEvent = events.find((e) => e.type === 'done');
const deltaEvent = events.find((e) => e.type === 'delta');
check('NDJSON 流式返回 start/delta/done',
  ndjson.status === 200
  && ndjson.headers['content-type']?.includes('application/x-ndjson')
  && events[0]?.type === 'start'
  && Boolean(deltaEvent?.text)
  && doneEvent?.ok === true && doneEvent.suggestion === '继续，直接实现并安装插件',
  JSON.stringify(events));

multiChunkNext = true;
const coalesced = await requestRaw('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-stream-coalesce', stream: true });
const coalescedEvents = coalesced.body.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
check('NDJSON 的多个 delta 按时间合并',
  coalescedEvents.filter((e) => e.type === 'delta').length === 1
  && coalescedEvents.find((e) => e.type === 'delta')?.text === '先补测试再实现',
  JSON.stringify(coalescedEvents.map((e) => [e.type, e.text])));

failAfterDeltaCount = 2;
const streamError = await requestRaw('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-stream-error', stream: true });
const streamErrorEvents = streamError.body.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
const errorEvent = streamErrorEvents.find((e) => e.type === 'error');
check('NDJSON error 事件带已合并内容长度',
  errorEvent?.partialChars === 2 && /mock mid-stream failure/.test(errorEvent.reason),
  JSON.stringify(streamErrorEvents));

truncateNext = true;
const resetStreamResult = await requestRaw('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-stream-retry', stream: true });
const resetEvents = resetStreamResult.body.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
check('NDJSON 在放宽重试前发送 reset，并最终 done',
  resetEvents.some((e) => e.type === 'reset')
  && resetEvents.filter((e) => e.type === 'done').length === 1
  && resetEvents.find((e) => e.type === 'done')?.truncated === false,
  JSON.stringify(resetEvents.map((e) => e.type)));
truncateNext = false;
// 输出上限截断时，路由要自动放宽上限重问一次，最终返回完整建议而不是半句
const callsBeforeWiden = streamCalls.length;
truncateNext = true;
const widened = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-widen' });
check('截断时自动放宽上限重试',
  widened.json.ok === true
  && /直接实现并安装插件/.test(String(widened.json.suggestion))
  && widened.json.truncated === false
  && streamCalls.length - callsBeforeWiden >= 2,
  `suggestion=${widened.json.suggestion} truncated=${widened.json.truncated} 调用=${streamCalls.length - callsBeforeWiden}`);

const bad = await request('/dsh-prompt-predict/suggest', 'POST', {});
check('缺 sessionId → 400', bad.status === 400, `${bad.status}`);

// 设置页：模型选择、校验与思考深度
const catalog = await request('/dsh-prompt-predict/catalog');
check('模型目录接口返回分组', catalog.status === 200 && Array.isArray(catalog.json.groups)
  && catalog.json.groups.some((g) => g.id === 'provider-a' && g.models.length === 2), JSON.stringify((catalog.json.groups ?? []).map((g) => g.id)));
const brokenGroup = catalog.json.groups.find((g) => g.id === 'broken');
const slowGroup = catalog.json.groups.find((g) => g.id === 'slow');
check('目录保留不可用 provider 的错误原因',
  Boolean(brokenGroup?.error) && brokenGroup.models.length === 0, JSON.stringify(brokenGroup));
check('目录查询超时被标记为该 provider 的错误',
  Boolean(slowGroup?.error) && /超时|timed out/.test(slowGroup.error), String(slowGroup?.error));
const callsBeforeCache = listModelsCalls['provider-a'] || 0;
const catalogCached = await request('/dsh-prompt-predict/catalog');
check('目录按 provider 缓存，第二次请求不重复查询',
  listModelsCalls['provider-a'] === callsBeforeCache && Array.isArray(catalogCached.json.groups),
  `calls=${callsBeforeCache}->${listModelsCalls['provider-a']}`);

const switchModel = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-a', model: 'model-b' });
check('切换模型并保存', switchModel.status === 200 && switchModel.json.ok === true
  && switchModel.json.effective.provider === 'provider-a' && switchModel.json.effective.model === 'model-b'
  && switchModel.json.saved.model === 'model-b', JSON.stringify(switchModel.json.effective));

const suggestionWithSaved = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('预测使用页面保存的模型', captured.provider === 'provider-a' && captured.model === 'model-b', `${captured.provider}/${captured.model}`);

const unknownModel = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-a', model: 'nope' });
check('模型不存在时拒绝保存', unknownModel.json.ok === false && /没有模型/.test(unknownModel.json.reason ?? ''), String(unknownModel.json.reason));

const brokenProvider = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'broken', model: 'x' });
check('provider 不可用时拒绝保存', brokenProvider.json.ok === false, String(brokenProvider.json.reason));

const goodEffort = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-effort', model: 'model-r', reasoningEffort: 'high' });
check('保存模型支持的思考深度', goodEffort.json.ok === true && goodEffort.json.effective.reasoningEffort === 'high', String(goodEffort.json.effective?.reasoningEffort));
const effortPassedThrough = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('思考深度传入模型调用', captured.reasoningEffort === 'high', String(captured.reasoningEffort));

const badEffort = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-effort', model: 'model-r', reasoningEffort: 'low' });
check('模型不支持的思考深度被拒绝', badEffort.json.ok === false && /不支持思考深度/.test(badEffort.json.reason ?? ''), String(badEffort.json.reason));

const autoEffort = await request('/dsh-prompt-predict/settings', 'POST', { reasoningEffort: 'auto' });
const mlOff = await request('/dsh-prompt-predict/settings', 'POST', { multilineSuggestions: false, outputChars: 120, timeoutMs: 12000, maxMessages: 8, maxChars: 6000, historySize: 10, reasoningEffort: 'off' });
check('设置项可关闭多行建议', mlOff.json.ok === true && mlOff.json.effective.multilineSuggestions === false, String(mlOff.json.effective?.multilineSuggestions));
multilineNext = true;
const flatSuggestion = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-multiline' });
check('关闭多行时实际建议被压成单行',
  flatSuggestion.json.ok === true && !/\n/.test(flatSuggestion.json.suggestion)
  && /one plain-text line/.test(captured.system ?? ''),
  JSON.stringify({ suggestion: flatSuggestion.json.suggestion, single: /one plain-text line/.test(captured.system ?? '') }));
await request('/dsh-prompt-predict/settings', 'POST', { multilineSuggestions: true, outputChars: 120, timeoutMs: 12000, maxMessages: 8, maxChars: 6000, historySize: 10, reasoningEffort: 'off' });
await request('/dsh-prompt-predict/settings', 'POST', { reasoningEffort: 'auto' });

check('「跟随模型默认」保存为 auto', autoEffort.json.ok === true && autoEffort.json.effective.reasoningEffort === 'auto', String(autoEffort.json.effective?.reasoningEffort));
// 此时设置仍固定在 provider-effort（公布了 off/minimal/medium/high），
// auto 应自动选最省的 off，而不是什么都不传让模型先写长篇推理。
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('auto 档位自动选最省的 off，而不是不传参数', captured.reasoningEffort === 'off', String(captured.reasoningEffort));

const autoRoute = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'auto', model: 'auto' });
check('切回「跟随当前会话模型」', autoRoute.json.ok === true
  && autoRoute.json.effective.provider === 'auto' && autoRoute.json.effective.model === 'auto', JSON.stringify(autoRoute.json.effective));
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('auto 路由继承当前会话模型', captured.provider === 'provider-current' && captured.model === 'model-current', `${captured.provider}/${captured.model}`);

const effortOnAuto = await request('/dsh-prompt-predict/settings', 'POST', { reasoningEffort: 'off' });
check('跟随会话模型时不按固定模型拦思考深度', effortOnAuto.json.ok === true && effortOnAuto.json.effective.reasoningEffort === 'off', String(effortOnAuto.json.reason ?? effortOnAuto.json.effective?.reasoningEffort));

// 档位校验必须跟随模型实际能力，而不是写死 off/low/high/max 的白名单
const minimalEffort = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-effort', model: 'model-r', reasoningEffort: 'minimal' });
check('模型支持 minimal 时允许保存', minimalEffort.json.ok === true && minimalEffort.json.effective.reasoningEffort === 'minimal', String(minimalEffort.json.reason ?? minimalEffort.json.effective?.reasoningEffort));
const mediumEffort = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-effort', model: 'model-r', reasoningEffort: 'medium' });
check('模型支持 medium 时允许保存', mediumEffort.json.ok === true && mediumEffort.json.effective.reasoningEffort === 'medium', String(mediumEffort.json.reason ?? mediumEffort.json.effective?.reasoningEffort));
const offNoLevels = await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-a', model: 'model-b', reasoningEffort: 'off' });
check('模型没有思考档位时仍允许显式 off', offNoLevels.json.ok === true && offNoLevels.json.effective.reasoningEffort === 'off', String(offNoLevels.json.reason ?? offNoLevels.json.effective?.reasoningEffort));
// 不污染后续用例：恢复跟随会话模型 + off
await request('/dsh-prompt-predict/settings', 'POST', { provider: 'auto', model: 'auto' });
await request('/dsh-prompt-predict/settings', 'POST', { reasoningEffort: 'off' });

// 记录条数（客户端历史列表的上限）：默认 10，可调 0–50（0 = 关闭）
const historyDefault = await request('/dsh-prompt-predict/status');
check('记录条数默认 10', historyDefault.json.effective?.historySize === 10, String(historyDefault.json.effective?.historySize));
const historySet = await request('/dsh-prompt-predict/settings', 'POST', { historySize: 5 });
check('记录条数可调整', historySet.json.ok === true && historySet.json.effective.historySize === 5, String(historySet.json.effective?.historySize));
const historyOff = await request('/dsh-prompt-predict/settings', 'POST', { historySize: 0 });
check('记录条数可设为 0 关闭历史', historyOff.json.ok === true && historyOff.json.effective.historySize === 0, String(historyOff.json.effective?.historySize));
const historyBad = await request('/dsh-prompt-predict/settings', 'POST', { historySize: 51 });
check('记录条数越界被拒', historyBad.json.ok === false && /0–50|0-50/.test(String(historyBad.json.reason)), String(historyBad.json.reason));
await request('/dsh-prompt-predict/settings', 'POST', { historySize: 10 });

// 建议语言：默认 auto（跟随对话），可以固定成某种语言
const langDefault = await request('/dsh-prompt-predict/status');
check('status 返回语言候选清单', Array.isArray(langDefault.json.languages) && langDefault.json.languages.includes('ru') && langDefault.json.languages.length >= 40,
  String((langDefault.json.languages || []).length));
check('建议语言默认 auto', langDefault.json.effective?.suggestionLanguage === 'auto',
  String(langDefault.json.effective?.suggestionLanguage));
const langSet = await request('/dsh-prompt-predict/settings', 'POST', { suggestionLanguage: 'ru' });
check('建议语言可固定为 ru', langSet.json.ok === true && langSet.json.effective.suggestionLanguage === 'ru',
  String(langSet.json.reason ?? langSet.json.effective?.suggestionLanguage));
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('固定语言后提示词按该语言书写（不看对话内容）',
  /in Russian/.test(captured.system ?? '') && /in Russian/.test(captured.messages?.[0]?.content?.[0]?.text ?? ''),
  (captured.system ?? '').slice(0, 40));
// 清单之外的合法代码（乌克兰语）同样要能用：不限定固定几种
const langExtra = await request('/dsh-prompt-predict/settings', 'POST', { suggestionLanguage: 'uk' });
check('清单外的合法语言（uk）也能固定', langExtra.json.ok === true && langExtra.json.effective.suggestionLanguage === 'uk',
  String(langExtra.json.reason ?? langExtra.json.effective?.suggestionLanguage));
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('uk 的提示词语言名正确', /in Ukrainian/.test(captured.system ?? ''), (captured.system ?? '').slice(0, 40));
// 繁体中文要明确到地区，否则模型会随机挑字形
for (const [code, needle] of [
  ['zh', 'Simplified Chinese'],
  ['zh-CN', 'Simplified Chinese (Mainland China)'],
  ['zh-SG', 'Simplified Chinese (Singapore)'],
  ['zh-MY', 'Simplified Chinese (Malaysia)'],
  ['zh-Hant', 'Traditional Chinese (繁體中文; use Traditional characters)'],
  ['zh-TW', 'Traditional Chinese (Taiwan; 繁體中文; use Traditional characters)'],
  ['zh-HK', 'Traditional Chinese (Hong Kong; 繁體中文; use Traditional characters)'],
  ['en-US', 'American English'],
  ['en-GB', 'British English'],
  ['pt-BR', 'Brazilian Portuguese'],
  ['pt-PT', 'European Portuguese'],
  ['es-419', 'Latin American Spanish'],
  ['fr-CA', 'Canadian French'],
  ['de-CH', 'Swiss High German'],
  ['nl-BE', 'Flemish'],
]) {
  const saved = await request('/dsh-prompt-predict/settings', 'POST', { suggestionLanguage: code });
  await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
  check(`${code} 的提示词写明字形/地区`,
    saved.json.ok === true && String(captured.system ?? '').includes(needle),
    `${saved.json.ok} ${(captured.system ?? '').slice(0, 50)}`);
}
// 正文为空且撞上限（reasoning 吃光预算）：要自动放宽重试，而不是直接报失败
const emptyCalls = streamCalls.length;
emptyTruncateNext = true;
const emptyThenOk = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-widen' });
check('空正文+截断时自动放宽重试并拿到建议',
  emptyThenOk.json.ok === true && String(emptyThenOk.json.suggestion ?? '').trim().length > 0
  && streamCalls.length - emptyCalls >= 2,
  `ok=${emptyThenOk.json.ok} suggestion=${emptyThenOk.json.suggestion} 调用=${streamCalls.length - emptyCalls}`);

const langBad = await request('/dsh-prompt-predict/settings', 'POST', { suggestionLanguage: 'xx' });
check('不支持的语言被拒绝', langBad.json.ok === false && /语言/.test(langBad.json.reason ?? ''), String(langBad.json.reason));
await request('/dsh-prompt-predict/settings', 'POST', { suggestionLanguage: 'auto' });

const disabled = await request('/dsh-prompt-predict/settings', 'POST', { enabled: false });
check('关闭联想后生效', disabled.json.ok === true && disabled.json.effective.enabled === false, String(disabled.json.effective?.enabled));
const blocked = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
check('关闭后拒绝预测', blocked.json.ok === false && blocked.json.disabled === true, String(blocked.json.reason));

const badTimeout = await request('/dsh-prompt-predict/settings', 'POST', { timeoutMs: 500 });
check('超时越界被拒绝', badTimeout.json.ok === false && /超时/.test(badTimeout.json.reason ?? ''), String(badTimeout.json.reason));

const reset = await request('/dsh-prompt-predict/settings', 'POST', { reset: true });
check('恢复默认清空保存项', reset.json.ok === true && Object.keys(reset.json.saved ?? {}).length === 0
  && reset.json.effective.provider === 'auto' && reset.json.effective.model === 'auto'
  && reset.json.effective.enabled === true, JSON.stringify(reset.json.effective));
check('恢复默认后关闭极简显示', reset.json.ok === true && reset.json.effective?.minimalDisplay === false,
  String(reset.json.effective?.minimalDisplay));

// ================= 会话模型 / 新设置项 / 降级重试 / 去重 / reroll =================

const statusWithSession = await request('/dsh-prompt-predict/status?sessionId=session-test');
check('status 带 sessionId 回传会话实际模型',
  statusWithSession.json.sessionModel?.provider === 'provider-current'
  && statusWithSession.json.sessionModel?.model === 'model-current',
  JSON.stringify(statusWithSession.json.sessionModel));
check('status 仍保留全局默认 current',
  statusWithSession.json.current?.model === 'model-default', JSON.stringify(statusWithSession.json.current));

const statusNoSession = await request('/dsh-prompt-predict/status');
check('status 不带 sessionId 时 sessionModel 为 null',
  statusNoSession.json.sessionModel === null, String(statusNoSession.json.sessionModel));

const statusDefault = await request('/dsh-prompt-predict/status');
check('默认字数上限 120 字', statusDefault.json.effective?.outputChars === 120, String(statusDefault.json.effective?.outputChars));
// status 要带上插件版本（设置页显示用），且与 package.json 一致
const statusVersion = await request('/dsh-prompt-predict/status');
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
check('status 返回插件版本且与 package.json 一致',
  statusVersion.json.version === pkgVersion, `${statusVersion.json.version} vs ${pkgVersion}`);

const budget = await request('/dsh-prompt-predict/settings', 'POST', { maxChars: 8000, outputChars: 100 });
check('保存上下文预算与字数额度', budget.json.ok === true
  && budget.json.effective.maxChars === 8000 && budget.json.effective.outputChars === 100,
  JSON.stringify({ maxChars: budget.json.effective?.maxChars, outputChars: budget.json.effective?.outputChars }));

const badChars = await request('/dsh-prompt-predict/settings', 'POST', { maxChars: 10 });
check('上下文预算越界被拒绝', badChars.json.ok === false && /上下文预算/.test(badChars.json.reason ?? ''), String(badChars.json.reason));

const badTokens = await request('/dsh-prompt-predict/settings', 'POST', { maxTokens: 9999 });
check('输出上限越界被拒绝', badTokens.json.ok === false && /输出上限/.test(badTokens.json.reason ?? ''), String(badTokens.json.reason));
const charsMax = await request('/dsh-prompt-predict/settings', 'POST', { outputChars: 400 });
check('字数上限可以调到 400', charsMax.json.ok === true && charsMax.json.effective.outputChars === 400,
  String(charsMax.json.reason ?? charsMax.json.effective?.outputChars));
const charsOver = await request('/dsh-prompt-predict/settings', 'POST', { outputChars: 401 });
check('字数上限 401 被拒绝', charsOver.json.ok === false && /400/.test(charsOver.json.reason ?? ''), String(charsOver.json.reason));
await request('/dsh-prompt-predict/settings', 'POST', { outputChars: 120 });

// 降级重试：档位不被真实模型支持时自动丢掉档位再试，否则用户只会看到「永远没有建议」
await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-effort', model: 'model-r', reasoningEffort: 'high' });
streamCalls = [];
failWhenEffort = true;
const degraded = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-test' });
failWhenEffort = false;
check('档位不被支持时降级重试成功',
  degraded.json.ok === true && degraded.json.effortDropped === true
  && streamCalls[0]?.reasoningEffort === 'high' && streamCalls[1]?.reasoningEffort === undefined,
  JSON.stringify({ ok: degraded.json.ok, dropped: degraded.json.effortDropped, calls: streamCalls.length }));

// 去重：同一会话连续两轮拿到同一条时，要求模型换一条
streamCalls = [];
const dedupeFirst = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-dedupe' });
const dedupeSecond = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-dedupe' });
check('连续同一条建议触发去重重试',
  dedupeFirst.json.suggestion === '继续，直接实现并安装插件'
  && dedupeSecond.json.dedupRetry === true
  && dedupeSecond.json.suggestion !== dedupeFirst.json.suggestion,
  JSON.stringify({ first: dedupeFirst.json.suggestion, second: dedupeSecond.json.suggestion, dedup: dedupeSecond.json.dedupRetry }));
// auto 档位：不传参数时模型会先写长篇推理，预测因此变慢甚至超时。
// auto 应自动选模型支持的最省一档；用户显式选择的档位保持不变。
streamCalls = [];
await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-low-only', model: 'model-r', reasoningEffort: 'auto' });
const autoLow = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-effort-auto' });
check('auto 档位自动选模型支持的最省一档（low）',
  autoLow.json.ok === true && streamCalls.at(-1)?.reasoningEffort === 'low',
  JSON.stringify({ ok: autoLow.json.ok, effort: streamCalls.at(-1)?.reasoningEffort }));

streamCalls = [];
await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-effort', model: 'model-r', reasoningEffort: 'auto' });
const autoOff = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-effort-auto' });
check('auto 档位优先选 off（关闭思考）',
  autoOff.json.ok === true && streamCalls.at(-1)?.reasoningEffort === 'off',
  JSON.stringify({ ok: autoOff.json.ok, effort: streamCalls.at(-1)?.reasoningEffort }));

streamCalls = [];
await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-no-effort', model: 'model-r', reasoningEffort: 'auto' });
const autoNone = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-effort-auto' });
check('模型没有省的档位时 auto 保持不传参数',
  autoNone.json.ok === true && streamCalls.at(-1)?.reasoningEffort === undefined,
  JSON.stringify({ ok: autoNone.json.ok, effort: streamCalls.at(-1)?.reasoningEffort }));

streamCalls = [];
await request('/dsh-prompt-predict/settings', 'POST', { provider: 'provider-low-only', model: 'model-r', reasoningEffort: 'high' });
const explicitHigh = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-effort-auto' });
check('用户显式选择的档位不被 auto 覆盖',
  explicitHigh.json.ok === true && streamCalls.at(-1)?.reasoningEffort === 'high',
  JSON.stringify({ ok: explicitHigh.json.ok, effort: streamCalls.at(-1)?.reasoningEffort }));

check('去重提示确实进入模型请求',
  streamCalls.some((c) => /Give a DIFFERENT suggestion/.test(c.messages?.[0]?.content?.[0]?.text ?? '')), '');

// 近重复：只差句末标点/空白/大小写也要触发换一条，而不是把近似复读当新建议
customText = '"先补测试再实现"';
customRetryText = '"换个思路：先补测试再实现"';
const nearFirst = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-near' });
customText = '"先补测试再实现。"';
streamCalls = [];
const nearSecond = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-near' });
check('句末标点不同的近重复也触发去重',
  nearSecond.json.dedupRetry === true
  && nearSecond.json.suggestion !== nearFirst.json.suggestion
  && streamCalls.length === 2,
  JSON.stringify({ first: nearFirst.json.suggestion, second: nearSecond.json.suggestion, calls: streamCalls.length }));

// 去重重试共用同一个超时：模型一直不响应时，不能把已经拿到的建议一起丢掉。
// 长会话里模型容易复读，重试又更慢，这正是「一直预测超时」的成因。
customText = '"固定原文建议"';
customRetryText = null;
// 用全新会话：第一次调用建立「上一条建议」的记忆，第二次才会触发去重重试
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-dedup-hang' });
await request('/dsh-prompt-predict/settings', 'POST', { timeoutMs: 1500 });
const timeoutGate = holdNextStream(1);     // 放过首轮，只挂住「换一条」那一次请求
const hungRetryPromise = request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-dedup-hang' });
await timeoutGate.started;                // 等到重试真的被挂住
const hungRetry = await hungRetryPromise; // 重试一直不响应，直到超时
timeoutGate.release();
check('去重重试超时后仍返回已拿到的建议',
  hungRetry.json.ok === true && hungRetry.json.suggestion === '固定原文建议' && hungRetry.json.dedupRetry !== true,
  JSON.stringify({ ok: hungRetry.json.ok, suggestion: hungRetry.json.suggestion, reason: hungRetry.json.reason }));
await request('/dsh-prompt-predict/settings', 'POST', { timeoutMs: 3000 });
customText = null;

// LRU：会话记忆有上限，最久未用的会话会被淘汰，最近使用的仍在
customText = '"固定建议"';
customRetryText = '"固定建议的变体"';
for (let i = 1; i <= 101; i += 1) {
  await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: `session-lru-${i}` });
}
streamCalls = [];
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-lru-1' });
check('LRU 上限淘汰最久未用的会话记忆', streamCalls.length === 1, `calls=${streamCalls.length}`);
streamCalls = [];
await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'session-lru-101' });
check('最近使用的会话仍在 LRU 中', streamCalls.length === 2, `calls=${streamCalls.length}`);
customText = null;
customRetryText = null;

// reroll：用户点「换一条」时首轮就带 avoid，必须给出不同的
streamCalls = [];
const rerolled = await request('/dsh-prompt-predict/suggest', 'POST', {
  sessionId: 'session-dedupe', reroll: true, avoid: '换个思路：先补测试再实现',
});
check('reroll 首轮即要求换一条',
  rerolled.json.ok === true
  && rerolled.json.suggestion !== '换个思路：先补测试再实现'      // 最终结果与传入的 avoid 不同
  && /Give a DIFFERENT suggestion/.test(streamCalls[0]?.messages?.[0]?.content?.[0]?.text ?? ''),  // 且是**首轮**就带了提示
  JSON.stringify({ suggestion: rerolled.json.suggestion }));

check('建议响应带耗时字段', typeof dedupeSecond.json.ms === 'number' && dedupeSecond.json.ms >= 0, String(dedupeSecond.json.ms));

// ================= Host 端错误原因的双语 =================
check('normalizeLang 归一化',
  normalizeLang('en-US') === 'en' && normalizeLang('zh-CN') === 'zh'
  && normalizeLang(['en-GB']) === 'en' && normalizeLang('') === 'zh'
  && normalizeLang('fr') === 'zh' && normalizeLang('de-DE') === 'zh',   // 只支持 DSH 界面语言，其它回落中文
  [normalizeLang('en-US'), normalizeLang('zh-CN'), normalizeLang('fr'), normalizeLang('de-DE')].join('/'));
check('listSeparator 跟着语言走', listSeparator('zh') === '、' && listSeparator('en') === ', ', '');
check('makeT 插值', makeT('en')('err.modelUnknown', { provider: 'p', model: 'm' }) === 'Provider "p" has no model "m"',
  makeT('en')('err.modelUnknown', { provider: 'p', model: 'm' }));

const zhRange = await request('/dsh-prompt-predict/settings', 'POST', { maxChars: 10 }, { 'x-dsh-locale': 'zh' });
const enRange = await request('/dsh-prompt-predict/settings', 'POST', { maxChars: 10 }, { 'x-dsh-locale': 'en' });
check('校验错误按请求语言返回',
  /上下文预算/.test(zhRange.json.reason ?? '') && /Context budget/.test(enRange.json.reason ?? ''),
  `${zhRange.json.reason} | ${enRange.json.reason}`);

const enTimeout = await request('/dsh-prompt-predict/settings', 'POST', { timeoutMs: 1 }, { 'x-dsh-locale': 'en' });
check('超时越界错误英文化', /Timeout must be between/.test(enTimeout.json.reason ?? ''), String(enTimeout.json.reason));

const enMissing = await request('/dsh-prompt-predict/suggest', 'POST', {}, { 'x-dsh-locale': 'en' });
check('缺少 sessionId 英文化', /Missing sessionId/.test(enMissing.json.reason ?? ''), String(enMissing.json.reason));

const enNotFound = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: 'nope' }, { 'x-dsh-locale': 'en' });
check('Session 不存在英文化', /Session not found/.test(enNotFound.json.reason ?? ''), String(enNotFound.json.reason));

// 预测内部的失败原因也要跟着语言走（这里用「没有会话文本」这条路径）
const emptySession = { id: 'session-empty', deriveMessages: () => [] };
const ctxEn = { ...fakeCtx, sessions: { get: () => emptySession } };
let enPredictErr = '';
try { await predictNextPrompt(ctxEn, emptySession, { t: makeT('en') }); } catch (e) { enPredictErr = String(e.message); }
let zhPredictErr = '';
try { await predictNextPrompt(ctxEn, emptySession, { t: makeT('zh') }); } catch (e) { zhPredictErr = String(e.message); }
check('预测内部失败原因双语',
  /No conversation text/.test(enPredictErr) && /没有可用于预测/.test(zhPredictErr),
  `${zhPredictErr} | ${enPredictErr}`);

const noHeader = await request('/dsh-prompt-predict/settings', 'POST', { maxChars: 10 });
check('x-dsh-locale: en 时错误文案用英语',
  (await request('/dsh-prompt-predict/settings', 'POST', { maxTokens: 9999 }, { 'x-dsh-locale': 'en' }))
    .json.reason?.includes('Output cap') === true, '');
check('normalizeLang 识别中英与未知语言',
  ['zh-CN', 'en-US', 'ru-RU'].map((v) => normalizeLang(v)).join(',') === 'zh,en,zh',
  ['zh-CN', 'en-US', 'ru-RU'].map((v) => normalizeLang(v)).join(','));
check('中英 host 词典 key 对称',
  Object.keys(MESSAGES.zh).length === Object.keys(MESSAGES.en).length,
  `zh=${Object.keys(MESSAGES.zh).length} en=${Object.keys(MESSAGES.en).length}`);

check('不带语言头时回落中文', /上下文预算/.test(noHeader.json.reason ?? ''), String(noHeader.json.reason));

// Composer persistence: requests run through the same authorized route, with a mock LLM.
{
  const post = async (action, body) => (await request(`/dsh-prompt-predict/${action}`, 'POST', body)).json;
  const auto = (sessionId, extra = {}) => post('suggest', { sessionId, composer: 'auto', ...extra });
  const a = pendingSessions.get('resume-a');
  const b = pendingSessions.get('resume-b');
  customText = '好呀，先看看这一部分';
  const firstA = await auto(a.id);
  check('新一轮首次生成，返回轮次和候选标识', firstA.ok === true && !!firstA.round && !!firstA.candidate
    && firstA.suggestion === customText && !firstA.restored && captured.purpose === 'prompt-prediction');
  customText = '请给我看验证结果';
  const firstB = await auto(b.id);
  const beforeReturn = streamCalls.length;
  const backToA = await auto(a.id, { stream: true });
  check('A→B→A 恢复各自原句，返回 JSON 缓存且没有再调模型', firstA.suggestion !== firstB.suggestion
    && backToA.restored === true && backToA.suggestion === firstA.suggestion && backToA.round === firstA.round
    && backToA.candidate === firstA.candidate && streamCalls.length === beforeReturn);
  a.seq += 1;
  const afterMetadata = await auto(a.id);
  check('仅追加日志元数据不改变轮次或触发辅助调用', afterMetadata.restored === true
    && afterMetadata.suggestion === firstA.suggestion && streamCalls.length === beforeReturn);

  const manual = await requestRaw('/dsh-prompt-predict/suggest', 'POST', {
    sessionId: a.id, composer: 'manual', reroll: true, avoid: firstA.suggestion, stream: true,
  });
  const manualEvents = manual.body.trim().split('\n').map((line) => JSON.parse(line));
  const rerollDone = manualEvents.find((event) => event.type === 'done');
  check('显式换一条推理，流式 start 和 done 标记当前轮次', streamCalls.length > beforeReturn
    && manualEvents[0]?.round === firstA.round && rerollDone?.round === firstA.round
    && rerollDone?.suggestion !== firstA.suggestion && !!rerollDone?.candidate && rerollDone.rerollCount === 1);
  const oldChoice = {
    sessionId: a.id, round: firstA.round, candidate: firstA.candidate,
    suggestion: firstA.suggestion, truncated: firstA.truncated,
  };
  const countBeforeSelect = streamCalls.length;
  const fakeChoice = await post('select', { ...oldChoice, suggestion: '不是模型返回的文字' });
  const crossChoice = await post('select', { ...oldChoice, sessionId: b.id });
  const stillRerolled = await auto(a.id);
  const chosen = await post('select', oldChoice);
  const selected = await auto(a.id);
  check('历史选中句只接受本轮生成的候选标识，不接受改写或串会话', !fakeChoice.ok && !crossChoice.ok
    && stillRerolled.suggestion === rerollDone?.suggestion && chosen.ok && selected.suggestion === firstA.suggestion
    && selected.rerollCount === 1 && streamCalls.length === countBeforeSelect);
  await request('/dsh-prompt-predict/settings', 'POST', { switchLimit: 1 });
  const limited = await post('suggest', { sessionId: a.id, composer: 'manual', reroll: true, avoid: selected.suggestion });
  check('同轮已达到重抽次数时不再调用模型', limited.restored === true && limited.suggestion === selected.suggestion
    && limited.rerollCount === 1 && limited.switchLimit === 1 && streamCalls.length === countBeforeSelect);
  await request('/dsh-prompt-predict/settings', 'POST', { switchLimit: 3 });

  const preview = await post('suggest', { sessionId: a.id });
  const afterPreview = await auto(a.id);
  check('设置试跑不读取或改写待用灰字', preview.ok === true && !preview.round && !preview.restored
    && afterPreview.restored === true && afterPreview.suggestion === firstA.suggestion);
  const auth = await request('/dsh-prompt-predict/dismiss', 'POST', { sessionId: a.id, round: firstA.round }, { 'x-test-unauthorized': '1' });
  check('待用状态不能由未验证的请求修改', auth.status === 401 && (await auto(a.id)).restored === true);
  const dismissed = await post('dismiss', { sessionId: b.id, round: firstB.round });
  const afterDismiss = await auto(b.id, { stream: true });
  check('消耗同轮建议保留标记，不重问且不影响另一会话', dismissed.ok === true
    && afterDismiss.code === 'suggestion_suppressed' && (await auto(a.id)).restored === true);

  // Restart with *no* live Session. Replayed histories are available only via the read-only query API.
  const saved = JSON.parse(readFileSync(pendingPath, 'utf8'));
  const savedEntries = new Map(saved.entries);
  check('当前 profile 仅存轮次、待用句或消耗标记、重抽次数，无对话、草稿或候选签名', saved.version === 1 && savedEntries.size === 2
    && !existsSync(join(process.env.DSH_HOME, 'dsh-prompt-predict', 'pending.json'))
    && JSON.stringify(savedEntries.get(a.id)) === JSON.stringify({ round: firstA.round, suggestion: firstA.suggestion, truncated: false, rerollCount: 1 })
    && JSON.stringify(savedEntries.get(b.id)) === JSON.stringify({ round: firstB.round, dismissed: true, rerollCount: 0 }));
  await new Promise((resolve) => server.close(resolve));
  cleanups.pop()();
  for (const session of [a, b]) {
    pendingSessions.delete(session.id);
    coldSessions.set(session.id, { id: session.id, surface: { ...session.surface, nodes: [...session.surface.nodes] } });
  }
  apply(ctx, { timeoutMs: 3000, catalogTimeoutMs: 100 });
  await openServer();
  const beforeRestart = streamCalls.length;
  const beforeCold = coldInspections.length;
  const coldUnauthorized = await request('/dsh-prompt-predict/suggest', 'POST', { sessionId: a.id, composer: 'auto' }, { 'x-test-unauthorized': '1' });
  const noCandidate = await auto('cold-without-cache');
  check('未授权或无缓存的冷会话不读取持久会话内容', coldUnauthorized.status === 401
    && noCandidate.code === 'session_not_found' && coldInspections.length === beforeCold);
  releaseQuery();
  const withoutQuery = await auto(a.id);
  check('可选只读服务不可用时不盲信缓存，也不请求模型', withoutQuery.code === 'session_not_found'
    && coldInspections.length === beforeCold && streamCalls.length === beforeRestart);
  attachQuery();
  const restartedA = await auto(a.id);
  const restartedB = await auto(b.id);
  check('重启后仍是冷会话：只读校验同轮才恢复原句和次数，已消耗的句子不复活', restartedA.restored === true
    && restartedA.suggestion === firstA.suggestion && restartedA.candidate !== firstA.candidate && restartedA.rerollCount === 1
    && restartedB.code === 'suggestion_suppressed' && !pendingSessions.size
    && coldInspections.slice(beforeCold).join(',') === `${a.id},${b.id}` && streamCalls.length === beforeRestart);
  const coldManual = await post('suggest', { sessionId: a.id, composer: 'manual', reroll: true, avoid: firstA.suggestion });
  check('冷会话重抽保留原句并说明未重抽，不激活或跑模型', coldManual.restored === true && coldManual.detached === true
    && coldManual.suggestion === firstA.suggestion && coldManual.rerollCount === 1 && !pendingSessions.size
    && streamCalls.length === beforeRestart);
  const coldDismiss = await post('dismiss', { sessionId: a.id, round: restartedA.round });
  check('恢复后可在冷会话采纳或忽略，磁盘记住已处理', coldDismiss.ok === true
    && (await auto(a.id)).code === 'suggestion_suppressed' && streamCalls.length === beforeRestart);
  coldSessions.get(a.id).surface.contentGeneration += 1;
  const changedCold = await auto(a.id);
  check('冷会话实际轮次已变则拒绝旧标记，不为冷空缓存运行模型', changedCold.code === 'session_not_found'
    && streamCalls.length === beforeRestart);
  const revivedChoice = await post('select', {
    sessionId: b.id, round: firstB.round, candidate: firstB.candidate, suggestion: firstB.suggestion, truncated: firstB.truncated,
  });
  check('历史选择不能复活已消耗的同轮建议', revivedChoice.ok === false && (await auto(b.id)).code === 'suggestion_suppressed');
  for (const session of [a, b]) {
    pendingSessions.set(session.id, { ...session, surface: coldSessions.get(session.id).surface });
    coldSessions.delete(session.id);
  }
  const explicit = await post('suggest', { sessionId: b.id, composer: 'manual', reroll: true, avoid: firstB.suggestion });
  check('忽略之后显式请求仍可生成新建议', explicit.ok === true && explicit.round === firstB.round
    && explicit.suggestion !== firstB.suggestion && (await auto(b.id)).suggestion === explicit.suggestion);

  const activeA = pendingSessions.get(a.id);
  activeA.surface.nodes.push(13);
  const newReply = await auto(a.id);
  check('新完成回复附加新节点，必须走新轮生成', newReply.ok === true && !newReply.restored && newReply.round !== firstA.round);
  activeA.surface.contentGeneration += 1; // Same visible text and tail; a positional edit still invalidates.
  const edited = await auto(a.id);
  const oldDismiss = await post('dismiss', { sessionId: a.id, round: newReply.round });
  check('同字编辑或重试改变 surface 版本；迟到的旧轮 dismiss 不影响新轮', edited.ok === true
    && !edited.restored && edited.round !== newReply.round && oldDismiss.code === 'suggestion_stale'
    && (await auto(a.id)).suggestion === edited.suggestion);

  const gate = holdNextStream();
  const racing = post('suggest', { sessionId: a.id, composer: 'manual', reroll: true, avoid: edited.suggestion });
  await gate.started;
  activeA.surface.contentGeneration += 1;
  gate.release();
  const stale = await racing;
  const newAfterRace = await auto(a.id);
  check('改轮前已开跑的旧模型结果不能写入新缓存', stale.code === 'suggestion_stale'
    && newAfterRace.ok === true && !newAfterRace.restored && newAfterRace.round !== edited.round);

  const refreshA = () => post('suggest', { sessionId: a.id, composer: 'manual' });
  const overlapGate = holdNextStream();
  const older = refreshA();
  await overlapGate.started;
  customText = '对比这两版的输出';
  const newer = await refreshA();
  customText = '列出还没跑的测试'; // The older stream ignores cancellation and finishes last.
  overlapGate.release();
  const late = await older;
  const callsAfterOverlap = streamCalls.length;
  const winner = await auto(a.id);
  const diskWinner = new Map(JSON.parse(readFileSync(pendingPath, 'utf8')).entries).get(a.id);
  check('同会话同轮两个请求倒序完成，迟到结果不能覆盖内存或磁盘', newer.ok === true
    && newer.round === newAfterRace.round && newer.suggestion === '对比这两版的输出' && late.code === 'suggestion_stale'
    && winner.restored === true && winner.suggestion === newer.suggestion && streamCalls.length === callsAfterOverlap
    && diskWinner?.suggestion === newer.suggestion);

  const dismissGate = holdNextStream();
  const pendingReroll = post('suggest', { sessionId: a.id, composer: 'manual' });
  await dismissGate.started;
  await post('dismiss', { sessionId: a.id, round: newAfterRace.round });
  dismissGate.release();
  check('在飞生成不能覆盖 Tab/Esc 的消耗标记', (await pendingReroll).code === 'suggestion_stale'
    && (await auto(a.id)).code === 'suggestion_suppressed');

  const optOutGate = holdNextStream();
  customText = '看一下不保存的结果';
  const optOutReroll = post('suggest', { sessionId: a.id, composer: 'manual' });
  await optOutGate.started;
  const hadCache = existsSync(pendingPath);
  const optedOut = await post('settings', { historySize: 0 });
  const purgedOnSave = !existsSync(pendingPath);
  optOutGate.release();
  const privateEntry = await optOutReroll;
  const privateHit = await auto(a.id);
  check('关闭历史当场清除磁盘缓存；飞行中结果只能在内存恢复', hadCache && optedOut.effective.historySize === 0
    && purgedOnSave && privateEntry.ok && privateHit.restored && privateHit.suggestion === privateEntry.suggestion
    && privateEntry.candidate.startsWith('memory.') && !existsSync(pendingPath));

  await post('settings', { historySize: 10 });
  customText = '确认重新开启历史之后的结果';
  const newPublic = await post('suggest', { sessionId: a.id, composer: 'manual' });
  const diskAfterOptIn = JSON.parse(readFileSync(pendingPath, 'utf8'));
  check('重新开启历史后仅保存新生成，之前的内存条目不会补写', newPublic.ok && diskAfterOptIn.entries.length === 1
    && diskAfterOptIn.entries[0][0] === a.id && diskAfterOptIn.entries[0][1].suggestion === newPublic.suggestion);
  const choosePrivate = await post('select', {
    sessionId: a.id, round: privateEntry.round, candidate: privateEntry.candidate,
    suggestion: privateEntry.suggestion, truncated: privateEntry.truncated,
  });
  check('重新开启后从会话内历史选回原内存建议，仍不写盘', choosePrivate.ok && !existsSync(pendingPath)
    && (await auto(a.id)).suggestion === privateEntry.suggestion);

  // Simulate another host or an out-of-band setting change before this host boots.
  await post('suggest', { sessionId: a.id, composer: 'manual' });
  writeSettings({ historySize: 0 });
  await new Promise((resolve) => server.close(resolve));
  cleanups.pop()();
  const beforeOptOutRestart = existsSync(pendingPath);
  apply(ctx, { timeoutMs: 3000, catalogTimeoutMs: 100 });
  await openServer();
  const afterPrivateRestart = await auto(a.id);
  check('已关闭历史的 Host 启动时不读取旧缓存且清理其文件', beforeOptOutRestart
    && afterPrivateRestart.ok && !afterPrivateRestart.restored && !existsSync(pendingPath));
  await post('settings', { historySize: 10 });
  customText = null;
  const unsupported = await auto(fakeSession.id);
  check('旧 Host 缺持久轮次数据时仍可生成，避免不安全的会话级恢复', unsupported.ok === true && !unsupported.round && !unsupported.restored);
}

// DSH 0.3 的 ctx.connection 只有 rpc，没有 requestRejection。此前插件在方法缺失时
// 兜底返回 403，导致设置页一直「加载中」。宿主的 web 层已鉴权，能到达 handler 的请求应放行。
{
  let routeNoGuard;
  const ctxNoGuard = {
    sessions: { get: (id) => (id === 'session-test' ? fakeSession : undefined) },
    llm: fakeCtx.llm,
    agentDefaultModel: fakeCtx.agentDefaultModel,
    connection: {},  // 没有 requestRejection
    webServer: { register: (value) => { routeNoGuard = value; return () => {}; } },
  };
  apply(ctxNoGuard, { timeoutMs: 3000, catalogTimeoutMs: 100 });
  const srv = http.createServer((req, res) => routeNoGuard.handler(req, res));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port2 = srv.address().port;
  const statusRes = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: port2, path: '/dsh-prompt-predict/status', method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    r.on('error', reject);
    r.end();
  });
  check('宿主没有 requestRejection 时放行（DSH 0.3）',
    statusRes.status === 200 && statusRes.json.ok === true,
    JSON.stringify({ status: statusRes.status, ok: statusRes.json?.ok, reason: statusRes.json?.reason }));
  await new Promise((resolve) => srv.close(resolve));
}

await new Promise((resolve) => server.close(resolve));
for (const cleanup of cleanups) cleanup();
check('dispose 注销路由', cleaned, String(cleaned));

console.log(`RESULT ${results.every(Boolean) ? 'PASS' : 'FAIL'} (${results.filter(Boolean).length}/${results.length})`);
process.exit(results.every(Boolean) ? 0 : 1);
