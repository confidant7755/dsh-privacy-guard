/**
 * 命名预设 + 按会话覆盖的策略层（Host 侧）。
 *
 * 背景：守卫扫的是"整条请求 = 当前会话全部历史"，而且控制文件是一份 profile 级全局配置，
 * 没有按会话区分。这个模块补上两层：
 *
 *   1) 预设（presets）：把一组常用配置（mode/blockOn/图片/文件/privmask）存成命名预设；
 *   2) 会话覆盖（overrides）：{sessionId → {preset? 或 内联字段}}，缺省回落
 *      全局配置 ← defaultPreset。
 *
 * 数据文件：~/.dsh/privacy-guard.policy.json（0600，原子写）。
 * 会话号来自 llm/stream 钩子的 options.sessionId（privmask 同款字段，adapter 会按它发
 * x-deepseek-harness-session-id 头），因此守卫能拿到每一笔请求所属会话。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { mergePrivmask } from './privmask-settings.mjs';

const HOME = homedir();
const DSH_HOME = process.env.DSH_HOME || join(HOME, '.dsh');

/** 预设/覆盖里可以顶层覆盖的标量键（enabled 也在内，便于"关闭"策略）。 */
export const SCALAR_KEYS = ['enabled', 'mode', 'blockOn', 'blockOnPaths', 'imageMode', 'fileMode'];

/** 拦截类别 id（与 index.js SECRET_RULES 一致；这里只用于内置预设的 blockOn）。 */
export const RULE_IDS = [
  'private-key', 'aws-akid', 'openai-sk', 'github-token',
  'google-api-key', 'slack-token', 'password-assign', 'db-url-with-password',
];

/**
 * 内置预设：开箱可用，不可改名/删除（防止把「严格」改空）。
 * 都是「补丁」语义：只写要覆盖的键，其余继承全局配置。
 */
export const BUILTIN_PRESETS = {
  '严格': {
    mode: 'enforce',
    blockOn: [...RULE_IDS],
    blockOnPaths: false,
    imageMode: 'smart',
    fileMode: 'smart',
    privmask: { failClosed: true, strictUnknown: true, allowRawMedia: false },
  },
  '标准': {
    mode: 'shadow',
    blockOn: [...RULE_IDS],
    imageMode: 'smart',
    fileMode: 'smart',
    // 0.4.1：影子模式=只记录不拦截，不能继承全局「严格」的放行闸门。
    // 全局严格会带来 failClosed/strictUnknown/allowRawMedia=false，
    // 导致工具上下文（tool-addition）或保留的图片仍被 privmask 拦下。
    privmask: { allowRawMedia: true, nonTextPolicy: 'allow', failClosed: false, strictUnknown: false },
  },
  '宽松': {
    mode: 'shadow',
    blockOn: [],
    imageMode: 'smart',
    fileMode: 'smart',
    privmask: { allowRawMedia: true, nonTextPolicy: 'allow', failClosed: false, strictUnknown: false },
  },
  // —— 网络安全工作预设 ——
  // 渗透测试：payload / 哈希 / 抓到的口令原样出站（这些是分析对象），
  // 但仍遮罩与工作无关的证件号、手机号、邮箱等个人信息；不拦截任何类别。
  '渗透测试': {
    mode: 'shadow',
    blockOn: [],
    blockOnPaths: false,
    imageMode: 'smart',
    fileMode: 'smart',
    privmask: {
      redactCredentials: false,
      longTokens: false,
      preflightBase64: false,
      allowRawMedia: true,
      nonTextPolicy: 'allow',
      failClosed: false,
      strictUnknown: false,
    },
  },
  // 代理审计：HTTP 报文里的 Cookie / Authorization / 会话 token 必须可见，
  // 工具参数（URL、header）也不遮罩，便于与抓包结果对照。
  '代理审计': {
    mode: 'shadow',
    blockOn: [],
    blockOnPaths: false,
    imageMode: 'smart',
    fileMode: 'smart',
    privmask: {
      redactCredentials: false,
      longTokens: false,
      preflightBase64: false,
      redactToolMeta: false,
      allowRawMedia: true,
      nonTextPolicy: 'allow',
      failClosed: false,
      strictUnknown: false,
    },
  },
  // 逆向分析：二进制里的 hex / base64 串与 UI 字符串不能被启发式误伤；
  // 关掉中文实体识别与姓名/公司/机关/地址规则，避免把样本里的中文串当 PII。
  '逆向分析': {
    mode: 'shadow',
    blockOn: [],
    blockOnPaths: false,
    imageMode: 'smart',
    fileMode: 'smart',
    privmask: {
      redactCredentials: false,
      longTokens: false,
      preflightBase64: false,
      cnEntities: false,
      redactNames: false,
      redactCompanies: false,
      redactOrgs: false,
      redactAddress: false,
      redactToolMeta: false,
      allowRawMedia: true,
      nonTextPolicy: 'allow',
      failClosed: false,
      strictUnknown: false,
    },
  },
  // 全关：守卫不扫描/不拦截/不写审计，privmask 脱敏引擎也停（enabled=false）。
  '关闭守卫': {
    enabled: false,
    privmask: { enabled: false },
  },
};

export const BUILTIN_NAMES = Object.keys(BUILTIN_PRESETS);

export const DEFAULT_POLICY = {
  version: 1,
  defaultPreset: null,
  presets: {},
  overrides: {},
  lastSessionId: null,
  lastSessionTs: null,
};

export function policyFileOf(cfg) {
  return cfg?.policyFile || join(DSH_HOME, 'privacy-guard.policy.json');
}

export function loadPolicy(cfg) {
  const file = policyFileOf(cfg);
  let raw = {};
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { raw = {}; }
  const policy = { ...DEFAULT_POLICY, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!policy.presets || typeof policy.presets !== 'object' || Array.isArray(policy.presets)) policy.presets = {};
  // 内置预设始终可用（同名用户预设让位给内置，避免"严格"被改空）。
  policy.presets = { ...policy.presets, ...BUILTIN_PRESETS };
  if (!policy.overrides || typeof policy.overrides !== 'object' || Array.isArray(policy.overrides)) policy.overrides = {};
  if (policy.defaultPreset && !policy.presets[policy.defaultPreset]) policy.defaultPreset = null;
  return policy;
}

function atomicWrite(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function savePolicy(cfg, policy) {
  // 只持久化用户预设；内置预设是代码里的常量，不落盘。
  const presets = {};
  for (const [name, patch] of Object.entries(policy.presets || {})) {
    if (!BUILTIN_PRESETS[name]) presets[name] = patch;
  }
  atomicWrite(policyFileOf(cfg), JSON.stringify({
    version: 1,
    defaultPreset: policy.defaultPreset || null,
    presets,
    overrides: policy.overrides || {},
    lastSessionId: policy.lastSessionId || null,
    lastSessionTs: policy.lastSessionTs || null,
  }, null, 2) + '\n');
}

/** 把一个预设（或内联补丁）的标量键覆盖到 eff 上；privmask 走 mergePrivmask 合并。 */
export function applyPatch(eff, patch) {
  if (!patch || typeof patch !== 'object') return eff;
  for (const key of SCALAR_KEYS) {
    if (patch[key] !== undefined) eff[key] = patch[key];
  }
  if (patch.privmask && typeof patch.privmask === 'object') {
    eff.privmask = mergePrivmask(eff.privmask, patch.privmask);
  }
  return eff;
}

/** 全局生效配置（base + 控制文件 + 默认预设），不含会话覆盖。 */
export function resolveGlobal(cfg, control, policy) {
  const global = { ...cfg, ...control };
  global.privmask = mergePrivmask(cfg.privmask, control.privmask);
  if (policy.defaultPreset && policy.presets[policy.defaultPreset]) {
    applyPatch(global, policy.presets[policy.defaultPreset]);
  }
  return global;
}

/** 给 API 层用的干净视图（不含内部字段）。 */
export function publicPolicy(policy) {
  return {
    defaultPreset: policy.defaultPreset || null,
    presets: policy.presets || {},
    overrides: policy.overrides || {},
    lastSessionId: policy.lastSessionId || null,
    lastSessionTs: policy.lastSessionTs || null,
    builtins: BUILTIN_NAMES,
  };
}
