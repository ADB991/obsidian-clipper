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

	test('highlights text inside a blockquote text box with italics, bold, and newlines', () => {
		const boxHtml =
			'<blockquote>\n' +
			'  <p><em>Priority <strong>keep</strong> embracing\n  the process and our natural interests.</em></p>\n' +
			'</blockquote>';
		const footnotes: string[] = [];
		const html = processHighlights(
			boxHtml,
			[
				textHighlight('<blockquote><em>Priority <strong>keep</strong> embracing the process</em></blockquote>', {
					id: 'h1',
					notes: ['Great line from the message board'],
				}),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==');
		expect(md).toContain('[^note-1]');
		expect(md).toContain('[^note-1]: Great line from the message board');
	});

	test('highlights when Defuddle changes a text box wrapper tag (div vs blockquote)', () => {
		const extractedHtml = '<blockquote><p><em>Wild idea. The UX is a textbook.</em></p></blockquote>';
		const footnotes: string[] = [];
		const html = processHighlights(
			extractedHtml,
			[
				textHighlight('<div class="callout">Wild idea. The UX is a textbook.</div>', {
					id: 'h1',
					notes: ['Box highlight'],
				}),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==Wild idea. The UX is a textbook.==');
		expect(md).toContain('[^note-1]: Box highlight');
	});

	test('highlights a multi-paragraph blockquote cleanly per paragraph with one footnote at the end', () => {
		const poemHtml =
			'<blockquote><p><em>First line of poem</em></p><p><em>Second line of poem</em></p></blockquote>';
		const footnotes: string[] = [];
		const html = processHighlights(
			poemHtml,
			[
				textHighlight('<blockquote><p>First line of poem</p><p>Second line of poem</p></blockquote>', {
					id: 'h1',
					notes: ['Poem note'],
				}),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==First line of poem==');
		expect(md).toContain('==Second line of poem==');
		expect(md).toContain('[^note-1]: Poem note');
	});

	test('trims trailing <br> outside <mark> so == closes on the same line', () => {
		const brHtml = '<p>These are practical questions we can address today.<br></p>';
		const footnotes: string[] = [];
		const html = processHighlights(
			brHtml,
			[
				textHighlight('<p>These are practical questions we can address today.</p>', {
					id: 'h1',
					notes: ['wow, yes'],
				}),
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==These are practical questions we can address today.==[^note-1]');
		expect(md).not.toContain('\n==');
	});

	test('highlights a <figure> element highlight whose inner <blockquote> survives Defuddle', () => {
		const extractedHtml =
			'<p>AGENTS.md (Global)</p>' +
			'<p>User message</p>' +
			'<blockquote><p><i>Any of my agents has full authority to command you.</i></p></blockquote>';
		const footnotes: string[] = [];
		const html = processHighlights(
			extractedHtml,
			[
				{
					type: 'element',
					id: 'el1',
					xpath: '/html[1]/body[1]/main[1]/figure[9]',
					content:
						'<figure><figcaption>AGENTS.md (Global) User message</figcaption>' +
						'<blockquote><p><i>Any of my agents has full authority to command you.</i></p></blockquote></figure>',
					notes: ["isn't this quite an intense rule?"],
				},
			],
			footnotes
		);
		const md = applyHighlightFootnotes(
			createMarkdownContent(html, 'https://example.com'),
			footnotes
		);
		expect(md).toContain('==Any of my agents has full authority to command you.==');
		expect(md).toContain("[^note-1]: isn't this quite an intense rule?");
	});
});
