/**
 * privacy-guard — DSH 统一隐私守卫（编排层 wrapper）。
 *
 * 一个插件入口，三件事按固定顺序完成：
 *   1) 图片本地 OCR 判定：含敏感信息 → 换成本地 OCR 文本；无敏感信息 → 原图直传
 *      （imageMode = smart / always / off，默认 smart）；
 *   2) 凭据/路径出站审计，enforce 模式可整条拦截（继承 egress-shadow 的规则）；
 *   3) 调用随包 vendor 的 dsh-privmask 引擎（vendor/privmask，MIT，源头见 NOTICE）做脱敏 + 入站还原。
 *
 * 顺序由注册先后保证：wrapper 自己的 llm/stream 先注册（先做 OCR 与审计），
 * 再调用 privmask 的 apply 注册其 llm/stream（后做脱敏）。
 *
 * 请求改写机制与 privmask 相同：cordis 的 waterfall 监听器无法通过 next() 换参，
 * 因此先异步预处理得到新 options，再用 WeakSet 标记后重入 llm.stream(newOptions)，
 * 让本插件在重入时放行，从而进入后续监听器（privmask）与适配器。
 *
 * 配置：profile cordis.patch.yml 的 insert config（见 README「统一隐私守卫」节）。
 * 审计：默认 ~/.dsh/privacy-guard.jsonl（0600），只含类别/计数，不落正文。
 * 失败策略：OCR 失败 → 图片以占位文本剔除（不发原图）；检查异常 → fail-open。
 */

import { execFile, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import z from '@deepseek-ai/schemastery';
import { isVolatile } from '@deepseek-ai/cosmokit';
import privmaskPlugin, { REQUEST_PRIVMASK } from './vendor/privmask/lib/index.js';
import { registerRoutes } from './lib/api.mjs';
import { mergePrivmask } from './lib/privmask-settings.mjs';
import { applyPatch, loadPolicy, resolveGlobal, savePolicy } from './lib/policy.mjs';

const execFileAsync = promisify(execFile);

const IS_WIN = process.platform === 'win32';

/** Windows 上 execFile 不能直接执行 .ps1（CreateProcess 不认脚本，Node 18+ 对 .bat/.cmd 也直接 EINVAL），
 *  需要套一层解释器；macOS/Linux 原样返回。 */
function toolInvocation(command, args) {
  if (!IS_WIN) return { command, args };
  const lower = String(command).toLowerCase();
  if (lower.endsWith('.ps1')) {
    const root = process.env.SystemRoot || 'C:\\Windows';
    return {
      command: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', command, ...args],
    };
  }
  if (lower.endsWith('.py')) return { command: pythonCommand(), args: [command, ...args] };
  return { command, args };
}

/** Windows 上没有 python3 这个名字；首次使用时探测一次并缓存。 */
let pythonCache = null;
function pythonCommand() {
  if (pythonCache) return pythonCache;
  if (!IS_WIN) return (pythonCache = 'python3');
  for (const candidate of ['python', 'python3', 'py']) {
    try {
      const r = spawnSync(candidate, ['--version'], { timeout: 5000, windowsHide: true });
      if (r && r.status === 0) return (pythonCache = candidate);
    } catch { /* 试下一个 */ }
  }
  return (pythonCache = 'python');
}

export const name = 'dsh-privacy-guard';

/** 等 llm 服务就绪后再 apply。attachments 服务惰性获取（缺了也不阻塞）。 */
export const inject = ['llm'];

const HOME = homedir();
const DSH_HOME = process.env.DSH_HOME || join(HOME, '.dsh');

/** 默认配置（patch insert 里只需覆盖想改的字段）。 */
export const DEFAULT_CONFIG = {
  enabled: true,
  mode: 'shadow',
  blockOn: [
    'private-key', 'aws-akid', 'openai-sk', 'github-token',
    'google-api-key', 'slack-token', 'password-assign', 'db-url-with-password',
  ],
  blockOnPaths: false,
  imageMode: 'smart',
  ocrCommand: join(HOME, IS_WIN ? '.ocr-tool/bin/ocr-vision.ps1' : '.ocr-tool/bin/ocr-vision'),
  ocrMaxChars: 20000,
  // 文件附件（PDF/Office/文本）：smart = 本地抽文本，敏感才替换成文本；always = 一律文本；off = 移除
  fileMode: 'smart',
  fileMaxChars: 20000,
  fileTextCommand: IS_WIN ? 'python' : 'python3',
  fileTextScript: join(dirname(fileURLToPath(import.meta.url)), 'tools', 'file-text.py'),
  auditLog: join(DSH_HOME, 'privacy-guard.jsonl'),
  configFile: join(DSH_HOME, 'privacy-guard.control.json'),
  statusFile: join(DSH_HOME, 'privacy-guard.config.json'),
  policyFile: join(DSH_HOME, 'privacy-guard.policy.json'),
  privmask: {
    enabled: true,
    failClosed: false,
    redactPaths: false,
    redactCaseNumbers: true,
    nonTextPolicy: 'allow',
    allowRawMedia: true,
    egressAudit: true,
    logRedactions: true,
  },
};

export const SECRET_RULES = [
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/],
  ['aws-akid', /\bAKIA[0-9A-Z]{16}\b/],
  ['openai-sk', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['github-token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['password-assign', /\b(?:password|passwd|pwd)\s*[=:]\s*\S{6,}/i],
  ['db-url-with-password', /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s/:]+:[^\s/@]+@/i],
];

/** 图片 OCR 文本里的敏感信息判定（宁可误判为敏感：转文本比传原图安全）。 */
export const PII_RULES = [
  ['id18', /\b\d{17}[\dXx]\b/],
  ['bank-card', /(?<!\d)(?:62|4\d|5[1-5]\d)\d{12,17}(?!\d)/],
  ['mobile', /(?<!\d)1[3-9]\d{9}(?!\d)/],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['landline', /(?<!\d)0\d{2,3}-?\d{7,8}(?!\d)/],
];
const SENSITIVE_KEYWORDS = /身份证|护照|银行卡|社保卡?|驾驶证|行驶证|户口|密码|验证码|手机号|开户行|账号|合同编号|发票|收据/;

/** 判定 OCR 文本是否含敏感信息；返回命中的类别。 */
export function detectSensitiveText(text) {
  const s = String(text || '');
  const kinds = [];
  for (const [id, re] of SECRET_RULES) if (re.test(s)) kinds.push(id);
  for (const [id, re] of PII_RULES) if (re.test(s)) kinds.push(id);
  if (SENSITIVE_KEYWORDS.test(s)) kinds.push('keyword');
  return { sensitive: kinds.length > 0, kinds: [...new Set(kinds)] };
}

const OCR_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** 合并并规整配置。 */
export function normalizeConfig(raw = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(unwrapVolatile(raw) || {}) };
  merged.mode = merged.mode === 'enforce' ? 'enforce' : 'shadow';
  merged.blockOn = Array.isArray(merged.blockOn) ? merged.blockOn : DEFAULT_CONFIG.blockOn;
  merged.blockOnPaths = merged.blockOnPaths === true;
  const rawMode = merged.imageMode;
  merged.imageMode = rawMode === 'always' || rawMode === 'off' ? rawMode : 'smart';
  if (merged.imageMode === 'smart' && merged.imageOcr === false) merged.imageMode = 'off';
  delete merged.imageOcr;
  merged.ocrMaxChars = Number(merged.ocrMaxChars) > 0 ? Number(merged.ocrMaxChars) : DEFAULT_CONFIG.ocrMaxChars;
  const rawFileMode = merged.fileMode;
  merged.fileMode = rawFileMode === 'always' || rawFileMode === 'off' ? rawFileMode : 'smart';
  merged.fileMaxChars = Number(merged.fileMaxChars) > 0 ? Number(merged.fileMaxChars) : DEFAULT_CONFIG.fileMaxChars;
  merged.fileTextCommand = String(merged.fileTextCommand || DEFAULT_CONFIG.fileTextCommand);
  merged.fileTextScript = String(merged.fileTextScript || DEFAULT_CONFIG.fileTextScript);
  merged.auditLog = String(merged.auditLog || DEFAULT_CONFIG.auditLog);
  merged.configFile = String(merged.configFile || DEFAULT_CONFIG.configFile);
  merged.statusFile = String(merged.statusFile || DEFAULT_CONFIG.statusFile);
  merged.policyFile = String(merged.policyFile || DEFAULT_CONFIG.policyFile);
  merged.privmask = { ...DEFAULT_CONFIG.privmask, ...(merged.privmask || {}) };
  return merged;
}

const EDITABLE = ['mode', 'imageMode', 'fileMode', 'blockOnPaths'];

/**
 * 插件 Config schema：供 DSH 设置/插件页生成配置表单。
 * 只有可热改的四个字段标了 volatile —— cordis loader 会把它们的改动直接
 * 提交进正在运行的引用、不重启插件；其余字段改动会触发插件重载。
 */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULT_CONFIG.enabled),
  mode: z.union([z.const('shadow'), z.const('enforce')]).default(DEFAULT_CONFIG.mode).volatile(),
  imageMode: z.union([z.const('smart'), z.const('always'), z.const('off')]).default(DEFAULT_CONFIG.imageMode).volatile(),
  fileMode: z.union([z.const('smart'), z.const('always'), z.const('off')]).default(DEFAULT_CONFIG.fileMode).volatile(),
  fileMaxChars: z.natural().default(DEFAULT_CONFIG.fileMaxChars),
  fileTextCommand: z.string().default(DEFAULT_CONFIG.fileTextCommand),
  fileTextScript: z.string().default(DEFAULT_CONFIG.fileTextScript),
  imageOcr: z.boolean().default(true).description('兼容旧配置；请改用 imageMode'),
  blockOnPaths: z.boolean().default(DEFAULT_CONFIG.blockOnPaths).volatile(),
  blockOn: z.array(z.string()).default(DEFAULT_CONFIG.blockOn),
  ocrCommand: z.string().default(DEFAULT_CONFIG.ocrCommand),
  ocrMaxChars: z.natural().default(DEFAULT_CONFIG.ocrMaxChars),
  auditLog: z.string().default(DEFAULT_CONFIG.auditLog),
  configFile: z.string().default(DEFAULT_CONFIG.configFile),
  statusFile: z.string().default(DEFAULT_CONFIG.statusFile),
  policyFile: z.string().default(DEFAULT_CONFIG.policyFile),
  privmask: z.object({
    enabled: z.boolean().default(DEFAULT_CONFIG.privmask.enabled),
    failClosed: z.boolean().default(DEFAULT_CONFIG.privmask.failClosed),
    redactPaths: z.boolean().default(DEFAULT_CONFIG.privmask.redactPaths),
    redactCaseNumbers: z.boolean().default(DEFAULT_CONFIG.privmask.redactCaseNumbers),
    nonTextPolicy: z.string().default(DEFAULT_CONFIG.privmask.nonTextPolicy),
    allowRawMedia: z.boolean().default(DEFAULT_CONFIG.privmask.allowRawMedia),
    egressAudit: z.boolean().default(DEFAULT_CONFIG.privmask.egressAudit),
    logRedactions: z.boolean().default(DEFAULT_CONFIG.privmask.logRedactions),
  }).default(DEFAULT_CONFIG.privmask),
}).description('统一隐私守卫：图片本地 OCR → 凭据出站审计/拦截 → privmask 脱敏。设置位置：设置 → 隐私守卫。');

/** 递归解开 volatile 配置引用（cordis loader 热更新时下发的是 Volatile<T>）。 */
export function unwrapVolatile(value) {
  if (isVolatile(value)) return unwrapVolatile(value.get());
  if (Array.isArray(value)) return value.map(unwrapVolatile);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unwrapVolatile(v)]));
  }
  return value;
}

/** 递归收集 content 块里的纯文本（不收集 source 元数据）。 */
export function flattenText(value, out, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (Array.isArray(value)) { for (const item of value) flattenText(item, out, depth + 1); return; }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') out.push(value.text);
    if (value.content !== undefined) flattenText(value.content, out, depth + 1);
  }
}

/** 检查一段出站文本，返回命中统计（只含类别与计数）。 */
export function inspect(text) {
  const findings = {};
  for (const [label, re] of SECRET_RULES) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    const hits = text.match(global);
    if (hits && hits.length > 0) findings[label] = hits.length;
  }
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    findings,
    home_path_hits: HOME ? text.split(HOME).length - 1 : 0,
    file_path_hits: (text.match(/\/Users\/[^\s"'`]+/g) || []).length,
    email_hits: (text.match(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g) || []).length,
  };
}

/** 计算命中 blockOn 的类别。 */
export function violationsOf(result, cfg) {
  const hits = [];
  for (const label of cfg.blockOn || DEFAULT_CONFIG.blockOn) {
    if ((result.findings[label] || 0) > 0) hits.push(label);
  }
  if (cfg.blockOnPaths && (result.home_path_hits > 0 || result.file_path_hits > 0)) hits.push('path');
  return hits;
}

function audit(cfg, row) {
  try {
    mkdirSync(dirname(cfg.auditLog), { recursive: true });
    appendFileSync(cfg.auditLog, JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch { /* 审计失败不阻断请求 */ }
}

function blockedStream(message, code) {
  return (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message, code } } };
  })();
}

const shortError = (error) => String(error && error.message ? error.message : error)
  .replace(/[A-Za-z]:\\[^\s"'*?<>|]*/g, '<path>')
  .replace(/\/[^\s:]*/g, '<path>')
  .slice(0, 160);

/** 对单个附件跑本地 OCR。命中 cache 直接复用。 */
export async function ocrAttachment(ctx, cfg, attachment, signal, cache) {
  const key = attachment && attachment.attachmentId;
  if (key !== undefined && key !== null && cache.has(key)) return cache.get(key);
  const fail = (error) => {
    const r = { ok: false, error: shortError(error) };
    if (key !== undefined && key !== null) cache.set(key, r);
    return r;
  };
  let att = null;
  try { att = ctx.get('attachments'); } catch { /* ignore */ }
  if (!att || typeof att.readImage !== 'function') {
    return fail('attachments service unavailable');
  }
  let stored = null;
  try { stored = await att.readImage(attachment, signal); } catch (error) { return fail(error); }
  if (!stored || !stored.data) return fail('empty image data');
  const ext = OCR_EXT[(attachment && attachment.mediaType) || ''] || 'png';
  let dir = null;
  let file = null;
  try {
    dir = await mkdtemp(join(tmpdir(), 'privacy-guard-ocr-'));
    file = join(dir, 'img.' + ext);
    await writeFile(file, stored.data);
    const ocrInv = toolInvocation(cfg.ocrCommand, [file, '--mode', 'json', '--both']);
    const { stdout } = await execFileAsync(ocrInv.command, ocrInv.args, {
      timeout: 120000, maxBuffer: 64 * 1024 * 1024, signal, windowsHide: true,
    });
    const out = JSON.parse(String(stdout).trim());
    const r = out && out.ok
      ? { ok: true, text: String(out.result ?? '') }
      : { ok: false, error: shortError((out && out.error) || 'ocr-not-ok') };
    if (key !== undefined && key !== null) cache.set(key, r);
    return r;
  } catch (error) {
    return fail(error);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 对单个文件附件跑本地文本抽取（PDF/Office/文本）。命中 cache 直接复用。
 * 优先让 attachments 服务给 host 路径；没有时用 readFileStream 落到临时文件。
 */
export async function extractAttachment(ctx, cfg, attachment, signal, cache) {
  const key = attachment && attachment.attachmentId;
  if (key !== undefined && key !== null && cache.has(key)) return cache.get(key);
  const fail = (error) => {
    const r = { ok: false, error: shortError(error) };
    if (key !== undefined && key !== null) cache.set(key, r);
    return r;
  };
  let att = null;
  try { att = ctx.get('attachments'); } catch { /* ignore */ }
  if (!att) return fail('attachments service unavailable');
  let dir = null;
  let file = null;
  try {
    if (typeof att.fileHostPath === 'function') {
      try {
        const hostPath = att.fileHostPath(attachment);
        if (hostPath) file = String(hostPath);
      } catch { /* fall through to readFileStream */ }
    }
    if (!file) {
      if (typeof att.readFileStream !== 'function') return fail('file read unsupported');
      dir = await mkdtemp(join(tmpdir(), 'privacy-guard-file-'));
      const safeName = basename(String((attachment && attachment.name) || 'attachment.bin'))
        .replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'attachment.bin';
      file = join(dir, safeName);
      const chunks = [];
      for await (const chunk of att.readFileStream(attachment, signal)) chunks.push(Buffer.from(chunk));
      await writeFile(file, Buffer.concat(chunks));
    }
    const pyCmd = cfg.fileTextCommand === DEFAULT_CONFIG.fileTextCommand ? pythonCommand() : cfg.fileTextCommand;
    const fileInv = toolInvocation(pyCmd, [cfg.fileTextScript, file, '--max-chars', String(cfg.fileMaxChars)]);
    const { stdout } = await execFileAsync(fileInv.command, fileInv.args, {
      timeout: 60000, maxBuffer: 32 * 1024 * 1024, signal, windowsHide: true,
    });
    const out = JSON.parse(String(stdout).trim());
    const r = out && out.ok
      ? { ok: true, text: String(out.result ?? out.text ?? ''), kind: out.kind }
      : { ok: false, error: shortError((out && out.error) || 'extract-not-ok') };
    if (key !== undefined && key !== null) cache.set(key, r);
    return r;
  } catch (error) {
    return fail(error);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 图片预处理（三种模式）：
 *   smart  — 先本地 OCR；识别出敏感信息 → 换成 OCR 文本；没有敏感信息 → 保留原图直传；
 *   always — 一律换成 OCR 文本（原图不出本机）；
 *   off    — 一律移除图片（占位文本）。
 * OCR 失败时一律移除原图（宁可丢图也不误传）；非图片媒体块同样移除。
 * 返回 { options, stats }；无图片时 options 原样返回。
 */
export async function preprocessOptions(ctx, cfg, options, signal, cache) {
  const mode = cfg.imageMode === 'always' || cfg.imageMode === 'off' ? cfg.imageMode : 'smart';
  const stats = {
    mode, images: 0, ocr_ok: 0, ocr_fail: 0, ocr_chars: 0, sensitive: 0, kept: 0,
    files: 0, file_ok: 0, file_fail: 0, file_sensitive: 0, file_kept: 0, file_chars: 0,
  };
  if (!options || !Array.isArray(options.messages)) return { options, stats };
  let changed = false;

  const visit = async (blocks) => {
    let touched = false;
    const out = [];
    for (const block of blocks || []) {
      if (!block || typeof block !== 'object') { out.push(block); continue; }
      if (block.type === 'image' && block.attachment) {
        stats.images += 1;
        touched = true;
        if (mode === 'off') {
          out.push({ type: 'text', text: '(图片已在本地移除：imageMode=off)' });
          continue;
        }
        const r = await ocrAttachment(ctx, cfg, block.attachment, signal, cache);
        if (!r.ok) {
          stats.ocr_fail += 1;
          out.push({ type: 'text', text: '(图片已本地移除：本地 OCR 不可用)' });
          continue;
        }
        stats.ocr_ok += 1;
        const text = String(r.text || '').slice(0, cfg.ocrMaxChars);
        stats.ocr_chars += text.length;
        if (mode === 'always') { out.push({ type: 'text', text }); continue; }
        if (detectSensitiveText(text).sensitive) {
          stats.sensitive += 1;
          out.push({ type: 'text', text });
        } else {
          stats.kept += 1;
          out.push(block);
        }
        continue;
      }
      if (block.type === 'file' && block.attachment) {
        stats.files += 1;
        touched = true;
        if (mode === 'off') {
          out.push({ type: 'text', text: '(文件已在本地移除：fileMode=off)' });
          continue;
        }
        const r = await extractAttachment(ctx, cfg, block.attachment, signal, cache);
        if (!r.ok) {
          stats.file_fail += 1;
          out.push({ type: 'text', text: '(文件已本地移除：本地文本抽取不可用)' });
          continue;
        }
        stats.file_ok += 1;
        const text = String(r.text || '').slice(0, cfg.fileMaxChars);
        stats.file_chars += text.length;
        if (mode === 'always') { out.push({ type: 'text', text }); continue; }
        if (detectSensitiveText(text).sensitive) {
          stats.file_sensitive += 1;
          out.push({ type: 'text', text });
        } else {
          stats.file_kept += 1;
          out.push(block);
        }
        continue;
      }
      if (['file', 'document', 'video', 'audio'].includes(block.type)) {
        touched = true;
        out.push({ type: 'text', text: '(非图片/文件附件已在本地移除)' });
        continue;
      }
      if (block.type === 'tool-result' && Array.isArray(block.content)) {
        const inner = await visit(block.content);
        if (inner.touched) { touched = true; out.push({ ...block, content: inner.blocks }); }
        else out.push(block);
        continue;
      }
      out.push(block);
    }
    return { touched, blocks: touched ? out : blocks };
  };

  const messages = [];
  for (const m of options.messages) {
    if (m && Array.isArray(m.content)) {
      const r = await visit(m.content);
      if (r.touched) { changed = true; messages.push({ ...m, content: r.blocks }); }
      else messages.push(m);
    } else {
      messages.push(m);
    }
  }
  return { options: changed ? { ...options, messages } : options, stats };
}

/** 控制文件（UI 可写）按 mtime 缓存；只允许覆盖可在线调整的字段。 */
let controlCache = { path: null, mtimeMs: -1, value: {} };
export function loadControl(file) {
  try {
    const st = statSync(file);
    if (controlCache.path === file && st.mtimeMs === controlCache.mtimeMs) return controlCache.value;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const value = {};
    if (raw.mode === 'shadow' || raw.mode === 'enforce') value.mode = raw.mode;
    if (Array.isArray(raw.blockOn)) value.blockOn = raw.blockOn.filter((x) => typeof x === 'string');
    if (raw.blockOnPaths === true || raw.blockOnPaths === false) value.blockOnPaths = raw.blockOnPaths;
    if (raw.imageMode === 'smart' || raw.imageMode === 'always' || raw.imageMode === 'off') value.imageMode = raw.imageMode;
    else if (raw.imageOcr === false) value.imageMode = 'off';
    if (raw.fileMode === 'smart' || raw.fileMode === 'always' || raw.fileMode === 'off') value.fileMode = raw.fileMode;
    // privmask 脱敏设置：控制台保存的半份补丁，字段合法性由 mergePrivmask 归一
    if (raw.privmask && typeof raw.privmask === 'object' && !Array.isArray(raw.privmask)) value.privmask = raw.privmask;
    controlCache = { path: file, mtimeMs: st.mtimeMs, value };
    return value;
  } catch {
    return {};
  }
}

/**
 * 本次请求生效配置：基础配置 + 控制文件 + 默认预设 +（可选）该会话的覆盖。
 * 状态文件只写「全局生效值」（不含会话覆盖），供设置页展示；会话覆盖在策略区单独看。
 */
function effectiveConfig(cfg, sessionId) {
  const control = loadControl(cfg.configFile);
  const policy = loadPolicy(cfg);
  const global = resolveGlobal(cfg, control, policy);
  let eff = global;
  if (sessionId) {
    // 记录最近活跃会话（供设置页「应用到当前会话」用），仅在会话号变化时落盘。
    if (sessionId !== policy.lastSessionId) {
      policy.lastSessionId = sessionId;
      policy.lastSessionTs = new Date().toISOString();
      try { savePolicy(cfg, policy); } catch { /* 策略写失败不影响主链路 */ }
    }
    const override = policy.overrides && policy.overrides[sessionId];
    if (override) {
      eff = { ...global };
      if (override.preset && policy.presets[override.preset]) applyPatch(eff, policy.presets[override.preset]);
      applyPatch(eff, override);
    }
  }
  try {
    mkdirSync(dirname(cfg.statusFile), { recursive: true });
    writeFileSync(cfg.statusFile, JSON.stringify({
      mode: global.mode,
      blockOn: global.blockOn,
      blockOnPaths: global.blockOnPaths,
      imageMode: global.imageMode,
      fileMode: global.fileMode,
      ocrCommand: global.ocrCommand,
      auditLog: global.auditLog,
      privmask: global.privmask,
    }, null, 2) + '\n', { mode: 0o600 });
  } catch { /* UI 展示文件写失败不影响主链路 */ }
  return eff;
}

/** 兜底：把所有 image 块替换成占位文本（用于 OCR 预处理本身抛异常时）。 */
export function stripImages(options) {
  if (!options || !Array.isArray(options.messages)) return options;
  let changed = false;
  const visit = (blocks) => {
    let touched = false;
    const out = (blocks || []).map((block) => {
      if (block && block.type === 'image') { touched = true; changed = true; return { type: 'text', text: '(图片已本地移除)' }; }
      if (block && ['file', 'document', 'video', 'audio'].includes(block.type)) { touched = true; changed = true; return { type: 'text', text: '(附件已本地移除)' }; }
      if (block && block.type === 'tool-result' && Array.isArray(block.content)) {
        const inner = visit(block.content);
        if (inner.touched) { touched = true; return { ...block, content: inner.blocks }; }
      }
      return block;
    });
    return { touched, blocks: touched ? out : blocks };
  };
  const messages = options.messages.map((m) => {
    if (m && Array.isArray(m.content)) {
      const r = visit(m.content);
      if (r.touched) return { ...m, content: r.blocks };
    }
    return m;
  });
  return changed ? { ...options, messages } : options;
}

export function apply(ctx, rawConfig = {}) {
  const cfg = normalizeConfig(rawConfig);
  // privmask 脱敏设置做成「活引用」：privmask 每次请求都会 refreshLiveConfig() 读一遍这些 get()，
  // 值一变就重建脱敏引擎。所以控制台保存后下一次 LLM 请求即生效，无需重启插件。
  const privmaskState = mergePrivmask(cfg.privmask);
  const privmaskLive = Object.fromEntries(
    Object.keys(privmaskState).map((key) => [key, { get: () => privmaskState[key] }]),
  );
  let llm = null;
  try { llm = ctx.get('llm'); } catch { /* ignore */ }
  if (!llm) {
    console.warn('[privacy-guard] llm 服务不可用，守卫未注册（请确认 dsh-llm 已加载）');
    return;
  }

  const cache = new Map();
  const OURS = new WeakSet();
  let inside = 0;

  function cachePut(key, value) {
    if (key === undefined || key === null) return;
    cache.set(key, value);
    while (cache.size > 200) cache.delete(cache.keys().next().value);
  }
  const ocrCache = {
    has: (k) => cache.has(k),
    get: (k) => cache.get(k),
    set: (k, v) => cachePut(k, v),
  };

  ctx.on('llm/stream', (options, next) => {
    if (!cfg.enabled || !options || OURS.has(options) || inside > 0) return next();
    const eff = effectiveConfig(cfg, options.sessionId);
    // 会话级覆盖可能把守卫关掉（「关闭守卫」预设）：先同步 privmask 活引用再整体放行，
    // 否则 enabled:false 只对 privmask 生效，守卫层仍按全局 mode=enforce 拦截。
    // 0.4.1：把本请求解析出的 privmask 配置挂到请求对象上（Symbol 键，不进 JSON 请求体），
    // privmask 的 llm/stream hook 按请求取值，并发会话各用各的脱敏口径。
    // 活引用仍同步一份，供 agent/pre-step / tools 等日志落盘钩子沿用。
    Object.assign(privmaskState, eff.privmask);
    const attach = (opts) => {
      if (opts && typeof opts === 'object') {
        try { opts[REQUEST_PRIVMASK] = eff.privmask; } catch { /* 冻结对象忽略 */ }
      }
      return opts;
    };
    if (!eff.enabled) { attach(options); return next(); }
    return (async function* () {
      inside += 1;
      try {
        let prepared = options;
        let stats = { mode: 'smart', images: 0, ocr_ok: 0, ocr_fail: 0, ocr_chars: 0, sensitive: 0, kept: 0, files: 0, file_ok: 0, file_fail: 0, file_sensitive: 0, file_kept: 0, file_chars: 0 };
        try {
          const r = await preprocessOptions(ctx, eff, options, options.signal, ocrCache);
          prepared = r.options;
          stats = r.stats;
        } catch (error) {
          audit(cfg, { ts: new Date().toISOString(), event: 'ocr-error', error: shortError(error) });
          prepared = stripImages(options);
        }

        const texts = [];
        flattenText(prepared?.messages, texts);
        // 占位符本身是已脱敏内容，剔除后再扫描，避免已脱敏历史重复触发规则。
        const result = inspect(texts.join('\n').replace(/\[REDACTED_[A-Z0-9_]+\]/g, ' '));
        const violations = violationsOf(result, eff);
        const blocked = eff.mode === 'enforce' && violations.length > 0;
        audit(cfg, {
          ts: new Date().toISOString(),
          event: 'guard',
          provider: prepared?.provider ?? null,
          model: prepared?.model ?? null,
          sessionId: options.sessionId ?? null,
          messages: Array.isArray(prepared?.messages) ? prepared.messages.length : 0,
          ...result,
          media: stats,
          mode: eff.mode,
          violations,
          decision: blocked ? 'blocked' : 'pass',
        });

        if (blocked) {
          const message = '[privacy-guard] 出站请求含敏感类别：' + violations.join(', ')
            + '，已在本地拦截（mode=enforce）。误报请调 config 的 blockOn。';
          yield* blockedStream(message, 'PRIVACY_GUARD_BLOCKED');
          return;
        }
        if (prepared === options) { attach(prepared); yield* next(); return; }
        attach(prepared);
        OURS.add(prepared);
        yield* llm.stream(prepared);
      } finally {
        inside -= 1;
      }
    })();
  });

  // privmask 的事件（脱敏/拦截/日志遮罩）并入同一份审计文件。
  ctx.on('privmask/stats', (evt) => {
    try {
      audit(cfg, {
        ts: new Date().toISOString(),
        event: 'privmask',
        kind: evt?.kind ?? null,
        provider: evt?.provider ?? null,
        model: evt?.model ?? null,
        sessionId: evt?.sessionId ?? null,
        fields: evt?.fields ?? null,
        counts: evt?.counts ?? null,
        reason: evt?.reason ?? null,
      });
    } catch { /* ignore */ }
  });

  try {
    privmaskPlugin.apply(ctx, privmaskLive);
  } catch (error) {
    console.warn('[privacy-guard] privmask 加载失败，降级为纯守卫模式：', shortError(error));
  }

  // 设置页后端：两条 exact Fetch 路由挂在 DSH 自带 Web 服务上（同源、带 Cookie），
  // 不再单独开端口。服务不在（纯 CLI）时 ctx.inject 不回调，插件照常工作。
  registerRoutes(ctx, cfg);
}
