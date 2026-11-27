/**
 * 插件自更新（Host 侧）。
 *
 * 版本源是 GitHub Releases：
 *   GET  https://api.github.com/repos/<owner>/<repo>/releases/latest
 *   产物 dsh-privacy-guard-<version>.tgz（npm pack 的原始 tarball，见 .github/workflows/release.yml）
 *
 * 仓库位置按优先级取：
 *   1) 环境变量 DSH_PRIVACY_GUARD_REPO=owner/repo
 *   2) 控制文件里的 updateRepo（~/.dsh/privacy-guard.control.json）
 *   3) package.json 的 repository 字段
 *
 * 「更新」= 下载 tarball → 解包 → 先整目录备份 → 覆盖当前插件目录。
 * 已加载的 ESM 模块不会热替换，所以更新完必须重启 DSH 才生效（界面会明确提示）。
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG_FILE = join(PLUGIN_DIR, 'package.json');
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const CONTROL_FILE = join(DSH_HOME, 'privacy-guard.control.json');
const UA = 'dsh-privacy-guard-updater';

function readJson(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

export function pluginInfo() {
  const pkg = readJson(PKG_FILE);
  return { version: String(pkg.version || '0.0.0'), repository: String(pkg.repository?.url || pkg.repository || ''), dir: PLUGIN_DIR };
}

/** owner/repo：环境变量 → 控制文件 → package.json（支持 git+https / git@ 形态） */
export function repoSlug() {
  const fromEnv = String(process.env.DSH_PRIVACY_GUARD_REPO || '').trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(fromEnv)) return fromEnv;
  const fromControl = String(readJson(CONTROL_FILE).updateRepo || '').trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(fromControl)) return fromControl;
  const raw = pluginInfo().repository;
  const m = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|$)/.exec(raw);
  return m ? m[1] + '/' + m[2] : '';
}

/** "v1.2.3" → [1,2,3]；预发布后缀忽略比较（只按数值三段） */
export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

function shapeRelease(rel, slug) {
  const tag = String(rel.tag_name || '');
  const asset = (rel.assets || []).find((a) => /\.tgz$/.test(String(a.name || '')));
  return {
    tag,
    version: String(rel.name || tag).replace(/^v/, ''),
    publishedAt: rel.published_at || null,
    notes: String(rel.body || '').slice(0, 1200),
    htmlUrl: rel.html_url || ('https://github.com/' + slug + '/releases'),
    assetUrl: asset ? asset.browser_download_url : (rel.tarball_url || ''),
    assetName: asset ? asset.name : '',
  };
}

async function fetchLatest(slug) {
  const url = 'https://api.github.com/repos/' + slug + '/releases/latest';
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': UA },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) return { error: '仓库 ' + slug + ' 还没有发布任何 Release（或仓库不存在/私有）' };
    if (!res.ok) return { error: 'GitHub 返回 HTTP ' + res.status };
    return shapeRelease(await res.json(), slug);
  } catch (error) {
    const proxy = proxyUrl();
    if (!proxy) return { error: '连不上 GitHub：' + String(error && error.message || error) };
    const dest = join(tmpdir(), 'dsh-pg-latest-' + Date.now() + '.json');
    try {
      runCurl(['-fsSL', '--proxy', proxy, '--connect-timeout', '20', '--max-time', '60',
        '-H', 'accept: application/vnd.github+json', '-H', 'user-agent: ' + UA, '-o', dest, url]);
      const rel = JSON.parse(readFileSync(dest, 'utf8'));
      return shapeRelease(rel, slug);
    } catch (inner) {
      return { error: '连不上 GitHub（已尝试代理 ' + proxy + '）：' + String(inner && inner.message || inner) };
    } finally {
      try { rmSync(dest, { force: true }); } catch { /* 清理失败忽略 */ }
    }
  }
}

/** 检查更新：只读，不落盘。 */
export async function checkUpdate() {
  const info = pluginInfo();
  const slug = repoSlug();
  if (!slug) {
    return { ok: false, current: info.version, error: '未配置更新源：在 ~/.dsh/privacy-guard.control.json 里加 "updateRepo": "owner/repo"' };
  }
  try {
    const latest = await fetchLatest(slug);
    if (latest.error) return { ok: false, current: info.version, repo: slug, error: latest.error };
    return {
      ok: true,
      current: info.version,
      latest: latest.version,
      tag: latest.tag,
      repo: slug,
      hasUpdate: compareVersions(latest.version, info.version) > 0,
      publishedAt: latest.publishedAt,
      notes: latest.notes,
      htmlUrl: latest.htmlUrl,
      assetReady: Boolean(latest.assetUrl),
      assetUrl: latest.assetUrl,
      assetName: latest.assetName,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return { ok: false, current: info.version, repo: slug, error: '连不上 GitHub：' + String(error && error.message || error) };
  }
}

function runTar(args) {
  const r = spawnSync('tar', args, { encoding: 'utf8' });
  if (r.error) throw new Error('调用 tar 失败（Windows 10+ 自带 bsdtar）：' + r.error.message);
  if (r.status !== 0) throw new Error('解包失败：' + String(r.stderr || r.stdout || '').slice(0, 400));
}

/**
 * 下载用的代理：控制文件 updateProxy → 环境变量 DSH_PRIVACY_GUARD_PROXY / HTTPS_PROXY / ALL_PROXY。
 * 国内网络常常只有 api.github.com 直通、github.com 和资产域名被墙，所以下载这一步走 curl + SOCKS5。
 */
export function proxyUrl() {
  const raw = String(
    readJson(CONTROL_FILE).updateProxy
    || process.env.DSH_PRIVACY_GUARD_PROXY
    || process.env.HTTPS_PROXY
    || process.env.ALL_PROXY
    || '',
  ).trim();
  if (!raw) return '';
  if (/^socks5:\/\//i.test(raw)) return raw.replace(/^socks5:\/\//i, 'socks5h://');
  if (/^(https?|socks5h):\/\//i.test(raw)) return raw;
  return 'socks5h://' + raw;
}

function runCurl(args) {
  const exe = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 180000 });
  if (r.error) throw new Error('调用 curl 失败：' + r.error.message);
  if (r.status !== 0) throw new Error('curl 失败（' + r.status + '）：' + String(r.stderr || r.stdout || '').slice(0, 300));
}

/** 下载到本地文件：有代理就走 curl --proxy，没代理就直接 fetch */
async function downloadTo(url, dest) {
  if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('下载地址无效：' + String(url));
  const proxy = proxyUrl();
  if (proxy) {
    runCurl(['-fsSL', '--proxy', proxy, '--connect-timeout', '20', '--max-time', '300',
      '--retry', '3', '--retry-delay', '2', '--retry-all-errors', '-o', dest, url]);
    if (!existsSync(dest) || readFileSync(dest).length === 0) throw new Error('下载得到的文件是空的');
    return 'curl+proxy';
  }
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  return 'fetch';
}

/**
 * 下载并安装最新版。
 * 先备份当前插件目录到 <dir>.bak-<旧版本>，再覆盖；失败会尝试回滚。
 */
export async function applyUpdate() {
  const checked = await checkUpdate();
  if (!checked.ok) return checked;
  if (!checked.hasUpdate) return { ok: false, current: checked.current, error: '已经是最新版本 v' + checked.current };
  if (!checked.assetReady) return { ok: false, error: '该 Release 没有 .tgz 产物（需要 CI 先跑完 release 工作流）' };

  const work = mkdtempSync(join(tmpdir(), 'dsh-pg-update-'));
  const tgz = join(work, 'pkg.tgz');
  try {
    const via = await downloadTo(checked.assetUrl, tgz);

    const unpack = join(work, 'unpack');
    mkdirSync(unpack, { recursive: true });
    runTar(['-xzf', tgz, '-C', unpack]);
    const root = existsSync(join(unpack, 'package')) ? join(unpack, 'package') : unpack;
    const nextPkg = readJson(join(root, 'package.json'));
    if (!nextPkg.version) throw new Error('下载包不是有效的 npm 包（package.json 缺失）');
    if (compareVersions(nextPkg.version, checked.current) <= 0) {
      return { ok: false, current: checked.current, error: '下载到的版本 ' + nextPkg.version + ' 不比当前新' };
    }

    const backup = PLUGIN_DIR + '.bak-' + checked.current;
    if (!existsSync(backup)) cpSync(PLUGIN_DIR, backup, { recursive: true });
    try {
      cpSync(root, PLUGIN_DIR, { recursive: true, force: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
    } catch (error) {
      try { cpSync(backup, PLUGIN_DIR, { recursive: true, force: true }); } catch { /* 回滚失败只能提示手动恢复 */ }
      throw error;
    }
    return {
      ok: true,
      from: checked.current,
      to: nextPkg.version,
      repo: checked.repo,
      backup,
      via,
      restartRequired: true,
    };
  } catch (error) {
    return { ok: false, current: checked.current, error: String(error && error.message || error) };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ }
  }
}
