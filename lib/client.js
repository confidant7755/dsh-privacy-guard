// dsh-privacy-guard — 浏览器半边。
//
// 设置页（设置 → 隐私守卫）是插件的唯一配置界面：数据走 DSH 自带的同源接口
//   GET  /api/privacy-guard/state
//   POST /api/privacy-guard/config
// 这两条路由由 Host 半边注册在 DSH Web 服务上（带浏览器会话 Cookie，仅本机 owner 可达），
// 不再有独立控制台端口。
window.__ModuleLoader__.load({
	id: "dsh-privacy-guard",
	factory: (require) => {
		const React = require("react");
		const h = React.createElement;
		const { useState, useEffect, useCallback, useRef } = React;

		const BASE = "/api/privacy-guard";

		// 「当前会话」的来源：slot 的 inject 会传 sessionId；没有时用 uiSession 适配器
		// （composer 正渲染哪个会话就是哪个）；再没有才回落到宿主记录的 lastSessionId。
		let liveSessionId = () => null;

		const S = {
			box: { padding: "12px 4px", display: "flex", flexDirection: "column", gap: 10 },
			row: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
			label: { fontSize: 12, color: "var(--dsw-alias-label-secondary)", minWidth: 64 },
			btn: (active) => ({
				font: "inherit", fontSize: 12, lineHeight: "20px", padding: "2px 10px", cursor: "pointer",
				borderRadius: 6, border: "0.5px solid var(--dsw-alias-border-l3)",
				background: active ? "var(--dsw-alias-state-business-primary)" : "transparent",
				color: active ? "#fff" : "var(--dsw-alias-label-primary)",
			}),
			link: { font: "inherit", fontSize: 12, color: "var(--dsw-alias-state-business-primary)", cursor: "pointer", background: "none", border: 0, padding: 0 },
			hint: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px", margin: 0 },
			err: { fontSize: 11.5, color: "var(--dsw-alias-state-error-primary)", margin: 0 },
			card: { display: "flex", flexDirection: "column", gap: 10, padding: "12px 14px", borderRadius: 10, border: "0.5px solid var(--dsw-alias-border-l3)" },
			check: { display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "var(--dsw-alias-label-primary)", width: 232 },
			sub: { fontSize: 11, color: "var(--dsw-alias-label-tertiary)", lineHeight: "15px" },
			table: { width: "100%", borderCollapse: "collapse", fontSize: 11.5, color: "var(--dsw-alias-label-secondary)" },
			td: { padding: "3px 6px", borderBottom: "0.5px solid var(--dsw-alias-border-l3)", whiteSpace: "nowrap" },
			textarea: {
				width: "100%", boxSizing: "border-box", font: "inherit", fontSize: 12, lineHeight: "18px",
				padding: "6px 8px", borderRadius: 6, resize: "vertical",
				border: "0.5px solid var(--dsw-alias-border-l3)", background: "transparent",
				color: "var(--dsw-alias-label-primary)",
			},
			select: {
				font: "inherit", fontSize: 12, padding: "3px 6px", borderRadius: 6,
				border: "0.5px solid var(--dsw-alias-border-l3)", background: "transparent",
				color: "var(--dsw-alias-label-primary)",
			},
			input: {
				font: "inherit", fontSize: 12, padding: "3px 8px", borderRadius: 6,
				border: "0.5px solid var(--dsw-alias-border-l3)", background: "transparent",
				color: "var(--dsw-alias-label-primary)",
			},
			sectionTitle: { fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-label-primary)", margin: 0 },
			chip: {
				display: "inline-flex", alignItems: "center", gap: 4, height: 24, padding: "0 8px",
				font: "inherit", fontSize: 12, lineHeight: "22px", cursor: "pointer",
				color: "var(--dsw-alias-label-secondary)", background: "transparent",
				border: "0.5px solid var(--dsw-alias-border-l3)", borderRadius: 12,
			},
			menu: {
				position: "fixed", zIndex: 80, minWidth: 220, maxHeight: 340, overflowY: "auto",
				background: "var(--dsw-alias-bg-elevated, #fff)",
				border: "0.5px solid var(--dsw-alias-border-l3)", borderRadius: 10,
				boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)", padding: 6,
				display: "flex", flexDirection: "column", gap: 2,
			},
			menuItem: {
				font: "inherit", fontSize: 12, textAlign: "left", padding: "6px 8px", borderRadius: 6,
				border: 0, background: "transparent", color: "var(--dsw-alias-label-primary)",
				cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10,
			},
			menuItemOn: { background: "var(--dsw-alias-bg-secondary, rgba(0, 0, 0, 0.06))" },
		};

		function api(path, init) {
			return fetch(BASE + path, {
				credentials: "same-origin",
				...init,
				headers: { "Content-Type": "application/json", ...(init && init.headers) },
			}).then(async (res) => {
				let body = {};
				try { body = await res.json(); } catch { /* 非 JSON 视为空 */ }
				return { ok: res.ok, status: res.status, body };
			});
		}

		const splitTerms = (text) => String(text || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
		const shortId = (s) => (s ? String(s).slice(0, 8) + "…" : "");
		const presetSummary = (p) => {
			if (!p || typeof p !== "object") return "";
			const parts = [];
			if (p.enabled === false) parts.push("关闭守卫");
			if (p.mode) parts.push(p.mode === "enforce" ? "拦截" : "只记录");
			if (Array.isArray(p.blockOn)) parts.push("拦" + p.blockOn.length + "类");
			if (p.imageMode) parts.push("图片:" + p.imageMode);
			if (p.fileMode) parts.push("文件:" + p.fileMode);
			return parts.join(" · ");
		};

		// ---- 插件行 / bundle 详情页的简版卡片 ----
		function Card() {
			const [cfg, setCfg] = useState(null);
			const [error, setError] = useState("");
			const [saved, setSaved] = useState("");
			const [busy, setBusy] = useState(false);

			const load = useCallback(() => {
				api("/state").then(({ ok, body }) => {
					if (ok && body.config) { setCfg(body.config); setError(""); }
					else setError(body.error || "读取配置失败（" + (body.status || "") + "）");
				}).catch(() => setError("设置接口不可用"));
			}, []);
			useEffect(load, [load]);

			const patch = (part) => setCfg((cur) => (cur ? { ...cur, ...part } : cur));
			const save = () => {
				if (!cfg) return;
				setBusy(true);
				api("/config", {
					method: "POST",
					body: JSON.stringify({
						mode: cfg.mode, blockOn: cfg.blockOn || [],
						blockOnPaths: !!cfg.blockOnPaths, imageMode: cfg.imageMode || "smart",
						privmask: cfg.privmask,
					}),
				}).then(({ ok, body }) => {
					setBusy(false);
					if (ok) { if (body.config) setCfg(body.config); setSaved("已保存，下一次请求生效"); setError(""); }
					else setError(body.error || "保存失败");
				}).catch(() => { setBusy(false); setError("保存失败"); });
			};

			return h("div", { style: S.box, "data-privacy-guard": "config" },
				error ? h("p", { style: S.err }, error) : null,
				cfg ? h("div", { style: S.row },
					h("span", { style: S.label }, "模式"),
					h("button", { style: S.btn(cfg.mode === "shadow"), onClick: () => patch({ mode: "shadow" }) }, "shadow 只记录"),
					h("button", { style: S.btn(cfg.mode === "enforce"), onClick: () => patch({ mode: "enforce" }) }, "enforce 拦截"),
				) : null,
				cfg ? h("div", { style: S.row },
					h("span", { style: S.label }, "图片"),
					h("button", { style: S.btn(cfg.imageMode === "smart"), onClick: () => patch({ imageMode: "smart" }) }, "智能"),
					h("button", { style: S.btn(cfg.imageMode === "always"), onClick: () => patch({ imageMode: "always" }) }, "一律转文本"),
					h("button", { style: S.btn(cfg.imageMode === "off"), onClick: () => patch({ imageMode: "off" }) }, "一律移除"),
				) : null,
				h("div", { style: S.row },
					h("span", { style: S.hint }, "完整设置（拦截规则、脱敏规则、审计）：设置 → 隐私守卫"),
					cfg ? h("button", { style: { ...S.link, opacity: busy ? 0.5 : 1 }, disabled: busy, onClick: save }, busy ? "保存中…" : "保存") : null,
				),
				saved ? h("p", { style: S.hint }, saved) : null,
			);
		}

		// ---- 设置页（Settings → 隐私守卫）完整页面 ----
		const P = {
			page: { display: "flex", flexDirection: "column", gap: 16, padding: "4px 2px", maxWidth: 820 },
			title: { fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-label-primary)", margin: 0 },
			sub: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", margin: 0, lineHeight: "18px" },
			grid: { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 },
		};

		function ToggleGrid({ fields, draft, onToggle }) {
			return h("div", { style: P.grid },
				fields.map((f) => h("label", { key: f.key, style: S.check },
					h("input", {
						type: "checkbox",
						checked: draft.privmask[f.key] === true,
						onChange: () => onToggle(f.key),
					}),
					h("span", null,
						f.label,
						f.hint ? h("span", { style: { ...S.sub, display: "block" } }, f.hint) : null,
					),
				)),
			);
		}

		// ---- 插件更新卡：检查 GitHub Releases / 一键更新 ----
		function UpdateCard() {
			const [info, setInfo] = useState(null);
			const [phase, setPhase] = useState(""); // "" | "check" | "apply"
			const [msg, setMsg] = useState("");
			const [err, setErr] = useState("");
			const [armed, setArmed] = useState(false);

			const check = useCallback(() => {
				setPhase("check"); setErr(""); setMsg("");
				api("/update").then(({ ok, body }) => {
					setInfo(body || null);
					if (!ok || body.ok === false) setErr(body.error || "检查更新失败");
				}).catch((e) => setErr(String(e && e.message || e))).finally(() => setPhase(""));
			}, []);

			useEffect(() => { check(); }, [check]);

			const apply = useCallback(() => {
				setArmed(false); setPhase("apply"); setErr(""); setMsg("");
				api("/update/apply", { method: "POST", body: "{}" }).then(({ ok, body }) => {
					if (!ok || body.ok === false) {
						setErr(body.error || "更新失败");
						return;
					}
					setMsg("已从 v" + body.from + " 更新到 v" + body.to + "，重启 DSH 后生效（备份：" + body.backup + "）");
					setInfo((prev) => ({ ...(prev || {}), current: body.to, hasUpdate: false }));
				}).catch((e) => setErr(String(e && e.message || e))).finally(() => setPhase(""));
			}, []);

			const hasUpdate = Boolean(info && info.ok !== false && info.hasUpdate);
			return h("div", { style: S.card },
				h("p", { style: S.sectionTitle }, "插件更新"),
				h("div", { style: S.row },
					h("span", { style: S.hint }, "当前版本 v" + ((info && info.current) || "…")),
					info && info.repo ? h("a", {
						href: info.htmlUrl || ("https://github.com/" + info.repo + "/releases"),
						target: "_blank", rel: "noreferrer", style: S.link,
					}, info.repo) : null,
					info && info.latest ? h("span", { style: hasUpdate ? { ...S.hint, color: "var(--dsw-alias-state-warning-primary, #b26a00)" } : S.hint },
						hasUpdate ? "最新 v" + info.latest : "已是最新") : null,
				),
				h("div", { style: S.row },
					h("button", { style: S.btn(false), disabled: phase !== "", onClick: check }, phase === "check" ? "检查中…" : "检查更新"),
					hasUpdate ? (armed
						? h("button", { style: S.btn(true), disabled: phase !== "", onClick: apply }, phase === "apply" ? "更新中…" : "确认更新到 v" + info.latest)
						: h("button", { style: S.btn(false), disabled: phase !== "", onClick: () => setArmed(true) }, "更新到 v" + info.latest)) : null,
					armed ? h("button", { style: S.link, onClick: () => setArmed(false) }, "取消") : null,
				),
				hasUpdate && info.notes ? h("p", { style: S.hint }, String(info.notes).split("\n").slice(0, 6).join(" · ")) : null,
				err ? h("p", { style: S.err }, err) : null,
				msg ? h("p", { style: S.hint }, msg) : null,
				h("p", { style: S.hint }, "更新来自 GitHub Releases（npm pack 产物），覆盖前会整目录备份；已加载的插件代码需重启 DSH 才会换成新版。"),
			);
		}

		function SettingsPage() {
			const [state, setState] = useState(null);
			const [draft, setDraft] = useState(null);
			const [texts, setTexts] = useState({});
			const [policy, setPolicy] = useState(null);
			const [presetName, setPresetName] = useState("");
			const [applyPresetSel, setApplyPresetSel] = useState("");
			const [error, setError] = useState("");
			const [saved, setSaved] = useState("");
			const [busy, setBusy] = useState(false);
			const dirtyRef = useRef(false);

			const applyState = useCallback((body, force) => {
				setState(body);
				if (body && body.policy) setPolicy(body.policy);
				if (!body || !body.config) return;
				if (!force && dirtyRef.current) return;
				setDraft(body.config);
				setTexts({
					customTerms: (body.config.privmask.customTerms || []).join("\n"),
					preserveValues: (body.config.privmask.preserveValues || []).join("\n"),
				});
				dirtyRef.current = false;
			}, []);

			const load = useCallback(() => {
				api("/state").then(({ ok, body }) => {
					if (ok) { applyState(body, false); setError(""); }
					else setError(body.error || "读取配置失败（" + (body.status || "") + "）");
				}).catch(() => setError("设置接口不可用"));
			}, [applyState]);

			useEffect(() => { load(); }, [load]);
			useEffect(() => {
				const timer = setInterval(() => {
					api("/state").then(({ ok, body }) => { if (ok) applyState(body, false); }).catch(() => {});
				}, 5000);
				return () => clearInterval(timer);
			}, [applyState]);

			const markDirty = () => { dirtyRef.current = true; setSaved(""); };
			const patch = (part) => { markDirty(); setDraft((cur) => (cur ? { ...cur, ...part } : cur)); };
			const patchPrivmask = (part) => {
				markDirty();
				setDraft((cur) => (cur ? { ...cur, privmask: { ...cur.privmask, ...part } } : cur));
			};
			const toggleRule = (id) => {
				markDirty();
				setDraft((cur) => {
					if (!cur) return cur;
					const set = new Set(cur.blockOn || []);
					if (set.has(id)) set.delete(id); else set.add(id);
					return { ...cur, blockOn: [...set] };
				});
			};
			const toggleField = (key) => {
				if (!draft) return;
				patchPrivmask({ [key]: draft.privmask[key] !== true });
			};

			const save = () => {
				if (!draft) return;
				setBusy(true);
				api("/config", {
					method: "POST",
					body: JSON.stringify({
						mode: draft.mode,
						imageMode: draft.imageMode || "smart",
						fileMode: draft.fileMode || "smart",
						blockOnPaths: !!draft.blockOnPaths,
						blockOn: draft.blockOn || [],
						privmask: {
							...draft.privmask,
							customTerms: splitTerms(texts.customTerms),
							preserveValues: splitTerms(texts.preserveValues),
						},
					}),
				}).then(({ ok, body }) => {
					setBusy(false);
					if (ok) {
						dirtyRef.current = false;
						setSaved("已保存，下一次请求生效");
						setError("");
						applyState({ ...(state || {}), ...body }, true);
					} else setError(body.error || "保存失败");
				}).catch(() => { setBusy(false); setError("保存失败"); });
			};

			const policyApi = (action, extra) => api("/policy", {
				method: "POST",
				body: JSON.stringify({ action, ...extra }),
			});

			const refreshPolicy = (body) => {
				if (body && body.policy) { setPolicy(body.policy); setError(""); }
			};

			const savePreset = () => {
				const name = presetName.trim();
				if (!name) { setError("请先输入预设名"); return; }
				if (!draft) return;
				setBusy(true);
				policyApi("save-preset", {
					name,
					config: {
						mode: draft.mode,
						blockOn: draft.blockOn || [],
						blockOnPaths: !!draft.blockOnPaths,
						imageMode: draft.imageMode || "smart",
						fileMode: draft.fileMode || "smart",
						privmask: {
							...draft.privmask,
							customTerms: splitTerms(texts.customTerms),
							preserveValues: splitTerms(texts.preserveValues),
						},
					},
				}).then(({ ok, body }) => {
					setBusy(false);
					if (ok) { refreshPolicy(body); setSaved("预设「" + name + "」已保存"); setPresetName(""); }
					else setError(body.error || "保存预设失败");
				}).catch(() => { setBusy(false); setError("保存预设失败"); });
			};

			const setDefault = (name) => {
				policyApi("set-default", { preset: name || null }).then(({ ok, body }) => {
					if (ok) refreshPolicy(body); else setError(body.error || "设置默认失败");
				}).catch(() => setError("设置默认失败"));
			};

			const deletePreset = (name) => {
				policyApi("delete-preset", { name }).then(({ ok, body }) => {
					if (ok) refreshPolicy(body); else setError(body.error || "删除失败");
				}).catch(() => setError("删除失败"));
			};

			const applyToCurrent = () => {
				if (!policy || !policy.lastSessionId) { setError("还没有活跃会话（先发一条消息再试）"); return; }
				if (!applyPresetSel) { setError("请选择要应用的预设"); return; }
				policyApi("set-override", { sessionId: policy.lastSessionId, preset: applyPresetSel }).then(({ ok, body }) => {
					if (ok) { refreshPolicy(body); setSaved("已应用到当前会话（下一次请求生效）"); }
					else setError(body.error || "应用失败");
				}).catch(() => setError("应用失败"));
			};

			const clearOverride = (sessionId) => {
				policyApi("clear-override", { sessionId }).then(({ ok, body }) => {
					if (ok) refreshPolicy(body); else setError(body.error || "清除失败");
				}).catch(() => setError("清除失败"));
			};

			const stats = (state && state.stats) || {};
			const rules = (state && state.rules) || [];
			const recent = (stats.recent || []).slice(0, 8);
			const fields = (state && state.privmask_fields) || { booleans: [], enums: [], lists: [] };
			const basicFields = fields.booleans.filter((f) => !f.advanced);
			const advancedFields = fields.booleans.filter((f) => f.advanced);

			return h("div", { style: P.page, "data-privacy-guard": "settings" },
				h("div", null,
					h("h3", { style: P.title }, "隐私守卫"),
					h("p", { style: P.sub }, "在唯一云端请求边界（llm/stream）本地检查出站内容：图片先本地 OCR，敏感才转文本；凭据类命中可拦截；PII 由 privmask 占位符遮罩后出境。配置仅存本机，保存后下一次请求生效。"),
				),
				error ? h("p", { style: S.err }, error) : null,
				!draft ? h("p", { style: S.hint }, "正在读取配置…") : null,

				// 运行模式
				draft ? h("div", { style: S.card },
					h("p", { style: S.sectionTitle }, "运行模式"),
					h("div", { style: S.row },
						h("button", { style: S.btn(draft.mode === "shadow"), onClick: () => patch({ mode: "shadow" }) }, "shadow 只记录"),
						h("button", { style: S.btn(draft.mode === "enforce"), onClick: () => patch({ mode: "enforce" }) }, "enforce 拦截"),
						h("span", { style: S.hint }, draft.mode === "enforce" ? "命中即中断整条请求" : "只写审计，不拦请求"),
					),
				) : null,

				// 附件处理
				draft ? h("div", { style: S.card },
					h("p", { style: S.sectionTitle }, "附件与路径"),
					h("div", { style: S.row },
						h("span", { style: S.label }, "图片处理"),
						h("button", { style: S.btn(draft.imageMode === "smart"), onClick: () => patch({ imageMode: "smart" }) }, "智能"),
						h("button", { style: S.btn(draft.imageMode === "always"), onClick: () => patch({ imageMode: "always" }) }, "一律转文本"),
						h("button", { style: S.btn(draft.imageMode === "off"), onClick: () => patch({ imageMode: "off" }) }, "一律移除"),
					),
					h("p", { style: S.hint }, "智能 = 本地 OCR 发现敏感才转文本，否则原图直传"),
					h("div", { style: S.row },
						h("span", { style: S.label }, "文件附件"),
						h("button", { style: S.btn(draft.fileMode === "smart"), onClick: () => patch({ fileMode: "smart" }) }, "智能"),
						h("button", { style: S.btn(draft.fileMode === "always"), onClick: () => patch({ fileMode: "always" }) }, "一律转文本"),
						h("button", { style: S.btn(draft.fileMode === "off"), onClick: () => patch({ fileMode: "off" }) }, "一律移除"),
					),
					h("p", { style: S.hint }, "智能 = 本地抽取 PDF/Office 文本，发现敏感才转文本，否则原文件直传"),
					h("label", { style: S.check },
						h("input", { type: "checkbox", checked: !!draft.blockOnPaths, onChange: (e) => patch({ blockOnPaths: e.target.checked }) }),
						"[REDACTED_STREET_32]（/Users、~ 等）的请求",
					),
				) : null,

				// 拦截规则
				draft ? h("div", { style: S.card },
					h("p", { style: S.sectionTitle }, "拦截类别（mode=enforce 时命中即拦）"),
					h("div", { style: P.grid },
						rules.map(([id, label]) => h("label", { key: id, style: S.check },
							h("input", { type: "checkbox", checked: !!(draft.blockOn || []).includes(id), onChange: () => toggleRule(id) }),
							label,
						)),
					),
				) : null,

				// 策略（预设 + 按会话覆盖）
				policy ? h("div", { style: S.card },
					h("p", { style: S.sectionTitle }, "策略（预设 + 按会话覆盖）"),
					h("p", { style: S.hint }, "守卫扫的是整条请求（当前会话全部历史）。把常用配置存成预设，再按会话套用；命中的会话用覆盖策略，其余回落默认预设/全局配置。"),
					h("div", { style: S.row },
						h("span", { style: S.label }, "默认策略"),
						h("select", {
							style: S.select,
							value: policy.defaultPreset || "",
							onChange: (e) => setDefault(e.target.value || null),
						},
							h("option", { value: "" }, "全局配置（无默认预设）"),
							Object.keys(policy.presets || {}).map((n) => h("option", { key: n, value: n }, n)),
						),
					),
					h("div", { style: S.row },
						h("span", { style: S.label }, "存为预设"),
						h("input", { type: "text", style: { ...S.input, width: 160 }, placeholder: "如「严格 / 宽松」", value: presetName, onChange: (e) => setPresetName(e.target.value) }),
						h("button", { style: S.btn(false), disabled: busy, onClick: savePreset }, busy ? "保存中…" : "保存当前配置"),
					),
					Object.keys(policy.presets || {}).length ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
						Object.entries(policy.presets).map(([n, p]) => h("div", { key: n, style: S.row },
							h("span", { style: { ...S.label, minWidth: 128 } }, n + (policy.defaultPreset === n ? "（默认）" : "")),
							(policy.builtins || []).indexOf(n) >= 0 ? h("span", { style: S.sub }, "内置") : null,
							h("span", { style: S.sub }, presetSummary(p)),
							h("button", { style: S.link, onClick: () => setDefault(n) }, "设为默认"),
							(policy.builtins || []).indexOf(n) >= 0 ? null : h("button", { style: S.link, onClick: () => deletePreset(n) }, "删除"),
						)),
					) : h("p", { style: S.hint }, "还没有预设。先在下方调整好配置，再点「保存当前配置」。" ),
					h("div", { style: S.row },
						h("span", { style: S.label }, "当前会话"),
						h("span", { style: S.sub }, policy.lastSessionId ? shortId(policy.lastSessionId) : "（暂无，先发一条消息）"),
						h("select", { style: S.select, value: applyPresetSel, onChange: (e) => setApplyPresetSel(e.target.value) },
							h("option", { value: "" }, "选择预设…"),
							Object.keys(policy.presets || {}).map((n) => h("option", { key: n, value: n }, n)),
						),
						h("button", { style: S.btn(false), disabled: busy || !policy.lastSessionId || !applyPresetSel, onClick: applyToCurrent }, "应用到当前会话"),
					),
					Object.keys(policy.overrides || {}).length ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
						Object.entries(policy.overrides).map(([sid, ov]) => h("div", { key: sid, style: S.row },
							h("span", { style: { ...S.label, minWidth: 128 } }, shortId(sid)),
							h("span", { style: S.sub }, ov && ov.preset ? ("预设：" + ov.preset) : "内联配置"),
							h("button", { style: S.link, onClick: () => clearOverride(sid) }, "清除"),
						)),
					) : h("p", { style: S.hint }, "还没有会话覆盖。" ),
				) : null,

				// 脱敏规则（privmask）
				draft ? h("div", { style: S.card },
					h("p", { style: S.sectionTitle }, "脱敏规则（privmask）"),
					h("p", { style: S.hint }, "出站内容里的敏感值替换成 [REDACTED_<类别>_<序号>]；姓名等启发式需要上下文，项目名/人名建议写进自定义词表。"),
					basicFields.length ? h(ToggleGrid, { fields: basicFields, draft, onToggle: toggleField }) : null,

					h("div", { style: S.row },
						fields.enums.map((f) => h("label", { key: f.key, style: { display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--dsw-alias-label-primary)" } },
							f.label,
							h("select", {
								style: S.select,
								value: draft.privmask[f.key] || (f.options[0] && f.options[0][0]),
								onChange: (e) => patchPrivmask({ [f.key]: e.target.value }),
							}, f.options.map(([value, text]) => h("option", { key: value, value }, text))),
						)),
					),

					fields.lists.map((f) => h("div", { key: f.key, style: { display: "flex", flexDirection: "column", gap: 4 } },
						h("span", { style: S.label }, f.label),
						h("textarea", {
							style: S.textarea,
							rows: 4,
							placeholder: f.hint,
							value: texts[f.key] || "",
							onChange: (e) => {
								const value = e.target.value;
								markDirty();
								setTexts((cur) => ({ ...cur, [f.key]: value }));
								setDraft((cur) => (cur ? { ...cur, privmask: { ...cur.privmask, [f.key]: splitTerms(value) } } : cur));
							},
						}),
						h("span", { style: S.sub }, f.hint),
					)),

					advancedFields.length ? h("details", null,
						h("summary", { style: { ...S.link, cursor: "pointer" } }, "高级开关（" + advancedFields.length + "）"),
						h("div", { style: { ...P.grid, marginTop: 8 } },
							advancedFields.map((f) => h("label", { key: f.key, style: S.check },
								h("input", { type: "checkbox", checked: draft.privmask[f.key] === true, onChange: () => toggleField(f.key) }),
								h("span", null, f.label, f.hint ? h("span", { style: { ...S.sub, display: "block" } }, f.hint) : null),
							)),
						),
					) : null,
				) : null,

				// 保存
				draft ? h("div", { style: S.row },
					h("button", { style: S.btn(true), disabled: busy, onClick: save }, busy ? "保存中…" : "保存配置"),
					h("button", { style: S.link, onClick: load }, "重新读取"),
					saved ? h("span", { style: S.hint }, saved) : null,
				) : null,

				// 统计与审计
				state ? h("div", { style: S.card },
					h("p", { style: S.sectionTitle }, "统计"),
					h("p", { style: S.hint }, "检查请求 " + (stats.total || 0) + " · 拦截 " + (stats.blocked || 0) + " · 图片 OCR " + (stats.images || 0) + " · privmask 事件 " + (stats.privmask_events || 0)),
					recent.length ? h("table", { style: S.table },
						h("thead", null, h("tr", null,
							["时间", "类型", "决策", "模型", "字节 / 字段"].map((c) => h("th", { key: c, style: { ...S.td, textAlign: "left", color: "var(--dsw-alias-label-tertiary)" } }, c)),
						)),
						h("tbody", null, recent.map((r, i) => h("tr", { key: i },
							h("td", { style: S.td }, String(r.ts || "").replace("T", " ").slice(5, 19)),
							h("td", { style: S.td }, r.event || ""),
							h("td", { style: S.td }, r.decision || ""),
							h("td", { style: S.td }, r.model || ""),
							h("td", { style: S.td }, String(r.bytes || r.media || "")),
						))),
					) : h("p", { style: S.hint }, "暂时没有审计记录。"),
					h("p", { style: S.hint }, "审计日志：" + (state.log_path || "")),
				) : null,

				// 插件更新（检查 GitHub Releases / 一键更新）
				h(UpdateCard),
			);
		}

		// ---- 会话策略 chip：放在 composer 工具行 / New Session 行，仿「当前会话权限」----
		// 选完立刻写 ~/.dsh/privacy-guard.policy.json 的会话覆盖，守卫每一次请求都会重读。
		function PolicyChip(props) {
			const injected = props && (typeof props.sessionId === "string" ? props.sessionId
				: (props.session && props.session.id) || (props.session && props.session.key) || "");
			const [state, setState] = useState(null);
			const [open, setOpen] = useState(false);
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const btnRef = useRef(null);
			const menuRef = useRef(null);

			const refresh = useCallback(() => {
				api("/state").then(({ ok, body }) => { if (ok) setState(body); }).catch(() => {});
			}, []);
			useEffect(() => { refresh(); }, [refresh]);

			// 菜单打开时轻量刷新，关掉就不轮询，避免打扰 composer。
			useEffect(() => {
				if (!open) return undefined;
				const timer = setInterval(refresh, 8000);
				return () => clearInterval(timer);
			}, [open, refresh]);

			useEffect(() => {
				if (!open) return undefined;
				const onDown = (event) => {
					if (menuRef.current && menuRef.current.contains(event.target)) return;
					if (btnRef.current && btnRef.current.contains(event.target)) return;
					setOpen(false);
				};
				const onKey = (event) => { if (event.key === "Escape") setOpen(false); };
				document.addEventListener("mousedown", onDown, true);
				document.addEventListener("keydown", onKey);
				return () => {
					document.removeEventListener("mousedown", onDown, true);
					document.removeEventListener("keydown", onKey);
				};
			}, [open]);

			const policy = (state && state.policy) || null;
			const sid = injected || (policy && policy.lastSessionId) || "";
			// 点击时以「实际在操作的会话」为准：inject 传的 > uiSession 当前会话 > lastSessionId。
			const targetId = () => injected || liveSessionId() || sid;
			const override = policy && policy.overrides ? policy.overrides[sid] : null;
			const label = override
				? (override.preset || "自定义")
				: (policy && policy.defaultPreset) || "标准";

			const post = (payload) => {
				setBusy(true);
				setError("");
				api("/policy", { method: "POST", body: JSON.stringify(payload) }).then(({ ok, body }) => {
					setBusy(false);
					if (ok) setState((cur) => (cur ? { ...cur, policy: body.policy } : cur));
					else setError(body.error || "设置失败");
				}).catch(() => { setBusy(false); setError("设置失败"); });
			};
			const choosePreset = (presetName) => {
				const target = targetId();
				if (!target) { setError("还没有活跃会话，先发一条消息"); return; }
				setOpen(false);
				post({ action: "set-override", sessionId: target, preset: presetName });
			};
			const followGlobal = () => {
				const target = targetId();
				if (!target) return;
				setOpen(false);
				post({ action: "clear-override", sessionId: target });
			};

			let menu = null;
			if (open && btnRef.current) {
				const rect = btnRef.current.getBoundingClientRect();
				const presets = (policy && policy.presets) || {};
				const builtins = (policy && policy.builtins) || [];
				const names = Object.keys(presets);
				menu = h("div", {
					ref: menuRef,
					style: {
						...S.menu,
						left: Math.max(8, Math.round(rect.left)),
						bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 6)),
					},
				},
					h("div", { style: { ...S.sub, padding: "2px 8px" } },
						sid ? ("本会话 " + shortId(sid)) : "还没有活跃会话"),
					names.map((name) => h("button", {
						key: name,
						type: "button",
						style: { ...S.menuItem, ...(override && override.preset === name ? S.menuItemOn : null) },
						onClick: () => choosePreset(name),
					},
						h("span", null, name + (builtins.indexOf(name) >= 0 ? " ·内置" : "")),
						h("span", { style: S.sub }, presetSummary(presets[name])),
					)),
					h("button", {
						type: "button",
						style: { ...S.menuItem, marginTop: 4, borderTop: "0.5px solid var(--dsw-alias-border-l3)", borderRadius: 0 },
						onClick: followGlobal,
					}, "跟随全局", h("span", { style: S.sub }, "清除本会话覆盖")),
					error ? h("div", { style: { ...S.err, padding: "2px 8px" } }, error) : null,
				);
			}

			return h("span", { style: { display: "inline-flex", alignItems: "center" } },
				h("button", {
					ref: btnRef,
					type: "button",
					disabled: busy,
					title: "隐私守卫：本会话策略（点击切换）",
					style: S.chip,
					onClick: () => setOpen((value) => !value),
				},
					h(ShieldIcon, { size: 13 }),
					h("span", null, label),
					h("span", { style: { fontSize: 9, opacity: 0.55, marginLeft: 1 } }, "▾"),
				),
				menu,
			);
		}

		// ---- 侧栏图标：盾牌（与 section id 对应，不注册则回退成默认齿轮）----
		function ShieldIcon(props) {
			const size = props && typeof props.size === "number" ? props.size : 16;
			return h("svg", {
				xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 16 16",
				width: size, height: size, fill: "none",
				stroke: "currentColor", strokeWidth: 1.2, "aria-hidden": "true", focusable: "false",
			},
				h("path", { d: "M8 1.8 13 3.7v4.2c0 3.1-2.1 5.3-5 6.3-2.9-1-5-3.2-5-6.3V3.7z" }),
				h("path", { d: "M5.9 7.9l1.5 1.5 2.8-3" }),
			);
		}

		const inject = ["slots"];
		function render(ownerProps) {
			if (ownerProps && ownerProps.view === "summary") return null;
			return h(Card, {});
		}
		function apply(ctx) {
			// 可选依赖：uiSession 提供「当前在看的会话」。拿不到也不影响其它功能。
			if (typeof ctx.inject === "function") ctx.inject(["uiSession"], (scope) => {
				liveSessionId = () => {
					try {
						const adapter = scope.uiSession && scope.uiSession.adapter;
						const value = adapter && adapter.current && adapter.current.value;
						const key = value && value.key;
						return typeof key === "string" && key ? key : null;
					} catch {
						return null;
					}
				};
			});
			// 插件行详情（Plugins 页 row 详情）
			ctx.slots.inject("plugins.row.config", () => {
				return ctx.slots.register({ name: "plugins.row.config", key: "dsh-privacy-guard#privacy-guard", locale: "privacy-guard" }, render);
			});
			// bundle 详情页（PackageDetail）
			ctx.slots.inject("plugins.bundle.config", () => {
				return ctx.slots.register({ name: "plugins.bundle.config", key: "dsh-privacy-guard", locale: "privacy-guard" }, render);
			});
			// 设置页侧栏条目（设置 → 隐私守卫）
			ctx.slots.inject("settings.section", () => {
				return ctx.slots.register({ name: "settings.section", id: "privacy-guard", order: 60, label: () => "隐私守卫", locale: "privacy-guard" }, SettingsPage);
			});
			// 侧栏图标（按 section id 匹配）
			ctx.slots.inject("settings.section.icon", () => {
				return ctx.slots.register({ name: "settings.section.icon", id: "privacy-guard", order: 60, label: () => "隐私守卫", locale: "privacy-guard" }, ShieldIcon);
			});
			// composer 工具行（红框②：权限/工作区与模型选择器之间）
			ctx.slots.inject("conversation.input.left", () => {
				return ctx.slots.register({
					name: "conversation.input.left",
					id: "privacy-guard-policy",
					order: 40,
					locale: "privacy-guard",
					inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : (sessionId && sessionId.id) }),
				}, PolicyChip);
			});
		}

		return { inject, apply, __privacyGuardClient: true };
	},
});
