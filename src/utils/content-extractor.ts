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
	return stripHtml(html).replace(/\s+/g, ' ').trim();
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
			if (h.type === 'element' && h.xpath?.trim()) {
				const element = getElementByXPath(h.xpath);
				return element ? canHighlightElement(element) : false;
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
				return wrapElementWithMark(element);
			}
		} else {
			const textHighlight = highlight as TextHighlightData;
			const actualSlice = (element.textContent || '')
				.slice(textHighlight.startOffset, textHighlight.endOffset)
				.replace(/\s+/g, ' ')
				.trim();
			if (!expected || actualSlice === expected) {
				const mark = wrapTextWithMark(element, textHighlight);
				if (mark) return mark;
			}
		}
	}

	// Xpath didn't resolve (common when the highlight was created in a
	// different mode — reader vs live — with a different DOM structure).
	// Fall back to finding the highlight's text in the article content.
	debugLog('Highlights', 'Xpath not found, falling back to text search:', highlight.xpath);
	return processContentBasedHighlight(highlight, tempDiv);
}

function processContentBasedHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement): HTMLElement | null {
	const parser = new DOMParser();
	const doc = parser.parseFromString(highlight.content, 'text/html');
	const contentDiv = doc.body;

	// Serialize the inner content
	const serializer = new XMLSerializer();
	let innerContent = '';

	if (contentDiv.children.length === 1 && contentDiv.firstElementChild?.tagName === 'DIV') {
		Array.from(contentDiv.firstElementChild.childNodes).forEach(node => {
			if (node.nodeType === Node.ELEMENT_NODE) {
				innerContent += serializer.serializeToString(node);
			} else if (node.nodeType === Node.TEXT_NODE) {
				innerContent += node.textContent;
			}
		});
	} else {
		Array.from(contentDiv.childNodes).forEach(node => {
			if (node.nodeType === Node.ELEMENT_NODE) {
				innerContent += serializer.serializeToString(node);
			} else if (node.nodeType === Node.TEXT_NODE) {
				innerContent += node.textContent;
			}
		});
	}

	const paragraphs = Array.from(contentDiv.querySelectorAll('p'));
	if (paragraphs.length) {
		return processContentParagraphs(paragraphs, tempDiv);
	}

	// For non-paragraph blocks (td, li, blockquote, etc.), match by
	// element type to avoid false positives when the same text appears
	// in a different element (e.g., "iPhone 16e" in a <p> AND a <td>).
	const sourceRoot = contentDiv.firstElementChild;
	const sourceTag = sourceRoot?.tagName?.toLowerCase();
	if (sourceTag && sourceTag !== 'p') {
		const searchText = normalizeText(highlight.content);
		const candidates = Array.from(tempDiv.querySelectorAll(sourceTag));
		for (const candidate of candidates) {
			const candidateText = (candidate.textContent || '').replace(/\s+/g, ' ').trim();
			if (candidateText === searchText) {
				return wrapElementWithMark(candidate);
			}
			if (candidateText.includes(searchText)) {
				return processInlineContent(searchText, candidate as HTMLElement, true);
			}
		}
	}

	return processInlineContent(innerContent, tempDiv);
}

function processContentParagraphs(sourceParagraphs: Element[], tempDiv: HTMLDivElement): HTMLElement | null {
	// Strip each target paragraph's text once, reused across every source
	// paragraph and both the exact and substring passes below.
	const targets = Array.from(tempDiv.querySelectorAll('p'))
		.map(p => ({ el: p, text: stripHtml(p.outerHTML).trim() }));

	let lastMark: HTMLElement | null = null;
	sourceParagraphs.forEach(sourceParagraph => {
		const sourceText = stripHtml(sourceParagraph.outerHTML).trim();
		if (!sourceText) return;
		debugLog('Highlights', 'Looking for paragraph:', sourceText);

		// Try an exact whole-paragraph match first.
		const exact = targets.find(t => t.text === sourceText);
		if (exact) {
			debugLog('Highlights', 'Found matching paragraph:', exact.el.outerHTML);
			lastMark = wrapElementWithMark(exact.el);
			return;
		}

		// A sentence highlighted within a paragraph is stored as that fragment
		// wrapped in a shallow <p>, so it never equals the full paragraph. Mark
		// the substring inside the containing paragraph (fixes #446 / #852).
		const container = targets.find(t => t.text.includes(sourceText));
		if (container) {
			debugLog('Highlights', 'Found containing paragraph for partial highlight:', container.el.outerHTML);
			const mark = processInlineContent(sourceParagraph.outerHTML, container.el, true);
			if (mark) lastMark = mark;
		}
	});
	return lastMark;
}

// Locate the text node + offset for a character position within `root`'s
// concatenated text. Used to build a range that may span multiple text nodes.
function findTextNodeAtOffset(root: Node, offset: number): { node: Node; index: number } | null {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let consumed = 0;
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const length = node.textContent?.length || 0;
		if (consumed + length >= offset) return { node, index: offset - consumed };
		consumed += length;
	}
	return null;
}

// Wrap `searchText` in a <mark>. When `spanInline` is set the match is resolved
// against the element's full text and may cross inline elements (a link/bold
// mid-sentence), so it uses extractContents() — surroundContents() throws when
// a range crosses element boundaries. Callers pass a scoped element in that
// case; the whole-body fallback stays single-node so a range can't span blocks.
function processInlineContent(content: string, root: HTMLElement, spanInline = false): HTMLElement | null {
	const searchText = stripHtml(content).trim();
	if (!searchText) return null;
	debugLog('Highlights', 'Searching for text:', searchText);

	if (spanInline) {
		const index = (root.textContent || '').indexOf(searchText);
		if (index === -1) return null;
		const start = findTextNodeAtOffset(root, index);
		const end = findTextNodeAtOffset(root, index + searchText.length);
		if (!start || !end) return null;

		const range = document.createRange();
		range.setStart(start.node, start.index);
		range.setEnd(end.node, end.index);
		if (range.collapsed) return null;

		const mark = document.createElement('mark');
		mark.appendChild(range.extractContents());
		range.insertNode(mark);
		debugLog('Highlights', 'Created mark element:', mark.outerHTML);
		return mark;
	}

	// Single text node match: safe for a whole-body search since the range
	// can't span unrelated blocks.
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const index = (node.textContent || '').indexOf(searchText);
		if (index === -1) continue;

		const range = document.createRange();
		range.setStart(node, index);
		range.setEnd(node, index + searchText.length);

		const mark = document.createElement('mark');
		range.surroundContents(mark);
		debugLog('Highlights', 'Created mark element:', mark.outerHTML);
		return mark;
	}
	return null;
}
