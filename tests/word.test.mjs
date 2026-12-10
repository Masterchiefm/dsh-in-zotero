// Offline tests for the Word read/write toolchain — no Zotero, no dsh engine.
//
//   1. src/word/zip.js    : docx 包的 zip 读写往返
//   2. src/word/xml.js    : 字节保真往返、实体、属性里的 `>`
//   3. src/word/htmlruns.js: Zotero HTML → 段落/run（text 逐字等于 textContent；
//                           与 WPS-Citation 插件的 html.js 同规则——相邻仓库
//                           ../WPS-Citation 存在时用同一批样例做交叉校验）
//   4. src/word/docx.js   : 文档创建/域扫描（嵌套、同段多域）/域更新/书目跨段/
//                           ZOTERO_PREF 文档偏好双落盘
//   5. src/word/index.js  : blocks DSL 规划 + 装配（喂假的 word.format 结果，
//                           与 Zotero 端 word.format 的返回契约一致）
//
// Usage: node tests/word.test.mjs

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readZip, writeZip } from '../dsh-plugin/src/word/zip.js'
import { parseXml, serializeXml, decodeEntities, parseDocumentElement, makeElement, textOf } from '../dsh-plugin/src/word/xml.js'
import { compileHtml, runsXml, htmlToParagraphs } from '../dsh-plugin/src/word/htmlruns.js'
import {
	WordDocument,
	bibliographyParagraphsXml,
	citationFieldRunsXml,
	pprXml,
	textRunXml,
} from '../dsh-plugin/src/word/docx.js'
import { buildDocument, doubleParenWarnings, planBlocks, withExistingCitationsForBibliography } from '../dsh-plugin/src/word/index.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

let failed = 0
let total = 0
function check(name, ok, detail = '') {
	total += 1
	if (!ok) failed += 1
	console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail ? ` — ${detail}` : ''}`)
}

// ---------------------------------------------------------------- zip.js

console.log('\n--- zip read/write ---')
{
	const entries = new Map([['a/one.xml', Buffer.from('<a/>')], ['b/two.txt', Buffer.from('中文内容')]])
	const round = readZip(writeZip(entries))
	check('zip round-trips entries byte-identically', round.get('a/one.xml').toString() === '<a/>' && round.get('b/two.txt').toString() === '中文内容')
	check('zip skips directory-style entries and reports 2 files', round.size === 2, String(round.size))
}

// ---------------------------------------------------------------- xml.js

console.log('\n--- xml parse/serialize ---')
{
	const src = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="urn"><w:body><w:p w:rsidR="00A1B2C3"><w:r><w:t xml:space="preserve">a&amp;b&lt;c&gt;   x </w:t></w:r></w:p></w:body></w:document>'
	const node = parseXml(src)
	check('parse+serialize round-trips byte-identically', serializeXml(node) === src)
	const docEl = node.children.find((c) => c.kind === 'element')
	const text = docEl.children[0].children[0].children[0].children[0].children[0].text
	check('text entities decode', text === 'a&b<c>   x ', JSON.stringify(text))
}
{
	// '>' inside a quoted attribute must not break the tag scanner
	const src = '<w:p w:x="a&gt;b>c"><w:r/></w:p>'
	const node = parseXml(src)
	check('quoted > in attribute survives', node.children[0].attrs['w:x'] === 'a>b>c' && serializeXml(node) === src)
}
{
	const node = parseXml('<a x="1"><!-- keep --><b/><c><![CDATA[raw]]>t</c></a>')
	check('comments/CDATA/self-close survive a round-trip', serializeXml(node) === '<a x="1"><!-- keep --><b/><c><![CDATA[raw]]>t</c></a>')
}
check('numeric entity decode', decodeEntities('&#169;&#x1F600;') === '©😀')

// ---------------------------------------------------------------- htmlruns.js

console.log('\n--- Zotero HTML → runs ---')
{
	const { text, paragraphs } = compileHtml('<i>Zhang</i> and Wang (2020)')
	check('citation text matches textContent exactly', text === 'Zhang and Wang (2020)', JSON.stringify(text))
	check('italic run is one of two merged runs with w:i', paragraphs[0].runsXml.includes('<w:i/>') && paragraphs[0].runsXml.includes('>Zhang<') && paragraphs[0].runsXml.includes(' and Wang (2020)'))
}
{
	// whitespace-only text containing newlines is layout indent, not content
	const { text } = compileHtml('<div class="csl-entry">A</div>\n  <div class="csl-entry">B</div>')
	check('inter-tag whitespace newlines dropped, entries split', text === 'A\nB', JSON.stringify(text))
}
{
	// second-field-align: left margin + tabs + right inline stay ONE paragraph
	const html = '<div class="csl-bib-body"><div class="csl-entry"><div class="csl-left-margin">1.</div><div class="csl-right-inline">Zhang A (2020) Something</div></div><div class="csl-entry"><div class="csl-left-margin">2.</div><div class="csl-right-inline">Wang B (2021) Other</div></div></div>'
	const { paragraphs, text } = compileHtml(html, { tabCount: 1 })
	check('bibliography entries become separate paragraphs', paragraphs.length === 2, String(paragraphs.length))
	check('margin+inline merged in one paragraph with a tab', paragraphs[0].text === '1.\tZhang A (2020) Something', JSON.stringify(paragraphs[0].text))
	check('sup/sub/color formatting carried', compileHtml('x<sup>2</sup><span style="color:#FF0000;">r</span>').paragraphs[0].runsXml.includes('superscript') && compileHtml('<span style="color:#f00;">r</span>').paragraphs[0].runsXml.includes('w:val="FF0000"'))
	check('bibliography text content equality', text === '1.\tZhang A (2020) Something\n2.\tWang B (2021) Other', JSON.stringify(text))
}

// wps-addon html.js 交叉校验：同一批 HTML，两边摊平规则必须给出相同文字。
// 加载项本体 0.1.36 起住在相邻仓库 ../WPS-Citation（本仓库不再打包它）——
// 仓库在旁边时就地校验，不在则跳过（CI 只检本仓库）。
{
	const addonHtmlPath = path.join(ROOT, '..', 'WPS-Citation', 'content', 'wps-addon', 'js', 'html.js')
	if (fs.existsSync(addonHtmlPath)) {
	const addonVm = (async () => {
		const vm = await import('node:vm')
		const textNode = (value) => ({ nodeType: 3, nodeValue: value, childNodes: [] })
		const domNode = (tag, attrs, children) => ({
			nodeType: 1,
			localName: tag,
			childNodes: children,
			getAttribute: (name) => attrs?.[name] ?? null,
			get textContent() {
				return children.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('')
			},
			querySelector: (sel) => (children.some((c) => c.nodeType === 1 && c.localName === sel) ? children.find((c) => c.nodeType === 1 && c.localName === sel) : null),
		})
		return { vm, domNode, textNode }
	})()
	const { vm, domNode, textNode } = await addonVm
	const htmlCtx = vm.createContext({ window: {}, DOMParser: null })
	vm.runInContext(fs.readFileSync(addonHtmlPath, 'utf8'), htmlCtx)
	// html.js 需要 DOM 树；这里直接喂自建节点树（fromNode 入口，wps.test.mjs 同款）
	const tree = domNode('div', { class: 'csl-entry' }, [
		domNode('div', { class: 'csl-left-margin' }, [textNode('1.')]),
		domNode('div', { class: 'csl-right-inline' }, [
			textNode('Zhang '),
			domNode('i', {}, [textNode('et al')]),
			textNode(' (2020) Title.'),
		]),
	])
	const compiled = htmlCtx.ZW.Html.fromNode(tree, { tabCount: 2 })
	// 与本仓库实现对比：相同树结构（手工转成 parseXml 形态再摊平）
	const xmlTree = parseXml('<div class="csl-entry"><div class="csl-left-margin">1.</div><div class="csl-right-inline">Zhang <i>et al</i> (2020) Title.</div></div>')
	const ours = compileHtml(serializeXml(xmlTree), { tabCount: 2 })
	check('cross-check vs wps-addon html.js: same text',
		compiled.text.replace(/\r/g, '\n') === ours.text, `wps=${JSON.stringify(compiled.text)} ours=${JSON.stringify(ours.text)}`)
	check('cross-check vs wps-addon html.js: same spans count',
		compiled.spans.filter((s) => s.fmt.italic).length === ours.paragraphs[0].atoms.filter((a) => a.fmt?.italic).length)
	}
	else {
		console.log('skip  cross-check vs wps-addon html.js (sibling ../WPS-Citation not present)')
	}
}

// ---------------------------------------------------------------- docx.js

console.log('\n--- document create/read ---')
{
	const CITE_CODE = ' ADDIN ZOTERO_ITEM CSL_CITATION {"citationID":"AbCd1234","properties":{"formattedCitation":"(Zhang, 2020)","plainCitation":"(Zhang, 2020)","noteIndex":0},"citationItems":[{"id":1,"uris":["http://zotero.org/users/local/v3aG8nQf/items/ABCD2345"],"itemData":{"id":1,"type":"article-journal","title":"T"}}],"schema":"https://github.com/citation-style-language/schema/raw/master/csl-citation.json"} '
	const doc = WordDocument.create()
	doc.insertParagraphXml([
		`<w:p>${pprXml({ style: 'Title' })}${textRunXml('论 文')}</w:p>`,
		`<w:p>${pprXml({ style: 'Heading1' })}${textRunXml('引言')}</w:p>`,
		`<w:p>${textRunXml('前人研究表明问题很多 ')}${citationFieldRunsXml(CITE_CODE, textRunXml('(Zhang, 2020)'))}${textRunXml('，本文继续。')}</w:p>`,
	])
	const fields = doc.fields()
	check('citation field scanned with wire/text/ordinal', fields.length === 1 && fields[0].wire.startsWith('ITEM CSL_CITATION ') && fields[0].text === '(Zhang, 2020)' && fields[0].ordinal === 0)
	check('plain-text paragraphs present', doc.body.children.filter((c) => c.name === 'w:p').length === 3)
	const outline = doc.outline()
	check('outline reports title/heading/paragraph', outline.blocks[0].type === 'title' && outline.blocks[1].type === 'heading' && outline.blocks[2].type === 'paragraph')
	check('outline carries citation items', outline.blocks[2].citations?.[0].items?.[0].uris[0].includes('users/local/'))
	const bytes = doc.save()
	const reopened = WordDocument.open(bytes)
	check('save→open round-trip preserves fields', reopened.fields().length === 1 && reopened.fields()[0].text === '(Zhang, 2020)')
	const openBytes = WordDocument.open(bytes).save()
	check('resave of untouched doc is byte-identical', Buffer.compare(bytes, openBytes) === 0)

	console.log('\n--- field update (citation) ---')
	{
		const d2 = WordDocument.open(bytes)
		const field = d2.fields()[0]
		const newCode = CITE_CODE.replace('AbCd1234', 'EfGh5678').replace('(Zhang, 2020)', '(Zhang, 2021)')
		d2.updateCitationField(field, { code: newCode, resultRunsXml: textRunXml('(Zhang, 2021)') })
		const after = d2.fields()
		check('updated code+text visible after update', after[0].code.includes('EfGh5678') && after[0].text === '(Zhang, 2021)')
	}
	console.log('\n--- same-paragraph multi-citation + nesting ---')
	{
		const d3 = WordDocument.create()
		const code1 = CITE_CODE.replace('AbCd1234', 'IdJk9012')
		const code2 = CITE_CODE.replace('AbCd1234', 'LmNo3456')
		// 第二条引文的结果里嵌一个 PAGE 域（嵌套域：其代码不进外层文字、其结果并进外层文字）
		const nested = '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>7</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
		d3.insertParagraphXml([
			`<w:p>${citationFieldRunsXml(code1, textRunXml('(Zhang, 2020)'))}${textRunXml(' and ')}${citationFieldRunsXml(code2, nested + textRunXml(' p.7'))}</w:p>`,
		])
		const fs2 = d3.fields()
		check('two citations in one paragraph get ordinals 0/1', fs2.length === 2 && fs2[0].ordinal === 0 && fs2[1].ordinal === 1)
		check('nested field code excluded, nested result included', fs2[1].text === '7 p.7', JSON.stringify(fs2[1].text))
		d3.updateCitationField(fs2[1], { resultRunsXml: textRunXml('(Wang, 2021)') })
		check('update targets the SECOND field by ordinal', d3.fields()[1].text === '(Wang, 2021)' && d3.fields()[0].text === '(Zhang, 2020)')
	}
}

console.log('\n--- bibliography field (spans paragraphs) ---')
{
	const BIB_CODE = ' ADDIN ZOTERO_BIBL {"uncited":[],"omitted":[],"custom":[]} CSL_BIBLIOGRAPHY '
	const doc = WordDocument.create()
	const entries = [{ runsXml: textRunXml('Entry one text') }, { runsXml: textRunXml('Entry two, with <i>italics</i> replaced') }]
	const ppr = { style: 'Bibliography', ind: { left: 720, hanging: 720 }, spacing: { line: 240, after: 120 }, tabs: [720] }
	doc.insertParagraphXml(bibliographyParagraphsXml(BIB_CODE, entries, ppr))
	const fields = doc.fields()
	check('bibliography field found once, multi-paragraph text joined', fields.length === 1 && fields[0].isBibliography && fields[0].text === 'Entry one text\nEntry two, with <i>italics</i> replaced', JSON.stringify(fields[0]?.text))
	check('bibliography field spans blocks', fields[0].endBlock > fields[0].blockIndex)
	// 换成 3 条（段落数变化）再替换
	const newEntries = entries.concat([{ runsXml: textRunXml('Entry three') }])
	const newXml = bibliographyParagraphsXml(BIB_CODE, newEntries, ppr)
	doc.replaceBibliographyField(fields[0], newXml)
	const again = doc.fields()
	check('replaced bibliography has 3 paragraphs and still one field', doc.body.children.filter((c) => c.name === 'w:p').length === 3 && again.length === 1 && again[0].text.split('\n').length === 3)
	const removed = WordDocument.create()
	removed.insertParagraphXml([`<w:p>${textRunXml('keep me')}</w:p>`].concat(bibliographyParagraphsXml(BIB_CODE, entries, ppr)))
	removed.removeBibliographyField(removed.fields()[0])
	check('removeBibliography leaves body clean', removed.body.children.filter((c) => c.name === 'w:p').length === 1)
}

console.log('\n--- bibliography-only append registers existing citations (0.1.26 事故回归) ---')
{
	const CITE_A = ' ADDIN ZOTERO_ITEM CSL_CITATION {"citationID":"RgaA0001","properties":{"formattedCitation":"(Liu, 2021)","plainCitation":"(Liu, 2021)","noteIndex":0},"citationItems":[{"id":593,"uris":["http://zotero.org/users/local/items/A1"],"itemData":{"id":593,"type":"article-journal","title":"T1"}}],"schema":"https://github.com/citation-style-language/schema/raw/master/csl-citation.json"} '
	const CITE_B = ' ADDIN ZOTERO_ITEM CSL_CITATION {"citationID":"RgaB0002","properties":{"formattedCitation":"(Wang, 2025)","plainCitation":"(Wang, 2025)","noteIndex":0},"citationItems":[{"id":550,"uris":["http://zotero.org/users/local/items/B2"],"itemData":{"id":550,"type":"article-journal","title":"T2"}}],"schema":"https://github.com/citation-style-language/schema/raw/master/csl-citation.json"} '
	const doc = WordDocument.create()
	doc.insertParagraphXml([
		`<w:p>${textRunXml('综述 ')}${citationFieldRunsXml(CITE_A, textRunXml('(Liu, 2021)'))}</w:p>`,
		`<w:p>${textRunXml('进展 ')}${citationFieldRunsXml(CITE_B, textRunXml('(Wang, 2025)'))}${citationFieldRunsXml(CITE_A, textRunXml('(Liu, 2021)'))}</w:p>`,
		`<w:p>${bibliographyParagraphsXml(' ADDIN ZOTERO_BIBL {} CSL_BIBLIOGRAPHY ', [{ runsXml: textRunXml('e') }], { style: 'Bibliography' }).join('')}</w:p>`,
	])
	const opClusters = [] // bibliography-only 块：自身没有引文簇
	const augmented = withExistingCitationsForBibliography(opClusters, true, doc)
	const codes = augmented.map((c) => c[0].code)
	check('bibliography-only append picks up existing citation codes',
		augmented.length === 2 && codes.includes(CITE_A.trim()) && codes.includes(CITE_B.trim()),
		JSON.stringify(codes.map((c) => c.slice(0, 40))))
	check('duplicate citation code registered once', augmented.filter((c) => c[0].code === CITE_A.trim()).length === 1)
	check('no citations wanted → clusters unchanged', withExistingCitationsForBibliography(opClusters, false, doc) === opClusters)
	check('no existing fields → clusters unchanged', (() => {
		const empty = WordDocument.create()
		return withExistingCitationsForBibliography([[{ id: 1 }]], true, empty).length === 1
	})())
}

console.log('\n--- Zotero document prefs (Word-native XML form) ---')
{
	const doc = WordDocument.create()
	const prefsXml = '<data data-version="3" zotero-version="7.0.30"><session id="5cqcVvHd"/><style id="http://www.zotero.org/styles/apa" locale="en-US" hasBibliography="1" bibliographyStyleHasBeenSet="1"/><prefs><pref name="fieldType" value="Field"/><pref name="automaticJournalAbbreviations" value="true"/></prefs></data>'
	doc.writeZoteroPrefs({ prefsXml })
	const read = doc.zoteroPrefs()
	check('XML v3 prefs parsed into normalized shape', read?.style?.styleID === 'http://www.zotero.org/styles/apa' && read?.style?.hasBibliography === true && read?.dataVersion === 3 && read?.sessionID === '5cqcVvHd')
	check('custom.xml stays single-root (properties inside Properties)',
		/^<\?xml[^>]*\?>\s*<Properties[\s\S]*<\/Properties>\s*$/.test(doc.partText('docProps/custom.xml')) && (doc.partText('docProps/custom.xml').match(/<\/Properties>/g) ?? []).length === 1, doc.partText('docProps/custom.xml').slice(0, 220))
	check('property elements are INSIDE the root element', doc.partText('docProps/custom.xml').includes('</Properties><property') === false)
	check('no customXml parts written (Word 原生 b:Sources 地盘不碰)',
		![...doc.parts.keys()].some((k) => k.startsWith('customXml')))
	check('content-type override registered for custom.xml', doc.partText('[Content_Types].xml').includes('/docProps/custom.xml'))
	// Word 严格校验 custom.xml 根命名空间：写成 custom-document-properties（多了
	// 一个 document）会让真机 Word 弹「发现无法读取的内容」修复框并剥掉整个部件
	// （WPS 宽容，0.1.33 实弹教训）。ECMA-376 的 URI 是 custom-properties。
	check('custom.xml root namespace is the ECMA-376 custom-properties URI',
		doc.partText('docProps/custom.xml').includes('officeDocument/2006/custom-properties"')
		&& !doc.partText('docProps/custom.xml').includes('custom-document-properties'))
	// 长内容分块 + 覆盖写不残留
	const longXml = `<data data-version="3"><style id="${'x'.repeat(600)}"/></data>`
	doc.writeZoteroPrefs({ prefsXml: longXml })
	const read2 = doc.zoteroPrefs()
	check('chunked prefs (>255 chars) reassemble', read2?.style?.styleID === 'x'.repeat(600))
	const propCount = (doc.partText('docProps/custom.xml').match(/ZOTERO_PREF_/g) ?? []).length
	check('old pref chunks replaced, never duplicated', propCount === Math.ceil(longXml.length / 255), String(propCount))
	const reopened = WordDocument.open(doc.save())
	check('prefs survive save/open', reopened.zoteroPrefs()?.style?.styleID === 'x'.repeat(600))
	// WPS 加载项写的 JSON v4 旧文档也要认
	const jsonDoc = WordDocument.create()
	const jsonPrefs = JSON.stringify({ style: { styleID: 'apa-json', locale: 'zh-CN' }, prefs: { fieldType: 'Field' }, dataVersion: 4 })
	{
		// 手工构造 WPS 加载项形态的 custom.xml（JSON 块属性）
		const chunks = []
		for (let i = 0; i < jsonPrefs.length; i += 255) chunks.push(jsonPrefs.slice(i, i + 255))
		const props = chunks.map((chunk, i) => {
			const prop = makeElement('property', { fmtid: '{D5CDD505-2E9C-101B-9397-08002B2CF9AE}', pid: i + 2, name: `ZOTERO_PREF_${i + 1}` })
			prop.children.push(makeElement('vt:lpwstr', {}, [chunk]))
			return serializeXml(prop)
		}).join('')
		const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' + props + '</Properties>'
		jsonDoc.parts.set('docProps/custom.xml', Buffer.from(xml, 'utf8'))
	}
	check('legacy JSON v4 prefs (WPS 加载项形态) still parsed', jsonDoc.zoteroPrefs()?.style?.styleID === 'apa-json')
}

console.log('\n--- schema-fidelity details ---')
{
	check('pprXml emits CT_PPr order (tabs before spacing/ind/jc)', (() => {
		const ppr = pprXml({ style: 'Bibliography', tabs: [420], spacing: { after: 0, line: 480 }, ind: { left: 720, hanging: 720 }, align: 'both' })
		return ppr.indexOf('<w:tabs>') < ppr.indexOf('<w:spacing')
			&& ppr.indexOf('<w:spacing') < ppr.indexOf('<w:ind')
			&& ppr.indexOf('<w:ind') < ppr.indexOf('<w:jc')
	})(), pprXml({ style: 'B', tabs: [1], spacing: { after: 0 }, ind: { left: 1 }, align: 'both' }))
	check('instrText keeps quotes raw, escapes only & < > (Word 原生同款)', (() => {
		const xml = citationFieldRunsXml(' ADDIN ZOTERO_ITEM CSL_CITATION {"citationID":"X&1<2"} ', '')
		return xml.includes('{"citationID"') && xml.includes('&amp;1&lt;2') && !xml.includes('&quot;')
	})())
	check('instrText JSON decodes back to the original code', (() => {
		const code = ' ADDIN ZOTERO_ITEM CSL_CITATION {"a":"x&y<z>"} '
		const para = parseDocumentElement(`<w:p>${citationFieldRunsXml(code, '')}</w:p>`)
		const instr = para.children.find((c) => c.kind === 'element' && c.name === 'w:r'
			&& c.children.some((k) => k.kind === 'element' && k.name === 'w:instrText'))
			?.children.find((c) => c.name === 'w:instrText')
		return instr && textOf(instr) === code
	})())
}

console.log('\n--- editing existing documents ---')
{
	const doc = WordDocument.create()
	doc.insertParagraphXml([
		`<w:p>${textRunXml('第一段：方法与材料。')}</w:p>`,
		`<w:p>${textRunXml('第二段：结果与讨论。')}</w:p>`,
	])
	const hit = doc.findParagraphBlock('结果与讨论')
	check('findParagraphBlock matches by snippet', hit.index === 1)
	doc.insertParagraphXml([`<w:p>${textRunXml('插入在第二段之后')}</w:p>`], { afterBlock: hit.index })
	check('insertAfter lands in the right place', doc.paragraphs()[2].node && textOfNode(doc.paragraphs()[2].node) === '插入在第二段之后')
	doc.replaceParagraphBlock(hit.index, `<w:p>${textRunXml('第二段：已被替换。')}</w:p>`)
	check('replaceParagraph swaps content in place', textOfNode(doc.paragraphs()[1].node) === '第二段：已被替换。')
	try {
		doc.findParagraphBlock('不存在的文字')
		check('missing snippet throws', false)
	}
	catch (e) {
		check('missing snippet throws', /找不到/.test(e.message))
	}
}

// ---------------------------------------------------------------- index.js（DSL 规划 + 装配）

console.log('\n--- blocks DSL ---')
{
	const { plan, clusters, wantsBibliography } = planBlocks([
		{ type: 'title', text: '我的综述' },
		{ type: 'heading', level: 1, text: '背景' },
		{ type: 'paragraph', text: '没有引文的一段。' },
		{ type: 'paragraph', runs: [{ text: '有人研究过 ' }, { cite: [{ id: 101, title: 'A Paper About X', locator: '34', label: 'page' }] }, { text: ' 和 ' }, { cite: [{ id: 102, title: 'Another' }] }, { text: '。' }] },
		{ type: 'bibliography' },
	])
	check('plan keeps document order and cites become cluster refs',
		plan.length === 5 && plan[3].runs[1].cite === 0 && plan[3].runs[3].cite === 1 && wantsBibliography === true)
	check('clusters collected in document order with spec passthrough (incl. title guard)',
		clusters.length === 2 && clusters[0][0].id === 101 && clusters[0][0].title === 'A Paper About X' && clusters[0][0].locator === '34' && clusters[0][0].label === 'page' && clusters[1][0].id === 102 && clusters[1][0].title === 'Another')
	const citeCode = ' ADDIN ZOTERO_ITEM CSL_CITATION {"citationID":"Xy123456","properties":{},"citationItems":[{"id":101}],"schema":"s"} '
	const fakeFormat = {
		styleId: 'apa',
		styleTitle: 'American Psychological Association 7th edition',
		locale: 'en-US',
		clusters: [
			{ skipped: false, code: citeCode, html: '<i>Zhang</i> (2020, p. 34)', text: 'Zhang (2020, p. 34)', items: [{ id: 101, title: 'A paper' }] },
			{ skipped: true, reason: '条目已不在文库中（id 102）', text: '', items: [] },
		],
		bibliography: {
			code: ' ADDIN ZOTERO_BIBL {"uncited":[],"omitted":[],"custom":[]} CSL_BIBLIOGRAPHY ',
			html: '<div class="csl-bib-body"><div class="csl-entry">Zhang A (2020) A paper.</div><div class="csl-entry">Li B (2021) Other.</div></div>',
			text: 'Zhang A (2020) A paper.\nLi B (2021) Other.',
			style: { indent: 720, firstLineIndent: -720, lineSpacing: 240, entrySpacing: 120, tabStops: [], tabStopsCount: 0 },
		},
		prefs: { xml: '<data data-version="3" zotero-version="10.0"><session id="Ab12cd34"/><style id="apa" locale="en-US" hasBibliography="1" bibliographyStyleHasBeenSet="1"/><prefs><pref name="fieldType" value="Field"/></prefs></data>' },
	}
	const { doc, stats } = buildDocument(plan, fakeFormat)
	check('built document has 7 paragraphs (title/heading/plain/cite/bib-title/2 entries)',
		doc.body.children.filter((c) => c.name === 'w:p').length === 7, String(doc.body.children.filter((c) => c.name === 'w:p').length))
	check('stats count cites and bib entries', stats.citations === 2 && stats.bibliographyEntries === 2)
	const fields = doc.fields()
	check('citation field embedded with real Zotero code', fields.some((f) => f.wire.startsWith('ITEM CSL_CITATION ') && f.text === 'Zhang (2020, p. 34)'))
	check('bibliography heading present', doc.outline().blocks.some((b) => b.type === 'heading' && b.text === '参考文献列表'))
	check('prefs written into the built document', doc.zoteroPrefs()?.style?.styleID === 'apa')
	// 结构校验：宁可报错也不静默丢内容（实测事故——嵌套 blocks 被丢弃只留标题还报 ok）
	const expectThrow = (label, blocks, message) => {
		try {
			planBlocks(blocks)
			check(label, false, '没有抛错')
		}
		catch (e) {
			check(label, e.code === 'word/invalid' && (!message || message.test(e.message)), e.message)
		}
	}
	expectThrow('nested blocks rejected', [
		{ type: 'paragraph', blocks: [{ type: 'paragraph', text: '误嵌套' }] },
	], /嵌套的 blocks/)
	expectThrow('text+runs conflict rejected', [
		{ type: 'paragraph', text: 'x', runs: [{ text: 'y' }] },
	], /二选一/)
	expectThrow('run without text/cite rejected', [
		{ type: 'paragraph', runs: [{ bold: true }] },
	], /既没有 text 也没有 cite/)
	expectThrow('empty cite rejected', [
		{ type: 'paragraph', runs: [{ cite: [] }] },
	], /非空数组/)
	{
		const { plan } = planBlocks([{ type: 'paragraph', runs: ['裸字符串也行', { text: '普通' }] }])
		check('plain-string runs tolerated', plan[0].runs.length === 2 && plan[0].runs[0].text === '裸字符串也行')
	}
	{
		const { plan: bad } = planBlocks([{ type: 'paragraph', runs: [
			{ text: '全过程（' }, { cite: [{ id: 101 }] }, { text: '）。以及 ' }, { cite: [{ id: 102 }] }, { text: ' 正常。' },
		] }])
		const warns = doubleParenWarnings(bad)
		check('double-paren detected around first cite only', warns.length === 1 && /双括号/.test(warns[0]))
		const { plan: good } = planBlocks([{ type: 'paragraph', runs: [
			{ text: '全过程由 ' }, { cite: [{ id: 101 }] }, { text: ' 支撑，后续 ' }, { cite: [{ id: 102 }] }, { text: '。' },
		] }])
		check('clean wrapping produces no warning', doubleParenWarnings(good).length === 0)
	}
}

function textOfNode(node) {
	let out = ''
	const walk = (n) => {
		for (const child of n.children ?? []) {
			if (child.kind === 'text') out += child.text
			else if (child.kind === 'element') walk(child)
		}
	}
	walk(node)
	return out
}

// ---------------------------------------------------------------- Zotero 侧 word.js（chrome 脚本，vm 加载）

	console.log('\n--- title guard (bridge) ---')
{
	const vm = await import('node:vm')
	const ctx = vm.createContext({ DSH: { Util: { log() {} } } })
	vm.runInContext(fs.readFileSync(path.join(ROOT, 'zotero-plugin/content/scripts/word.js'), 'utf8'), ctx)
	const { titleMatches } = ctx.DSH.Word._internals
	check('exact match (case/punctuation tolerant)', titleMatches('Structure-Guided AAV Capsid Evolution!', 'structure guided aav capsid evolution') === true)
	check('contains tolerance for truncated subtitles', titleMatches('AAV capsid evolution strategies', 'AAV Capsid Evolution Strategies for Enhanced CNS Gene Delivery') === true)
	check('wrong title rejected', titleMatches('Some Unrelated Paper', 'Structure-guided AAV capsid evolution strategies') === false)
	check('short fragments never fuzzy-match', titleMatches('a b', 'a b c d e') === false)
	check('empty title never matches', titleMatches('', 'anything') === false)
}

console.log(`\n${failed}/${total} failed`)
if (failed > 0) process.exit(1)
