import { ExtractedContent } from '../types/types';
import { createMarkdownContent } from 'defuddle/full';
import { sanitizeFileName } from './string-utils';
import { buildVariables, addSchemaOrgDataToVariables } from './shared';
import browser from './browser-polyfill';
import { debugLog } from './debug';
import dayjs from 'dayjs';
import { AnyHighlightData, TextHighlightData, HighlightData, collapseGroupsForExport, groupHighlights } from './highlighter';
import { generalSettings } from './storage-utils';
import {
	getElementByXPath,
	wrapElementWithMark,
	wrapTextWithMark
} from './dom-utils';

// Define ElementHighlightData type inline since it's not exported from highlighter.ts
interface ElementHighlightData extends HighlightData {
	type: 'element';
}

function canHighlightElement(element: Element): boolean {
	// List of elements that can't be nested inside mark
	const unsupportedElements = ['img', 'video', 'audio', 'iframe', 'canvas', 'svg', 'math', 'table'];
	
	// Check if the element contains any unsupported elements
	const hasUnsupportedElements = unsupportedElements.some(tag => 
		element.getElementsByTagName(tag).length > 0
	);
	
	// Check if the element itself is an unsupported type
	const isUnsupportedType = unsupportedElements.includes(element.tagName.toLowerCase());
	
	return !hasUnsupportedElements && !isUnsupportedType;
}

function stripHtml(html: string): string {
	const parser = new DOMParser();
	const doc = parser.parseFromString(html, 'text/html');
	return doc.body.textContent || '';
}

function normalizeText(html: string): string {
	const parser = new DOMParser();
	const doc = parser.parseFromString(html, 'text/html');
	return buildNormalizedTextIndex(doc.body).text.trim();
}

interface ContentResponse {
	content: string;
	selectedHtml: string;
	extractedContent: ExtractedContent;
	schemaOrgData: any;
	fullHtml: string;
	highlights: AnyHighlightData[];
	title: string;
	author: string;
	description: string;
	domain: string;
	favicon: string;
	image: string;
	parseTime: number;
	published: string;
	site: string;
	wordCount: number;
	language: string;
	metaTags: { name?: string | null; property?: string | null; content: string | null }[];
}

async function sendExtractRequest(tabId: number): Promise<ContentResponse> {
	const response = await browser.runtime.sendMessage({
		action: "sendMessageToTab",
		tabId: tabId,
		message: { action: "getPageContent" }
	}) as ContentResponse & { success?: boolean; error?: string };

	// Check for explicit error from background script
	if (response && 'success' in response && !response.success && response.error) {
		throw new Error(response.error);
	}

	if (response && response.content) {
		// Ensure highlights are of the correct type
		if (response.highlights && Array.isArray(response.highlights)) {
			response.highlights = response.highlights.map((highlight: string | AnyHighlightData) => {
				if (typeof highlight === 'string') {
					return {
						type: 'text',
						id: Date.now().toString(),
						xpath: '',
						content: `<div>` + highlight + `</div>`,
						startOffset: 0,
						endOffset: highlight.length
					};
				}
				return highlight as AnyHighlightData;
			});
		} else {
			response.highlights = [];
		}
		return response;
	}

	throw new Error('No content received from page');
}

export async function extractPageContent(tabId: number): Promise<ContentResponse | null> {
	try {
		return await sendExtractRequest(tabId);
	} catch (firstError) {
		// First attempt failed — this commonly happens on Safari after an
		// extension update when a zombie content script (runtime invalidated)
		// responded to ping, preventing re-injection. Force a fresh injection
		// so the new generation's listener takes over, then retry.
		debugLog('Clipper', 'First extraction attempt failed, retrying...', firstError);
		try {
			await browser.runtime.sendMessage({ action: "forceInjectContentScript", tabId });
		} catch {
			// If force-inject fails, proceed anyway — the retry may still work.
		}
		try {
			return await sendExtractRequest(tabId);
		} catch (retryError) {
			console.error('[Obsidian Clipper] Extraction failed after retry:', retryError);
			throw new Error('Web Clipper was not able to start. Please try reloading the page.');
		}
	}
}

export async function initializePageContent(
	content: string,
	selectedHtml: string,
	extractedContent: ExtractedContent,
	currentUrl: string,
	schemaOrgData: any,
	fullHtml: string,
	highlights: AnyHighlightData[],
	title: string,
	author: string,
	description: string,
	favicon: string,
	image: string,
	published: string,
	site: string,
	wordCount: number,
	language: string,
	metaTags: { name?: string | null; property?: string | null; content: string | null }[]
) {
	try {
		currentUrl = currentUrl.replace(/#:~:text=[^&]+(&|$)/, '');

		let selectedMarkdown = '';
		if (selectedHtml) {
			content = selectedHtml;
			selectedMarkdown = createMarkdownContent(selectedHtml, currentUrl);
		}

		// Process highlights after getting the base content
		const highlightFootnotes: string[] = [];
		if (generalSettings.highlighterEnabled && generalSettings.highlightBehavior !== 'no-highlights' && highlights && highlights.length > 0) {
			content = processHighlights(content, highlights, highlightFootnotes);
		}

		const cleanContentHtml = stripHighlightFootnoteTokens(content);
		const markdownBody = applyHighlightFootnotes(
			createMarkdownContent(content, currentUrl),
			highlightFootnotes
		);

		const highlightsData = collapseGroupsForExport(highlights, c => createMarkdownContent(c, currentUrl));

		const noteName = sanitizeFileName(title);

		const currentVariables = buildVariables({
			title,
			author,
			content: markdownBody,
			contentHtml: cleanContentHtml,
			url: currentUrl,
			fullHtml,
			description,
			favicon,
			image,
			published,
			site,
			language,
			wordCount,
			selection: selectedMarkdown,
			selectionHtml: selectedHtml,
			highlights: highlights.length > 0 ? JSON.stringify(highlightsData) : '',
			schemaOrgData,
			metaTags,
			extractedContent,
		});

		debugLog('Variables', 'Available variables:', currentVariables);

		return {
			noteName,
			currentVariables
		};
	} catch (error: unknown) {
		console.error('Error in initializePageContent:', error);
		if (error instanceof Error) {
			throw new Error(`Unable to initialize page content: ${error.message}`);
		} else {
			throw new Error('Unable to initialize page content: Unknown error');
		}
	}
}

const FOOTNOTE_TOKEN_PREFIX = 'OBSIDIANHLNOTE';
const FOOTNOTE_TOKEN_SUFFIX = 'END';
const FOOTNOTE_TOKEN_REGEX = /OBSIDIANHLNOTE(\d+)END/g;

export function stripHighlightFootnoteTokens(text: string): string {
	return text.replace(FOOTNOTE_TOKEN_REGEX, '');
}

function formatFootnoteDefinition(label: string, note: string): string {
	const lines = note.split(/\r?\n/);
	const firstLine = lines[0];
	const rest = lines
		.slice(1)
		.map(line => (line.length > 0 ? `    ${line}` : ''))
		.join('\n');
	return rest ? `[^${label}]: ${firstLine}\n${rest}` : `[^${label}]: ${firstLine}`;
}

export function applyHighlightFootnotes(markdown: string, footnotes: string[]): string {
	if (!footnotes.length) return markdown;

	const labelByIndex = new Map<number, string>();
	const orderedDefs: string[] = [];
	let nextNumber = 1;

	const replaced = markdown.replace(FOOTNOTE_TOKEN_REGEX, (_match, rawIdx: string) => {
		const idx = Number(rawIdx);
		const note = footnotes[idx];
		if (!note) return '';
		let label = labelByIndex.get(idx);
		if (!label) {
			while (markdown.includes(`[^note-${nextNumber}]`)) {
				nextNumber++;
			}
			label = `note-${nextNumber++}`;
			labelByIndex.set(idx, label);
			orderedDefs.push(formatFootnoteDefinition(label, note));
		}
		return `[^${label}]`;
	});

	if (!orderedDefs.length) return replaced;
	return `${replaced.trimEnd()}\n\n${orderedDefs.join('\n\n')}`;
}

function collectNotesByGroup(highlights: AnyHighlightData[]): Map<string, string> {
	const notesByGroup = new Map<string, string[]>();
	for (const h of highlights) {
		const key = h.groupId ?? h.id;
		const cleaned = (h.notes ?? []).map(n => n.trim()).filter(Boolean);
		if (cleaned.length > 0) {
			const existing = notesByGroup.get(key);
			if (existing) existing.push(...cleaned);
			else notesByGroup.set(key, [...cleaned]);
		}
	}
	const result = new Map<string, string>();
	for (const [key, notes] of notesByGroup) {
		result.set(key, notes.join('\n\n'));
	}
	return result;
}

export function processHighlights(
	content: string,
	highlights: AnyHighlightData[],
	footnotes?: string[],
): string {
	// First check if highlighter is enabled and we have highlights
	if (!generalSettings.highlighterEnabled || !highlights?.length) {
		return content;
	}

	// Then check the behavior setting
	if (generalSettings.highlightBehavior === 'no-highlights') {
		return content;
	}

	const notesByGroup = footnotes ? collectNotesByGroup(highlights) : null;

	if (generalSettings.highlightBehavior === 'replace-content') {
		if (!notesByGroup || notesByGroup.size === 0) {
			return highlights.map(highlight => highlight.content).join('');
		}
		return groupHighlights(highlights).map(group => {
			const groupKey = group[0].groupId ?? group[0].id;
			const html = group.map(h => h.content).join('');
			const note = notesByGroup.get(groupKey);
			if (!note || !footnotes) return html;
			const idx = footnotes.push(note) - 1;
			return `${html}${FOOTNOTE_TOKEN_PREFIX}${idx}${FOOTNOTE_TOKEN_SUFFIX}`;
		}).join('');
	}

	if (generalSettings.highlightBehavior === 'highlight-inline') {
		debugLog('Highlights', 'Using content length:', content.length);

		const parser = new DOMParser();
		const doc = parser.parseFromString(content, 'text/html');
		const tempDiv = doc.body;

		const textHighlights = filterAndSortHighlights(highlights);
		debugLog('Highlights', 'Processing highlights:', textHighlights.length);

		const lastMarkByGroup = new Map<string, HTMLElement>();
		for (const highlight of textHighlights) {
			const mark = processHighlight(highlight, tempDiv as HTMLDivElement);
			if (mark && notesByGroup) {
				const groupKey = highlight.groupId ?? highlight.id;
				if (notesByGroup.has(groupKey)) {
					lastMarkByGroup.set(groupKey, mark);
				}
			}
		}

		if (notesByGroup && footnotes) {
			for (const [groupKey, mark] of lastMarkByGroup) {
				const note = notesByGroup.get(groupKey);
				if (!note) continue;
				const idx = footnotes.push(note) - 1;
				mark.after(doc.createTextNode(`${FOOTNOTE_TOKEN_PREFIX}${idx}${FOOTNOTE_TOKEN_SUFFIX}`));
			}
		}

		// Serialize back to HTML
		const serializer = new XMLSerializer();
		let result = '';
		Array.from(tempDiv.childNodes).forEach(node => {
			if (node.nodeType === Node.ELEMENT_NODE) {
				result += serializer.serializeToString(node);
			} else if (node.nodeType === Node.TEXT_NODE) {
				result += node.textContent;
			}
		});
		
		return result;
	}

	// Default fallback
	return content;
}

function filterAndSortHighlights(highlights: AnyHighlightData[]): (TextHighlightData | ElementHighlightData)[] {
	return highlights
		.filter((h): h is (TextHighlightData | ElementHighlightData) => {
			if (h.type === 'text') {
				return !!(h.xpath?.trim() || h.content?.trim());
			}
			if (h.type === 'element') {
				// Keep element highlights (e.g. <figure> callout/quote cards)
				// that carry highlightable text content; content-extractor runs
				// in the popup document, so we cannot resolve the page's xpath
				// against `document` here.
				return !!(h.content?.trim() && normalizeText(h.content));
			}
			return false;
		})
		.sort((a, b) => {
			if (a.xpath && b.xpath) {
				const elementA = getElementByXPath(a.xpath);
				const elementB = getElementByXPath(b.xpath);
				if (elementA === elementB && a.type === 'text' && b.type === 'text') {
					return b.startOffset - a.startOffset;
				}
			}
			return 0;
		});
}

function processHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement): HTMLElement | null {
	try {
		if (highlight.xpath) {
			return processXPathHighlight(highlight, tempDiv);
		} else {
			return processContentBasedHighlight(highlight, tempDiv);
		}
	} catch (error) {
		debugLog('Highlights', 'Error processing highlight:', error);
		return null;
	}
}

function processXPathHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement): HTMLElement | null {
	const element = document.evaluate(
		highlight.xpath,
		tempDiv,
		null,
		XPathResult.FIRST_ORDERED_NODE_TYPE,
		null
	).singleNodeValue as Element;

	if (element) {
		const expected = normalizeText(highlight.content);
		if (highlight.type === 'element') {
			const actual = (element.textContent || '').replace(/\s+/g, ' ').trim();
			if (!expected || actual === expected) {
				const mark = wrapElementWithMark(element);
				trimMarkEdges(mark);
				return mark;
			}
		} else {
			const textHighlight = highlight as TextHighlightData;
			const actualSlice = (element.textContent || '')
				.slice(textHighlight.startOffset, textHighlight.endOffset)
				.replace(/\s+/g, ' ')
				.trim();
			if (!expected || actualSlice === expected) {
				const mark = wrapTextWithMark(element, textHighlight);
				if (mark) {
					trimMarkEdges(mark);
					return mark;
				}
			}
		}
	}

	// Xpath didn't resolve (common when the highlight was created in a
	// different mode — reader vs live — with a different DOM structure).
	// Fall back to finding the highlight's text in the article content.
	debugLog('Highlights', 'Xpath not found, falling back to text search:', highlight.xpath);
	return processContentBasedHighlight(highlight, tempDiv);
}

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function commonPrefixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let i = 0;
	while (i < max && a[i] === b[i]) i++;
	return i;
}

function commonSuffixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let i = 0;
	while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
	return i;
}

const BLOCK_BOUNDARY_TAGS = new Set([
	'P', 'DIV', 'BLOCKQUOTE', 'LI', 'UL', 'OL', 'PRE', 'FIGCAPTION', 'FIGURE',
	'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'TR', 'SECTION', 'ARTICLE', 'ASIDE', 'BR',
]);

interface TextSegment {
	node: Text;
	normStart: number;
	normEnd: number;
	prevWasSpace: boolean;
}

interface NormalizedIndex {
	text: string;
	segments: TextSegment[];
}

function closestBlockAncestor(node: Node, root: Element): Element {
	let cur: Node | null = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
	while (cur && cur !== root) {
		if (cur.nodeType === Node.ELEMENT_NODE && BLOCK_BOUNDARY_TAGS.has((cur as Element).tagName.toUpperCase())) {
			return cur as Element;
		}
		cur = cur.parentElement;
	}
	return root;
}

function buildNormalizedTextIndex(root: Element): NormalizedIndex {
	const segments: TextSegment[] = [];
	let text = '';
	let prevWasSpace = true;
	let lastBlock: Element | null = null;

	const doc = root.ownerDocument || document;
	const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) => {
			if (node.parentElement?.closest('script, style, noscript, svg')) {
				return NodeFilter.FILTER_REJECT;
			}
			return NodeFilter.FILTER_ACCEPT;
		},
	});

	let node: Node | null;
	while ((node = walker.nextNode())) {
		const block = closestBlockAncestor(node, root);
		if (lastBlock && block !== lastBlock && !prevWasSpace) {
			text += ' ';
			prevWasSpace = true;
		}
		lastBlock = block;

		const normStart = text.length;
		const segPrevWasSpace = prevWasSpace;
		const raw = node.textContent || '';
		for (let i = 0; i < raw.length; i++) {
			if (/\s/.test(raw[i])) {
				if (!prevWasSpace) {
					text += ' ';
					prevWasSpace = true;
				}
			} else {
				text += raw[i];
				prevWasSpace = false;
			}
		}
		segments.push({ node: node as Text, normStart, normEnd: text.length, prevWasSpace: segPrevWasSpace });
	}

	return { text, segments };
}

function findSegmentForOffset(segments: TextSegment[], offset: number): TextSegment | null {
	let lo = 0;
	let hi = segments.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const seg = segments[mid];
		if (offset < seg.normStart) hi = mid - 1;
		else if (offset >= seg.normEnd) lo = mid + 1;
		else return seg;
	}
	return null;
}

function domPositionForNormalizedOffset(index: NormalizedIndex, offset: number): { node: Text; offset: number } | null {
	const seg = findSegmentForOffset(index.segments, offset);
	if (!seg) return null;
	const target = offset - seg.normStart;
	const raw = seg.node.textContent || '';
	let emitted = 0;
	let prevWasSpace = seg.prevWasSpace;
	for (let i = 0; i < raw.length; i++) {
		const isSpace = /\s/.test(raw[i]);
		if (isSpace) {
			if (!prevWasSpace) {
				if (emitted === target) return { node: seg.node, offset: i };
				emitted++;
				prevWasSpace = true;
			}
		} else {
			if (emitted === target) return { node: seg.node, offset: i };
			emitted++;
			prevWasSpace = false;
		}
	}
	return null;
}

// Move leading/trailing <br> and whitespace outside <mark> so markdown
// conversion never emits `==text  \n==` (which breaks Obsidian highlights).
function trimMarkEdges(mark: HTMLElement): void {
	const doc = mark.ownerDocument || document;
	while (mark.firstChild) {
		const first = mark.firstChild;
		if (first.nodeType === Node.ELEMENT_NODE && (first as Element).tagName === 'BR') {
			mark.before(first);
		} else if (first.nodeType === Node.TEXT_NODE) {
			const val = first.nodeValue || '';
			const lead = val.match(/^\s+/);
			if (!lead) break;
			if (lead[0].length === val.length) {
				mark.before(first);
			} else {
				first.nodeValue = val.slice(lead[0].length);
				mark.before(doc.createTextNode(lead[0]));
				break;
			}
		} else {
			break;
		}
	}
	while (mark.lastChild) {
		const last = mark.lastChild;
		if (last.nodeType === Node.ELEMENT_NODE && (last as Element).tagName === 'BR') {
			mark.after(last);
		} else if (last.nodeType === Node.TEXT_NODE) {
			const val = last.nodeValue || '';
			const trail = val.match(/\s+$/);
			if (!trail) break;
			if (trail[0].length === val.length) {
				mark.after(last);
			} else {
				last.nodeValue = val.slice(0, val.length - trail[0].length);
				mark.after(doc.createTextNode(trail[0]));
				break;
			}
		} else {
			break;
		}
	}
}

function wrapSingleRangeWithMark(doc: Document, startNode: Text, startOffset: number, endNode: Text, endOffset: number): HTMLElement | null {
	const range = doc.createRange();
	range.setStart(startNode, startOffset);
	range.setEnd(endNode, endOffset);
	if (range.collapsed) return null;

	const mark = doc.createElement('mark');
	try {
		range.surroundContents(mark);
	} catch {
		mark.appendChild(range.extractContents());
		range.insertNode(mark);
	}
	trimMarkEdges(mark);
	return mark;
}

// Find `searchText` inside `root` using whitespace-normalized matching (with
// optional prefix/suffix disambiguation) and wrap it in <mark>. If the matched
// span crosses multiple block elements (e.g. a multi-paragraph blockquote),
// wraps each block's portion separately so Turndown doesn't see <mark><p>...</p></mark>.
function findAndMarkNormalized(
	root: Element,
	searchText: string,
	textQuote?: { prefix?: string; suffix?: string },
): HTMLElement | null {
	const normalized = normalizeWhitespace(searchText);
	if (!normalized) return null;

	const index = buildNormalizedTextIndex(root);
	const prefix = (textQuote?.prefix || '').replace(/\s+/g, ' ');
	const suffix = (textQuote?.suffix || '').replace(/\s+/g, ' ');

	let bestStart = -1;
	let bestScore = -1;
	for (let from = 0; from <= index.text.length;) {
		const pos = index.text.indexOf(normalized, from);
		if (pos === -1) break;
		const before = index.text.slice(Math.max(0, pos - prefix.length), pos);
		const after = index.text.slice(pos + normalized.length, pos + normalized.length + suffix.length);
		const score = commonSuffixLength(before, prefix) + commonPrefixLength(after, suffix);
		if (score > bestScore) {
			bestScore = score;
			bestStart = pos;
		}
		from = pos + Math.max(1, normalized.length);
	}
	if (bestStart === -1) return null;

	const startPos = domPositionForNormalizedOffset(index, bestStart);
	const endPos = domPositionForNormalizedOffset(index, bestStart + normalized.length - 1);
	if (!startPos || !endPos) return null;

	const doc = root.ownerDocument || document;
	const startBlock = closestBlockAncestor(startPos.node, root);
	const endBlock = closestBlockAncestor(endPos.node, root);

	if (startBlock === endBlock) {
		return wrapSingleRangeWithMark(doc, startPos.node, startPos.offset, endPos.node, endPos.offset + 1);
	}

	// Span crosses block boundaries: collect per-block (first, last) text slices
	// from the matched segments so each block gets its own clean <mark>.
	const startSegIdx = index.segments.findIndex(s => s.node === startPos.node);
	const endSegIdx = index.segments.findIndex(s => s.node === endPos.node);
	if (startSegIdx === -1 || endSegIdx === -1 || startSegIdx > endSegIdx) return null;

	const blockSpans: Array<{ startNode: Text; startOffset: number; endNode: Text; endOffset: number }> = [];
	let curBlock: Element | null = null;
	for (let i = startSegIdx; i <= endSegIdx; i++) {
		const seg = index.segments[i];
		if (seg.normEnd <= seg.normStart) continue;
		const sOff = i === startSegIdx ? startPos.offset : 0;
		const eOff = i === endSegIdx ? endPos.offset + 1 : (seg.node.textContent?.length ?? 0);
		if (eOff <= sOff) continue;
		const block = closestBlockAncestor(seg.node, root);
		if (block !== curBlock || blockSpans.length === 0) {
			blockSpans.push({ startNode: seg.node, startOffset: sOff, endNode: seg.node, endOffset: eOff });
			curBlock = block;
		} else {
			const last = blockSpans[blockSpans.length - 1];
			last.endNode = seg.node;
			last.endOffset = eOff;
		}
	}

	let lastMark: HTMLElement | null = null;
	for (const span of blockSpans) {
		const mark = wrapSingleRangeWithMark(doc, span.startNode, span.startOffset, span.endNode, span.endOffset);
		if (mark) lastMark = mark;
	}
	return lastMark;
}

function processContentBasedHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement): HTMLElement | null {
	const searchText = normalizeText(highlight.content);
	if (!searchText) return null;

	const parser = new DOMParser();
	const doc = parser.parseFromString(highlight.content, 'text/html');
	const contentDiv = doc.body;
	const textQuote = highlight.type === 'text' ? highlight.textQuote : undefined;
	const sourceRoot = contentDiv.firstElementChild;
	const sourceTag = sourceRoot?.tagName?.toLowerCase();

	// For element highlights (e.g. a <figure> message box containing a
	// <figcaption> and a <blockquote>), Defuddle often strips or restructures
	// the <figure>/<figcaption>, leaving the inner <blockquote> or heading.
	// Prefer highlighting that inner blockquote/text if the full figure doesn't match.
	if (highlight.type === 'element' && sourceTag === 'figure') {
		const innerBq = sourceRoot?.querySelector('blockquote');
		if (innerBq) {
			const bqText = normalizeText(innerBq.outerHTML);
			if (bqText) {
				for (const candidate of Array.from(tempDiv.querySelectorAll('blockquote'))) {
					if (normalizeWhitespace(candidate.textContent || '').includes(bqText)) {
						const mark = findAndMarkNormalized(candidate, bqText);
						if (mark) return mark;
					}
				}
				const fallbackMark = findAndMarkNormalized(tempDiv, bqText);
				if (fallbackMark) return fallbackMark;
			}
		}
		const innerHeading = sourceRoot?.querySelector('h1, h2, h3, h4, h5, h6');
		if (innerHeading) {
			const hText = normalizeText(innerHeading.outerHTML);
			if (hText) {
				const mark = findAndMarkNormalized(tempDiv, hText);
				if (mark) return mark;
			}
		}
	}

	// Pass 1: prefer matching inside an element of the same block tag so
	// duplicate text in a different element type (e.g. <p> vs <td>) picks the
	// right container.
	if (sourceTag && sourceTag !== 'div') {
		const candidates = Array.from(tempDiv.querySelectorAll(sourceTag));
		for (const candidate of candidates) {
			const candidateText = normalizeWhitespace(candidate.textContent || '');
			if (candidateText.includes(searchText)) {
				const mark = findAndMarkNormalized(candidate, searchText, textQuote);
				if (mark) return mark;
			}
		}
	}

	// Pass 2: tag-agnostic normalized match across the whole extracted article.
	// Handles text boxes / callouts / quotes where Defuddle changed the wrapper
	// tag (e.g. <div> -> <blockquote> or <blockquote> -> <p>) or where the
	// highlight spans inline formatting (<em>, <strong>, <a>) or line breaks.
	return findAndMarkNormalized(tempDiv, searchText, textQuote);
}
