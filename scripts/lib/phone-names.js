'use strict';

// Names people from their phone numbers (Owner decision: "Amy should name
// people from numbers"). A number names a person when exactly one People file
// lists it as a field of its own (a "Phone:", "Mobile:", "Cell:", "Signal:",
// "Quo:" or "WhatsApp:" line). A number two People files both list stays a
// number, and so does a number that only appears inside someone's notes: a
// plumber's number in a history entry is not the person the file is about.
// The owner's own Quo line is named as his.

const fs = require('node:fs');
const path = require('node:path');

const CACHE_MS = 10 * 60 * 1000;
const FIELD_LINE = /^\s*(?:[-*]\s*)?\**\s*(?:phone|mobile|cell|signal|quo|whatsapp|tel(?:ephone)?)\b[^:\n]{0,30}:/i;
const NUMBER = /\+?\d[\d ().-]{7,}\d/g;

const digitsOf = (value) => String(value || '').replace(/\D/g, '');
const tailOf = (value) => digitsOf(value).slice(-10);

function defaultContactsDir(env = process.env) {
  const root = env.SECONDBRAIN_ROOT || path.resolve(__dirname, '..', '..');
  return path.join(root, 'memory', 'contacts');
}

function personName(body, fileName) {
  const front = body.match(/^---[\s\S]*?\n---/);
  const title = body.match(/^#\s+(.+)$/m);
  if (title && !/^(?:contact|people)\b/i.test(title[1])) return title[1].trim();
  const named = front && front[0].match(/^name:\s*["']?([^"'\n]+)/m);
  const slug = (named ? named[1] : fileName.replace(/\.md$/, '')).trim();
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

let cache = null;

function buildIndex(contactsDir) {
  const owners = new Map(); // last ten digits -> Set of names
  let names = [];
  try {
    names = fs.readdirSync(contactsDir).filter((name) => name.endsWith('.md') && !name.startsWith('_') && name !== 'INDEX.md');
  } catch {
    return owners;
  }
  for (const name of names) {
    let body;
    try {
      body = fs.readFileSync(path.join(contactsDir, name), 'utf8');
    } catch {
      continue;
    }
    const person = personName(body, name);
    for (const line of body.split(/\r?\n/)) {
      if (!FIELD_LINE.test(line)) continue;
      for (const candidate of line.match(NUMBER) || []) {
        const tail = tailOf(candidate);
        if (tail.length !== 10) continue;
        if (!owners.has(tail)) owners.set(tail, new Set());
        owners.get(tail).add(person);
      }
    }
  }
  return owners;
}

function createPhoneNamer({ contactsDir = defaultContactsDir(), ownNumber = process.env.QUO_EXPECTED_PHONE_E164, nowMs = Date.now() } = {}) {
  if (!cache || cache.dir !== contactsDir || nowMs - cache.at > CACHE_MS) {
    cache = { dir: contactsDir, at: nowMs, owners: buildIndex(contactsDir) };
  }
  const owners = cache.owners;
  const own = tailOf(ownNumber);
  return function nameFor(number) {
    const tail = tailOf(number);
    if (tail.length !== 10) return null;
    if (own && tail === own) return "The owner (his Quo line)";
    const found = owners.get(tail);
    return found && found.size === 1 ? [...found][0] : null;
  };
}

// { "+14805550100": "Jane Doe", ... } for every number that names someone.
function namesFor(numbers, nameFor) {
  const out = {};
  for (const number of numbers) {
    if (!number || out[number]) continue;
    const name = nameFor(number);
    if (name) out[number] = name;
  }
  return out;
}

// Puts names on a transcript's speaker labels: "[0.7] +14805550100: Hi" becomes
// "[0.7] Jane Doe: Hi". Numbers nobody owns stay as they are.
function nameSpeakers(text, names) {
  let out = String(text || '');
  for (const [number, name] of Object.entries(names)) {
    const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(^|\\]\\s*|\\n)${escaped}:`, 'g'), `$1${name}:`);
  }
  return out;
}

function resetPhoneNamesCache() {
  cache = null;
}

module.exports = { createPhoneNamer, defaultContactsDir, nameSpeakers, namesFor, resetPhoneNamesCache };
