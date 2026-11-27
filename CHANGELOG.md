# 更新日志

## v0.5.2

- 文档：README 去掉过时的「升级到 0.3.x / 0.2.0 的变化」五节，改为按版本归纳的「版本变化」；Host 接口表补上 `/update` 与 `/update/apply` 两条路由。

## v0.5.1

- 修复：`checkUpdate()` 没有把 `assetUrl` 放进返回值，插件里的「更新到 vX.Y.Z」实际拿到 `undefined` 地址，下载必然失败（curl 报 `(52) Empty reply from server`）。现在检查结果带 `assetUrl` / `assetName`，下载前还会校验地址形态。

## v0.5.0

- 新增：更新下载支持代理 —— 控制文件 `~/.dsh/privacy-guard.control.json` 的 `updateProxy`（或环境变量 `DSH_PRIVACY_GUARD_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`）可以是 `socks5h://host:port` 或 `http://host:port`；有代理时下载 Release 产物与查询 latest 都走 `curl --proxy`，解决「api.github.com 能通、github.com 资产域名不通」时更新按钮必然失败的问题。
- 新增：`GET /api/privacy-guard/update` 返回的 `assetReady` 之外，`applyUpdate` 结果带 `via` 字段（`curl+proxy` / `fetch`），排查时能直接看出走的哪条链路。

## v0.4.1

- 修复：并发会话脱敏口径串味 —— 守卫把每个请求生效的 `privmask` 配置以 Symbol 键挂到请求对象上，privmask 按请求构建/缓存脱敏引擎（Map 上限 32），不再依赖模块级共享配置；同一进程内「标准」与「渗透测试」等会话并发时，标准会话的凭据不会再被按放行配置原样发出，反向也不会过度脱敏。
- 修复：标准 / 宽松预设固定 `allowRawMedia=true`、`nonTextPolicy=allow`、`failClosed=false`、`strictUnknown=false`；全局为「严格」时切到标准/宽松不再继承严格的原样透传闸门，tool-addition 与保留图片不会被误拦。
- 修复：逆向分析预设置 `cnEntities=false` 时连带放行手机号 —— 手机号规则移出 `CN_RULES` 总闸，中文姓名/公司/机关/地址仍放行，手机号继续脱敏。
- 优化：请求级配置用符号键传递，不进入 JSON 请求体；非请求路径（日志落盘、工具结果）继续沿用全局活配置。
- 修复：`package.json` 曾被写成带 UTF-8 BOM，DSH 启动时以 `SyntaxError: Unexpected token` 跳过整个 bundle，表现为重启后插件「消失」；打包产物与安装副本均已去除 BOM。

## v0.4.0

- 新增：设置页「插件更新」卡片 —— 检查更新（读 GitHub Releases）、一键更新到最新版（下载 npm pack 产物、整目录备份后覆盖）、更新后提示重启。
- 新增：Host 侧 `GET /api/privacy-guard/update`、`POST /api/privacy-guard/update/apply` 两条同源路由。
- 新增：`.github/workflows/release.yml` —— 推 `v*` tag 自动打包并挂到 Release；`scripts/release.mjs` 一条命令完成「升版本 → 提交 → 打 tag → 推送」。
- 修复：`tool-addition` / `tool-removal` 上下文注入块被当成「未知非文本块」拦截，导致标准预设下整条请求直接失败；现在按结构化块递归脱敏后放行。
- 修复：会话级「关闭守卫」不生效 —— `llm/stream` 钩子判断的是静态 `cfg.enabled`，忽略了 `effectiveConfig()` 的会话覆盖；现在按合并后的生效配置放行，并同步 privmask 活配置。
- 修复：非文本块拦截提示里硬编码 `nonTextPolicy=block`，与实际策略（allow）不符；现在读当前活配置。

## v0.3.5

- 内置命名预设（严格 / 标准 / 宽松 / 渗透测试 / 代理审计 / 反向分析 / 关闭守卫）+ 按会话覆盖，策略 chip 放在 composer 行。
- privmask 脱敏引擎、图片本地 OCR、凭据出站审计与拦截、附件文本提取。
