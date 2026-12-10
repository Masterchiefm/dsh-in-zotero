// .docx 包 + word/document.xml 的读写模型。
//
// 编辑既有文档时走「字节保真」路线：包内其他 part 原样保留，document.xml 由
// parseXml 的原始切片树承载，只重建被改动的段落——WPS/Word 打开时其余内容
// （样式、编号、图片、脚注…）与原文件完全一致。
//
// Zotero 域的落盘形态与 Word 版插件逐字节一致（见 WPS-Citation 仓库的 wps-addon/js/document.js）：
//   引文  ADDIN ZOTERO_ITEM CSL_CITATION {…}   （复杂域：begin/instrText/separate/结果/end）
//   书目  ADDIN ZOTERO_BIBL {…} CSL_BIBLIOGRAPHY（结果横跨多个段落）
// 文档偏好写两份，两边刷新都认：
//   docProps/custom.xml   ZOTERO_PREF_1..N（JSON dataVersion 4）——WPS 加载项读这里
//   customXml/item1.xml   <data data-version="3"> XML——Word 原生插件读这里
//
// Node ≥24.9, no dependencies.

import { readZip, writeZip } from './zip.js'
import { escapeTextXml, escapeXml, findDescendant, makeElement, parseDocumentElement, parseXml, serializeXml, textOf } from './xml.js'
import { runXml } from './htmlruns.js'

const ADDIN_MARK = 'ADDIN ZOTERO_'
const PREF_CHUNK = 255
const PREF_PROP = 'ZOTERO_PREF'
const XMLDECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const R_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

// ---------------------------------------------------------------- 新文档模板

const TEMPLATE_CONTENT_TYPES = `${XMLDECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`

const TEMPLATE_ROOT_RELS = `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`

const TEMPLATE_STYLES = `${XMLDECL}<w:styles ${W_NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:jc w:val="center"/><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:bCs/><w:i/><w:iCs/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Bibliography"><w:name w:val="Bibliography"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60" w:line="240" w:lineRule="auto"/></w:pPr></w:style></w:styles>`

const TEMPLATE_SETTINGS = `${XMLDECL}<w:settings ${W_NS}><w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="compressPunctuation"/></w:settings>`

const TEMPLATE_DOCUMENT_RELS = `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>`

const DOCUMENT_SHELL = `${XMLDECL}<w:document ${W_NS} ${R_NS} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="851" w:footer="992" w:gutter="0"/><w:cols w:space="425"/><w:docGrid w:linePitch="312"/></w:sectPr></w:body></w:document>`

function coreXml() {
	const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
	return `${XMLDECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>dsh-in-zotero</dc:creator><cp:lastModifiedBy>dsh-in-zotero</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`
}

const APP_XML = `${XMLDECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Zotero in dsh</Application><AppVersion>1.0000</AppVersion></Properties>`

const CUSTOM_PROPS_SHELL = `${XMLDECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"></Properties>`

// ---------------------------------------------------------------- 基本构造器

/** 段落属性 XML。子元素顺序必须按 OOXML CT_PPr 序列（Word 严格校验）：
 * pStyle → keepNext → tabs → spacing → ind → jc。 */
export function pprXml({ style, align, ind, tabs, spacing, keepNext } = {}) {
	const parts = []
	if (style) parts.push(`<w:pStyle w:val="${escapeXml(style)}"/>`)
	if (keepNext) parts.push('<w:keepNext/>')
	if (tabs?.length) {
		parts.push(`<w:tabs>${tabs.map((pos) => `<w:tab w:val="left" w:pos="${pos}"/>`).join('')}</w:tabs>`)
	}
	if (spacing) parts.push(`<w:spacing${spacing.before !== undefined ? ` w:before="${spacing.before}"` : ''}${spacing.after !== undefined ? ` w:after="${spacing.after}"` : ''}${spacing.line !== undefined ? ` w:line="${spacing.line}" w:lineRule="auto"` : ''}/>`)
	if (ind) parts.push(`<w:ind${ind.left !== undefined ? ` w:left="${ind.left}"` : ''}${ind.firstLine !== undefined ? ` w:firstLine="${ind.firstLine}"` : ''}${ind.hanging !== undefined ? ` w:hanging="${ind.hanging}"` : ''}/>`)
	if (align) parts.push(`<w:jc w:val="${align}"/>`)
	return parts.length ? `<w:pPr>${parts.join('')}</w:pPr>` : ''
}

/** 纯文本 run（可选格式：bold/italic/sup/sub/strike/underline/color/sz）。 */
export function textRunXml(text, fmt = {}) {
	return runXml({ text, br: false, fmt: Object.keys(fmt).length ? fmt : null })
}

/** Zotero 引文域的 run 片段（嵌入段落内）：begin + instrText + separate + 结果 + end。 */
export function citationFieldRunsXml(code, resultRunsXmlString) {
	return '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
		+ `<w:r><w:instrText xml:space="preserve">${escapeTextXml(code)}</w:instrText></w:r>`
		+ '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
		+ resultRunsXmlString
		+ '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
}

/**
 * 书目域的段落数组：结果横跨多个段落（begin..separate 在首段，end 在末段），
 * 与 Word 版 Zotero 插件写出的结构一致。
 * @param {string} code - 完整域代码（ ADDIN ZOTERO_BIBL … CSL_BIBLIOGRAPHY ）
 * @param {Array<{runsXml: string}>} entries - 每条书目的 run 片段
 * @param {object} ppr - 书目段落属性（来自 Zotero 的 setBibliographyStyle 参数）
 */
export function bibliographyParagraphsXml(code, entries, ppr) {
	const pprString = pprXml(ppr)
	const paragraphs = []
	entries.forEach((entry, i) => {
		let inner = pprString
		if (i === 0) {
			inner += '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
				+ `<w:r><w:instrText xml:space="preserve">${escapeTextXml(code)}</w:instrText></w:r>`
				+ '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
		}
		inner += entry.runsXml
		if (i === entries.length - 1) inner += '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
		paragraphs.push(`<w:p>${inner}</w:p>`)
	})
	if (!entries.length) {
		// 空书目也要有合法的域结构
		paragraphs.push(`<w:p>${pprString}${citationFieldRunsXml(code, '')}</w:p>`)
	}
	return paragraphs
}

/** 把 XML 片段字符串解析成节点数组（包一层 root 再取其 children——synthetic
 * root 的直接子节点就是那个包裹元素本身，要再剥一层）。 */
function parseFragment(xml) {
	const wrapper = parseXml(`<root>${xml}</root>`).children[0]
	return wrapper?.kind === 'element' && wrapper.name === 'root' ? wrapper.children : []
}

// ---------------------------------------------------------------- 域工具

/** 落盘域代码 → 协议线形态；不是 Zotero 域返回 null（与 wps-addon toWire 一致）。 */
export function toWire(stored) {
	const s = String(stored ?? '').trim()
	return s.indexOf(ADDIN_MARK) === 0 ? s.slice(ADDIN_MARK.length) : null
}

/** 域 JSON（引文 CSL_CITATION / 书目 uncited 对象）；解析失败返回 null。 */
function parseFieldJson(wire) {
	const start = wire.indexOf('{')
	const end = wire.lastIndexOf('}')
	if (start < 0 || end <= start) return null
	try {
		return JSON.parse(wire.slice(start, end + 1))
	}
	catch {
		return null
	}
}

function fldCharTypeOf(run) {
	for (const child of run.children ?? []) {
		if (child.kind === 'element' && child.name === 'w:fldChar') return child.attrs?.['w:fldCharType']
	}
	return null
}

// ---------------------------------------------------------------- 主类

export class WordDocument {
	/** @param {Map<string, Buffer>} parts */
	constructor(parts) {
		this.parts = parts
		const docXml = this.partText('word/document.xml')
		this.docNode = parseXml(docXml)
		this.body = findDescendant(this.docNode, 'w:body')
		if (!this.body) throw new Error('word/document.xml 里没有 w:body——不是有效的 docx')
		this._paragraphCache = null
	}

	static create() {
		const parts = new Map([
			['[Content_Types].xml', Buffer.from(TEMPLATE_CONTENT_TYPES, 'utf8')],
			['_rels/.rels', Buffer.from(TEMPLATE_ROOT_RELS, 'utf8')],
			['word/document.xml', Buffer.from(DOCUMENT_SHELL, 'utf8')],
			['word/_rels/document.xml.rels', Buffer.from(TEMPLATE_DOCUMENT_RELS, 'utf8')],
			['word/styles.xml', Buffer.from(TEMPLATE_STYLES, 'utf8')],
			['word/settings.xml', Buffer.from(TEMPLATE_SETTINGS, 'utf8')],
			['docProps/core.xml', Buffer.from(coreXml(), 'utf8')],
			['docProps/app.xml', Buffer.from(APP_XML, 'utf8')],
		])
		return new WordDocument(parts)
	}

	static open(buffer) {
		let parts
		try {
			parts = readZip(buffer)
		}
		catch (e) {
			throw new Error(`无法读取 docx（zip）内容：${e.message}`)
		}
		if (!parts.has('word/document.xml')) {
			throw new Error('不是有效的 .docx 文件（缺少 word/document.xml；老式 .doc 请先另存为 .docx）')
		}
		return new WordDocument(parts)
	}

	partText(name) {
		const part = this.parts.get(name)
		return part === undefined ? '' : part.toString('utf8')
	}

	/** 序列化整个包（document.xml 与被改动的 part 重新生成，其余原样保留）。 */
	save() {
		this.parts.set('word/document.xml', Buffer.from(serializeXml(this.docNode), 'utf8'))
		return writeZip(this.parts)
	}

	// ------------------------------------------------------------- 段落枚举

	/**
	 * 全文档段落的文档序清单（含表格内的段落）。
	 * @returns {Array<{node, blockIndex, cell: boolean}>}
	 */
	paragraphs() {
		if (this._paragraphCache) return this._paragraphCache
		const out = []
		this.body.children.forEach((block, blockIndex) => {
			if (block.kind !== 'element') return
			if (block.name === 'w:p') {
				out.push({ node: block, blockIndex, cell: false })
				return
			}
			// 表格等容器里的段落也按文档序收进来
			const walk = (node) => {
				for (const child of node.children ?? []) {
					if (child.kind !== 'element') continue
					if (child.name === 'w:p') out.push({ node: child, blockIndex, cell: true })
					else walk(child)
				}
			}
			walk(block)
		})
		this._paragraphCache = out
		return out
	}

	invalidate() {
		this._paragraphCache = null
	}

	// ------------------------------------------------------------- 域扫描

	/**
	 * 扫描全部 Zotero 域（按文档序）。域可能嵌套（引文结果里套超链接域）、
	 * 也可能同段多条——用栈式状态机正确处理：嵌套域的「代码」部分不计入外层
	 * 结果文字、「结果」部分并入外层文字（与 WPS/Word 的域模型一致）。
	 * @returns {Array<{gp, blockIndex, endGp, endBlock, wire, code, text, isBibliography, json, ordinal, cell}>}
	 */
	fields() {
		const paragraphs = this.paragraphs()
		const found = []
		// 域可以跨段（书目）：栈的生命周期覆盖全部段落，段落边界只是结果文字的
		// 段落边界（textParas 分段），不重置状态。
		const stack = [] // 每项 {phase:'code'|'result', code, textParas, currentText, startGp}
		paragraphs.forEach((para, gp) => {
			const finalize = (state, endGp, endBlock, cell) => {
				state.textParas.push(state.currentText)
				// 嵌套在外层域里：把内层结果文字并入外层（先折叠，再判断是否 Zotero 域）
				const outer = stack[stack.length - 1]
				if (outer && outer.phase === 'result') outer.currentText += state.textParas.join('\n')
				const wire = toWire(state.code)
				if (wire === null) return
				found.push({
					gp: state.startGp,
					blockIndex: paragraphs[state.startGp].blockIndex,
					endGp,
					endBlock,
					wire,
					code: state.code.trim(),
					text: state.textParas.join('\n'),
					isBibliography: wire.indexOf('BIBL') === 0,
					json: parseFieldJson(wire),
					ordinal: 0,
					cell,
				})
			}
			const visit = (node) => {
				for (const child of node.children ?? []) {
					if (child.kind !== 'element') {
						if (child.kind === 'text') {
							const top = stack[stack.length - 1]
							if (top && top.phase === 'result') top.currentText += child.text ?? ''
						}
						continue
					}
					if (child.name === 'w:fldChar') {
						const type = child.attrs?.['w:fldCharType']
						if (type === 'begin') {
							stack.push({ phase: 'code', code: '', textParas: [], currentText: '', startGp: gp })
						}
						else if (type === 'separate') {
							const top = stack[stack.length - 1]
							if (top) top.phase = 'result'
						}
						else if (type === 'end') {
							const state = stack.pop()
							if (state) finalize(state, gp, para.blockIndex, para.cell)
						}
						continue
					}
					if (child.name === 'w:instrText') {
						const top = stack[stack.length - 1]
						if (top && top.phase === 'code') top.code += textOf(child)
						continue
					}
					visit(child)
				}
			}
			visit(para.node)
			// 段落边界 = 域结果文字的段落边界
			for (const state of stack) {
				state.textParas.push(state.currentText)
				state.currentText = ''
			}
		})
		// 同一条段落内的第几条 Zotero 域（从 0 起）——updateCitationField 靠它定位
		const perParagraph = new Map()
		for (const field of found) {
			const n = perParagraph.get(field.gp) ?? 0
			field.ordinal = n
			perParagraph.set(field.gp, n + 1)
		}
		return found
	}

	// ------------------------------------------------------------- 读（给 agent 的概览）

	/** 文档结构概览（zotero_word_read 的核心输出）。 */
	outline({ maxBlocks = 500, maxTextChars = 400 } = {}) {
		const paragraphs = this.paragraphs()
		const fields = this.fields()
		const fieldsByGp = new Map()
		for (const field of fields) {
			if (!fieldsByGp.has(field.gp)) fieldsByGp.set(field.gp, [])
			fieldsByGp.get(field.gp).push(field)
		}
		const blocks = []
		paragraphs.forEach((para, gp) => {
			if (blocks.length >= maxBlocks) return
			if (para.cell) return // 表格里的段落由外层表格块汇总
			const pPr = para.node.children.find((c) => c.kind === 'element' && c.name === 'w:pPr')
			const style = pPr?.children.find((c) => c.kind === 'element' && c.name === 'w:pStyle')?.attrs?.['w:val'] ?? ''
			const text = textOf(para.node)
			const paraFields = fieldsByGp.get(gp) ?? []
			if (paraFields.some((f) => f.isBibliography)) {
				blocks.push({ index: gp, type: 'bibliography', text: text.slice(0, maxTextChars) })
				return
			}
			const headingLevel = /^Heading([1-5])$/.exec(style)
			if (style === 'Title') blocks.push({ index: gp, type: 'title', text: text.slice(0, maxTextChars) })
			else if (headingLevel) blocks.push({ index: gp, type: 'heading', level: Number(headingLevel[1]), text: text.slice(0, maxTextChars) })
			else if (text.trim() || paraFields.length) blocks.push({ index: gp, type: 'paragraph', style: style || 'Normal', text: text.slice(0, maxTextChars) })
			else return
			const cites = paraFields.filter((f) => !f.isBibliography)
			if (cites.length) {
				blocks[blocks.length - 1].citations = cites.map((f) => ({
					plainText: f.text,
					items: Array.isArray(f.json?.citationItems)
						? f.json.citationItems.map((ci) => ({
							uris: ci.uris ?? [],
							locator: ci.locator ?? undefined,
							title: ci.itemData?.title ?? undefined,
						}))
						: undefined,
				}))
			}
		})
		// 表格（正文层的）以文本摘要形式给出
		this.body.children.forEach((block, blockIndex) => {
			if (block.kind === 'element' && block.name === 'w:tbl') {
				const rows = (block.children ?? []).filter((c) => c.kind === 'element' && c.name === 'w:tr').slice(0, 3)
				const preview = rows.map((row) => (row.children ?? [])
					.filter((c) => c.kind === 'element' && c.name === 'w:tc')
					.map((tc) => textOf(tc).replace(/\s+/g, ' ').trim().slice(0, 60))
					.filter(Boolean).join(' | ')).filter(Boolean).join('\n')
				blocks.push({ index: blockIndex, type: 'table', text: preview.slice(0, maxTextChars) })
			}
		})
		blocks.sort((a, b) => a.index - b.index)
		return {
			paragraphCount: paragraphs.length,
			blockCount: blocks.length,
			truncated: paragraphs.length > maxBlocks || blocks.some((b) => (b.text ?? '').length >= maxTextChars),
			prefs: this.zoteroPrefs(),
			blocks,
		}
	}

	// ------------------------------------------------------------- 内容写入

	/**
	 * 在正文层指定位置插入段落 XML（默认：文末 sectPr 之前）。
	 * @param {string[]} paragraphXmlList
	 * @param {{afterBlock?: number, replaceRange?: [number, number]}} [at]
	 */
	insertParagraphXml(paragraphXmlList, at = {}) {
		const nodes = parseFragment(paragraphXmlList.join(''))
		if (!nodes.length) return
		let insertAt = this.body.children.length
		// sectPr 是正文最后一个元素，新内容排在它前面
		if (this.body.children.length && this.body.children[insertAt - 1]?.name === 'w:sectPr') insertAt -= 1
		if (at.replaceRange) {
			const [from, to] = at.replaceRange
			this.body.children.splice(from, to - from + 1, ...nodes)
		}
		else if (at.afterBlock !== undefined) {
			this.body.children.splice(at.afterBlock + 1, 0, ...nodes)
		}
		else {
			this.body.children.splice(insertAt, 0, ...nodes)
		}
		this.invalidate()
	}

	/** 按文本片段找正文层的段落（空白折叠后的包含匹配；返回正文层块下标）。 */
	findParagraphBlock(snippet) {
		const wanted = String(snippet ?? '').replace(/\s+/g, ' ').trim()
		if (!wanted) throw new Error('查找目标不能为空')
		const children = this.body.children
		for (let i = 0; i < children.length; i++) {
			const child = children[i]
			if (child.kind !== 'element' || child.name !== 'w:p') continue
			const text = textOf(child).replace(/\s+/g, ' ').trim()
			if (text.includes(wanted)) return { index: i, text }
		}
		throw new Error(`文档里找不到包含「${wanted.slice(0, 60)}」的段落`)
	}

	/** 段落整段替换（保留段落位置）。 */
	replaceParagraphBlock(blockIndex, paragraphXml) {
		const nodes = parseFragment(paragraphXml)
		if (nodes.length !== 1) throw new Error('replaceParagraph 必须恰好产生一个段落')
		this.body.children.splice(blockIndex, 1, nodes[0])
		this.invalidate()
	}

	/**
	 * 更新一条引文域（同段内的复杂域）：重写 separate..end 之间的结果 run，
	 * 并可选替换 instrText 域代码。目标域由 field.ordinal（同段第几条）指定。
	 */
	updateCitationField(field, { code, resultRunsXml: resultXml }) {
		if (field.cell) throw new Error('表格内的引文域暂不支持刷新')
		if (field.endGp !== field.gp) throw new Error('跨段落的引文域暂不支持刷新')
		const para = this.paragraphs()[field.gp].node
		const children = para.children ?? []
		const runIdx = []
		children.forEach((child, i) => {
			if (child.kind === 'element' && child.name === 'w:r') runIdx.push(i)
		})
		// 定位同段第 ordinal 条顶层域：begin → separate → end（嵌套域不计层）
		let depth = 0
		let active = null
		let count = 0
		let target = null
		for (const i of runIdx) {
			const type = fldCharTypeOf(children[i])
			if (type === 'begin') {
				depth += 1
				if (depth === 1) active = { beginIdx: i, instrIdx: null, sepIdx: null }
			}
			else if (type === 'separate') {
				if (depth === 1 && active) active.sepIdx = i
			}
			else if (type === 'end') {
				depth -= 1
				if (depth === 0 && active) {
					if (count === field.ordinal) { target = { ...active, endIdx: i }; break }
					active = null
					count += 1
				}
			}
			if (depth === 1 && active && active.sepIdx === null && active.instrIdx === null) {
				if (children[i].children?.some((c) => c.kind === 'element' && c.name === 'w:instrText')) active.instrIdx = i
			}
		}
		if (!target || target.sepIdx === null || target.endIdx <= target.sepIdx) {
			throw new Error('引文域结构不是预期的 begin/instrText/separate/end 形态')
		}
		if (code !== undefined && target.instrIdx !== null) {
			const instrRun = parseFragment(`<w:r><w:instrText xml:space="preserve">${escapeTextXml(code)}</w:instrText></w:r>`)[0]
			children[target.instrIdx] = instrRun
		}
		const resultNodes = parseFragment(resultXml)
		children.splice(target.sepIdx + 1, target.endIdx - target.sepIdx - 1, ...resultNodes)
		this.invalidate()
	}

	/**
	 * 用新的段落数组替换一个书目域的完整结果（首段 begin..separate，末段 end）。
	 * 书目域必须独占正文层块（首段 begin 前无正文文字、末段 end 后无正文文字）。
	 */
	replaceBibliographyField(field, paragraphXmlList) {
		if (field.cell) throw new Error('表格内的书目域暂不支持刷新')
		const children = this.body.children
		const firstBlock = children[field.blockIndex]
		const lastBlock = children[field.endBlock]
		if (!firstBlock || !lastBlock) throw new Error('书目域位置失效，请重新读取文档后再试')
		// 书目域必须独占正文层块：只允许首段 begin 之前 / 末段 end 之后没有正文内容
		const strayAround = (node, side) => {
			const kids = node.children ?? []
			let boundary = side === 'before' ? kids.findIndex((k) => k.kind === 'element' && k.name === 'w:r' && fldCharTypeOf(k) === 'begin') : kids.length - 1 - kids.slice().reverse().findIndex((k) => k.kind === 'element' && k.name === 'w:r' && fldCharTypeOf(k) === 'end')
			if (boundary < 0) boundary = side === 'before' ? kids.length : -1
			const outside = side === 'before' ? kids.slice(0, boundary) : kids.slice(boundary + 1)
			return outside.some((child) => (child.kind === 'text' && child.text.trim())
				|| (child.kind === 'element' && child.name === 'w:r' && textOf(child).trim()))
		}
		if (firstBlock.name === 'w:p' && strayAround(firstBlock, 'before')) {
			throw new Error('书目域与正文混在同一段里，暂不支持刷新（请把书目放到独立段落）')
		}
		if (lastBlock.name === 'w:p' && strayAround(lastBlock, 'after')) {
			throw new Error('书目域结尾与正文混在同一段里，暂不支持刷新')
		}
		const nodes = parseFragment(paragraphXmlList.join(''))
		children.splice(field.blockIndex, field.endBlock - field.blockIndex + 1, ...nodes)
		this.invalidate()
	}

	/** 删除书目域（连同其全部结果段落）。 */
	removeBibliographyField(field) {
		this.body.children.splice(field.blockIndex, field.endBlock - field.blockIndex + 1)
		this.invalidate()
	}

	// ------------------------------------------------------------- Zotero 文档偏好

	/**
	 * 读文档偏好（docProps/custom.xml 的 ZOTERO_PREF_1..N）。两种形态都认：
	 * XML v3（Word 原生插件写的，真实论文即此形态）与 JSON v4（WPS 加载项写的）。
	 * 归一化为 { style:{styleID,locale,hasBibliography,bibliographyStyleHasBeenSet},
	 * prefs:{...}, sessionID?, zoteroVersion?, dataVersion }；读不出返回 null。
	 */
	zoteroPrefs() {
		const text = this.partText('docProps/custom.xml')
		if (!text) return null
		let node
		try {
			node = parseDocumentElement(text)
		}
		catch {
			return null
		}
		if (node.name !== 'Properties') return null
		const chunks = []
		for (const child of node.children ?? []) {
			if (child.kind !== 'element' || child.name !== 'property') continue
			const name = child.attrs?.name ?? ''
			if (!name.startsWith(PREF_PROP)) continue
			const m = /^_(\d+)$/.exec(name.slice(PREF_PROP.length))
			const index = m ? Number(m[1]) : name === PREF_PROP ? 1 : -1
			if (index < 0) continue
			chunks.push({ index, value: textOf(child) })
		}
		if (!chunks.length) return null
		chunks.sort((a, b) => a.index - b.index)
		const joined = chunks.map((c) => c.value).join('')
		// JSON v4（WPS 加载项形态）
		if (joined.replace(/^\s+/, '').startsWith('{')) {
			try {
				const data = JSON.parse(joined)
				return data && typeof data === 'object' && data.prefs ? data : null
			}
			catch {
				return null
			}
		}
		// XML v3（Word 原生插件形态）：<data data-version="3" zotero-version=…><session id=…/>
		// <style id=… locale=… hasBibliography="1" bibliographyStyleHasBeenSet="1"/><prefs>…</prefs></data>
		if (!/<data\b/.test(joined)) return null
		const attr = (tag, name) => {
			const m = new RegExp(`<${tag}[^>]*\\b${name}="([^"]*)"`, 'i').exec(joined)
			return m ? m[1] : undefined
		}
		const pref = (name) => {
			const m = new RegExp(`<pref\\s+name="${name}"\\s+value="([^"]*)"`, 'i').exec(joined)
			return m ? m[1] : undefined
		}
		const bool = (v) => v === '1' || v === 'true'
		return {
			style: {
				styleID: attr('style', 'id'),
				locale: attr('style', 'locale'),
				hasBibliography: bool(attr('style', 'hasBibliography')),
				bibliographyStyleHasBeenSet: bool(attr('style', 'bibliographyStyleHasBeenSet')),
			},
			prefs: {
				fieldType: pref('fieldType'),
				noteType: Number(pref('noteType') ?? 0) || 0,
				automaticJournalAbbreviations: pref('automaticJournalAbbreviations') !== undefined ? bool(pref('automaticJournalAbbreviations')) : undefined,
			},
			sessionID: attr('session', 'id'),
			zoteroVersion: /zotero-version="([^"]*)"/.exec(joined)?.[1],
			dataVersion: 3,
		}
	}

	/**
	 * 写文档偏好：docProps/custom.xml 的 ZOTERO_PREF_1..N，每块 ≤255 字符——
	 * 与 Word 原生插件落盘的 XML v3 形态逐字节同构（真实论文即此形态；
	 * Zotero 集成端与 WPS 加载项都兼容读它）。**不要碰 customXml/* 部件**——
	 * 那是 Word 原生引文功能（b:Sources）的地盘，塞私货 + 错误 content-type
	 * 会触发 Word「无法读取的内容」修复（0.1.25 首版实弹教训）。
	 * @param {{prefsXml: string}} data - Zotero 侧 word.format 生成
	 */
	writeZoteroPrefs(data) {
		if (!data?.prefsXml) throw new Error('writeZoteroPrefs 需要 prefsXml')
		const value = String(data.prefsXml)
		const chunks = []
		for (let i = 0; i < value.length; i += PREF_CHUNK) {
			chunks.push(value.slice(i, i + PREF_CHUNK))
		}
		const buildProp = (chunk, i, pid) => {
			const prop = makeElement('property', {
				fmtid: '{D5CDD505-2E9C-101B-9397-08002B2CF9AE}',
				pid,
				name: `${PREF_PROP}_${i + 1}`,
			})
			prop.children.push(makeElement('vt:lpwstr', {}, [chunk]))
			return prop
		}
		// parseXml 返回合成根，必须剥到 Properties 文档元素——否则属性元素会
		// 写到根元素外面（多根文档，Word 直接「无法读取」）。
		const node = this.parts.has('docProps/custom.xml')
			? parseDocumentElement(this.partText('docProps/custom.xml'))
			: parseDocumentElement(CUSTOM_PROPS_SHELL)
		if (node.name !== 'Properties') throw new Error('docProps/custom.xml 的根元素不是 Properties')
		node.children = (node.children ?? []).filter((child) => !(
			child.kind === 'element' && child.name === 'property' && String(child.attrs?.name ?? '').startsWith(PREF_PROP)))
		let maxPid = 1
		for (const child of node.children) {
			if (child.kind === 'element' && Number(child.attrs?.pid) > maxPid) maxPid = Number(child.attrs.pid)
		}
		chunks.forEach((chunk, i) => node.children.push(buildProp(chunk, i, maxPid + i + 1)))
		// serializeXml 从文档元素开始（不含 XML 声明），落盘要补回
		this.parts.set('docProps/custom.xml', Buffer.from(XMLDECL + serializeXml(node), 'utf8'))
		this.registerContentTypeOverride('/docProps/custom.xml', 'application/vnd.openxmlformats-officedocument.custom-properties+xml')
		this.addRootRelationship('http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties', 'docProps/custom.xml')
	}

	/** [Content_Types].xml 追加一个 Override（幂等）。 */
	registerContentTypeOverride(partName, contentType) {
		const text = this.partText('[Content_Types].xml')
		if (!text) throw new Error('包里没有 [Content_Types].xml')
		if (text.includes(`PartName="${partName}"`)) return
		const node = parseXml(text)
		const types = node.children.find((c) => c.kind === 'element' && c.name === 'Types')
		types.children.push(makeElement('Override', { PartName: partName, ContentType: contentType }))
		this.parts.set('[Content_Types].xml', Buffer.from(serializeXml(node), 'utf8'))
	}

	/** 根 .rels 追加关系（幂等）。 */
	addRootRelationship(type, target) {
		this.addRelationshipTo('_rels/.rels', type, target)
	}

	/** word/_rels/document.xml.rels 追加关系（幂等，按 Type+Target 判重）。 */
	addDocumentRelationship(type, target) {
		this.addRelationshipTo('word/_rels/document.xml.rels', type, target)
	}

	addRelationshipTo(part, type, target) {
		const text = this.partText(part)
		if (!text) throw new Error(`包里没有 ${part}`)
		if (text.includes(`Type="${type}"`) && text.includes(`Target="${target}"`)) return
		const node = parseXml(text)
		const rels = node.children.find((c) => c.kind === 'element' && c.name === 'Relationships')
		// rId 编号取现有最大值 +1
		let max = 0
		for (const child of rels.children) {
			if (child.kind !== 'element' || child.name !== 'Relationship') continue
			const m = /^rId(\d+)$/.exec(child.attrs?.Id ?? '')
			if (m) max = Math.max(max, Number(m[1]))
		}
		rels.children.push(makeElement('Relationship', { Id: `rId${max + 1}`, Type: type, Target: target }))
		this.parts.set(part, Buffer.from(serializeXml(node), 'utf8'))
	}
}
