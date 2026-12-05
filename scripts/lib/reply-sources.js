'use strict';

// Quotes behind a reply (Chat harness fix 3, owner decision).
//
// On Nov 9, three of four unfinished chat asks were call or contact recaps the
// checker refused because their details did not appear in the parts of the
// results it was shown: a long read is cut in the middle for the judge. So the
// engine ends a fact-bearing reply with a SOURCES block of exact quotes. The
// harness checks each quote word for word against the FULL text of everything
// read on the turn, shows the judge which quotes were found, and strips the block
// before the owner sees the reply.

const { readableText } = require('./read-paging.js');

const SOURCES_HEADING = /^[ \t]*(?:\*\*)?SOURCES(?:\*\*)?:?[ \t]*(?:\*\*)?[ \t]*$/im;
const QUOTE = /["“”]([^"“”\n]{6,600})["“”]/g;
const MAX_QUOTES = 40;

// Every quote mark compares equal: a SOURCES quote sits in double quotes, so the
// double quotes inside the words it copies cannot stay as they were read.
function normalize(text) {
  return String(text || '')
    .replace(/[‘’“”"]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// The reply the owner reads and the quotes behind it. The last SOURCES heading wins, so
// the word "sources" earlier in a reply is left alone.
function splitSources(reply) {
  const text = String(reply || '');
  let match = null;
  const heading = new RegExp(SOURCES_HEADING.source, 'gim');
  for (let next = heading.exec(text); next; next = heading.exec(text)) match = next;
  if (!match) return { text: text.trim(), quotes: [] };
  const block = text.slice(match.index + match[0].length);
  const quotes = [];
  for (const line of block.split(/\r?\n/)) {
    for (const found of line.matchAll(QUOTE)) {
      const after = line.slice(found.index + found[0].length).replace(/^[\s,:;-]+/, '').trim();
      quotes.push({ quote: found[1].trim(), where: after.replace(/^\((.*)\)$/, '$1').slice(0, 200) });
      if (quotes.length >= MAX_QUOTES) break;
    }
    if (quotes.length >= MAX_QUOTES) break;
  }
  return { text: text.slice(0, match.index).trim(), quotes };
}

// The engine's Read tool hands a file back as numbered lines ("12<tab>text"), so
// a sentence that wraps onto the next line has a line number in the middle of it.
// The words read are the lines without that numbering. A number that opens a
// line of the file itself has no tab or arrow after it and stays.
const LINE_NUMBER = /^[ \t]*\d+(?:\t|→)/gm;

// A quote shortened with "..." is its parts, read in that order. The opening
// part has to be long enough to pin down a place, the words left out at each cut
// can be no longer than a quote, and more than a few cuts is not a quote.
const ELISION = /\s*(?:\[\s*)?(?:\.{3,}|…)(?:\s*\])?\s*/;
const HAS_WORDS = /[\p{L}\p{N}]/u;
const ELIDED_OPENING_CHARS_MIN = 12;
const ELIDED_GAP_CHARS_MAX = 600;
const ELIDED_PARTS_MAX = 6;

function endsOf(text, part, offset) {
  const ends = [];
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) ends.push(offset + at + part.length);
  return ends;
}

function quoteIn(haystack, needle) {
  if (haystack.includes(needle)) return true;
  const [opening, ...rest] = needle.split(ELISION).filter((part) => HAS_WORDS.test(part));
  if (!opening || opening === needle || opening.length < ELIDED_OPENING_CHARS_MIN || rest.length >= ELIDED_PARTS_MAX) return false;
  // Every place the parts so far can end; the next part starts within the gap of one.
  let ends = new Set(endsOf(haystack, opening, 0));
  for (const part of rest) {
    const next = new Set();
    for (const end of ends) {
      for (const found of endsOf(haystack.slice(end, end + ELIDED_GAP_CHARS_MAX + part.length), part, end)) next.add(found);
    }
    ends = next;
  }
  return ends.size > 0;
}

// Each quote, found or not in the full text of what was read on this turn.
function verifyQuotes(quotes, sources) {
  const haystacks = (sources || [])
    .flatMap((source) => {
      const text = String(readableText(source) || '');
      const unnumbered = text.replace(LINE_NUMBER, '');
      return unnumbered === text ? [text] : [text, unnumbered];
    })
    .map(normalize)
    .filter(Boolean);
  return (quotes || []).map((entry) => {
    const needle = normalize(entry.quote);
    return { ...entry, found: Boolean(needle) && haystacks.some((haystack) => quoteIn(haystack, needle)) };
  });
}

module.exports = { normalize, splitSources, verifyQuotes };
