/**
 * privmask 脱敏设置的唯一来源：字段元数据、默认值、校验与合并。
 *
 * 被两处引用：
 *  - index.js：把合并后的设置包成活引用盒传给随包 privmask（改值后下一次请求即生效）
 *  - ui-server.mjs：控制台表单的字段清单 + POST 校验 + 落盘
 *
 * 注意：这里的默认值镜像 vendor/privmask/lib/index.js 的 FIELDS 默认值，
 * 但 privacy-guard 在 DEFAULT_CONFIG.privmask 里有意改了几项
 * （failClosed=false / nonTextPolicy=allow / allowRawMedia=true / redactCaseNumbers=true），
 * 合并顺序是 DEFAULTS ← cfg.privmask ← 控制台保存值，所以最终以插件默认配置为准。
 */

/** 布尔开关：key / 中文标签 / 说明 / 默认值 / 是否归入「高级」。 */
export const BOOLEAN_FIELDS = [
  { key: 'enabled', label: '脱敏总开关', hint: '关掉后完全不做脱敏，只留守卫审计', def: true },
  { key: 'redactCredentials', label: '凭据 / 密钥', hint: 'PEM、JWT、API Key、密码赋值', def: true },
  { key: 'redactAddress', label: '地址', hint: '住址、户籍地等中文地址', def: true },
  { key: 'redactNames', label: '姓名', hint: '中文姓名启发式（依赖「原告/被告」等上下文）', def: true },
  { key: 'redactCompanies', label: '公司名', hint: '含「有限公司/集团/事务所」等', def: true },
  { key: 'redactOrgs', label: '机关 / 单位名', hint: '法院、检察院、政府机关等', def: true },
  { key: 'redactCaseNumbers', label: '案号', hint: '公开案件标识，默认保留真值', def: false },
  { key: 'redactDob', label: '出生日期', hint: '非唯一信息，默认保留', def: false },
  { key: 'cnEntities', label: '中文实体识别', hint: '关掉后只剩固定正则（邮箱/电话/证件等）', def: true },
  { key: 'longTokens', label: '长 hex / base64 串', hint: '高熵串脱敏', def: true },
  { key: 'strictId18', label: '身份证严格校验', hint: '仅校验位合法的 18 位号码才脱敏', def: true },
  { key: 'restoreInbound', label: '入站还原', hint: '模型输出里的占位符在本地还原为真值', def: true },
  { key: 'egressAudit', label: '离境审计', hint: '每笔请求写一行 privmask-egress.jsonl', def: true },
  { key: 'logRedactions', label: '脱敏统计日志', hint: '控制台打印每次脱敏统计', def: true },
  { key: 'redactPaths', label: '文件路径', hint: '会破坏文件类工具的路径回传，误伤高', def: false, advanced: true },
  { key: 'redactToolMeta', label: '工具描述 / 参数', hint: '工具 schema 里的敏感值也遮罩', def: true, advanced: true },
  { key: 'persistMapping', label: '会话内映射保持', hint: '同一会话同值同号，利于模型跨轮关联', def: true, advanced: true },
  { key: 'dropSessionId', label: '移除 session 头', hint: '去掉 x-deepseek-harness-session-id', def: true, advanced: true },
  { key: 'failClosed', label: '异常时拒绝请求', hint: '脱敏出错就拦截，绝不静默放行明文', def: true, advanced: true },
  { key: 'strictUnknown', label: '未知字段拒绝', hint: '遇到未检查的字段类型直接拒绝', def: true, advanced: true },
  { key: 'allowRawMedia', label: '允许非文本原样透传', hint: '隐私守卫依赖它为 true 才能把处理后的图片/文件发出去', def: false, advanced: true },
  { key: 'preflightBase64', label: 'base64 文本预检', hint: '可判定为文本的 base64 先解码脱敏再回编码', def: false, advanced: true },
  { key: 'localOcr', label: 'privmask 本地 OCR', hint: '图片先本地 OCR 再脱敏（本插件自带 OCR，一般不用再开）', def: false, advanced: true },
];

/** 枚举字段。 */
export const ENUM_FIELDS = [
  {
    key: 'nonTextPolicy',
    label: '非文本内容策略',
    def: 'strip',
    options: [
      ['allow', 'allow — 原样透传（本插件默认，图片/文件已在本机处理过）'],
      ['strip', 'strip — 移除后放行（privmask 默认）'],
      ['block', 'block — 直接拒绝请求'],
    ],
    advanced: true,
  },
];

/** 词表字段：一行一个词。 */
export const LIST_FIELDS = [
  { key: 'customTerms', label: '自定义词表（一行一个）', hint: '精确子串匹配、优先级最高，替换成 [REDACTED_CUSTOM_N]。项目名、人名、公司简称写这里', def: [] },
  { key: 'preserveValues', label: '白名单（一行一个）', hint: '这些值即使命中规则也原样保留，用来放过误报', def: [] },
];

export const PRIVMASK_FIELDS = [...BOOLEAN_FIELDS, ...ENUM_FIELDS, ...LIST_FIELDS];

const MAX_TERMS = 500;
const MAX_TERM_LEN = 120;

/** 默认值（镜像 vendor/privmask 的 FIELDS 默认值）。 */
export const PRIVMASK_DEFAULTS = Object.fromEntries([
  ...BOOLEAN_FIELDS.map((f) => [f.key, f.def]),
  ...ENUM_FIELDS.map((f) => [f.key, f.def]),
  ...LIST_FIELDS.map((f) => [f.key, []]),
]);

const BOOL_KEYS = new Set(BOOLEAN_FIELDS.map((f) => f.key));
const ENUM_KEYS = new Map(ENUM_FIELDS.map((f) => [f.key, new Set(f.options.map(([v]) => v))]));
const LIST_KEYS = new Set(LIST_FIELDS.map((f) => f.key));

/** 词表归一：去空白、去空行、去重、限长限条数。 */
export function normalizeTermList(value) {
  const arr = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : [];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const term = String(raw ?? '').trim();
    if (term === '' || term.length > MAX_TERM_LEN) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

/** 只保留已知字段并归一取值；未知键一律丢弃。 */
export function sanitizePrivmask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (BOOL_KEYS.has(key)) {
      if (typeof value === 'boolean') out[key] = value;
      else if (value === 'true' || value === 'false') out[key] = value === 'true';
    } else if (ENUM_KEYS.has(key)) {
      if (ENUM_KEYS.get(key).has(value)) out[key] = value;
    } else if (LIST_KEYS.has(key)) {
      let list = normalizeTermList(value);
      // 自定义词表若误填了占位符（如 孟子义）会造成"占位符再被替换一次"的自指，
      // 原词根本不在词表里 —— 直接丢掉这类条目，提示用户填原词。
      if (key === 'customTerms') list = list.filter((term) => !/^\[REDACTED_[A-Z0-9_]+\]$/i.test(term));
      out[key] = list;
    }
  }
  return out;
}

/** DEFAULTS ← 插件配置 ← 控制台保存值；结果含全部已知字段。 */
export function mergePrivmask(...layers) {
  let out = { ...PRIVMASK_DEFAULTS };
  for (const layer of layers) {
    const clean = sanitizePrivmask(layer);
    out = { ...out, ...clean };
  }
  return out;
}

/**
 * privacy-guard 插件自己的基线：index.js DEFAULT_CONFIG.privmask 相对上游默认值的有意偏离。
 * 控制台在状态文件还不存在（插件尚未处理过请求）时用它展示，避免显示成上游默认值。
 */
export const PRIVMASK_BASELINE = mergePrivmask({
  failClosed: false,
  nonTextPolicy: 'allow',
  allowRawMedia: true,
  redactCaseNumbers: true,
});
