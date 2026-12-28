/*
 * 生成「模型与 API」的离线厂商目录（基于 models.dev 的厂商与模型资料）。
 *
 * 目录包含：OpenCode Go 套餐、国际云厂商与聚合平台、国产厂商（DeepSeek、小米 MiMo、Kimi、
 * 通义千问、智谱 GLM、MiniMax、硅基流动、火山方舟、阶跃星辰、Groq、Mistral）以及本地模型
 * （Ollama、LM Studio、vLLM、llama.cpp）与自定义 OpenAI 兼容接口。
 *
 * 用法：
 *   node scripts/build-chat-catalog.mjs [models.dev api.json 路径]
 * 不传路径时从 https://models.dev/api.json 拉取最新目录；结果写入 ../src/index.html 的 OW_CATALOG 区块。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const htmlPath = path.join(root, 'src', 'index.html');
const sourceArg = process.argv[2] || '';

let data;
if (sourceArg) {
  data = JSON.parse(fs.readFileSync(path.resolve(sourceArg), 'utf8'));
} else {
  const r = await fetch('https://models.dev/api.json');
  if (!r.ok) throw new Error('models.dev fetch failed: ' + r.status);
  data = await r.json();
}

const skipped = [];

function rowOf(m) {
  const input = m.modalities && Array.isArray(m.modalities.input) ? m.modalities.input : ['text'];
  const vision = m.attachment || input.some((x) => x !== 'text');
  return [
    m.id,
    m.name || m.id,
    Number((m.limit && m.limit.context) || 0),
    Number((m.limit && m.limit.output) || 0),
    m.reasoning ? 1 : 0,
    m.tool_call ? 1 : 0,
    vision ? 1 : 0,
  ];
}

/** 按给定顺序挑选模型；目录更新后某条缺失会跳过并打印提示。 */
function pick(providerId, ids, label) {
  const p = data[providerId];
  if (!p) throw new Error('missing provider ' + providerId);
  const out = [];
  for (const id of ids) {
    const m = p.models && p.models[id];
    if (!m) {
      skipped.push(`${label}: ${providerId}/${id}`);
      continue;
    }
    out.push(rowOf(m));
  }
  return out;
}

/** 取该厂商全部模型，并把常用模型排到前面。 */
function allOf(providerId, priorityIds = []) {
  const p = data[providerId];
  if (!p) throw new Error('missing provider ' + providerId);
  const rows = Object.values(p.models || {}).map(rowOf);
  if (!priorityIds.length) return rows;
  const rank = new Map(priorityIds.map((id, i) => [id, i]));
  return rows.slice().sort((a, b) => {
    const ra = rank.has(a[0]) ? rank.get(a[0]) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b[0]) ? rank.get(b[0]) : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

function doc(providerId) {
  return (data[providerId] && data[providerId].doc) || '';
}

const catalog = [
  /* ---------------- 套餐与聚合 ---------------- */
  {
    id: 'opencode-go',
    name: 'OpenCode Go 套餐',
    group: '套餐与聚合',
    mode: 'builtin',
    badge: '套餐',
    tagline: '一张 Key 调用 Claude、GPT、Qwen、Kimi、GLM、MiMo 等',
    doc: doc('opencode-go'),
    desc: 'OpenCode Go 订阅套餐：在 OpenCode 控制台创建 API Key 后，即可调用目录内的多家模型（Kimi K3、DeepSeek V4、MiMo V2.6、GLM-5、Qwen、Claude、GPT、Gemini 等）。密钥由本机 OpenClaw 内置的 OpenCode 接入保存。',
    models: allOf('opencode-go', [
      'kimi-k3.1-pro', 'kimi-k3', 'deepseek-v4-pro', 'deepseek-v4.1-flash', 'mimo-v2.6-pro', 'mimo-v2.6-flash',
      'glm-5.4', 'qwen4-max', 'claude-haiku-5-5', 'gpt-6-luna', 'gemini-4-argon', 'minimax-m4', 'grok-4.7', 'hy4',
    ]),
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    group: '套餐与聚合',
    mode: 'builtin',
    badge: '聚合',
    tagline: '一个账号聚合数百家模型服务商',
    doc: doc('openrouter'),
    desc: 'OpenRouter 聚合平台：一个 API Key 按量选用 OpenAI、Anthropic、Google、Kimi、DeepSeek、MiMo、Qwen、GLM 等数百家模型。密钥由本机 OpenClaw 内置的 OpenRouter 接入保存。',
    models: pick('openrouter', [
      'moonshotai/kimi-k3', 'moonshotai/kimi-k3.1-pro', 'xiaomi/mimo-v2.6-pro', 'xiaomi/mimo-v2.6-flash',
      'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-flash',
      'qwen/qwen4-max', 'z-ai/glm-5.4', 'z-ai/glm-5.3', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5',
      'openai/gpt-6.2-astra', 'openai/gpt-6.2-sol', 'google/gemini-4-carbon', 'google/gemini-3.5-flash',
      'x-ai/grok-4.7', 'minimax/minimax-m3', 'meta-llama/llama-4-maverick', 'perplexity/sonar-pro',
    ], 'openrouter'),
  },
  {
    id: 'together',
    name: 'Together AI',
    group: '套餐与聚合',
    mode: 'builtin',
    badge: '内置',
    tagline: '托管开源模型的聚合平台',
    doc: doc('togetherai'),
    desc: 'Together AI 托管开源模型的聚合平台，提供 Kimi K3、DeepSeek V4、GLM-5、Qwen、MiniMax 等开源模型。密钥由本机 OpenClaw 内置的 Together 接入保存。',
    models: pick('togetherai', [
      'moonshotai/Kimi-K3', 'moonshotai/Kimi-K3.1-Pro', 'deepseek-ai/DeepSeek-V4.1-Flash',
      'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      'zai-org/GLM-5.3', 'zai-org/GLM-5.2', 'Qwen/Qwen3.5-9B', 'MiniMaxAI/MiniMax-M3.1-Flash',
      'tencent/Hy4', 'stepfun-ai/Step-5', 'meta-models/Muse-Spark-Open-816B-A42B',
    ], 'together'),
  },

  /* ---------------- 国际厂商 ---------------- */
  {
    id: 'openai',
    name: 'OpenAI',
    group: '国际厂商',
    mode: 'builtin',
    badge: '内置',
    tagline: 'GPT 系列模型',
    doc: doc('openai'),
    desc: 'OpenAI 官方 API，提供 GPT-6 / GPT-5 系列对话与推理模型。密钥由本机 OpenClaw 内置的 OpenAI 接入保存。',
    models: pick('openai', [
      'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra',
      'gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-mini',
      'gpt-5.4-pro', 'gpt-5.2-pro', 'gpt-5.1', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-5.3-codex',
    ], 'openai'),
  },
  {
    id: 'anthropic',
    name: 'Anthropic（Claude）',
    group: '国际厂商',
    mode: 'builtin',
    badge: '内置',
    tagline: 'Claude Sonnet / Opus / Haiku 系列',
    doc: doc('anthropic'),
    desc: 'Anthropic Claude 系列模型，适合长文写作、代码与复杂推理。密钥由本机 OpenClaw 内置的 Anthropic 接入保存。',
    models: pick('anthropic', [
      'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8',
      'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-5-5', 'claude-fable-5-2',
      'claude-opus-4-5', 'claude-haiku-4-5',
    ], 'anthropic'),
  },
  {
    id: 'google',
    name: 'Google Gemini',
    group: '国际厂商',
    mode: 'builtin',
    badge: '内置',
    tagline: 'Gemini / Gemma 系列模型',
    doc: doc('google'),
    desc: 'Google Gemini 系列模型，覆盖长上下文、多模态与轻量快速模型。密钥由本机 OpenClaw 内置的 Google 接入保存。',
    models: pick('google', [
      'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash',
      'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite',
      'gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
      'gemini-pro-latest', 'gemini-flash-latest', 'gemma-4-31b-it', 'deep-research-preview-04-2026',
    ], 'google'),
  },
  {
    id: 'xai',
    name: 'xAI（Grok）',
    group: '国际厂商',
    mode: 'builtin',
    badge: '内置',
    tagline: 'Grok 系列模型',
    doc: doc('xai'),
    desc: 'xAI Grok 系列模型。密钥由本机 OpenClaw 内置的 xAI 接入保存。',
    models: pick('xai', [
      'grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning',
      'grok-4.20-0309-non-reasoning', 'grok-4.20-multi-agent-0309',
    ], 'xai'),
  },
  {
    id: 'groq',
    name: 'Groq',
    group: '国际厂商',
    mode: 'custom',
    configId: 'groq',
    badge: '兼容接口',
    tagline: '低延迟推理云，开源模型',
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    doc: 'https://console.groq.com/docs/models',
    desc: 'Groq 低延迟推理云（OpenAI 兼容接口），提供 GPT-OSS、Llama 与 Qwen 等开源模型。',
    models: pick('groq', [
      'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b',
      'llama-3.3-70b-versatile', 'llama-3.1-8b-instant',
    ], 'groq'),
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    group: '国际厂商',
    mode: 'custom',
    configId: 'mistral',
    badge: '兼容接口',
    tagline: 'Mistral / Codestral / Magistral',
    api: 'openai-completions',
    baseUrl: 'https://api.mistral.ai/v1',
    doc: doc('mistral'),
    desc: 'Mistral La Plateforme（OpenAI 兼容 Chat Completions 接口），提供 Mistral Large / Medium / Small、Codestral、Magistral 等模型。',
    models: pick('mistral', [
      'mistral-large-4', 'mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest',
      'codestral-latest', 'magistral-medium-latest', 'ministral-14b-latest', 'mistral-5-flash', 'mistral-5-nano',
    ], 'mistral'),
  },

  /* ---------------- 国产模型 ---------------- */
  {
    id: 'deepseek',
    name: 'DeepSeek（深度求索）',
    group: '国产模型',
    mode: 'custom',
    configId: 'deepseek',
    badge: '兼容接口',
    tagline: 'DeepSeek 官方 API：V4 对话与推理',
    api: 'openai-completions',
    baseUrl: (data.deepseek && data.deepseek.api) || 'https://api.deepseek.com',
    doc: doc('deepseek'),
    desc: 'DeepSeek 官方 API（api.deepseek.com），OpenAI Chat Completions 兼容协议；提供 V4 Pro、V4 Flash 及 V4.1 Flash 等对话、推理与视觉模型。',
    models: pick('deepseek', ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-flash-vision-exp'], 'deepseek'),
  },
  {
    id: 'xiaomi-mimo',
    name: '小米 MiMo',
    group: '国产模型',
    mode: 'custom',
    configId: 'xiaomi-mimo',
    badge: '兼容接口',
    tagline: '小米 MiMo 开放平台：多模态推理',
    api: 'openai-completions',
    baseUrl: (data.xiaomi && data.xiaomi.api) || 'https://api.xiaomimimo.com/v1',
    doc: doc('xiaomi'),
    desc: '小米 MiMo 开放平台（api.xiaomimimo.com），OpenAI 兼容接口；MiMo-V2.6 支持推理、工具调用与文本 / 图像 / 音频 / 视频理解。',
    models: pick('xiaomi', ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'], 'xiaomi'),
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    group: '国产模型',
    mode: 'custom',
    configId: 'moonshot',
    badge: '兼容接口',
    tagline: 'Kimi K3 / K3.1 Pro / K2.7 Code',
    api: 'openai-completions',
    baseUrl: (data['moonshotai-cn'] && data['moonshotai-cn'].api) || 'https://api.moonshot.cn/v1',
    doc: doc('moonshotai-cn'),
    desc: 'Kimi 系列模型（含 Kimi K3、K3.1 Pro、K2.7 Code）。国内账号使用 api.moonshot.cn/v1；国际账号可把 Base URL 改为 https://api.moonshot.ai/v1。',
    models: pick('moonshotai-cn', ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6'], 'moonshot'),
  },
  {
    id: 'qwen',
    name: '通义千问 Qwen（阿里云百炼）',
    group: '国产模型',
    mode: 'custom',
    configId: 'qwen',
    badge: '兼容接口',
    tagline: 'Qwen4 Max / Qwen3.8 / Coder',
    api: 'openai-completions',
    baseUrl: (data['alibaba-cn'] && data['alibaba-cn'].api) || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    doc: doc('alibaba-cn'),
    desc: '阿里云百炼 OpenAI 兼容接口，提供 Qwen4 Max、Qwen3.8 Max、Qwen3.7 Plus / Flash、Coder 与 VL 等模型；国际地域可把 Base URL 改为 https://dashscope-intl.aliyuncs.com/compatible-mode/v1。',
    models: pick('alibaba-cn', [
      'qwen4-max', 'qwen3.8-max', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.6-plus',
      'qwen3.6-flash', 'qwen3.5-plus', 'qwen3.5-flash', 'qwen3-coder-flash', 'qwen3-vl-plus', 'qwen3-omni-flash',
      'qwen-max', 'qwen-plus', 'qwen-flash', 'qwen-long',
    ], 'qwen'),
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    group: '国产模型',
    mode: 'custom',
    configId: 'zhipu',
    badge: '兼容接口',
    tagline: 'GLM-5.4 / GLM-5.3 / GLM-5V',
    api: 'openai-completions',
    baseUrl: (data.zhipuai && data.zhipuai.api) || 'https://open.bigmodel.cn/api/paas/v4',
    doc: doc('zhipuai'),
    desc: '智谱开放平台 GLM 系列模型（OpenAI 兼容接口），包含 GLM-5.4、GLM-5.3 / Flash、GLM-5V 等。',
    models: pick('zhipuai', [
      'glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2', 'glm-5.1', 'glm-5',
      'glm-5v-turbo', 'glm-4.7', 'glm-4.7-flash', 'glm-4.6v', 'glm-4.5-air', 'glm-4.5', 'glm-4.5-flash',
    ], 'zhipu'),
  },
  {
    id: 'minimax',
    name: 'MiniMax（稀宇科技）',
    group: '国产模型',
    mode: 'custom',
    configId: 'minimax-cn',
    badge: '兼容接口',
    tagline: 'MiniMax M4 / M3 / M3.1 Flash',
    api: 'anthropic-messages',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    doc: doc('minimax-cn'),
    desc: 'MiniMax 开放平台（Anthropic Messages 协议）：默认使用国内节点 https://api.minimaxi.com/anthropic；国际账号可把 Base URL 改为 https://api.minimax.io/anthropic。',
    models: pick('minimax-cn', [
      'MiniMax-M4', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M4-Highspeed', 'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed', 'MiniMax-M2.1', 'MiniMax-M2',
    ], 'minimax'),
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    group: '国产模型',
    mode: 'custom',
    configId: 'siliconflow',
    badge: '聚合',
    tagline: '国产开源模型一站式聚合',
    api: 'openai-completions',
    baseUrl: (data['siliconflow-cn'] && data['siliconflow-cn'].api) || 'https://api.siliconflow.cn/v1',
    doc: doc('siliconflow-cn'),
    desc: '硅基流动（OpenAI 兼容接口）聚合 DeepSeek、Kimi、GLM、Qwen 等国产开源模型；国际账号可把 Base URL 改为 https://api.siliconflow.com/v1。',
    models: pick('siliconflow-cn', [
      'deepseek-ai/DeepSeek-V4.1-Flash', 'deepseek-ai/DeepSeek-V4-Pro', 'deepseek-ai/DeepSeek-V4-Flash',
      'moonshotai/Kimi-K2.7-Code', 'Pro/moonshotai/Kimi-K2.6', 'zai-org/GLM-5.3', 'zai-org/GLM-5.2',
      'Qwen/Qwen3.8-27B', 'Qwen/Qwen3.6-27B', 'meituan-longcat/LongCat-2.0',
    ], 'siliconflow'),
  },
  {
    id: 'volcengine',
    name: '火山方舟（豆包）',
    group: '国产模型',
    mode: 'custom',
    configId: 'volcengine',
    badge: '兼容接口',
    tagline: '豆包 Seed 与托管开源模型',
    api: 'openai-completions',
    baseUrl: (data.volcengine && data.volcengine.api) || 'https://ark.cn-beijing.volces.com/api/v3',
    doc: doc('volcengine'),
    desc: '火山引擎方舟平台（OpenAI 兼容接口），提供豆包 Seed 系列以及托管的 DeepSeek、Kimi、GLM 等模型；也可填写控制台创建的推理接入点 ID。',
    models: pick('volcengine', [
      'doubao-seed-2-1-pro-260915', 'doubao-seed-2-2-turbo-261215', 'doubao-seed-2-1-turbo-260628',
      'doubao-seed-2-1-lite-260915', 'doubao-seed-evolving', 'kimi-k3-1-pro-261024',
      'deepseek-v4-1-flash-261017', 'deepseek-v4-pro-ga-260813', 'glm-5-4-261123', 'glm-5-3-flash-260828',
    ], 'volcengine'),
  },
  {
    id: 'stepfun',
    name: '阶跃星辰 StepFun',
    group: '国产模型',
    mode: 'custom',
    configId: 'stepfun',
    badge: '兼容接口',
    tagline: 'Step-5 / Step-3.7 Flash',
    api: 'openai-completions',
    baseUrl: (data.stepfun && data.stepfun.api) || 'https://api.stepfun.com/v1',
    doc: doc('stepfun'),
    desc: '阶跃星辰开放平台（OpenAI 兼容接口），提供 Step-5、Step-3.7 Flash、Step-3.5 Flash 等多模态推理模型。',
    models: pick('stepfun', ['step-5', 'step-5-preview', 'step-3.7-flash', 'step-3.5-flash', 'step-1o-turbo-vision'], 'stepfun'),
  },

  /* ---------------- 本地模型 ---------------- */
  {
    id: 'ollama-local',
    name: 'Ollama（本地）',
    group: '本地模型',
    mode: 'local',
    configId: 'ollama-local',
    badge: '本地',
    tagline: '本机 Ollama 服务（默认端口 11434）',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    doc: 'https://docs.ollama.com/api/openai-compatibility',
    desc: '连接本机 Ollama 服务（默认 http://127.0.0.1:11434/v1）。先在终端拉取模型（例如 ollama pull qwen3:8b），再在下方选择或填写模型名称；也可点击「读取模型列表」自动获取本机已安装模型。通常无需 API Key。',
    models: [
      ['qwen3:8b', 'Qwen3 8B', 40960, 8192, 1, 1, 0],
      ['qwen3:14b', 'Qwen3 14B', 40960, 8192, 1, 1, 0],
      ['qwen3:32b', 'Qwen3 32B', 40960, 8192, 1, 1, 0],
      ['deepseek-r1:8b', 'DeepSeek-R1 8B', 65536, 8192, 1, 1, 0],
      ['deepseek-r1:14b', 'DeepSeek-R1 14B', 65536, 8192, 1, 1, 0],
      ['llama3.2:3b', 'Llama 3.2 3B', 131072, 8192, 0, 1, 0],
      ['llama3.1:8b', 'Llama 3.1 8B', 131072, 8192, 0, 1, 0],
      ['glm4:9b', 'GLM-4 9B', 131072, 8192, 1, 1, 0],
      ['gemma3:4b', 'Gemma 3 4B', 131072, 8192, 0, 1, 1],
      ['qwen2.5-coder:7b', 'Qwen2.5 Coder 7B', 32768, 8192, 0, 1, 0],
      ['mistral:7b', 'Mistral 7B', 32768, 8192, 0, 1, 0],
    ],
  },
  {
    id: 'lmstudio-local',
    name: 'LM Studio（本地）',
    group: '本地模型',
    mode: 'local',
    configId: 'lmstudio-local',
    badge: '本地',
    tagline: '本机 LM Studio 服务（默认端口 1234）',
    api: 'openai-completions',
    baseUrl: (data.lmstudio && data.lmstudio.api) || 'http://127.0.0.1:1234/v1',
    doc: 'https://lmstudio.ai/docs/app/api/endpoints/openai',
    desc: '连接本机 LM Studio 的本地服务器（默认 http://127.0.0.1:1234/v1）。在 LM Studio 中启动服务器并加载模型后，点击「读取模型列表」即可填入模型 ID，通常无需 API Key。',
    models: [],
  },
  {
    id: 'vllm-local',
    name: 'vLLM（本地 / 自建）',
    group: '本地模型',
    mode: 'local',
    configId: 'vllm-local',
    badge: '本地',
    tagline: '本机或自建 vLLM（默认端口 8000）',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:8000/v1',
    doc: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html',
    desc: '连接本机或服务器上的 vLLM OpenAI 兼容服务（默认 http://127.0.0.1:8000/v1）。模型 ID 与服务启动参数 --served-model-name 一致，也可点击「读取模型列表」自动获取。',
    models: [],
  },
  {
    id: 'llamacpp-local',
    name: 'llama.cpp（本地）',
    group: '本地模型',
    mode: 'local',
    configId: 'llamacpp-local',
    badge: '本地',
    tagline: 'llama-server（llama.cpp，端口 8080）',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:8080/v1',
    doc: 'https://github.com/ggml-org/llama.cpp/tree/master/tools/server',
    desc: '连接 llama-server（llama.cpp）的 OpenAI 兼容服务（默认 http://127.0.0.1:8080/v1）。模型 ID 填写服务端显示的模型名称，也可点击「读取模型列表」自动获取。',
    models: [],
  },
  {
    id: '__custom__',
    name: '自定义 OpenAI 兼容接口',
    group: '本地模型',
    mode: 'custom',
    configId: 'custom',
    badge: '自定义',
    tagline: '任意兼容 OpenAI Chat Completions 的服务',
    api: 'openai-completions',
    baseUrl: '',
    doc: '',
    desc: '接入任何兼容 OpenAI Chat Completions 的本地或云端服务：填写 Base URL 与模型 ID 即可；本地无鉴权服务可留空 API Key（保存为 auth: none，不发送鉴权头）。',
    models: [],
  },
];

/* ---------- 紧凑、可读的目录输出 ---------- */
function formatCatalog(list) {
  const lines = ['const OW_CATALOG = ['];
  for (const entry of list) {
    lines.push('  {');
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'models') {
        if (!Array.isArray(value) || !value.length) {
          lines.push('    models: [],');
        } else {
          lines.push('    models: [');
          for (const row of value) lines.push('      [' + row.map((x) => JSON.stringify(x)).join(', ') + '],');
          lines.push('    ],');
        }
      } else if (value !== undefined) {
        lines.push('    ' + key + ': ' + JSON.stringify(value) + ',');
      }
    }
    lines.push('  },');
  }
  lines.push('];');
  return lines.join('\n');
}

const block = '/* OW_CATALOG_START */\n' + formatCatalog(catalog) + '\n/* OW_CATALOG_END */';
let html = fs.readFileSync(htmlPath, 'utf8');
const re = /\/\* OW_CATALOG_START \*\/[\s\S]*?\/\* OW_CATALOG_END \*\//;
if (!re.test(html)) {
  throw new Error('catalog markers not found in src/index.html');
}
html = html.replace(re, block);
fs.writeFileSync(htmlPath, html, 'utf8');

const total = catalog.reduce((n, p) => n + p.models.length, 0);
console.log(`catalog written: ${catalog.length} providers, ${total} models, ${(block.length / 1024).toFixed(1)} KB`);
for (const p of catalog) console.log(` - ${p.id} (${p.id !== (p.configId || p.id) ? 'customId=' + p.configId + ' ' : ''}${p.group}) models=${p.models.length}`);
if (skipped.length) {
  console.log(`\n跳过缺失模型 ${skipped.length} 条：\n  ` + skipped.join('\n  '));
}
