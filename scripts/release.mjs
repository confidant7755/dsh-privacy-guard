#!/usr/bin/env node
/**
 * 发版脚本：升版本号 → 提交 → 打 tag → 推送。
 * 推送 tag 之后，.github/workflows/release.yml 会自动 npm pack 并把 tgz 挂到 GitHub Release 上，
 * 插件设置页里的「检查更新」就能看到这个版本。
 *
 * 用法：
 *   node scripts/release.mjs patch            # 0.4.0 → 0.4.1
 *   node scripts/release.mjs minor            # 0.4.0 → 0.5.0
 *   node scripts/release.mjs major            # 0.4.0 → 1.0.0
 *   node scripts/release.mjs 1.2.3            # 直接指定
 *   node scripts/release.mjs patch "修复 xxx"  # 附带一段发行说明（写进 CHANGELOG）
 *
 * 前提：仓库已配置好 origin 并且当前分支能 push；Windows 上需要可用的 git。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG = join(ROOT, 'package.json');
const CHANGELOG = join(ROOT, 'CHANGELOG.md');

function run(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', ...opts });
  if (r.error) {
    console.error('调用 git 失败：' + r.error.message + '\n（Windows 可装 Git for Windows，或用便携版 MinGit）');
    process.exit(3);
  }
  if (r.status !== 0) {
    console.error('git ' + args.join(' ') + ' 失败：\n' + (r.stderr || r.stdout));
    process.exit(3);
  }
  return (r.stdout || '').trim();
}

const bump = (version, kind) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error('当前版本号不是 x.y.z：' + version);
  const [major, minor, patch] = m.slice(1).map(Number);
  if (/^\d+\.\d+\.\d+$/.test(kind)) return kind;
  if (kind === 'major') return (major + 1) + '.0.0';
  if (kind === 'minor') return major + '.' + (minor + 1) + '.0';
  if (kind === 'patch') return major + '.' + minor + '.' + (patch + 1);
  throw new Error('用法：node scripts/release.mjs patch|minor|major|x.y.z ["说明"]');
};

const raw = readFileSync(PKG, 'utf8');
const pkg = JSON.parse(raw);
const kind = process.argv[2] || 'patch';
const notes = process.argv[3] || '';
const next = bump(pkg.version, kind);
const tag = 'v' + next;

const dirty = run(['status', '--porcelain']);
if (dirty) {
  console.error('工作区有未提交的改动，先提交再发版：\n' + dirty);
  process.exit(2);
}

const nextRaw = raw.replace(/"version":\s*"[^"]+"/, '"version": "' + next + '"');
writeFileSync(PKG, nextRaw, 'utf8');

if (notes) {
  const today = new Date().toISOString().slice(0, 10);
  let log = '';
  try { log = readFileSync(CHANGELOG, 'utf8'); } catch { log = '# 更新日志\n'; }
  const head = '# 更新日志\n';
  const body = log.startsWith(head) ? log.slice(head.length) : log;
  writeFileSync(CHANGELOG, head + '\n## ' + tag + ' — ' + today + '\n\n- ' + notes + '\n' + body, 'utf8');
}

run(['add', '--', 'package.json']);
try { run(['add', '--', 'CHANGELOG.md']); } catch { /* 没有 CHANGELOG 就只提交 package.json */ }
run(['commit', '-m', 'chore(release): ' + tag]);
run(['tag', '-a', tag, '-m', tag]);
run(['push', 'origin', 'HEAD', '--follow-tags']);
console.log('已推送 ' + tag + '，GitHub Actions 正在构建 Release。');
