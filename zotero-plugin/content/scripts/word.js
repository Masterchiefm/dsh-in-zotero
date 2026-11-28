// dsh-in-zotero — headless 引文格式化通道：给 dsh 的 Word 读写工具提供
// 「引文域代码 + 格式化文本 + 书目」的生成服务。
//
// 不经过任何文档协议：直接用 Zotero 自带的 citeproc 引擎（与 quickCopy 拖拽
// 格式化同一通道），按 integration.js 的序列化形态产出可嵌入 .docx 的域代码：
//   引文  ADDIN ZOTERO_ITEM CSL_CITATION {…}   书目  ADDIN ZOTERO_BIBL {…} CSL_BIBLIOGRAPHY
// 关键事实（全部核自本机 Zotero 的 omni.ja，见仓库 AGENTS.md）：
//   - Zotero.Style.prototype.getCiteProc(locale, format, {cache}) 是公开形态的
//     headless 入口（style.js:769），quickCopy.js:281 起就是现成范例。
//   - processCitationCluster 逐条推进（按文档序），返回值里含**所有**文本发生变化
//     的簇（含回溯修改的早前簇）——跨引文消歧（2020a/2020b）靠它，integration.js
//     的 _updateCitations（2266-2310）就是这么做的。
//   - 域 JSON 的确切形态 = Zotero.Integration.Citation.prototype.toJSON
//     （integration.js:3476-3520）：citationID + properties{formattedCitation,
//     plainCitation, noteIndex} + citationItems[{id, uris, itemData, locator…}]
//     + schema；formattedCitation 与 plainCitation 必须放真实渲染文本——刷新时
//     Zotero 拿它们与文档可见文字比对判断「用户是否手改过引文」。
//   - 引擎要关 wrap_url_and_doi（integration.js:2002-2004），否则 URL/DOI 会被
//     包成 <a>，与文档侧的纯文本比对错位。
//   - 书目段落格式参数 = Zotero.Cite.getBibliographyFormatParameters(bib)
//     （cite.js:161-182，twips）——写 docx 段落属性时原样使用。
//   - note（脚注/尾注）类样式 V1 不支持（域要进 footnotes.xml），明确报错。

DSH.Word = (() => {
	const { log } = DSH.Util

	const PREFIX = '/dsh-bridge/'
	const TOKEN_HEADER = 'x-dsh-in-zotero-token'
	// Zotero 落盘域的固定 schema 字符串（integration.js:3518）
	const SCHEMA = 'https://github.com/citation-style-language/schema/raw/master/csl-citation.json'

	function token() {
		return DSH.Sidecar.bridgeToken()
	}

	// ---------------------------------------------------------------- 小工具

	/** HTML → 纯文本（citeproc 生成的 html 只含简单标签，标签剥离 + 实体解码即可；
	 * 与 docx 侧 htmlruns.js 从同一份 html 推出的可见文字逐字一致）。 */
	function htmlToText(html) {
		const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0' }
		return String(html ?? '')
			.replace(/<(?:script|style)[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
			.replace(/<[^>]+>/g, '')
			.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
				if (body[0] === '#') {
					const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
					return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
				}
				return entities[body] === undefined ? whole : entities[body]
			})
	}

	function xmlAttr(value) {
		return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
	}

	/** 题名防错比对：规范化后全等或互为包含（容忍省略副标题/大小写/标点差异）。 */
	function titleMatches(expected, actual) {
		const norm = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
		const a = norm(expected)
		const b = norm(actual)
		if (!a || !b) return false
		return a === b || (a.length >= 8 && b.includes(a)) || (b.length >= 8 && a.includes(b))
	}

	/** 从既有域代码里取 CSL_CITATION JSON（兼容带/不带 ADDIN ZOTERO_ 前缀）。 */
	function parseStoredCode(code) {
		const s = String(code ?? '').trim()
		const wire = s.indexOf('ADDIN ZOTERO_') === 0 ? s.slice('ADDIN ZOTERO_'.length) : s
		if (!/^(ITEM|CITATION)\s/.test(wire)) return null
		const start = wire.indexOf('{')
		const end = wire.lastIndexOf('}')
		if (start < 0 || end <= start) return null
		try {
			const json = JSON.parse(wire.slice(start, end + 1))
			return Array.isArray(json.citationItems) ? json : null
		}
		catch {
			return null
		}
	}

	// ---------------------------------------------------------------- 样式与引擎

	/** 默认样式：quickCopy 书目样式 → APA → 第一个带书目的 in-text 样式。
	 * 候选必须是 in-text 类（note 类要进脚注，V1 不支持）且带书目。 */
	function defaultStyleId() {
		const candidates = []
		const quickCopy = String(Zotero.Prefs.get('export.quickCopy.setting') ?? '')
		const m = /^bibliography(?:\/[a-z]+)?=(.+)$/i.exec(quickCopy)
		if (m) candidates.push(m[1])
		candidates.push('http://www.zotero.org/styles/apa')
		for (const id of candidates) {
			const style = Zotero.Styles.get(id)
			if (style && style.class !== 'note' && style.hasBibliography) return id
		}
		const visible = Zotero.Styles.getVisible().filter((s) => s.class !== 'note' && s.hasBibliography)
		return visible.length ? visible[0].styleID : null
	}

	/** 解析样式 + locale（不建引擎）。失败抛带 code 的错。 */
	async function resolveStyle({ styleId, locale } = {}) {
		await Zotero.Styles.init()
		let style
		if (styleId) {
			style = Zotero.Styles.get(String(styleId))
			if (!style) {
				const visible = Zotero.Styles.getVisible().slice(0, 8).map((s) => s.styleID)
				throw Object.assign(new Error(`没有安装引文样式「${styleId}」。可用 zotero_word_styles 查看已安装样式；已装样式如：${visible.join('、')}`), { code: 'word/no-style' })
			}
		}
		else {
			const fallback = defaultStyleId()
			if (!fallback) throw Object.assign(new Error('没有可用的引文样式（Zotero 样式管理器里至少需要安装一个 in-text 样式）'), { code: 'word/no-style' })
			style = Zotero.Styles.get(fallback)
		}
		if (style.class === 'note') {
			throw Object.assign(new Error(`样式「${style.title}」是脚注/尾注类样式（引文要放进脚注），本工具暂不支持；请改用 in-text 类样式（如 APA、GB/T 7714 numeric 等）或先用样式管理器安装一个`), { code: 'word/note-style' })
		}
		const wanted = locale || style.effectiveLocale || Zotero.Prefs.get('export.quickCopy.locale') || Zotero.locale || 'en-US'
		let resolved = wanted
		try {
			resolved = Zotero.Styles.resolveLocale(wanted) || wanted
		}
		catch (e) { /* 保持原值，getCiteProc 内部还有兜底 */ }
		return { style, locale: resolved }
	}

	/**
	 * 一次格式化会话：引文簇（按文档序）→ 每簇 {code, html, text}，可选书目。
	 * @param {{styleId?: string, locale?: string, bibliography?: boolean,
	 *   citations?: Array<Array<object>>}} payload
	 * 簇内每项：{id: 条目数字 id, locator?, label?, prefix?, suffix?, suppressAuthor?}
	 * 或 {code: 既有域代码（刷新），其余字段覆盖既有值}。
	 */
	async function format(payload = {}) {
		const t0 = Date.now()
		const clustersIn = Array.isArray(payload.citations) ? payload.citations : []
		const wantBibliography = payload.bibliography === true
		const { style, locale } = await resolveStyle(payload)
		const ajabb = Zotero.Prefs.get('cite.automaticJournalAbbreviations') !== false

		// --- 解析各簇：spec → {citationID, items, unresolvable?} -----------------
		// 既有条目查不到（被删/不是普通条目）、或传入 title 与文库实际题名对不上
		// 的簇原样跳过：文本保持不动、如实回报，绝不悄悄写一条可能引错的域。
		// 刷新簇（{code}）里的一条域代码可能含多条 citationItems（同一位点引
		// 多篇），必须整组展开。
		const clusters = clustersIn.map((specs, index) => {
			const list = Array.isArray(specs) ? specs : [specs]
			const source = list.length && typeof list[0]?.code === 'string' ? parseStoredCode(list[0].code) : null
			const citationID = source?.citationID || Zotero.Utilities.randomString()
			const pick = (spec, prior = {}) => ({
				id: Number(spec.id ?? prior.id),
				// title 是 sidecar 侧带来的防错校验字段（LLM 认定的题名），不进域 JSON
				title: source ? undefined : (spec.title === undefined ? undefined : String(spec.title)),
				locator: spec.locator ?? prior.locator ?? undefined,
				label: spec.label ?? prior.label ?? undefined,
				prefix: spec.prefix ?? prior.prefix ?? undefined,
				suffix: spec.suffix ?? prior.suffix ?? undefined,
				'suppress-author': spec.suppressAuthor ?? prior['suppress-author'] ?? undefined,
			})
			const items = source
				? source.citationItems.map((ci) => pick({}, ci))
				: list.map((spec) => pick(spec))
			const problems = []
			const usable = items.filter((it) => {
				const item = Number.isInteger(it.id) && it.id > 0 ? Zotero.Items.get(it.id) : null
				if (!item || !item.isRegularItem()) {
					problems.push(`条目 id ${it.id} 不在文库中或不是可引用的普通条目`)
					return false
				}
				if (it.title !== undefined && !titleMatches(it.title, item.getField('title'))) {
					problems.push(`条目 id ${it.id} 的实际题名是《${String(item.getField('title') ?? '').slice(0, 80)}》，与传入的 title《${String(it.title).slice(0, 80)}》不符——请用 zotero_search 重新确认后再写`)
					return false
				}
				return true
			})
			const storedText = source?.properties?.plainCitation ?? ''
			return {
				index,
				citationID,
				items: usable,
				unresolvable: problems.length > 0,
				reasons: problems,
				storedText,
			}
		})

		// --- 装载条目（引擎与后续 retrieveItem 都要数据已加载）--------------------
		const allIds = [...new Set(clusters.filter((c) => !c.unresolvable).flatMap((c) => c.items.map((it) => it.id)))]
		const itemsById = new Map()
		for (const id of allIds) {
			const item = Zotero.Items.get(id)
			try {
				await item.loadAllData()
			}
			catch (e) {
				log(`word.format: loadAllData failed for item ${id}`, e?.message ?? e)
			}
			itemsById.set(id, item)
		}

		// --- 建引擎（放在所有 await 之后：缓存引擎的清空是同步边界）----------------
		const engine = style.getCiteProc(locale, 'html', { cache: true, automaticJournalAbbreviations: ajabb })
		try {
			engine.opt.development_extensions.wrap_url_and_doi = false
		}
		catch (e) { /* 老引擎没有这个开关也无妨 */ }
		engine.updateItems(allIds)

		const texts = new Array(clusters.length).fill(undefined)
		const pre = [] // [[citationID, noteIndex], ...]——processCitationCluster 的前文
		for (const cluster of clusters) {
			if (cluster.unresolvable) continue
			const citation = {
				citationID: cluster.citationID,
				properties: { noteIndex: 0 },
				citationItems: cluster.items.map((it) => ({
					id: it.id,
					...(it.locator !== undefined ? { locator: String(it.locator) } : {}),
					...(it.label ? { label: it.label } : {}),
					...(it.prefix ? { prefix: it.prefix } : {}),
					...(it.suffix ? { suffix: it.suffix } : {}),
					...(it['suppress-author'] ? { 'suppress-author': true } : {}),
				})),
			}
			if (typeof engine.processCitationCluster === 'function') {
				// citeproc-js 主路径：返回值覆盖所有文本变化的簇（含回溯修改的早前簇）
				const [, newCitations] = engine.processCitationCluster(citation, pre.slice(), [])
				for (const [idx, text] of newCitations) texts[idx] = text
			}
			else {
				// citeproc-rs 引擎等异常形态：逐条预览（无跨引文回溯消歧）
				texts[cluster.index] = engine.previewCitationCluster(citation, pre.slice(), [], 'html')
			}
			pre.push([cluster.citationID, 0])
		}

		// --- 组装每簇的域代码 ------------------------------------------------------
		const outClusters = clusters.map((cluster) => {
			if (cluster.unresolvable) {
				return {
					skipped: true,
					reason: cluster.reasons.join('；'),
					text: cluster.storedText,
					items: cluster.items.map((it) => ({ id: it.id, title: undefined })),
				}
			}
			const html = texts[cluster.index] ?? ''
			const plain = htmlToText(html)
			const codeJson = {
				citationID: cluster.citationID,
				properties: { formattedCitation: html, plainCitation: plain, noteIndex: 0 },
				citationItems: cluster.items.map((it) => {
					const item = itemsById.get(it.id)
					const entry = {
						id: it.id,
						uris: [Zotero.URI.getItemURI(item)],
						itemData: engine.sys.retrieveItem(it.id),
					}
					if (it.locator !== undefined) entry.locator = String(it.locator)
					if (it.label) entry.label = it.label
					if (it.prefix) entry.prefix = it.prefix
					if (it.suffix) entry.suffix = it.suffix
					if (it['suppress-author']) entry['suppress-author'] = true
					return entry
				}),
				schema: SCHEMA,
			}
			return {
				skipped: false,
				code: ` ADDIN ZOTERO_ITEM CSL_CITATION ${JSON.stringify(codeJson)} `,
				html,
				text: plain,
				items: cluster.items.map((it) => ({
					id: it.id,
					title: itemsById.get(it.id)?.getField('title') ?? undefined,
				})),
			}
		})

		// --- 书目 ------------------------------------------------------------------
		// 书目只覆盖注册进引擎的条目（updateItems 的 id 集）：citations 为空时
		// 注册表为空、makeBibliography 必然产出空表——如实带回原因，绝不静默
		// 返回 null 让文档只落一个书目标题段（0.1.26 实弹事故）。
		let bibliography = null
		let bibliographyReason
		if (wantBibliography) {
			const bib = engine.makeBibliography()
			if (bib && Array.isArray(bib[1]) && bib[1].length) {
				const html = bib[0].bibstart + bib[1].join('') + bib[0].bibend
				// 段落格式参数（twips）——cite.js getBibliographyFormatParameters
				const bibStyle = Zotero.Cite.getBibliographyFormatParameters(bib)
				bibliography = {
					code: ` ADDIN ZOTERO_BIBL ${JSON.stringify({ uncited: [], omitted: [], custom: [] })} CSL_BIBLIOGRAPHY `,
					html,
					text: htmlToText(html),
					style: {
						indent: bibStyle.indent ?? 0,
						firstLineIndent: bibStyle.firstLineIndent ?? 0,
						lineSpacing: bibStyle.lineSpacing ?? 240,
						entrySpacing: bibStyle.entrySpacing ?? 0,
						tabStops: Array.isArray(bibStyle.tabStops) ? bibStyle.tabStops : [],
						tabStopsCount: Array.isArray(bibStyle.tabStops) ? bibStyle.tabStops.length : 0,
					},
				}
			}
			else {
				bibliographyReason = allIds.length === 0
					? '格式化会话没有任何引文条目（citations 为空），书目引擎注册表为空'
					: 'makeBibliography() 未产出任何条目（条目可能都不是可进书目的类型）'
			}
		}

		// --- 文档偏好（XML v3，落 docProps/custom.xml 的 ZOTERO_PREF_1..N——与 Word
		// 原生插件落盘形态逐字节同构，真实论文即此形态；Zotero 集成端与 WPS 加载项
		// 都兼容读；**绝不碰 customXml/* 部件**，那是 Word 原生引文功能的地盘）--------
		const hasBib = style.hasBibliography === true
		// bibliographyStyleHasBeenSet 只在真的写入了带格式参数的书目段落时为真
		//（Word 版用它决定要不要重复下发段落格式，保留用户自定义的 Bibliography 样式）
		const bibSet = !!bibliography
		const sessionID = Zotero.Utilities.randomString()
		const prefsXml = `<data data-version="3" zotero-version="${xmlAttr(Zotero.version)}">`
			+ `<session id="${xmlAttr(sessionID)}"/>`
			+ `<style id="${xmlAttr(style.styleID)}"${locale ? ` locale="${xmlAttr(locale)}"` : ''} hasBibliography="${hasBib ? 1 : 0}" bibliographyStyleHasBeenSet="${bibSet ? 1 : 0}"/>`
			+ '<prefs><pref name="fieldType" value="Field"/><pref name="noteType" value="0"/>'
			+ (ajabb ? '<pref name="automaticJournalAbbreviations" value="true"/>' : '')
			+ '</prefs></data>'

		log(`word.format: ${clusters.length} clusters, style=${style.styleID}, locale=${locale}, bib=${bibliography ? 'yes' : 'no'} (${Date.now() - t0}ms)`)
		return {
			ok: true,
			styleId: style.styleID,
			styleTitle: style.title,
			locale,
			noteStyle: false,
			clusters: outClusters,
			bibliography,
			bibliographyReason,
			prefs: { xml: prefsXml },
		}
	}

	/** 已安装样式清单 + 当前默认。 */
	async function listStyles() {
		await Zotero.Styles.init()
		const styles = Zotero.Styles.getVisible().map((s) => ({
			id: s.styleID,
			title: s.title,
			class: s.class,
			hasBibliography: s.hasBibliography === true,
		}))
		const defaultId = defaultStyleId()
		let defaultLocale = null
		if (defaultId) {
			try {
				defaultLocale = (await resolveStyle({ styleId: defaultId })).locale
			}
			catch (e) { /* 默认样式解析不出（如 note 类）不影响清单本身 */ }
		}
		return {
			ok: true,
			default: { styleId: defaultId, locale: defaultLocale },
			count: styles.length,
			styles,
		}
	}

	// ---------------------------------------------------------------- 端点注册

	function endpoint(handler) {
		const e = function () {}
		e.prototype = {
			supportedMethods: ['POST'],
			supportedDataTypes: ['application/json'],
			init: async ({ headers, data }) => {
				const provided = headers?.[TOKEN_HEADER]
				if (!provided || provided !== token()) {
					Zotero.debug('dsh-in-zotero: word bridge call with bad token')
					return [403, 'application/json', JSON.stringify({ ok: false, error: { code: 'zotero/bad-token', message: 'invalid bridge token' } })]
				}
				try {
					const result = await handler((data && typeof data === 'object') ? data : {})
					return [200, 'application/json', JSON.stringify(result)]
				}
				catch (e) {
					log(`word bridge op failed`, e?.message ?? e, (e?.stack ?? '').slice(0, 400))
					return [400, 'application/json', JSON.stringify({
						ok: false,
						error: { code: e?.code ?? 'zotero/error', message: e?.message ?? String(e) },
					})]
				}
			},
		}
		return e
	}

	const ENDPOINTS = {
		'word.styles': () => listStyles(),
		'word.format': (payload) => format(payload),
	}

	function register() {
		unregister()
		for (const [name, handler] of Object.entries(ENDPOINTS)) {
			Zotero.Server.Endpoints[PREFIX + name] = endpoint(handler)
		}
		log(`word endpoints registered (${Object.keys(ENDPOINTS).length} ops)`)
	}

	function unregister() {
		for (const name of Object.keys(ENDPOINTS)) {
			delete Zotero.Server.Endpoints[PREFIX + name]
		}
	}

	return { register, unregister, format, listStyles, _internals: { htmlToText, parseStoredCode, defaultStyleId, titleMatches } }
})();
