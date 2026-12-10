// Zotero 集成给出的引文/书目 HTML → OOXML run 段。
//
// Zotero 刷新文档时会拿「域结果的纯文本」和 HTML 的 textContent 逐字比对，判断
// 用户有没有手改引文；所以这里摊平 HTML 的规则必须与 WPS-Citation 插件加载项的 html.js
// （相邻仓库 ../WPS-Citation/content/wps-addon/js/html.js；0.1.36 起从本仓库独立出去）逐条一致：同样的标签集合、同样
// 的块级边界处理、同样的 csl-left-margin 制表符补齐——两边写出的文档才能互通。
//
// 差异只有输出目标：html.js 产出 {text, spans}（字符区间格式），这里直接产出
// 段落/run 的 XML 字符串；颜色这里保留 RGB 十六进制（w:color），不必转 Font.Color
// 整数；超链接只保留文字（WPS/Word 刷新时会按样式重新生成链接）。

import { escapeXml, parseXml } from './xml.js'

// 与 wps-addon html.js（WPS-Citation 仓库）保持一致的三张表。
const BLOCK = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
	'pre', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'section', 'article', 'aside', 'header',
	'footer', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'hr', 'body', 'html', 'center', 'address'])
const SKIP = new Set(['script', 'style', 'head', 'title', 'meta', 'link', 'noscript', 'template',
	'iframe', 'object', 'svg', 'img'])
const ITALIC = new Set(['i', 'em', 'cite', 'q', 'var', 'dfn'])
const BOLD = new Set(['b', 'strong'])
const STRIKE = new Set(['s', 'strike', 'del'])

/** 元素自身的格式（叠加在继承格式之上）；返回 null 表示无附加格式。 */
function ownFormat(node) {
	const tag = node.name.toLowerCase()
	const fmt = {}
	if (ITALIC.has(tag)) fmt.italic = true
	if (BOLD.has(tag)) fmt.bold = true
	if (STRIKE.has(tag)) fmt.strike = true
	if (tag === 'sup') fmt.sup = true
	if (tag === 'sub') fmt.sub = true
	if (tag === 'u') fmt.underline = true
	const style = String(node.attrs?.style ?? '').replace(/\s+/g, '').toLowerCase()
	if (/(?:^|;)font-style:italic/.test(style)) fmt.italic = true
	if (/(?:^|;)font-weight:(?:bold|[6-9]00)/.test(style)) fmt.bold = true
	if (/(?:^|;)text-decoration:line-through/.test(style)) fmt.strike = true
	if (/(?:^|;)text-decoration:underline/.test(style)) fmt.underline = true
	const color = /(?:^|;)color:#([0-9a-f]{3}|[0-9a-f]{6})(?:;|$)/.exec(style)
	if (color) fmt.color = color[1].length === 3 ? color[1].split('').map((c) => c + c).join('') : color[1]
	return Object.keys(fmt).length ? fmt : null
}

function textContentOf(node) {
	let out = ''
	const walk = (n) => {
		for (const child of n.children ?? []) {
			if (child.kind === 'text') out += child.text
			else if (child.kind === 'element') out += textContentOf(child)
		}
	}
	walk(node)
	return out
}

function hasDescendant(node, name) {
	for (const child of node.children ?? []) {
		if (child.kind === 'element') {
			if (child.name.toLowerCase() === name) return true
			if (hasDescendant(child, name)) return true
		}
	}
	return false
}

/**
 * 把解析后的 HTML 树摊平成原子序列（语义对齐 wps-addon html.js（WPS-Citation 仓库）的 flatten）：
 *   {t:'t', text, fmt|null} 文字   {t:'b'} 段落边界
 * @param {object} root - parseXml 的根节点
 * @param {{tabCount?: number}} [options]
 */
function flatten(root, options) {
	const tabCount = Number(options?.tabCount) || 0
	const atoms = []
	const walk = (node, fmt) => {
		for (const child of node.children ?? []) {
			if (child.kind === 'text') {
				// 只含换行的空白文本是排版缩进，不是内容（html.js assemble 的规则）
				if (!child.text) continue
				if (/[\r\n]/.test(child.text) && /^\s*$/.test(child.text)) continue
				atoms.push({ t: 't', text: child.text, fmt })
				continue
			}
			if (child.kind !== 'element') continue
			const tag = child.name.toLowerCase()
			if (SKIP.has(tag)) continue
			if (tag === 'br') continue // 引文/书目渲染不用手动换行（与 WPS cmdSetText 的 compile 一致）
			// 既无文字也无换行的块（排版用的空 div 等）不产生段落边界
			if (!textContentOf(child).trim() && !hasDescendant(child, 'br')) continue
			const cls = String(child.attrs?.class ?? '').split(/\s+/)
			// 书目的 second-field-align：左栏与右栏同处一段，中间补 tabCount 个制表符
			const margin = tabCount > 0 && cls.includes('csl-left-margin')
			const block = BLOCK.has(tag) && !margin && !cls.includes('csl-right-inline')
			if (block) atoms.push({ t: 'b' })
			const own = ownFormat(child)
			const next = own ? { ...fmt, ...own } : fmt
			walk(child, next)
			if (margin) atoms.push({ t: 't', text: '\t'.repeat(tabCount), fmt: null })
			if (block) atoms.push({ t: 'b' })
		}
	}
	walk(root, null)
	return atoms
}

const keyOf = (fmt) => JSON.stringify(fmt ?? null)

/** fmt → w:rPr 的 XML 片段（无格式返回 ''）。 */
export function rprXml(fmt) {
	if (!fmt) return ''
	const parts = []
	if (fmt.bold) parts.push('<w:b/>', '<w:bCs/>')
	if (fmt.italic) parts.push('<w:i/>', '<w:iCs/>')
	if (fmt.strike) parts.push('<w:strike/>')
	if (fmt.underline) parts.push('<w:u w:val="single"/>')
	if (fmt.sup) parts.push('<w:vertAlign w:val="superscript"/>')
	if (fmt.sub) parts.push('<w:vertAlign w:val="subscript"/>')
	if (fmt.color) parts.push(`<w:color w:val="${fmt.color.toUpperCase()}"/>`)
	return parts.join('')
}

/** 单个 run → XML。 */
export function runXml(run) {
	const rPr = rprXml(run.fmt)
	if (run.br) return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:br/></w:r>`
	return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${escapeXml(run.text)}</w:t></w:r>`
}

/** 相邻同格式原子合并成一个 run。 */
export function runsXml(atoms) {
	const runs = []
	for (const atom of atoms) {
		if (atom.t === 'br') {
			runs.push({ text: '', br: true, fmt: null })
			continue
		}
		const last = runs[runs.length - 1]
		if (last && !last.br && keyOf(last.fmt) === keyOf(atom.fmt)) last.text += atom.text
		else runs.push({ text: atom.text, br: false, fmt: atom.fmt })
	}
	return runs.map(runXml).join('')
}

/**
 * HTML 字符串 → 段落列表。段落间以块级元素边界切分；首尾的空段丢弃
 * （段落标记不能出现在域结果的头尾，与 html.js 的 assemble 一致）。
 * 每段的 `text` 连接起来必须逐字等于 HTML 的 textContent——Zotero 刷新时按它
 * 判断用户有没有手改引文。
 * @param {string} html
 * @param {{tabCount?: number}} [options]
 * @returns {Array<{atoms: Array, text: string, runsXml: string}>}
 */
export function htmlToParagraphs(html, options) {
	const root = parseXml(String(html ?? ''))
	const atoms = flatten(root, options)
	// 连续的块级边界折叠成一次分段（html.js assemble 的 pendingBreak 语义）：
	// 空段落不产生额外段落，首尾的空段也丢弃（段落标记不能出现在域结果头尾）
	const hasContent = (list) => list.some((a) => a.t === 't' && a.text)
	const paragraphs = [[]]
	for (const atom of atoms) {
		if (atom.t === 'b') {
			if (hasContent(paragraphs[paragraphs.length - 1])) paragraphs.push([])
			continue
		}
		paragraphs[paragraphs.length - 1].push(atom)
	}
	while (paragraphs.length && !hasContent(paragraphs[0])) paragraphs.shift()
	while (paragraphs.length && !hasContent(paragraphs[paragraphs.length - 1])) paragraphs.pop()
	return paragraphs.map((list) => ({
		atoms: list,
		text: list.map((a) => (a.t === 'br' ? '' : a.text)).join(''),
		runsXml: runsXml(list),
	}))
}

/** 便捷组合：HTML → { paragraphs, text }（text 为各段以 \n 连接）。 */
export function compileHtml(html, options) {
	const paragraphs = htmlToParagraphs(html, options)
	return { paragraphs, text: paragraphs.map((p) => p.text).join('\n') }
}
