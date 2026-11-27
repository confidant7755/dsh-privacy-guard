#!/usr/bin/env node
/**
 * 用 GitHub REST API 把插件同步到仓库 —— 不需要装 git。
 *
 *   node scripts/publish.mjs                  # 把当前目录内容同步成 main 的最新提交
 *   node scripts/publish.mjs --release patch "修复 xxx"   # 同步 + 升版本 + 打 tag + 发 Release（带 tgz）
 *   node scripts/publish.mjs --release 0.4.2
 *   node scripts/publish.mjs --repo owner/name            # 覆盖 package.json 里的仓库
 *
 * Token（需要 contents:write；首次建仓库还需要 administration:write）按顺序取：
 *   1. 环境变量 GITHUB_TOKEN / GH_TOKEN
 *   2. --token <值>
 *   3. ~/.dsh/github-token 文件（首行）
 *
 * 这是给「机器上没有 git」准备的通道；有 git 的话 scripts/release.mjs + GitHub Actions 更省事。
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG_FILE = join(ROOT, 'package.json');
const SKIP_DIRS = new Set(['.git', 'node_modules', '_tools']);
const SKIP_FILE = /(^|\/)(\.DS_Store|Thumbs\.db|publish-now\.(ps1|cmd))$|\.tgz$/;

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : '';
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || flag('--token')
  || (() => {
    try { return readFileSync(join(homedir(), '.dsh', 'github-token'), 'utf8').trim().split(/\r?\n/)[0]; } catch { return ''; }
  })();
const needToken = () => { if (!token) fail('缺少 GitHub token：设置 GITHUB_TOKEN，或把 token 写进 ~/.dsh/github-token'); };

const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'));
const repoArg = flag('--repo');
const slug = repoArg && /^[\w.-]+\/[\w.-]+$/.test(repoArg) ? repoArg
  : (() => {
    const m = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|$)/.exec(String(pkg.repository?.url || ''));
    return m ? m[1] + '/' + m[2] : '';
  })();
if (!slug) fail('没有仓库地址：在 package.json 里写 repository，或用 --repo owner/name');

const [owner, name] = slug.split('/');
const API = 'https://api.github.com';

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-privacy-guard-publish',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error('GitHub ' + res.status + ' ' + path + '：' + (body?.message || text).slice(0, 300));
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function walk(dir, out = []) {
  for (const entry of readdirSyncSafe(dir)) {
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full).split(sep).join('/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile() && !SKIP_FILE.test(rel)) {
      out.push({ rel, full });
    }
  }
  return out;
}

function readdirSyncSafe(dir) {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

async function ensureRepo() {
  try {
    return await api('/repos/' + slug);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const me = await api('/user');
  const payload = { name, private: false, description: pkg.description || '', homepage: 'https://github.com/' + slug, has_issues: true, has_wiki: false, auto_init: true };
  const repo = me.login.toLowerCase() === owner.toLowerCase()
    ? await api('/user/repos', { method: 'POST', body: JSON.stringify(payload) })
    : await api('/orgs/' + owner + '/repos', { method: 'POST', body: JSON.stringify(payload) });
  console.log('已创建仓库 ' + repo.html_url);
  return repo;
}

/** 空仓库（没有任何提交）时，Git Data API 会拒绝建 blob；先用 contents API 放一个占位提交 */
async function seedEmptyRepo() {
  const content = Buffer.from('# ' + name + '\n', 'utf8').toString('base64');
  try {
    await api('/repos/' + slug + '/contents/README.md', {
      method: 'PUT',
      body: JSON.stringify({ message: 'chore: init repository', content }),
    });
    console.log('空仓库已初始化（占位提交）');
  } catch (error) {
    if (error.status !== 422 && error.status !== 409) throw error;
  }
}

async function headSha() {
  try {
    const ref = await api('/repos/' + slug + '/git/ref/heads/main');
    return ref.object.sha;
  } catch (error) {
    if (error.status === 404 || error.status === 409) return null;
    throw error;
  }
}

/** 把工作区文件写成一次提交；返回 { commitSha, changed } */
async function syncTree(message) {
  const files = walk(ROOT);
  console.log('待同步文件：' + files.length + ' 个');
  const makeBlobs = () => Promise.all(files.map(async (f) => {
    const content = readFileSync(f.full).toString('base64');
    const blob = await api('/repos/' + slug + '/git/blobs', {
      method: 'POST', body: JSON.stringify({ content, encoding: 'base64' }),
    });
    return { path: f.rel, mode: '100644', type: 'blob', sha: blob.sha };
  }));
  let blobs;
  try {
    blobs = await makeBlobs();
  } catch (error) {
    if (error.status === 409 && /empty/i.test(String(error.message))) {
      await seedEmptyRepo();
      blobs = await makeBlobs();
    } else {
      throw error;
    }
  }

  const parent = await headSha();
  const parentCommit = parent ? await api('/repos/' + slug + '/git/commits/' + parent) : null;
  const baseTree = parentCommit?.tree?.sha || null;
  const tree = await api('/repos/' + slug + '/git/trees', {
    method: 'POST',
    body: JSON.stringify(baseTree ? { base_tree: baseTree, tree: blobs } : { tree: blobs }),
  });
  if (baseTree && baseTree === tree.sha) {
    console.log('内容没有变化，跳过提交');
    return { commitSha: parent, changed: false };
  }
  const commit = await api('/repos/' + slug + '/git/commits', {
    method: 'POST',
    body: JSON.stringify({
      message,
      tree: tree.sha,
      parents: parent ? [parent] : [],
      author: { name: 'dsh-privacy-guard', email: 'noreply@users.noreply.github.com' },
    }),
  });
  if (parent) {
    await api('/repos/' + slug + '/git/refs/heads/main', {
      method: 'PATCH', body: JSON.stringify({ sha: commit.sha, force: false }),
    });
  } else {
    await api('/repos/' + slug + '/git/refs', {
      method: 'POST', body: JSON.stringify({ ref: 'refs/heads/main', sha: commit.sha }),
    });
  }
  console.log('已提交 ' + commit.sha.slice(0, 7) + ' → https://github.com/' + slug + '/commit/' + commit.sha);
  return { commitSha: commit.sha, changed: true };
}

/** 按 package.json 的 files 字段打 tgz（package/ 前缀），不依赖 npm */
function packTarball(version) {
  const stage = mkdtempSync(join(tmpdir(), 'dsh-pg-pack-'));
  const dest = join(stage, 'package');
  mkdirSync(dest, { recursive: true });
  const wanted = ['package.json', 'README.md', 'CHANGELOG.md', 'NOTICE', 'LICENSE', ...(pkg.files || [])];
  const copied = new Set();
  for (const entry of wanted) {
    const src = join(ROOT, entry);
    if (!existsSync(src) || copied.has(entry)) continue;
    cpSync(src, join(dest, entry), { recursive: true, filter: (s) => !/[\\/]node_modules([\\/]|$)/.test(s) });
    copied.add(entry);
  }
  const out = join(ROOT, 'dsh-privacy-guard-' + version + '.tgz');
  const r = spawnSync('tar', ['-czf', out, '-C', stage, 'package'], { encoding: 'utf8' });
  rmSync(stage, { recursive: true, force: true });
  if (r.error || r.status !== 0) fail('打包失败：' + String(r.error?.message || r.stderr || '').slice(0, 300));
  return out;
}

async function uploadAsset(release, file) {
  const data = readFileSync(file);
  const res = await fetch('https://uploads.github.com/repos/' + slug + '/releases/' + release.id + '/assets?name=' + encodeURIComponent(file.split(/[\\/]/).pop()), {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'content-length': String(data.length),
      'user-agent': 'dsh-privacy-guard-publish',
    },
    body: data,
  });
  if (!res.ok) fail('上传 tgz 失败：HTTP ' + res.status + ' ' + (await res.text()).slice(0, 300));
  const asset = await res.json();
  console.log('Release 产物：' + asset.browser_download_url);
}

/** 取 CHANGELOG 里某个版本的条目，用作 Release 说明 */
function changelogFor(version) {
  try {
    const text = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    const re = new RegExp('## v?' + version.replace(/\./g, '\\.') + '[^\\n]*\\n([\\s\\S]*?)(?=\\n## v?|$)');
    const m = re.exec(text);
    return m ? m[1].trim().slice(0, 5000) : '';
  } catch { return ''; }
}

async function makeRelease(commitSha, version) {
  const tag = 'v' + version;
  try {
    await api('/repos/' + slug + '/git/ref/tags/' + tag);
    fail('tag ' + tag + ' 已存在，先在 package.json 里升版本号');
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  await api('/repos/' + slug + '/git/refs', {
    method: 'POST', body: JSON.stringify({ ref: 'refs/tags/' + tag, sha: commitSha }),
  });
  const tgz = packTarball(version);
  const release = await api('/repos/' + slug + '/releases', {
    method: 'POST',
    body: JSON.stringify({
      tag_name: tag,
      name: tag,
      body: changelogFor(version) || '见 CHANGELOG.md',
      draft: false,
      prerelease: false,
    }),
  });
  await uploadAsset(release, tgz);
  rmSync(tgz, { force: true });
  console.log('已发布 ' + release.html_url);
}

function bumpVersion(kind) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version);
  if (!m) fail('当前版本号不是 x.y.z：' + pkg.version);
  const [major, minor, patch] = m.slice(1).map(Number);
  if (/^\d+\.\d+\.\d+$/.test(kind)) return kind;
  if (kind === 'major') return (major + 1) + '.0.0';
  if (kind === 'minor') return major + '.' + (minor + 1) + '.0';
  if ((kind === undefined) || kind === 'patch') return major + '.' + minor + '.' + (patch + 1);
  fail('用法：--release patch|minor|major|x.y.z');
}

const main = async () => {
  if (argv.includes('--pack-only')) {
    const file = packTarball(pkg.version);
    console.log('已打包 ' + file);
    return;
  }
  needToken();
  const releaseKind = flag('--release');
  await ensureRepo();

  let version = pkg.version;
  if (releaseKind !== undefined && releaseKind !== 'current') {
    version = bumpVersion(releaseKind);
    const raw = readFileSync(PKG_FILE, 'utf8').replace(/"version":\s*"[^"]+"/, '"version": "' + version + '"');
    writeFileSync(PKG_FILE, raw, 'utf8');
    pkg.version = version;
    console.log('版本号 → ' + version);
    // 没有写 CHANGELOG 条目时自动补一条，保证 Release 说明不为空
    if (!changelogFor(version)) {
      const head = '# 更新日志\n';
      const text = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
      const stub = '## v' + version + '\n\n- ' + (flag('--note') || '同步更新') + '\n\n';
      const rest = (text.startsWith(head) ? text.slice(head.length) : text).replace(/^\n+/, '');
      writeFileSync(join(ROOT, 'CHANGELOG.md'), (text.startsWith(head) ? head + '\n' : '') + stub + rest, 'utf8');
      console.log('CHANGELOG 补了 v' + version + ' 的条目');
    }
  }

  const { commitSha } = await syncTree(releaseKind !== undefined ? 'chore(release): v' + version : 'sync: ' + new Date().toISOString().slice(0, 16));
  if (releaseKind !== undefined) await makeRelease(commitSha, version);
};

main().catch((error) => fail(String(error && error.message || error)));
