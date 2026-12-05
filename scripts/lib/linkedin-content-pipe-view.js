'use strict';

// Dashboard rendering for the LINKEDIN CONTENT PIPE leader feed. Each drafted
// comment has one control: "Copy + open post" copies the comment to the
// clipboard (copyLinkedInComment in the page script) and opens the post on
// LinkedIn. LinkedIn has no comment pre-fill link, so the owner pastes and
// posts every comment. There is deliberately no send, like or repost control.

const escapeHtml = (value) =>
  String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const safeUrl = (url) => (/^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:(?:activity|share|ugcPost):\d+\/$/.test(String(url || '')) ? String(url) : '');

const clip = (value, max) => {
  const text = String(value || '').trim();
  return text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}...`;
};

function openLink(row) {
  const url = safeUrl(row.link);
  return url ? `<a class="act lcp-open" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open post</a>` : '';
}

function commentBlock(row, kind, index, text) {
  const url = safeUrl(row.link);
  const label = `${kind === 'thoughtful' ? 'Thoughtful' : 'Contrarian'} ${index + 1}`;
  return `<div class="lcp-comment lcp-${kind}" data-kind="${kind}">
      <div class="lcp-comment-label">${label}</div>
      <p class="lcp-comment-text">${escapeHtml(text)}</p>
      ${url ? `<a class="act lcp-copy" data-action="copy-comment" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Copy + open post</a>` : ''}
    </div>`;
}

function renderFaceRow(row) {
  return `<li class="item-row lcp-row" data-item="post-${escapeHtml(row.n)}">
    <div class="lcp-head"><strong>${escapeHtml(row.name)}</strong> <span class="lcp-meta">rank ${escapeHtml(row.rank)} · ${escapeHtml(row.posted || '')}</span></div>
    <p class="lcp-excerpt">${escapeHtml(clip(row.post, 140))}</p>
    <p class="lcp-meta">4 comments ready ${openLink(row)}</p>
  </li>`;
}

function renderDetailPost(row) {
  return `<article class="detail-item lcp-post" data-item="post-${escapeHtml(row.n)}">
    <header class="detail-h"><strong>${escapeHtml(row.name)}</strong> <span class="lcp-meta">${escapeHtml(row.role || '')} · rank ${escapeHtml(row.rank)} · ${escapeHtml(row.posted || '')}</span></header>
    <p class="lcp-excerpt">${escapeHtml(row.post)}</p>
    ${row.shared ? `<blockquote class="lcp-shared">${escapeHtml(row.shared)}</blockquote>` : ''}
    <p class="lcp-meta">${escapeHtml(row.engagement || '')} ${openLink(row)}</p>
    ${row.thoughtful.map((text, i) => commentBlock(row, 'thoughtful', i, text)).join('')}
    ${row.contrarian.map((text, i) => commentBlock(row, 'contrarian', i, text)).join('')}
  </article>`;
}

function renderLinkedInContentPipe(data, detail = false) {
  if (!data || !data.available) {
    return `<div class="tile-metric metric-red">BLOCKED</div><p>${escapeHtml((data && data.reason) || 'The LinkedIn content pipe card is unavailable.')}</p>`;
  }
  const posts = Array.isArray(data.posts) ? data.posts : [];
  const footer = `${data.skipped ? `<p class="tile-footnote lcp-skipped">Skipped: ${escapeHtml(data.skipped)}</p>` : ''}
<p class="tile-footnote lcp-note">${escapeHtml(data.note)}</p>
<p class="tile-footnote">${escapeHtml(data.date)}. Watching ${escapeHtml(data.watching || '')} Scanned ${escapeHtml(data.scannedLine || '')}</p>`;
  if (!posts.length) {
    const head = detail ? '' : '<div class="tile-metric metric-green">0</div><div class="tile-label">new posts from top AI leaders</div>';
    return `${head}<p class="lcp-empty">${escapeHtml(data.emptyLine || 'No new posts from the watched leaders.')}</p>${footer}`;
  }
  if (detail) return `${posts.map(renderDetailPost).join('')}${footer}`;
  const more = posts.length > 3 ? `<li class="item-more">+ ${posts.length - 3} more</li>` : '';
  return `<div class="tile-metric metric-green">${posts.length}</div><div class="tile-label">new ${posts.length === 1 ? 'post' : 'posts'} from top AI leaders</div>
<ul class="tile-list lcp-list">${posts.slice(0, 3).map(renderFaceRow).join('')}${more}</ul>${footer}`;
}

const LINKEDIN_CONTENT_PIPE_CSS = `
.lcp-list { list-style:none; padding:0; margin:6px 0 0; }
.lcp-row, .lcp-post { display:block !important; margin:0 0 10px; padding:0 0 8px; border-bottom:1px solid var(--line, #e4ddd0); }
.lcp-meta { color:var(--muted, #6b6457); font-size:0.9em; }
.lcp-excerpt { margin:2px 0; line-height:1.45; }
.lcp-shared { margin:4px 0; padding:2px 8px; border-left:3px solid var(--line, #e4ddd0); color:var(--muted, #6b6457); }
.lcp-comment { margin:8px 0 0; padding:6px 8px; border-left:3px solid var(--copper, #b87333); }
.lcp-contrarian { border-left-color:var(--muted, #6b6457); }
.lcp-comment-label { font-size:0.8em; font-weight:600; text-transform:uppercase; letter-spacing:0.04em; color:var(--muted, #6b6457); }
.lcp-comment-text { margin:2px 0 4px; line-height:1.45; }
.lcp-copy, .lcp-open { font-size:0.85em; }
.lcp-open { margin-left:6px; }
`;

module.exports = { renderLinkedInContentPipe, LINKEDIN_CONTENT_PIPE_CSS, safeUrl };
