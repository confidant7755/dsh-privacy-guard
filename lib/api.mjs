/**
 * privacy-guard 的配置 / 统计读写（Host 侧）。
 *
 * 以前这里是独立控制台（127.0.0.1:8791 的 HTTP server + 一份 HTML）。
 * 现在改成挂在 DSH 自带 Web 服务上的两条 exact Fetch 路由，由客户端设置页
 * （客户端设置 → 隐私守卫）同源调用：
 *
 *   GET  /api/privacy-guard/state    当前配置 + 拦截规则 + 统计 + 最近审计 + 策略
 *   POST /api/privacy-guard/config   保存配置（局部提交会与当前值合并）
 *   POST /api/privacy-guard/policy   策略变更（预设/会话覆盖）
 *
 * 两条路由都走 ctx.connection.fetch 注册：只有 owner Peer（本机浏览器会话，
 * 带签名 Cookie）能到达，无需额外鉴权，也不再单独占一个端口。
 * 配置写回 ~/.dsh/privacy-guard.control.json，插件按 mtime 热读，下一次请求生效。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BOOLEAN_FIELDS, ENUM_FIELDS, LIST_FIELDS, PRIVMASK_BASELINE, mergePrivmask, sanitizePrivmask,
} from './privmask-settings.mjs';
import { loadPolicy, publicPolicy, savePolicy, BUILTIN_PRESETS } from './policy.mjs';
import { applyUpdate, checkUpdate, pluginInfo, repoSlug } from './updater.mjs';

const HOME = homedir();
const DSH_HOME = process.env.DSH_HOME || join(HOME, '.dsh');

export const STATE_PATH = '/api/privacy-guard/state';
export const CONFIG_PATH = '/api/privacy-guard/config';
export const POLICY_PATH = '/api/privacy-guard/policy';
export const UPDATE_PATH = '/api/privacy-guard/update';
export const UPDATE_APPLY_PATH = '/api/privacy-guard/update/apply';

export const RULES = [
  ['private-key', '私钥文件块 (PEM)'],
  ['aws-akid', 'AWS Access Key (AKIA…)'],
  ['openai-sk', 'OpenAI 风格密钥 (sk-…)'],
  ['github-token', 'GitHub Token (ghp_/gho_/…)'],
  ['google-api-key', 'Google API Key (AIza…)'],
  ['slack-token', 'Slack Token (xox…)'],
  ['password-assign', '密码/口令赋值'],
  ['db-url-with-password', '带密码的数据库连接串'],
];
const RULE_IDS = RULES.map(([id]) => id);
const IMAGE_MODES = ['smart', 'always', 'off'];
const FILE_MODES = ['smart', 'always', 'off'];

export const DEFAULT_CFG = {
  mode: 'shadow',
  blockOn: [...RULE_IDS],
  blockOnPaths: false,
  imageMode: 'smart',
  fileMode: 'smart',
  privmask: { ...PRIVMASK_BASELINE },
};

/** 三份文件的绝对路径：插件配置里没写就用 ~/.dsh 下的默认位置。 */
export function pathsOf(cfg) {
  return {
    configFile: cfg?.configFile || join(DSH_HOME, 'privacy-guard.control.json'),
    statusFile: cfg?.statusFile || join(DSH_HOME, 'privacy-guard.config.json'),
    auditLog: cfg?.auditLog || join(DSH_HOME, 'privacy-guard.jsonl'),
  };
}

function readJson(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

function norm(raw) {
  const blockOn = Array.isArray(raw.blockOn) ? raw.blockOn.filter((x) => RULE_IDS.includes(x)) : DEFAULT_CFG.blockOn;
  return {
    mode: raw.mode === 'enforce' ? 'enforce' : 'shadow',
    blockOn,
    blockOnPaths: raw.blockOnPaths === true,
    imageMode: IMAGE_MODES.includes(raw.imageMode) ? raw.imageMode : (raw.imageOcr === false ? 'off' : 'smart'),
    fileMode: FILE_MODES.includes(raw.fileMode) ? raw.fileMode : 'smart',
    privmask: mergePrivmask(PRIVMASK_BASELINE, raw.privmask),
  };
}

/** 当前生效配置：状态快照（插件上次实际用的值）优先，控制文件最后覆盖。 */
export function readCfg(cfg) {
  const { statusFile, configFile } = pathsOf(cfg);
  return norm({ ...DEFAULT_CFG, ...readJson(statusFile), ...readJson(configFile) });
}

export function validateCfg(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: '配置必须是 JSON 对象' };
  if (!['shadow', 'enforce'].includes(payload.mode)) return { error: 'mode 只能是 shadow 或 enforce' };
  if (!Array.isArray(payload.blockOn)) return { error: 'blockOn 必须是数组' };
  const unknown = payload.blockOn.filter((x) => !RULE_IDS.includes(x));
  if (unknown.length) return { error: '未知的拦截类别：' + unknown.join(', ') };
  if (payload.privmask !== undefined && (typeof payload.privmask !== 'object' || payload.privmask === null || Array.isArray(payload.privmask))) {
    return { error: 'privmask 必须是 JSON 对象' };
  }
  return {
    cfg: {
      mode: payload.mode,
      blockOn: RULE_IDS.filter((r) => payload.blockOn.includes(r)),
      blockOnPaths: payload.blockOnPaths === true,
      imageMode: IMAGE_MODES.includes(payload.imageMode) ? payload.imageMode : (payload.imageOcr === false ? 'off' : 'smart'),
      fileMode: FILE_MODES.includes(payload.fileMode) ? payload.fileMode : 'smart',
      privmask: sanitizePrivmask(payload.privmask),
    },
  };
}

function atomicWrite(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** 校验并归一一个「部分补丁」（预设 / 会话覆盖用，允许只写想改的字段）。 */
function sanitizePatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '配置必须是 JSON 对象' };
  const out = {};
  if (raw.enabled !== undefined) out.enabled = raw.enabled === true;
  if (raw.mode !== undefined) {
    if (!['shadow', 'enforce'].includes(raw.mode)) return { error: 'mode 只能是 shadow 或 enforce' };
    out.mode = raw.mode;
  }
  if (raw.blockOn !== undefined) {
    if (!Array.isArray(raw.blockOn)) return { error: 'blockOn 必须是数组' };
    const unknown = raw.blockOn.filter((x) => !RULE_IDS.includes(x));
    if (unknown.length) return { error: '未知的拦截类别：' + unknown.join(', ') };
    out.blockOn = RULE_IDS.filter((r) => raw.blockOn.includes(r));
  }
  if (raw.blockOnPaths !== undefined) out.blockOnPaths = raw.blockOnPaths === true;
  if (raw.imageMode !== undefined) {
    if (!IMAGE_MODES.includes(raw.imageMode)) return { error: 'imageMode 只能是 smart/always/off' };
    out.imageMode = raw.imageMode;
  }
  if (raw.fileMode !== undefined) {
    if (!FILE_MODES.includes(raw.fileMode)) return { error: 'fileMode 只能是 smart/always/off' };
    out.fileMode = raw.fileMode;
  }
  if (raw.privmask !== undefined) {
    if (typeof raw.privmask !== 'object' || raw.privmask === null || Array.isArray(raw.privmask)) {
      return { error: 'privmask 必须是 JSON 对象' };
    }
    out.privmask = sanitizePrivmask(raw.privmask);
  }
  return { patch: out };
}

/** 写控制文件；privmask 与当前生效值合并，避免局部提交把其它开关冲掉。 */
export function writeCfg(cfg, next) {
  const { configFile } = pathsOf(cfg);
  const current = readJson(configFile);
  const merged = { ...current, ...next, privmask: mergePrivmask(readCfg(cfg).privmask, next.privmask) };
  merged._说明 = {
    mode: 'shadow=只记录不拦截；enforce=命中 blockOn 直接本地拦截',
    blockOnPaths: 'true 时含 /Users/... 等路径的请求会被拦（误报高）',
    imageMode: 'smart=有敏感信息才转文本/无敏感原图直传；always=一律转文本；off=一律移除',
    fileMode: '文件附件：smart=本地抽文本后按敏感与否决定/always=一律转文本/off=一律移除',
    privmask_customTerms: '自定义词表：一行一个，精确子串匹配、优先级最高，替换成 [REDACTED_CUSTOM_N]（项目名/人名写这里）',
    privmask_preserveValues: '白名单：一行一个，命中规则也原样保留，用来放过误报',
    privmask: '其余键是 privmask 的开关；保存后下一次 LLM 请求即生效（活引用，无需重启）',
    生效: '保存后下一次 LLM 请求即生效，无需重启；文件损坏自动退回默认值',
  };
  atomicWrite(configFile, JSON.stringify(merged, null, 2) + '\n');
  return merged;
}

/** 读审计日志尾部，汇总统计与最近记录。 */
export function auditStats(cfg, limit = 800, recent = 30) {
  const { auditLog } = pathsOf(cfg);
  const stats = {
    total: 0, pass: 0, blocked: 0, violations: {},
    privmask_events: 0, privmask_kinds: {},
    images: 0, ocr_ok: 0, recent: [],
  };
  let lines = [];
  try { lines = readFileSync(auditLog, 'utf8').split('\n').filter(Boolean).slice(-limit); } catch { return stats; }
  const rows = [];
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.event === 'guard') {
      stats.total += 1;
      if (row.decision === 'blocked') stats.blocked += 1; else stats.pass += 1;
      for (const v of row.violations || []) stats.violations[v] = (stats.violations[v] || 0) + 1;
      const media = row.media || {};
      stats.images += Number(media.images) || 0;
      stats.ocr_ok += Number(media.ocr_ok) || 0;
      rows.push({
        ts: row.ts || '', event: 'guard', mode: row.mode || '', decision: row.decision || 'pass',
        model: row.model || '', messages: row.messages || 0, bytes: row.bytes || 0,
        violations: row.violations || [], media: `${media.ocr_ok || 0}/${media.images || 0}`,
      });
    } else if (row.event === 'privmask') {
      stats.privmask_events += 1;
      const kind = row.kind || 'event';
      stats.privmask_kinds[kind] = (stats.privmask_kinds[kind] || 0) + 1;
      rows.push({
        ts: row.ts || '', event: 'privmask', mode: '', decision: kind,
        model: row.model || '', messages: 0, bytes: 0, violations: [],
        media: String(row.fields ?? ''),
      });
    }
  }
  stats.recent = rows.slice(-recent).reverse();
  return stats;
}

/** GET state 的响应体。 */
export function statePayload(cfg) {
  const paths = pathsOf(cfg);
  return {
    config: readCfg(cfg),
    rules: RULES,
    log_path: paths.auditLog,
    control_path: paths.configFile,
    status_path: paths.statusFile,
    privmask_fields: {
      booleans: BOOLEAN_FIELDS.map(({ key, label, hint, advanced }) => ({ key, label, hint: hint || '', advanced: advanced === true })),
      enums: ENUM_FIELDS.map(({ key, label, options, advanced }) => ({ key, label, options, advanced: advanced === true })),
      lists: LIST_FIELDS.map(({ key, label, hint }) => ({ key, label, hint: hint || '' })),
    },
    stats: auditStats(cfg),
    policy: publicPolicy(loadPolicy(cfg)),
    generated_at: new Date().toISOString(),
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readJsonRequest(request) {
  try { return await request.json(); } catch { return undefined; }
}

/** 处理 /policy 的策略变更请求；返回 { policy } 或 { error }。 */
function handlePolicy(cfg, payload) {
  const action = payload && payload.action;
  const name = (v) => String(v ?? '').trim();

  if (action === 'set-default') {
    const preset = payload.preset === null || payload.preset === undefined ? null : name(payload.preset);
    if (preset && typeof preset !== 'string') return { error: 'preset 必须是预设名或 null' };
    const policy = loadPolicy(cfg);
    if (preset && !policy.presets[preset]) return { error: '预设不存在：' + preset };
    policy.defaultPreset = preset || null;
    savePolicy(cfg, policy);
    return { policy: publicPolicy(policy) };
  }

  if (action === 'save-preset') {
    const presetName = name(payload.name);
    if (!presetName || presetName.length > 60) return { error: '预设名不能为空且不超过 60 字符' };
    if (BUILTIN_PRESETS[presetName]) return { error: '「' + presetName + '」是内置预设，不能覆盖；请换一个名字' };
    const { patch, error } = sanitizePatch(payload.config);
    if (error) return { error };
    const policy = loadPolicy(cfg);
    const base = policy.presets[presetName] || {};
    const merged = { ...base };
    for (const key of ['enabled', 'mode', 'blockOn', 'blockOnPaths', 'imageMode', 'fileMode']) {
      if (patch[key] !== undefined) merged[key] = patch[key];
    }
    if (patch.privmask) merged.privmask = mergePrivmask(base.privmask, patch.privmask);
    policy.presets[presetName] = merged;
    savePolicy(cfg, policy);
    return { policy: publicPolicy(policy) };
  }

  if (action === 'delete-preset') {
    const presetName = name(payload.name);
    const policy = loadPolicy(cfg);
    if (BUILTIN_PRESETS[presetName]) return { error: '内置预设不可删除' };
    if (!policy.presets[presetName]) return { error: '预设不存在：' + presetName };
    delete policy.presets[presetName];
    if (policy.defaultPreset === presetName) policy.defaultPreset = null;
    for (const sid of Object.keys(policy.overrides)) {
      const ov = policy.overrides[sid];
      if (ov && ov.preset === presetName) {
        delete ov.preset;
        if (!Object.keys(ov).length) delete policy.overrides[sid];
      }
    }
    savePolicy(cfg, policy);
    return { policy: publicPolicy(policy) };
  }

  if (action === 'set-override') {
    const sessionId = name(payload.sessionId);
    if (!sessionId || sessionId.length > 200) return { error: 'sessionId 不能为空' };
    const policy = loadPolicy(cfg);
    const ov = {};
    if (payload.preset !== undefined && payload.preset !== null) {
      const presetName = name(payload.preset);
      if (!policy.presets[presetName]) return { error: '预设不存在：' + presetName };
      ov.preset = presetName;
    }
    if (payload.config !== undefined) {
      const { patch, error } = sanitizePatch(payload.config);
      if (error) return { error };
      for (const key of ['enabled', 'mode', 'blockOn', 'blockOnPaths', 'imageMode', 'fileMode']) {
        if (patch[key] !== undefined) ov[key] = patch[key];
      }
      if (patch.privmask) ov.privmask = mergePrivmask(ov.privmask, patch.privmask);
    }
    if (!Object.keys(ov).length) return { error: '覆盖内容为空' };
    policy.overrides[sessionId] = ov;
    savePolicy(cfg, policy);
    return { policy: publicPolicy(policy) };
  }

  if (action === 'clear-override') {
    const sessionId = name(payload.sessionId);
    const policy = loadPolicy(cfg);
    delete policy.overrides[sessionId];
    savePolicy(cfg, policy);
    return { policy: publicPolicy(policy) };
  }

  return { error: '未知的 policy 操作：' + (action ?? '') };
}

/**
 * 把三条 exact Fetch 路由注册到当前 DSH Web 服务上。
 * 用 ctx.inject 懒绑定：没有 Web carrier（例如纯 CLI 会话）时插件照常工作，只是没有设置页后端。
 */
export function registerRoutes(ctx, cfg) {
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: STATE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try { return jsonResponse(statePayload(cfg)); }
        catch (error) { return jsonResponse({ error: String(error && error.message || error) }, 500); }
      },
    }), 'privacy-guard: state route');

    scope.effect(() => scope.connection.fetch.register({
      path: CONFIG_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const payload = await readJsonRequest(request);
        if (payload === undefined) return jsonResponse({ error: '请求体不是合法 JSON' }, 400);
        const { cfg: next, error } = validateCfg(payload);
        if (error) return jsonResponse({ error }, 400);
        try {
          writeCfg(cfg, next);
          return jsonResponse({ config: readCfg(cfg), stats: auditStats(cfg) });
        } catch (err) {
          return jsonResponse({ error: '保存失败：' + String(err && err.message || err) }, 500);
        }
      },
    }), 'privacy-guard: config route');

    scope.effect(() => scope.connection.fetch.register({
      path: POLICY_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const payload = await readJsonRequest(request);
        if (payload === undefined) return jsonResponse({ error: '请求体不是合法 JSON' }, 400);
        const { policy, error } = handlePolicy(cfg, payload);
        if (error) return jsonResponse({ error }, 400);
        try {
          return jsonResponse({ policy });
        } catch (err) {
          return jsonResponse({ error: '保存失败：' + String(err && err.message || err) }, 500);
        }
      },
    }), 'privacy-guard: policy route');

    // 自更新：GET 只查询（读 GitHub Releases），POST 才真的下载并覆盖插件目录。
    scope.effect(() => scope.connection.fetch.register({
      path: UPDATE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const info = pluginInfo();
          const repo = repoSlug();
          if (!repo) {
            return jsonResponse({ ok: false, current: info.version, error: '未配置更新源：在控制文件里加 "updateRepo": "owner/repo"' });
          }
          return jsonResponse(await checkUpdate());
        } catch (error) {
          return jsonResponse({ ok: false, error: String(error && error.message || error) }, 500);
        }
      },
    }), 'privacy-guard: update check route');

    scope.effect(() => scope.connection.fetch.register({
      path: UPDATE_APPLY_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try { return jsonResponse(await applyUpdate()); }
        catch (error) { return jsonResponse({ ok: false, error: String(error && error.message || error) }, 500); }
      },
    }), 'privacy-guard: update apply route');
  });
}
