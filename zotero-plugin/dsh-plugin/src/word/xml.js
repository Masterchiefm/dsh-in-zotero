// Tiny non-validating XML tokenizer + serializer for OOXML parts.
//
// Design goal: **byte-identical round-trips**. Every node keeps the exact
// source slice it came from (`raw`), and serialize() replays raw slices for
// anything untouched, so editing one paragraph in word/document.xml leaves
// every other byte of the part alone (WPS/Word tolerate reformatting, but
// byte fidelity makes diffs — and our own tests — trivially trustworthy).
//
// Attribute values may legally contain `>` (quoted), so the scanner never
// searches for bare `>` outside quotes.
//
// Node shapes:
//   { kind:'element', name, attrs:{name:value}, children:[], raw:'<w:p …>' , rawEnd:'</w:p>', selfClose:true? }
//   { kind:'text', text:'decoded…', raw:'&amp;…' }
//   { kind:'raw', raw:'<!--…-->|<?…?>|<![CDATA[…]]>|<!DOCTYPE…>' }  (comments/PI/etc.)
//
// Node ≥24.9, no dependencies.

const ENTITIES = {
	amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
}

/** Decode the five XML entities plus numeric references (CDATA sections never reach here). */
export function decodeEntities(text) {
	return String(text ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
		if (body[0] === '#') {
			const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
		}
		const mapped = ENTITIES[body]
		return mapped === undefined ? whole : mapped
	})
}

/** Escape text for an XML text node or attribute value. */
export function escapeXml(text) {
	return String(text ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;')
}

/** 文本内容节点的最小转义（& < >）。Word 原生文件里 instrText 就是这个形态
 * （引号原样保留），写域代码时用它以逐字节贴近真实文档。 */
export function escapeTextXml(text) {
	return String(text ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
}

/**
 * 解析 XML 文档并返回**文档元素**（parseXml 的合成根下面那层）。
 * 忘剥这层是两次实弹 bug 的根源（parseFragment / writeZoteroPrefs）——所有
 * 「解析再改写」的调用一律走这里。
 */
export function parseDocumentElement(xml) {
	const root = parseXml(xml)
	const el = (root.children ?? []).find((c) => c.kind === 'element')
	if (!el) throw new Error('XML 文档没有根元素')
	return el
}

const NAME_RE = /[A-Za-z_:][\w.:-]*/
const WS_SKIP = /[ \t\r\n]/

/**
 * Parse an XML document into a tree whose root is a synthetic { kind:'root', children }.
 * Throws on structurally broken input (unbalanced tags) — callers treat that
 * as "not a docx we can edit".
 * @param {string} source
 */
export function parseXml(source) {
	const s = String(source ?? '')
	let pos = 0
	const root = { kind: 'root', children: [] }
	const stack = [root]

	function fail(message) {
		throw new Error(`XML 解析失败（偏移 ${pos}）：${message}`)
	}

	/** Parse a quoted attribute value starting at `pos` (which points at the quote). */
	function readQuoted() {
		const quote = s[pos]
		if (quote !== '"' && quote !== "'") fail('属性值缺少引号')
		const end = s.indexOf(quote, pos + 1)
		if (end < 0) fail('属性值引号未闭合')
		const value = s.slice(pos + 1, end)
		pos = end + 1
		return value
	}

	function readTag() {
		const start = pos
		pos += 1 // consume '<'
		if (s[pos] === '?') {
			const end = s.indexOf('?>', pos)
			if (end < 0) fail('处理指令未闭合')
			pos = end + 2
			return { kind: 'raw', raw: s.slice(start, pos) }
		}
		if (s.startsWith('!--', pos)) {
			const end = s.indexOf('-->', pos)
			if (end < 0) fail('注释未闭合')
			pos = end + 3
			return { kind: 'raw', raw: s.slice(start, pos) }
		}
		if (s.startsWith('![CDATA[', pos)) {
			const end = s.indexOf(']]>', pos)
			if (end < 0) fail('CDATA 未闭合')
			pos = end + 3
			return { kind: 'raw', raw: s.slice(start, pos) }
		}
		if (s[pos] === '!') {
			// DOCTYPE etc.: scan to the next '>' (these never appear in OOXML parts we touch)
			const end = s.indexOf('>', pos)
			if (end < 0) fail('声明未闭合')
			pos = end + 1
			return { kind: 'raw', raw: s.slice(start, pos) }
		}
		const closing = s[pos] === '/'
		if (closing) pos += 1
		const nameMatch = NAME_RE.exec(s.slice(pos, pos + 200))
		if (!nameMatch) fail('标签名不合法')
		const name = nameMatch[0]
		pos += name.length
		const attrs = {}
		let selfClose = false
		for (;;) {
			while (pos < s.length && WS_SKIP.test(s[pos])) pos += 1
			if (pos >= s.length) fail('标签未闭合')
			if (s[pos] === '/') { selfClose = true; pos += 1; continue }
			if (s[pos] === '>') { pos += 1; break }
			const attrMatch = NAME_RE.exec(s.slice(pos, pos + 200))
			if (!attrMatch) fail('属性名不合法')
			const attrName = attrMatch[0]
			pos += attrName.length
			while (pos < s.length && WS_SKIP.test(s[pos])) pos += 1
			if (s[pos] !== '=') { attrs[attrName] = ''; continue } // valueless attribute (never in OOXML, but be lenient)
			pos += 1
			while (pos < s.length && WS_SKIP.test(s[pos])) pos += 1
			attrs[attrName] = decodeEntities(readQuoted())
		}
		if (closing) {
			return { close: name, rawEnd: s.slice(start, pos) }
		}
		if (selfClose) {
			return { kind: 'element', name, attrs, children: [], raw: s.slice(start, pos), selfClose: true }
		}
		return { kind: 'element', name, attrs, children: [], raw: s.slice(start, pos) }
	}

	function readText() {
		const start = pos
		while (pos < s.length && s[pos] !== '<') pos += 1
		const raw = s.slice(start, pos)
		return { kind: 'text', text: decodeEntities(raw), raw }
	}

	while (pos < s.length) {
		if (s[pos] === '<') {
			const parsed = readTag()
			if (parsed.close) {
				// Closing tag: pop the stack and freeze the raw end tag on the element.
				let top = stack.pop()
				while (top && top.kind === 'element' && top.name !== parsed.close) {
					// Auto-close strays instead of failing — tolerates sloppy producers.
					stack[stack.length - 1].children.push(top)
					top = stack.pop()
				}
				if (!top || top.kind !== 'element') fail(`多余的闭合标签 </${parsed.close}>`)
				top.rawEnd = parsed.rawEnd
				continue
			}
			stack[stack.length - 1].children.push(parsed)
			if (parsed.kind === 'element' && !parsed.selfClose) stack.push(parsed)
		}
		else {
			stack[stack.length - 1].children.push(readText())
		}
	}
	if (stack.length > 1) fail(`标签未闭合：${stack.slice(1).map((n) => n.name).join(', ')}`)
	return root
}

/** Serialize a node tree back to an XML string (raw slices pass through untouched). */
export function serializeXml(node) {
	if (!node) return ''
	if (node.kind === 'root') return node.children.map(serializeXml).join('')
	if (node.kind === 'text' || node.kind === 'raw') return node.raw
	// element
	if (node.selfClose) return node.raw
	const children = (node.children ?? []).map(serializeXml).join('')
	if (node.rawEnd !== undefined) return `${node.raw}${children}${node.rawEnd}`
	// Built-from-scratch open tag without explicit end: synthesize the end tag.
	return `${node.raw}${children}</${node.name}>`
}

/** First element in `children` matching a local/qualified name (or null). */
export function findChild(node, name) {
	for (const child of node?.children ?? []) {
		if (child.kind === 'element' && child.name === name) return child
	}
	return null
}

/** All elements matching a name, at one level. */
export function filterChildren(node, name) {
	return (node?.children ?? []).filter((child) => child.kind === 'element' && child.name === name)
}

/** Depth-first search for the first element with the given name. */
export function findDescendant(node, name) {
	for (const child of node?.children ?? []) {
		if (child.kind !== 'element') continue
		if (child.name === name) return child
		const hit = findDescendant(child, name)
		if (hit) return hit
	}
	return null
}

/** Concatenated decoded text of all descendant text nodes. */
export function textOf(node) {
	let out = ''
	const walk = (n) => {
		for (const child of n?.children ?? []) {
			if (child.kind === 'text') out += child.text
			else if (child.kind === 'element') walk(child)
		}
	}
	walk(node)
	return out
}

/**
 * Build a fresh element node from scratch.
 * @param {string} name
 * @param {Record<string, string|number|boolean>} [attrs]
 * @param {Array<string|object>} [children] - text strings (escaped) or nodes
 */
export function makeElement(name, attrs = {}, children = []) {
	const attrText = Object.entries(attrs)
		.map(([key, value]) => ` ${key}="${escapeXml(String(value))}"`)
		.join('')
	const node = { kind: 'element', name, attrs, children: [], raw: `<${name}${attrText}>` }
	for (const child of children) {
		if (typeof child === 'string') node.children.push({ kind: 'text', text: child, raw: escapeXml(child) })
		else node.children.push(child)
	}
	return node
}
