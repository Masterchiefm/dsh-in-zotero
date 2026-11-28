// Word 读写工具的编排层：blocks DSL → 引文格式化（Zotero 桥 word.format）→
// docx 装配（docx.js）→ 落盘。引文一律以 Zotero 实时引文域写入，文档末尾按需
// 生成「参考文献列表」书目域——之后在 Word/WPS 里刷新、换样式都与原生插件互通。
//
// Node ≥24.9, no dependencies.

import fs from 'node:fs'
import path from 'node:path'
import { call } from '../zoteroClient.js'
import {
	WordDocument,
	bibliographyParagraphsXml,
	citationFieldRunsXml,
	pprXml,
	textRunXml,
} from './docx.js'
import { compileHtml, runsXml } from './htmlruns.js'

const MAX_FILE_BYTES = 80 * 1024 * 1024
const BIBLIOGRAPHY_TITLE = '参考文献列表'

function asError(error, fallbackCode) {
	if (error && error.code) throw error
	const err = new Error(String(error?.message ?? error))
	err.code = fallbackCode ?? 'word/error'
	throw err
}

function resolvePath(p) {
	const value = String(p ?? '').trim()
	if (!value) throw Object.assign(new Error('缺少文件路径 path'), { code: 'word/invalid' })
	return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value)
}

function normalizeExt(p) {
	if (!/\.docx$/i.test(p)) {
		throw Object.assign(new Error('只支持 .docx 文件（老式 .doc 请先在 Word/WPS 里另存为 .docx）'), { code: 'word/invalid' })
	}
	return p
}

// ---------------------------------------------------------------- blocks DSL

const BLOCK_STRUCTURE_HINT = 'paragraph 块只有 text 或 runs，绝不能再嵌套 blocks；runs 是平铺数组 [{text,bold?,italic?} | {cite:[{id,title}]}]'

function invalidBlock(message) {
	return Object.assign(new Error(`${message}。正确结构：${BLOCK_STRUCTURE_HINT}`), { code: 'word/invalid' })
}

/** 从 blocks 里收集引文簇（按文档序），并把段落规整成统一形态。（导出供离线测试） */
export function planBlocks(blocks) {
	if (!Array.isArray(blocks) || blocks.length === 0) {
		throw Object.assign(new Error('blocks 不能为空：至少要有 title/heading/paragraph/bibliography 之一'), { code: 'word/invalid' })
	}
	const plan = []
	const clusters = []
	let wantsBibliography = false
	for (const block of blocks) {
		const type = String(block?.type ?? '')
		// 历史事故：agent 在段落里嵌套了一层 blocks（正确字段是 runs），旧版静默丢弃
		// 全部正文只留下标题还报 ok。这里对一切可疑结构宁可报错也不猜。
		if (block?.blocks !== undefined) {
			throw invalidBlock(`${type || '未知'} 块里出现了嵌套的 blocks 字段（内容会丢失）`)
		}
		if (type === 'bibliography') {
			wantsBibliography = true
			plan.push({ kind: 'bibliography', title: block.title, titleLevel: block.titleLevel })
			continue
		}
		if (type === 'title' || type === 'heading') {
			const text = String(block.text ?? '').trim()
			if (!text) throw Object.assign(new Error(`${type} 块缺少 text`), { code: 'word/invalid' })
			plan.push({ kind: 'paragraph', style: type === 'title' ? 'Title' : `Heading${Math.min(Math.max(Number(block.level) || 1, 1), 4)}`, runs: [{ text }] })
			continue
		}
		if (type === 'paragraph') {
			const runs = Array.isArray(block.runs) && block.runs.length
				? block.runs
				: [{ text: String(block.text ?? '') }]
			if (block.text !== undefined && Array.isArray(block.runs)) {
				throw invalidBlock('paragraph 块同时带了 text 和 runs（text 会被丢弃）——二选一')
			}
			const normalized = runs.map((run, i) => {
				if (typeof run === 'string') return { text: run }
				if (!run || typeof run !== 'object') {
					throw invalidBlock(`paragraph 块 runs[${i}] 不是对象也不是字符串`)
				}
				if (run.cite !== undefined) {
					if (!Array.isArray(run.cite) || run.cite.length === 0) {
						throw invalidBlock(`paragraph 块 runs[${i}] 的 cite 必须是非空数组 [{id,title}]`)
					}
					const clusterIndex = clusters.length
					clusters.push(run.cite.map((spec) => typeof spec === 'object'
						? {
							id: Number(spec.id),
							title: spec.title === undefined ? undefined : String(spec.title),
							locator: spec.locator,
							label: spec.label,
							prefix: spec.prefix,
							suffix: spec.suffix,
							suppressAuthor: spec.suppressAuthor,
						}
						: { id: Number(spec) }))
					return { cite: clusterIndex }
				}
				if (run.text === undefined) {
					throw invalidBlock(`paragraph 块 runs[${i}] 既没有 text 也没有 cite：合法形态是 {text,bold?,italic?} 或 {cite:[{id,title}]}`)
				}
				return { text: String(run.text ?? ''), bold: run.bold === true, italic: run.italic === true }
			})
			plan.push({ kind: 'paragraph', style: block.style ?? 'Normal', runs: normalized })
			continue
		}
		throw Object.assign(new Error(`不认识的块类型「${type}」：可用 title / heading / paragraph / bibliography`), { code: 'word/invalid' })
	}
	return { plan, clusters, wantsBibliography }
}

/** 单条引文簇的格式化 HTML → 段内 run XML（引文是行内域，正常只有一段）。 */
function citationRunsXml(html) {
	const { paragraphs } = compileHtml(String(html ?? ''), {})
	if (!paragraphs.length) return textRunXml('')
	return runsXml(paragraphs.flatMap((p) => p.atoms))
}

/** 引文段落 XML：普通 run + 引文域 run 混排。 */
function paragraphXml(block, format) {
	const runsParts = []
	for (const run of block.runs) {
		if (run.cite !== undefined) {
			const out = format?.clusters?.[run.cite]
			if (!out || out.skipped) {
				// 没格式化出来的引文（条目已删等）：落成占位文字并如实上报
				runsParts.push(textRunXml('[引文缺失]'))
				continue
			}
			runsParts.push(citationFieldRunsXml(out.code, citationRunsXml(out.html)))
		}
		else {
			const fmt = {}
			if (run.bold) fmt.bold = true
			if (run.italic) fmt.italic = true
			runsParts.push(textRunXml(run.text, fmt))
		}
	}
	return `<w:p>${pprXml({ style: block.style === 'Normal' ? undefined : block.style })}${runsParts.join('')}</w:p>`
}

/** 书目块 XML（标题段 + 书目域跨段结果）。返回 {parts, entries}。 */
function bibliographyXml(block, format) {
	const parts = []
	const title = String(block.title ?? '').trim() || BIBLIOGRAPHY_TITLE
	const titleLevel = Math.min(Math.max(Number(block.titleLevel) || 1, 1), 4)
	parts.push(`<w:p>${pprXml({ style: `Heading${titleLevel}` })}${textRunXml(title)}</w:p>`)
	const bib = format?.bibliography
	if (!bib) return { parts, entries: 0 }
	return { parts: parts.concat(bibliographyFieldXml(bib)), entries: paragraphCount(bib) }
}

/** 书目域的段落 XML（跨段结果 + Bibliography 段落格式）。 */
function bibliographyFieldXml(bib) {
	const { paragraphs } = compileHtml(bib.html, { tabCount: bib.style.tabStopsCount })
	const entries = paragraphs.map((p) => ({ runsXml: p.runsXml }))
	return bibliographyParagraphsXml(bib.code, entries, bibliographyPpr(bib.style))
}

function bibliographyPpr(style) {
	const ind = { left: style.indent || undefined }
	if (style.firstLineIndent > 0) ind.firstLine = style.firstLineIndent
	if (style.firstLineIndent < 0) ind.hanging = -style.firstLineIndent
	return {
		style: 'Bibliography',
		ind,
		tabs: style.tabStops,
		spacing: { line: style.lineSpacing, after: style.entrySpacing },
	}
}

function paragraphCount(bib) {
	const { paragraphs } = compileHtml(bib.html, { tabCount: bib.style.tabStopsCount })
	return paragraphs.length
}

/**
 * 书目域只覆盖「格式化会话里注册进 citeproc 引擎」的条目（word.format 里
 * updateItems 的 id 集）。append 一个 bibliography 块时该块自身没有引文簇，
 * citations 为空 → 引擎注册表为空 → makeBibliography 产出空表 → 文档里只落
 * 了一个「参考文献列表」标题段（0.1.26 实弹事故，此前被静默吞掉）。因此凡
 * op 想要书目，就把文档里**已有的引文域代码**追加到簇表尾部：assemble 只按
 * run.cite 的下标取前 op 簇，追加的簇只负责把条目注册进引擎，不写入文档。
 * （导出供离线测试）
 */
export function withExistingCitationsForBibliography(clusters, wantsBibliography, doc) {
	if (!wantsBibliography || !doc) return clusters
	const codes = [...new Set(doc.fields().filter((f) => !f.isBibliography).map((f) => f.code))]
	return codes.length ? clusters.concat(codes.map((code) => [{ code }])) : clusters
}

/** plan + format → 段落 XML 列表与统计。 */
function assemble(plan, format) {
	const xmlParts = []
	const stats = { citations: 0, bibliographyEntries: 0 }
	for (const block of plan) {
		if (block.kind === 'bibliography') {
			const bib = format?.bibliography
			const title = String(block.title ?? '').trim() || BIBLIOGRAPHY_TITLE
			const titleLevel = Math.min(Math.max(Number(block.titleLevel) || 1, 1), 4)
			xmlParts.push(`<w:p>${pprXml({ style: `Heading${titleLevel}` })}${textRunXml(title)}</w:p>`)
			if (bib) {
				xmlParts.push(...bibliographyFieldXml(bib))
				stats.bibliographyEntries = paragraphCount(bib)
			}
			continue
		}
		stats.citations += block.runs.filter((r) => r.cite !== undefined).length
		xmlParts.push(paragraphXml(block, format))
	}
	return { xmlParts, stats }
}

/** 统一汇报（写入/编辑共用）。 */
function skippedOf(format) {
	return (format?.clusters ?? []).filter((c) => c.skipped).map((c) => c.reason)
}

/**
 * 双括号陷阱检测：引文域显示文本自带样式括号（APA 是 "(Zhang, 2021)"），
 * 若 agent 又在相邻 text run 里写了全角/半角括号包住引文，成品就是
 * 「（(Issa et al., 2023)）」。只告警不拦写——有些样式（如无括号的 note 形态）
 * 外面确需括号，由 agent 按提示自行判断修正。（导出供离线测试）
 */
export function doubleParenWarnings(plan) {
	const OPEN = new Set(['（', '('])
	const CLOSE = new Set(['）', ')'])
	const warnings = []
	for (const block of plan) {
		if (block.kind !== 'paragraph') continue
		block.runs.forEach((run, i) => {
			if (run.cite === undefined) return
			const before = block.runs[i - 1]
			const after = block.runs[i + 1]
			const open = before?.text?.trimEnd?.().slice(-1)
			const close = after?.text?.trimStart?.().slice(0, 1)
			if (OPEN.has(open) && CLOSE.has(close)) {
				warnings.push(`第 ${warnings.length + 1} 处引文被相邻文字的「${open}…${close}」括号包裹，引文域自带样式括号，成品会出现双括号——请删掉这对括号后重写`)
			}
		})
	}
	return warnings
}

// ---------------------------------------------------------------- 桥调用

async function formatCitations({ clusters, wantsBibliography, styleId, locale }) {
	if (!clusters.length && !wantsBibliography) return null
	return call('word.format', {
		styleId,
		locale,
		citations: clusters,
		bibliography: wantsBibliography,
	}, { timeoutMs: 120_000 })
}

// ---------------------------------------------------------------- 工具入口

/** zotero_word_styles：列出已安装样式与默认项。 */
export async function wordStyles() {
	try {
		return await call('word.styles', {}, { timeoutMs: 30_000 })
	}
	catch (e) {
		return asError(e, 'word/bridge-error')
	}
}

/** zotero_word_read：读取 .docx 的结构概览。 */
export async function wordRead({ path: filePath } = {}) {
	const target = normalizeExt(resolvePath(filePath))
	let stat
	try {
		stat = fs.statSync(target)
	}
	catch {
		throw Object.assign(new Error(`文件不存在：${target}`), { code: 'word/no-file' })
	}
	if (stat.size > MAX_FILE_BYTES) throw Object.assign(new Error('文件过大（>80MB），不支持读取'), { code: 'word/too-large' })
	let doc
	try {
		doc = WordDocument.open(fs.readFileSync(target))
	}
	catch (e) {
		return asError(e)
	}
	const outline = doc.outline()
	return {
		ok: true,
		path: target,
		paragraphCount: outline.paragraphCount,
		truncated: outline.truncated,
		citationStyle: outline.prefs
			? {
				styleId: outline.prefs.style?.styleID,
				locale: outline.prefs.style?.locale,
				hasBibliography: outline.prefs.style?.hasBibliography,
			}
			: null,
		blocks: outline.blocks,
	}
}

/** 计划 + 格式化结果 → 新文档（不含落盘）。离线测试直接喂假 format。 */
export function buildDocument(plan, format) {
	const doc = WordDocument.create()
	const { xmlParts, stats } = assemble(plan, format)
	doc.insertParagraphXml(xmlParts)
	if (format?.prefs?.xml) doc.writeZoteroPrefs({ prefsXml: format.prefs.xml })
	return { doc, stats }
}

/** zotero_word_write：创建/整篇重写 .docx（引文以 Zotero 实时域写入）。 */
export async function wordWrite({ path: filePath, blocks, styleId, locale, overwrite } = {}) {
	const target = normalizeExt(resolvePath(filePath))
	if (fs.existsSync(target) && overwrite !== true) {
		throw Object.assign(new Error(`文件已存在：${target}。要整体重写请传 overwrite:true，要追加/局部修改请用 zotero_word_edit`), { code: 'word/exists' })
	}
	const { plan, clusters, wantsBibliography } = planBlocks(blocks)
	let format = null
	try {
		format = await formatCitations({ clusters, wantsBibliography, styleId, locale })
	}
	catch (e) {
		return asError(e, 'word/format-error')
	}
	const { doc, stats } = buildDocument(plan, format)
	writeFileAtomic(target, doc.save())
	const doubleParen = doubleParenWarnings(plan)
	return {
		ok: true,
		path: target,
		styleId: format?.styleId,
		styleTitle: format?.styleTitle,
		locale: format?.locale,
		blocks: plan.length,
		citations: stats.citations,
		bibliographyEntries: stats.bibliographyEntries,
		citedItems: citedItemsOf(format),
		skipped: orUndefined(skippedOf(format)),
		warnings: orUndefined(doubleParen),
		hint: doubleParen.length
			? '存在引文被文字括号包裹的问题（见 warnings），成品会有双括号，请修正后重写'
			: stats.bibliographyEntries === 0 && wantsBibliography
				? clusters.length === 0
					? '文档没有任何引文，所以没有生成参考文献列表（参考文献列表会覆盖全部被引条目）'
					: `书目没有生成出来${format?.bibliographyReason ? `：${format.bibliographyReason}` : ''}——正文引文已正常写入，可用 zotero_word_edit 追加 {op:'append',blocks:[{type:'bibliography'}]} 重试`
				: undefined,
	}
}

/** zotero_word_edit：对既有 .docx 做追加/插入/替换/刷新引文。 */
export async function wordEdit({ path: filePath, ops, styleId, locale } = {}) {
	const target = normalizeExt(resolvePath(filePath))
	if (!fs.existsSync(target)) throw Object.assign(new Error(`文件不存在：${target}`), { code: 'word/no-file' })
	if (!Array.isArray(ops) || ops.length === 0) {
		throw Object.assign(new Error('ops 不能为空：append / insertAfter / replaceParagraph / refreshCitations / removeBibliography'), { code: 'word/invalid' })
	}
	const doc = WordDocument.open(fs.readFileSync(target))

	// 文档既有的样式偏好：编辑/刷新默认沿用，工具参数可覆盖
	const stored = doc.zoteroPrefs()
	const effStyleId = styleId ?? stored?.style?.styleID
	const effLocale = locale ?? stored?.style?.locale

	const results = []
	const skipped = []
	const bibHints = []
	let refresh = null

	for (const op of ops) {
		const action = String(op?.op ?? '')
		if (action === 'refreshCitations') {
			const { skipped: sk, summary } = await refreshCitations(doc, { styleId: effStyleId, locale: effLocale })
			skipped.push(...sk)
			refresh = summary
			results.push({ op: action, updated: summary.updated, bibliography: summary.bibliography })
			continue
		}
		if (action === 'removeBibliography') {
			const bibField = doc.fields().find((f) => f.isBibliography)
			if (!bibField) {
				results.push({ op: action, found: false })
				continue
			}
			doc.removeBibliographyField(bibField)
			results.push({ op: action, found: true })
			continue
		}
		const { plan, clusters, wantsBibliography } = planBlocks(op.blocks)
		let format = null
		try {
			// bibliography 块自身没有引文簇时，把文档既有引文一并送进格式化会话
			//（只注册进引擎、不写入文档），makeBibliography 才有条目可出
			format = await formatCitations({
				clusters: withExistingCitationsForBibliography(clusters, wantsBibliography, doc),
				wantsBibliography,
				styleId: effStyleId,
				locale: effLocale,
			})
		}
		catch (e) {
			return asError(e, 'word/format-error')
		}
		const { xmlParts, stats } = assemble(plan, format)
		if (action === 'append') {
			doc.insertParagraphXml(xmlParts)
		}
		else if (action === 'insertAfter' || action === 'replaceParagraph') {
			const hit = doc.findParagraphBlock(op.match)
			if (action === 'insertAfter') doc.insertParagraphXml(xmlParts, { afterBlock: hit.index })
			else {
				if (xmlParts.length !== 1) throw Object.assign(new Error('replaceParagraph 的 blocks 必须恰好产生一个段落（一个 paragraph 块）'), { code: 'word/invalid' })
				doc.replaceParagraphBlock(hit.index, xmlParts[0])
			}
		}
		else {
			throw Object.assign(new Error(`不认识的操作「${action}」：可用 append / insertAfter / replaceParagraph / refreshCitations / removeBibliography`), { code: 'word/invalid' })
		}
		skipped.push(...skippedOf(format))
		results.push({ op: action, blocks: xmlParts.length, citations: stats.citations, bibliographyEntries: stats.bibliographyEntries })
		if (wantsBibliography && stats.bibliographyEntries === 0) {
			bibHints.push(clusters.length === 0 && !doc.fields().some((f) => !f.isBibliography)
				? '文档没有任何引文，所以没有生成参考文献列表（参考文献列表会覆盖全部被引条目）'
				: `书目没有生成出来${format?.bibliographyReason ? `：${format.bibliographyReason}` : ''}——请先刷新引文或用 refreshCitations 重试`)
		}
		if (format?.prefs?.xml) {
			refresh = { ...refresh, prefsXml: format.prefs.xml }
		}
	}

	if (refresh?.prefsXml) doc.writeZoteroPrefs({ prefsXml: refresh.prefsXml })
	writeFileAtomic(target, doc.save())
	return {
		ok: true,
		path: target,
		ops: results,
		updatedCitations: refresh?.updated,
		bibliographyRefreshed: refresh?.bibliography,
		skipped: orUndefined(skipped),
		hint: orUndefined(bibHints),
	}
}

function citedItemsOf(format) {
	const items = (format?.clusters ?? []).flatMap((c) => c.items ?? []).filter((it) => it.title)
	return items.length ? items : undefined
}

function orUndefined(list) {
	return list?.length ? list : undefined
}

/** 刷新既有文档的全部引文域 + 书目域。 */
async function refreshCitations(doc, { styleId, locale }) {
	const fields = doc.fields()
	const cites = fields.filter((f) => !f.isBibliography)
	const bibField = fields.find((f) => f.isBibliography)
	const format = await formatCitations({
		clusters: cites.map((f) => [{ code: f.code }]),
		wantsBibliography: !!bibField,
		styleId,
		locale,
	})
	const skipped = []
	let updated = 0
	// 先引文（段内替换，不改段落结构），最后书目（跨段 splice 会位移）
	cites.forEach((field, i) => {
		const out = format?.clusters?.[i]
		if (!out || out.skipped) {
			skipped.push(out?.reason ?? `第 ${i + 1} 处引文格式化失败`)
			return
		}
		doc.updateCitationField(field, { code: out.code, resultRunsXml: citationRunsXml(out.html) })
		updated += 1
	})
	let bibliography = false
	if (bibField && format?.bibliography) {
		doc.replaceBibliographyField(bibField, bibliographyFieldXml(format.bibliography))
		bibliography = true
	}
	return {
		skipped,
		summary: {
			updated,
			bibliography,
			prefsXml: format?.prefs?.xml,
		},
	}
}

/** 原子落盘：先写临时文件再改名；目标被占用时报人话。 */
function writeFileAtomic(target, buffer) {
	const tmp = `${target}.dshz-tmp`
	fs.writeFileSync(tmp, buffer)
	try {
		fs.renameSync(tmp, target)
	}
	catch (e) {
		try { fs.unlinkSync(tmp) } catch { /* 尽力清理 */ }
		if (/EPERM|EBUSY|EACCES/.test(String(e.code))) {
			throw Object.assign(new Error(`写入失败（${e.code}）：文件可能正被 Word/WPS 打开，请关闭后重试。${e.message}`), { code: 'word/locked' })
		}
		throw asError(e)
	}
}
