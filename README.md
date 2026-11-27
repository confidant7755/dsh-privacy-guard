# dsh-privacy-guard

DSH 统一隐私守卫：一个插件、一份配置、一份审计，配置界面在 DSH 设置页里。

请求经过 `llm/stream` 时按固定顺序处理：

1. 图片本地 OCR 成文本（`~/.ocr-tool/bin/ocr-vision.ps1`，Windows.Media.Ocr；失败则以占位文本剔除，原图不出境）；
2. 8 类凭据出站审计，`mode=enforce` 时命中即本地拦截（`PRIVACY_GUARD_BLOCKED`）；
3. 内置 `vendor/privmask` 引擎脱敏（姓名/手机/证件/邮箱/卡号/案件号等）；
4. 交给云端适配器。

## 安装（profile 级）

```bash
npm pack                                   # 产出 dsh-privacy-guard-<ver>.tgz
# 在 DSH 里：设置 → 插件 → 安装本地插件，选这个 tgz
```

或在 profile 的 `cordis.patch.yml` 里自己挂：

```yaml
- insert:
    - id: privacy-guard
      name: dsh-privacy-guard
      config: { enabled: true, mode: shadow, imageMode: smart }
```

## 配置

配置界面：**设置 → 隐私守卫**（插件客户端 UI，走 DSH 同源接口，不占端口、不需要额外鉴权）。

- 控制文件：`~/.dsh/privacy-guard.control.json`（设置页写）
- 生效快照：`~/.dsh/privacy-guard.config.json`（插件每请求写）
- 策略文件：`~/.dsh/privacy-guard.policy.json`（命名预设 + 按会话覆盖）
- 审计日志：`~/.dsh/privacy-guard.jsonl`（0600，不含正文）
- 插件行详情（设置 → 插件 → 本插件）也有一张简版卡片：模式、图片处理、保存。

## 设置页内容

- **运行模式**：`shadow`（只审计）/ `enforce`（命中即本地拦截）；
- **附件处理**：图片 / 文件附件 `smart` / `always` / `off`；是否拦截含本机路径的请求；
- **拦截类别**：8 类凭据（仅 enforce 时生效）；
- **脱敏规则（privmask）**：14 个常用开关（总开关、凭据、地址、身份证、日期、路径、长 token、非文本策略等）+ 折叠的 9 个高级开关 + `nonTextPolicy` 下拉 + 两个词表：
  - **自定义词表**：一行一个，精确子串匹配、优先级最高，替换成 `[REDACTED_CUSTOM_N]`（项目名、人名、公司简称写这里）；
  - **白名单**：一行一个，命中规则也原样保留，用来放过误报。
- **策略（预设 + 按会话覆盖）**：把一组运行模式/附件/拦截/脱敏规则存成命名预设，可设默认；对当前会话可单独指定一个预设（或临时内联覆盖）。适合「不同工作用不同策略」：比如代码评审用「宽松」，贴配置/密钥的会话用「严格」。内置 7 个开箱预设（不可改名/删除）：

  | 预设 | 定位 |
  | --- | --- |
  | 严格 | `enforce`，8 类凭据全拦 + privmask 严模式（failClosed、strictUnknown、不放行原图） |
  | 标准 | `shadow`（只记录不拦），8 类全审计 |
  | 宽松 | `shadow`，不拦任何类别 |
  | 渗透测试 | `shadow`，不拦；保留密码/密钥/哈希/长 hex/base64（分析对象），仍遮罩证件号、手机号、邮箱等个人信息 |
  | 代理审计 | `shadow`，不拦；在渗透测试基础上连工具参数（URL/header）也不遮，Cookie/Authorization/会话 token 原样可见 |
  | 逆向分析 | `shadow`，不拦；关掉中文实体识别与姓名/公司/机关/地址规则，样本里的 hex/base64/中文字符串不被误伤；固定格式的个人信息仍遮罩 |
  | 关闭守卫 | `enabled: false` + `privmask.enabled: false`：守卫不扫描/不拦截/不写审计，privmask 脱敏引擎也停 |

  各预设下 privmask 与词表的生效情况：

  | 预设 | 守卫扫描/拦截 | privmask 脱敏 | 自定义词表 |
  | --- | --- | --- | --- |
  | 严格 | `enforce`，命中即拦 | 开（failClosed / strictUnknown / 不放行原图） | 生效 |
  | 标准 | `shadow`，只记录 | 开 | 生效 |
  | 宽松 | 记录，不拦 | 开 | 生效 |
  | 渗透测试 | 记录，不拦 | 开；凭据、长 hex/base64 不遮 | 生效 |
  | 代理审计 | 记录，不拦 | 开；再关工具参数遮罩 | 生效 |
  | 逆向分析 | 记录，不拦 | 开；仅固定格式 PII（身份证/手机/邮箱） | 生效 |
  | 关闭守卫 | 关 | 关 | 不生效 |

### 会话策略 chip（composer）

composer 工具行左侧（「工作区内修改 / AI 控制电脑」右侧）有一枚盾牌 chip，显示本会话当前生效的策略名（New Session 行的那枚已在 0.3.4 移除，避免两处重复）；点开即可给本会话套用某个预设或「跟随全局」。交互与内置的「当前会话权限」一致，选完立刻写策略文件，**下一次请求即生效**（守卫每个请求重读）。

chip 取会话号的顺序：slot 注入的 `sessionId` → `uiSession` 适配器的当前会话 → 宿主记录的 `lastSessionId`；三者都没有时提示「还没有活跃会话」。

保存写 `~/.dsh/privacy-guard.control.json` 的 `privmask` 段，预设与会话覆盖写 `~/.dsh/privacy-guard.policy.json`。插件把配置以「活引用」交给 privmask，privmask 每次请求都会重读并比对签名，**保存后下一次 LLM 请求即生效，无需重启**。词表只影响出站脱敏，不改变「图片/文件是否敏感」的判定（那一步用插件自己的凭据/PII 正则）。

## Host 侧接口（客户端使用，无需手工调用）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/privacy-guard/state` | 当前配置 + 拦截规则 + 统计 + 最近审计 |
| POST | `/api/privacy-guard/config` | 保存配置（部分提交会与当前值合并） |
| POST | `/api/privacy-guard/policy` | 管理策略：设默认/存预设/删预设/设会话覆盖/清会话覆盖 |

两条路由用 `ctx.inject(['connection'])` + `connection.fetch.register` 挂在 DSH 自带 Web 服务上，只有带签名 Cookie 的本机浏览器会话可达。

## 已知限制

- 姓名启发式依赖「原告/被告」等上下文，正文里孤立的人名（如「由李四负责」）默认不会脱敏，需要写进自定义词表或开启中文实体识别；
- 占位符文本固定为 `[REDACTED_<类别>_<序号>]`，不可改名（除非改 `vendor/privmask/lib/engine.js`）；
- Windows 下 `file-text.py` 需要 Python 3：配置里显式写 `fileTextCommand: python3`，否则探测会命中旧的 Python 2.7。

## 升级到 0.3.5 的变化

- 「关闭守卫」预设同时设置 `privmask.enabled: false`：守卫与脱敏引擎一起停（此前只停守卫，privmask 仍在打码）；
- 想「不拦截但仍脱敏」用「宽松」（shadow + blockOn 空），想彻底不碰内容才用「关闭守卫」；
- 策略表下新增「各预设下 privmask 与词表生效情况」矩阵。

## 升级到 0.3.4 的变化

- 移除 New Session 行（`conversation.hero.options`）的策略 chip，只保留 composer 工具行左侧一枚；
- 新增 3 个网络安全工作预设：**渗透测试**、**代理审计**、**逆向分析**（见上文策略表），内置预设总数 4 → 7；
- 客户端 UI 改动仍需重启 DSH 才生效。

## 升级到 0.3.1 的变化

- 内置 4 个命名预设（严格 / 标准 / 宽松 / 关闭守卫），开箱可用、不可覆盖或删除；
- composer 工具行与 New Session 行新增「本会话策略」chip，直接切换本会话的预设覆盖（走 `/api/privacy-guard/policy` 的 `set-override` / `clear-override`）；
- 设置页的预设列表标出「内置」并隐藏删除按钮。

## 升级到 0.3.0 的变化

- 新增命名预设 + 按会话覆盖（策略文件 `~/.dsh/privacy-guard.policy.json`）；
- 拦截审计新增 `sessionId` 字段，便于区分不同会话的命中；
- 扫描前先剔除占位符形态的文本、拦截类别标签改写，消除两处「自我命中」误报；
- 新增 `/api/privacy-guard/policy` 路由；客户端 UI 需重启 DSH 才加载新代码。

## 升级到 0.2.0 的变化

- 移除独立控制台（`http://127.0.0.1:8791/`、`ui-server.mjs`、`ui/index.html`、`bin/privacy-guard-ui.mjs`）；
- 配置项 `uiEnabled` / `uiPort` 已删除，旧配置里残留会被忽略；
- 客户端 UI 改为 `lib/client.js` 里的设置页：**替换插件包后需要重启 DSH** 才会加载新的客户端代码（客户端模块不热更）。

## 边界

- 只处理 `llm/stream` 的图片/文本块；PDF/Office 附件走文件抽取路径；
- `failClosed` 默认 false（脱敏引擎异常时放行，由凭据审计兜底）；
- 裸文件名、正文语义机密不在拦截范围。

## 插件更新与发布

### 在插件里更新
设置 → 隐私守卫 → 最下方「插件更新」：

- 显示当前版本、更新源仓库、最新版本；
- 「检查更新」读 GitHub Releases 的 latest（`GET /api/privacy-guard/update`）；
- 发现新版时出现「更新到 vX.Y.Z」，再点一次确认（两步避免误触）→ 下载 tgz → 整目录备份到 `<插件目录>.bak-<旧版本>` → 覆盖插件目录（`POST /api/privacy-guard/update/apply`）；
- 已经加载的 ESM 模块不会热替换，**更新后必须重启 DSH** 才会换成新代码。

更新源默认取 `package.json` 的 `repository`，可覆盖（适合 fork 或私有镜像）：

- 环境变量 `DSH_PRIVACY_GUARD_REPO=owner/repo`；
- 或 `~/.dsh/privacy-guard.control.json` 里的 `"updateRepo": "owner/repo"`。

### 维护者发版（改完插件就同步上去）

```bash
node scripts/release.mjs patch "修复 xxx"   # 或 minor / major / 1.2.3
```

这一步做四件事：改 `package.json` 版本 → 提交 → 打 tag `vX.Y.Z` → `git push origin HEAD --follow-tags`。
推上去之后 `.github/workflows/release.yml` 自动 `npm pack` 并 `gh release create` 把 tgz 挂到 Release，
用户端「检查更新」立刻能看到新版本。

只 `git push` 不打 tag 时只跑 `.github/workflows/ci.yml`（全文件 `node --check` + `npm pack --dry-run`），不会发版。

### 机器上没有 git（纯 REST API 发版）

```bash
node scripts/publish.mjs                        # 只同步：把当前目录推成 main 的最新提交
node scripts/publish.mjs --release patch "说明"  # 同步 + 升版本 + 打 tag + 发 Release（带 tgz）
node scripts/publish.mjs --pack-only            # 只打本地 tgz，验证 files 字段
```

token 按 `GITHUB_TOKEN` → `GH_TOKEN` → `--token` → `~/.dsh/github-token` 的顺序读，不进仓库。
classic PAT 至少勾 `repo`；要推 `.github/workflows/**` 还必须勾 `workflow`，否则 Git Data API 会返回 404。
首次运行会自动建仓库（需要 Administration 权限）。

不想开终端时用仓库里的两个批处理（Windows）：

- `sync-to-github.cmd`：只同步当前代码，不动版本号、不发 Release；
- `release-new-version.cmd`：交互式升版本并发版（回车＝patch）。

两个脚本都只需要 `~/.dsh/github-token` 存在，不会再向你索要 token。

### 网络受限（需要代理）

国内常见情况是 `api.github.com` 直通、`github.com` 与资产域名被墙，表现为「检查更新能拿到版本号，但一更新就卡住/失败」。给下载配代理即可：

- `~/.dsh/privacy-guard.control.json` 里加 `"updateProxy": "socks5h://192.168.31.111:7898"`（也可以是 `http://host:port`）；
- 或环境变量 `DSH_PRIVACY_GUARD_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`。

配了代理时，查 latest 与下载 tgz 都走 `curl --proxy`（`applyUpdate` 返回的 `via` 字段会写明 `curl+proxy` 或 `fetch`）。
