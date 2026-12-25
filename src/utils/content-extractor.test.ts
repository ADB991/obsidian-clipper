// @vitest-environment jsdom
import { describe, test, expect } from 'vitest';
import { createMarkdownContent } from 'defuddle/full';
import { processHighlights, applyHighlightFootnotes, stripHighlightFootnoteTokens } from './content-extractor';
import { TextHighlightData } from './highlighter';

// Default settings already use highlighterEnabled + 'highlight-inline', the
// behavior these tests exercise.

function textHighlight(content: string, extra: Partial<TextHighlightData> = {}): TextHighlightData {
	// xpath is empty so processing goes straight to the content-based path,
	// matching the common case where the recorded xpath (live/reader DOM)
	// doesn't resolve against the extracted article content.
	return { type: 'text', id: '1', xpath: '', content, startOffset: 0, endOffset: 0, ...extra };
}

describe('processHighlights — highlight-inline', () => {
	const article = '<p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p>';

	test('wraps a whole-paragraph highlight', () => {
		const result = processHighlights(article, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p>'),
		]);
		expect(result).toContain('<mark>A seismic shift is rocking the healthcare industry. Much like Uber once did.</mark>');
	});

	// Regression for #446 / #852: a sentence highlighted within a paragraph was
	// dropped because it never equaled the full paragraph text.
	test('wraps a sentence highlighted within a paragraph', () => {
		const result = processHighlights(article, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>'),
		]);
		expect(result).toContain('<mark>A seismic shift is rocking the healthcare industry.</mark>');
		expect(result).toContain('Much like Uber once did.');
	});

	// A partial highlight crossing an inline element must still wrap (the range
	// spans nodes, so it uses extractContents rather than surroundContents).
	test('wraps a partial highlight that spans an inline element', () => {
		const withLink = '<p>A <a href="#">seismic</a> shift is rocking the healthcare industry. Much like Uber.</p>';
		const result = processHighlights(withLink, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>'),
		]);
		const mark = new DOMParser().parseFromString(result, 'text/html').querySelector('mark');
		expect(mark).not.toBeNull();
		expect(mark!.textContent?.replace(/\s+/g, ' ').trim()).toBe('A seismic shift is rocking the healthcare industry.');
		// The link must survive inside the mark, proving the range crossed it.
		expect(mark!.querySelector('a')).not.toBeNull();
	});

	test('attaches highlight notes as markdown footnotes right after the highlighted passage', () => {
		const footnotes: string[] = [];
		const html = processHighlights(
			article,
			[
				textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>', {
					id: 'h1',
					notes: ['Check this claim against 2026 data.'],
				}),
			],
			footnotes
		);
		expect(stripHighlightFootnoteTokens(html)).not.toContain('OBSIDIANHLNOTE');

		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==A seismic shift is rocking the healthcare industry.==[^note-1]');
		expect(md).toContain('[^note-1]: Check this claim against 2026 data.');
	});

	test('numbers only annotated highlights and indents multi-line notes', () => {
		const twoParas = '<p>First key sentence.</p><p>Second key sentence.</p><p>Third key sentence.</p>';
		const footnotes: string[] = [];
		const html = processHighlights(
			twoParas,
			[
				textHighlight('<p>First key sentence.</p>', { id: 'h1', notes: ['Line one\nLine two'] }),
				textHighlight('<p>Second key sentence.</p>', { id: 'h2' }),
				textHighlight('<p>Third key sentence.</p>', { id: 'h3', notes: ['Second note'] }),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==First key sentence.==[^note-1]');
		expect(md).toContain('==Second key sentence.==');
		expect(md).not.toContain('==Second key sentence.==[^');
		expect(md).toContain('==Third key sentence.==[^note-2]');
		expect(md).toContain('[^note-1]: Line one\n    Line two');
		expect(md).toContain('[^note-2]: Second note');
	});

	test('places a single footnote at the end of a multi-block grouped highlight', () => {
		const twoParas = '<p>First paragraph of quote.</p><p>Second paragraph of quote.</p>';
		const footnotes: string[] = [];
		const html = processHighlights(
			twoParas,
			[
				textHighlight('<p>First paragraph of quote.</p>', {
					id: 'h1',
					groupId: 'grp_1',
					notes: ['Comment on the whole passage'],
				}),
				textHighlight('<p>Second paragraph of quote.</p>', {
					id: 'h2',
					groupId: 'grp_1',
				}),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==First paragraph of quote.==');
		expect(md).not.toContain('==First paragraph of quote.==[^note-1]');
		expect(md).toContain('==Second paragraph of quote.==[^note-1]');
		expect(md).toContain('[^note-1]: Comment on the whole passage');
	});

	test('falls back to content matching when xpath resolves to the wrong paragraph', () => {
		const twoParas = '<p>Intro paragraph.</p><p>Target sentence to highlight.</p>';
		const footnotes: string[] = [];
		const html = processHighlights(
			twoParas,
			[
				textHighlight('<p>Target sentence to highlight.</p>', {
					id: 'h1',
					xpath: '/html[1]/body[1]/p[1]',
					startOffset: 0,
					endOffset: 16,
					notes: ['Still attached'],
				}),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==Target sentence to highlight.==[^note-1]');
		expect(md).toContain('[^note-1]: Still attached');
	});
});
