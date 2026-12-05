'use strict';

// Who is calling, by name, for the live phone greeting (Owner decision:
// "Hi [name], the owner is just away from his phone"). The phone book is built
// from the People files every ten minutes, off the call path; the call path
// only looks a number up in memory, so a greeting never waits on file reads
// (the session-list read that held a call past voice provider's limit, one call).

const { createPhoneNamer, resetPhoneNamesCache } = require('./phone-names');

const REFRESH_MS = 10 * 60 * 1000;

const normalTail = (value) => String(value || '').replace(/\D/g, '').slice(-10);

function buildPeoplePhoneBook() {
  // Rebuild from disk every refresh, and leave the owner's own Quo line unnamed:
  // a call from it is not a contact calling.
  resetPhoneNamesCache();
  return createPhoneNamer({ ownNumber: '' });
}

function createVoiceCallerNames({ buildNamer = buildPeoplePhoneBook, log = console } = {}) {
  let nameFor = () => null;
  let timer = null;

  function refresh() {
    try {
      nameFor = buildNamer();
      return true;
    } catch (error) {
      log.warn('[caller-names] phone book refresh failed; keeping the last one:', error.message);
      return false;
    }
  }

  return {
    refresh,
    start(intervalMs = REFRESH_MS) {
      refresh();
      if (!timer) {
        timer = setInterval(refresh, intervalMs);
        if (timer.unref) timer.unref();
      }
    },
    // The People-file name for a number, or '' when none or more than one
    // file claims it. Never reads a file.
    nameFor(number) {
      try {
        return nameFor(number) || '';
      } catch {
        return '';
      }
    },
  };
}

// The name the greeting uses: the People file's, or the configured fallback
// name for a number on the fallback list when no People file names it.
function resolveCallerName(callerPhone, { nameFor, spousePhones = [], spouseName = '' } = {}) {
  const tail = normalTail(callerPhone);
  if (tail.length !== 10) return '';
  const known = typeof nameFor === 'function' ? nameFor(callerPhone) : '';
  if (known) return known;
  return spouseName && spousePhones.some((phone) => normalTail(phone) === tail) ? spouseName : '';
}

module.exports = { REFRESH_MS, createVoiceCallerNames, resolveCallerName };
