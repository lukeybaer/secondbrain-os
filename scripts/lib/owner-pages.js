'use strict';

// Pages Amy publishes for the owner to open on his phone (Owner decision: "chat
// should give links to nicely formatted html pages I can access from my phone ...
// this wall of text, in separate messages, often cut off doesn't work").
//
// One HTML file per page under the data directory; the backend serves it at
// /p/<id>. The id is 128 random bits and is the only key to the page: a link opens
// that one page and nothing else, so no sign-in token ever passes through a model.
// A page is written by a model, so it is served with scripts, forms and outside
// files switched off.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The https front door that already carries every backend path to the owner's phone.
const DEFAULT_PAGE_BASE_URL = 'https://your-api-id.execute-api.us-east-1.amazonaws.com/prod';
const PAGE_ROUTE = /^\/p(?:\/|$)/;
const PAGE_PATH = /^\/p\/([0-9a-f]{32})\/?$/;
const MAX_SOURCE_CHARS = 1_500_000;
const TITLE_CHARS = 160;
// A reply longer than this goes out as a page link. About one phone screen.
const REPLY_PAGE_OVER_CHARS = 1800;
const LEAD_CHARS = 500;
const CLOSING_CHARS = 500;

const PAGE_HEADERS = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'private, no-store',
});

const HOUSE_STYLE = [
  ':root{color-scheme:dark}',
  '*{box-sizing:border-box}',
  'html{-webkit-text-size-adjust:100%}',
  'body{margin:0;background:#0f0f0f;color:#ece8e1;font:17px/1.62 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}',
  'main{max-width:720px;margin:0 auto;padding:26px 18px 72px}',
  '.amy-head{border-bottom:1px solid #2a2622;margin:0 0 22px;padding:0 0 14px}',
  '.amy-head h1{font-size:1.5rem;line-height:1.25;margin:0 0 6px;color:#f5f1ea}',
  '.amy-head p{margin:0;color:#9a938a;font-size:.85rem}',
  'h1,h2,h3,h4{line-height:1.3;color:#f5f1ea}',
  'h1{font-size:1.5rem;margin:0 0 .6em}',
  'h2{font-size:1.22rem;margin:1.8em 0 .5em;color:#c98a4b}',
  'h3{font-size:1.06rem;margin:1.5em 0 .4em}',
  'h4{font-size:1rem;margin:1.3em 0 .3em;color:#bdb5aa}',
  'p{margin:0 0 1em}',
  'a{color:#c98a4b;word-break:break-word}',
  'ul,ol{padding-left:1.3em;margin:0 0 1em}',
  'li{margin:.3em 0}',
  'blockquote{margin:0 0 1em;padding:.2em 0 .2em 1em;border-left:3px solid #c98a4b;color:#cfc8bd}',
  'hr{border:0;border-top:1px solid #2a2622;margin:1.8em 0}',
  'code{background:#1b1917;padding:.1em .35em;border-radius:4px;font-size:.92em}',
  'pre{background:#1b1917;padding:14px;border-radius:8px;overflow-x:auto}',
  'pre code{background:none;padding:0}',
  '.table-wrap{overflow-x:auto;margin:0 0 1em}',
  'table{border-collapse:collapse;width:100%;font-size:.95rem}',
  'th,td{border:1px solid #2a2622;padding:8px 10px;text-align:left;vertical-align:top}',
  'th{background:#171513;color:#c98a4b}',
  'img{max-width:100%;height:auto}',
].join('');

function pageBaseUrl(env = process.env) {
  return String(env.AMY_PAGE_BASE_URL || DEFAULT_PAGE_BASE_URL).replace(/\/+$/, '');
}

function pagesDir(dataDir) {
  return path.join(dataDir, 'owner-pages');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

// Bold, italics, code, links: the marks a model writes in plain chat text.
function inline(text) {
  return escapeHtml(text)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<]*[^\s<.,;:!?)\]])/g, '$1<a href="$2">$2</a>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g, '$1<em>$2</em>');
}

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => inline(cell.trim()));
}

// Plain or lightly marked text laid out as a page: headings, lists, quotes, tables,
// code and paragraphs. Anything it does not know stays a paragraph, never raw markup.
function renderText(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let paragraph = [];
  let list = null;
  const closeParagraph = () => {
    if (paragraph.length) out.push(`<p>${paragraph.join('<br>')}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  const closeAll = () => {
    closeParagraph();
    closeList();
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      closeAll();
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      closeAll();
      continue;
    }
    const heading = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      closeAll();
      const level = Math.min(4, heading[1].length + 1);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      closeAll();
      out.push('<hr>');
      continue;
    }
    if (line.includes('|') && TABLE_RULE.test(lines[index + 1] || '')) {
      closeAll();
      const head = tableCells(line);
      const rows = [];
      index += 2;
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      index -= 1;
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead><tbody>${rows
          .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      closeAll();
      const quoted = [quote[1]];
      while (index + 1 < lines.length && /^\s*>/.test(lines[index + 1])) {
        index += 1;
        quoted.push(lines[index].replace(/^\s*>\s?/, ''));
      }
      out.push(`<blockquote>${quoted.map(inline).join('<br>')}</blockquote>`);
      continue;
    }
    const bullet = /^\s*(?:[-*•])\s+(.+)$/.exec(line);
    const numbered = /^\s*\d{1,3}[.)]\s+(.+)$/.exec(line);
    if (bullet || numbered) {
      closeParagraph();
      const tag = bullet ? 'ul' : 'ol';
      if (list && list.tag !== tag) closeList();
      if (!list) list = { tag, items: [] };
      list.items.push(inline((bullet || numbered)[1]));
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += `<br>${inline(line.trim())}`;
      continue;
    }
    closeList();
    paragraph.push(inline(line.trim()));
  }
  closeAll();
  return out.join('\n');
}

// A model colors its markup for a white page, and this page is dark: near-black
// text vanished into it. Text and background colors a model sets are dropped, so
// the house style colors everything. Its layout (widths, borders, spacing) stays.
const COLOR_PROPERTY = /^(?:color|background(?:-color|-image)?)$/i;

function withoutColorDeclarations(css) {
  return String(css)
    .split(';')
    .filter((declaration) => !COLOR_PROPERTY.test(declaration.split(':')[0].trim()))
    .join(';');
}

function withoutColorRules(css) {
  return String(css).replace(/\{([^{}]*)\}/g, (_all, declarations) => `{${withoutColorDeclarations(declarations)}}`);
}

function withoutAuthorColors(markup) {
  return String(markup).replace(/<[a-z][^>]*>/gi, (tag) =>
    tag
      .replace(/\sbgcolor\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/^(<font\b[^>]*?)\scolor\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '$1')
      .replace(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/gi, (_all, quote, css) => {
        const kept = withoutColorDeclarations(css).trim();
        return kept ? ` style=${quote}${kept}${quote}` : '';
      }),
  );
}

// What a model hands over as its own markup: a whole document or a fragment. Its
// layout styles are kept, its scripts and anything that loads or posts elsewhere are not.
function splitModelHtml(html) {
  const styles = [];
  let source = String(html).replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_all, css) => {
    styles.push(withoutColorRules(css));
    return '';
  });
  const body = /<body\b[^>]*>([\s\S]*?)(?:<\/body>|$)/i.exec(source);
  source = body ? body[1] : source.replace(/<head\b[\s\S]*?<\/head>/gi, '');
  const inner = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|title|iframe|object|noscript)\b[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/<\/?(?:html|head|body|meta|link|base|embed|form|input|button)\b[^>]*>/gi, '')
    .replace(/<!doctype[^>]*>/gi, '')
    .trim();
  return { inner: withoutAuthorColors(inner), styles };
}

function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(?:br|hr)\b[^>]*>|<\/(?:p|div|h[1-6]|li|tr|blockquote|pre|section|article|header|table)>/gi, '\n')
      .replace(/<\/(?:td|th)>/gi, ' | ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pageDate(now) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(now);
}

function pageDocument({ title, inner, styles = [], now = new Date() }) {
  const ownHeading = /<h1\b/i.test(inner);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${HOUSE_STYLE}</style>`,
    ...styles.map((css) => `<style>${css}</style>`),
    '</head>',
    '<body>',
    '<main>',
    `<header class="amy-head">${ownHeading ? '' : `<h1>${escapeHtml(title)}</h1>`}<p>From Amy, ${escapeHtml(pageDate(now))} Central</p></header>`,
    inner,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function publishOwnerPage({ dataDir, title, html, text, env = process.env, now = new Date() } = {}) {
  if (!dataDir) throw new Error('publishOwnerPage requires dataDir');
  const ownMarkup = typeof html === 'string' && html.trim() ? html : null;
  const plain = typeof text === 'string' && text.trim() ? text : null;
  if (!ownMarkup && !plain) throw new Error('A page needs html or text.');
  if ((ownMarkup || plain).length > MAX_SOURCE_CHARS) throw new Error('The page is too large to publish.');
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS) || 'From Amy';
  const parts = ownMarkup ? splitModelHtml(ownMarkup) : { inner: renderText(plain), styles: [] };
  if (!htmlToText(parts.inner)) throw new Error('The page has no readable text.');
  const document = pageDocument({ title: cleanTitle, inner: parts.inner, styles: parts.styles, now });
  const id = crypto.randomBytes(16).toString('hex');
  const dir = pagesDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.html`);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, document, { mode: 0o600 });
  fs.renameSync(temp, file);
  const pageText = htmlToText(parts.inner);
  return {
    id,
    url: `${pageBaseUrl(env)}/p/${id}`,
    file,
    title: cleanTitle,
    bytes: Buffer.byteLength(document),
    words: pageText.split(/\s+/).filter(Boolean).length,
    page_text: pageText,
  };
}

function plainAnswer(status, body, method) {
  return {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
    body: method === 'HEAD' ? '' : body,
  };
}

// The backend's answer for a page path, or null when the path is not a page path.
// A page that does not exist answers 404, never a sign-in page: the reply checker
// reads anything under 400 as a working link.
function readOwnerPage({ dataDir, urlPath, method = 'GET' } = {}) {
  const requested = String(urlPath || '');
  if (!PAGE_ROUTE.test(requested)) return null;
  if (method !== 'GET' && method !== 'HEAD') return plainAnswer(405, 'Method not allowed', method);
  const match = PAGE_PATH.exec(requested);
  if (!match || !dataDir) return plainAnswer(404, 'Not found', method);
  let body;
  try {
    body = fs.readFileSync(path.join(pagesDir(dataDir), `${match[1]}.html`), 'utf8');
  } catch {
    return plainAnswer(404, 'Not found', method);
  }
  // A page stored before a model's colors were dropped is repaired as it is opened.
  const headEnd = body.indexOf('</head>');
  if (headEnd >= 0) body = body.slice(0, headEnd) + withoutAuthorColors(body.slice(headEnd));
  return {
    status: 200,
    headers: { ...PAGE_HEADERS, 'Content-Length': String(Buffer.byteLength(body)) },
    body: method === 'HEAD' ? '' : body,
  };
}

function stripMarks(line) {
  return String(line || '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Chat shows text exactly as typed, so the marks a model writes for headings, bold
// and code reach the owner as literal symbols. They come off; words, line breaks and
// links stay as they are.
function plainChatText(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1');
}

function cutAtSentence(text, limit) {
  const clean = String(text || '').trim();
  if (clean.length <= limit) return clean;
  const head = clean.slice(0, limit);
  const sentenceEnd = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! '), head.lastIndexOf('\n'));
  if (sentenceEnd >= limit / 3) return head.slice(0, sentenceEnd + 1).trim();
  const wordEnd = head.lastIndexOf(' ');
  return `${head.slice(0, wordEnd > 0 ? wordEnd : limit).trim()}...`;
}

function replyPageOverChars(env = process.env) {
  const configured = Number(env.AMY_TELEGRAM_PAGE_OVER_CHARS);
  return Number.isFinite(configured) && configured >= 400 ? configured : REPLY_PAGE_OVER_CHARS;
}

// A reply too long for one comfortable message, turned into a page and the short
// message that carries its link: the opening lines, the link, and the closing lines,
// because a question for the owner usually comes last. Null when the reply is short.
function longReplyAsPage({ dataDir, text, env = process.env, now = new Date() } = {}) {
  const full = String(text || '');
  if (!dataDir || full.length <= replyPageOverChars(env)) return null;
  const paragraphs = full
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  const first = paragraphs[0] || full;
  const firstLine = stripMarks(first.split('\n')[0]);
  const title = firstLine.length <= 80 ? firstLine.replace(/[.:]$/, '') : cutAtSentence(firstLine, 80);
  const page = publishOwnerPage({ dataDir, title, text: full, env, now });
  const plainLines = (part) => part.split('\n').map(stripMarks).filter(Boolean).join('\n');
  // A bare heading says too little on its own, so the paragraph under it comes along.
  const opening = first.length < 120 && paragraphs.length > 2 ? `${plainLines(first)}\n\n${plainLines(paragraphs[1])}` : plainLines(first);
  const lead = cutAtSentence(opening, LEAD_CHARS);
  const last = paragraphs.length > 1 ? paragraphs[paragraphs.length - 1] : '';
  const lastQuestion = /[^.!?\n]*\?\s*$/.exec(last);
  const closing = last.length <= CLOSING_CHARS ? last : lastQuestion ? lastQuestion[0].trim() : '';
  return {
    text: [lead, `The full reply is on one page, made for your phone: ${page.url}`, closing].filter(Boolean).join('\n\n'),
    page,
  };
}

module.exports = {
  DEFAULT_PAGE_BASE_URL,
  PAGE_HEADERS,
  REPLY_PAGE_OVER_CHARS,
  htmlToText,
  longReplyAsPage,
  pageBaseUrl,
  pagesDir,
  plainChatText,
  publishOwnerPage,
  readOwnerPage,
  renderText,
  replyPageOverChars,
};
