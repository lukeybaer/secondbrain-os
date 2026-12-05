#!/usr/bin/env python3
"""recall-reader.py: the one read-only search engine behind Amy's recall door.

It searches the life archive twice (first-hand evidence and assistant
sessions, so neither can crowd the other out of the candidates) and the
session passage store, inside one time budget. The two session stores answer
in well under a second, so they run first, each under its own cap, and the
first-hand pass gets all the time they leave. A store that runs out of time
is reported as timed out, never as empty. The calls the first-hand pass finds
are then cut into passages in memory (recall fix 4), so a long call whose
words sit together in one passage is not sunk by its length. It opens every
database read-only and writes nothing.

  python3 recall-reader.py   (one request as JSON on stdin, one reply line out)

Request: {"question", "limit", "budget_ms", "archive_dbs": [...],
           "session_db", "session_sources": [...],
           "filters": {"since", "until", "channels": [...], "order",
                       "people": [name, email or phone number, ...]},
           "label_ask": {"ask", "words": [...], "now", "open_only"}}
  label_ask: present when the question is one Amy's labels answer
         (recall-when.js parseLabelAsk): ask is needs_reply | owner_owes |
         owed_to_owner | decision. The reply then leads with a
         "life_archive_labels" store: one row per labeled item (mode
         "label") with its entries in "labels", plus "total" (the items that
         fit) and "ask". The time window narrows it; channels and people
         only mark a row outside them; the topic words must mostly match and
         a word naming a contact must match. Every label row is read; a read
         the deadline cuts short is reported timed_out with what it found.
Reply:    {"ok", "took_ms", "tags", "browse", "people", "stores": [{"name",
           "state", "error", "mode", "words_not_found", "rows", "took_ms",
           "skipped", "window_counts"}]}
  people: one entry per asked person, {"asked", "state", "matched": [{"id",
         "name"}], "total"}, present only when people were asked for. state:
         ok | ambiguous (every matching contact is kept) | literal (an email
         or number no contact lists, matched as asked) | unknown (no contact
         has that name: it was searched as words) | no_identity (no contact
         list yet: searched as words) | no_records (no record lists them as
         a participant: their name was searched as words)
  browse: true when the reply lists what sits inside the filter instead of
         searching words
  state: ok | timed_out | unavailable | error
  mode:  all_words | present_words | any_word | none (the ladder step that
         answered, see ladder_steps in life-archive-fast-search.py), or
         browse (a filter with no search words: the newest items inside it)
  tags:  null when no filter was asked for, else ok | partial | missing (the
         archive's date and channel tags; 'missing' means the filter could
         not be applied and the search ran without it)
  skipped: not read for this question. Only a browse skips: it lists what the
         life archive's tags hold inside the filter, so the session passage
         store is not listed (and nothing is when the tags are missing).

A filter narrows, the words decide: when records match the words but none of
them is inside the filter, the rows outside come back marked in_filter false.
A channel filter therefore never skips a store: a store outside the asked
channels is still searched, and its rows come back marked outside it. A
person filter keeps the records whose sender, recipients or speaker is that
person; the session passages hold no participants, so with a person filter
they come back marked outside it.
"""

import importlib.util
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODES = ("all_words", "present_words", "any_word", "browse", "none")
DEFAULT_BUDGET_MS = 6000
# Each pass must finish by this share of the budget, counted from the start.
# Measured on the cloud index (2026-11-15): passages under 0.25 s, archived
# sessions under 0.8 s, first-hand 1.4 to 4.5 s for common words. The quick
# passes run first under small caps; the first-hand pass may use the rest.
SHARE_PASSAGES, SHARE_ARCHIVE_SESSIONS, SHARE_FIRST_HAND = 0.15, 0.35, 1.0
# The passage store has no index on time. With a time filter the best-ranked
# passages are read and the ones inside the window kept.
PASSAGE_POOL = 400
# Recall fix 3 (owner decision): a question Amy's labels answer ("what do I
# still owe Sam", "what did I decide in October", "what is waiting on my
# reply") reads them directly. The pass runs after the two session passes and
# must finish by this share of the budget; its rows lead the reply, each with
# the source item beside its label.
SHARE_LABELS = 0.45
# Looking up the items a label read matched gets this long after the read,
# even past the pass's share, so a read the deadline cut short still shows
# its best rows (closure review of R5). It is a handful of keyed lookups.
LABEL_SHOW_SECONDS = 0.3
LABEL_ENTRIES = 3  # entries shown per item
LABEL_HEAD = 300   # characters of the item's own text shown beside its labels
LABEL_ASKS = {     # ask: (timeline kind, direction); needs_reply reads the judgments
    "needs_reply": (None, None),
    "owner_owes": ("promise", "owner_owes"),
    "owed_to_owner": ("promise", "owed_to_owner"),
    "decision": ("decision", None),
}
LABEL_FIELDS = ("title", "who", "item_title", "author", "recipients", "areas", "kinds")
# The item columns copy_key reads, named apart from a label's own kind and
# title (recall fix 5).
COPY_COLUMNS = ("i.source AS source, i.kind AS item_kind, i.created_at AS created_at, i.source_id AS source_id, "
                "CASE WHEN i.kind LIKE '%-attachment' THEN i.metadata_json END AS attachment_meta")
# life-archive.py: an item's label text starts at the last of these in its
# search body (review R7).
LABEL_MARK_CORE = "\u2063" * 3
LABEL_MARK = "\n\n" + LABEL_MARK_CORE + " "
CLOSED = ("done", "cancelled")
# Recall fix 4 (owner decision): a long call's words scatter over its whole
# transcript, so the whole-record ranking sinks it under shorter records that
# hold the same words once (measured 2026-11-23: a long call missed the top
# ten on 5 of 18 asks). The calls the first-hand pass found are cut into
# passages when the question is answered. The calls whose best passage holds
# the most of the question's words that any call holds together are ranked by
# that passage, and each takes the better of that place and its whole-record
# place. Letting every call take its passage place pushed a call ranked well
# both ways out of the top ten. Rows that are not calls keep their places, so
# no other record is pushed down.
CALL_SOURCES = ("otter",)
CALL_PASSAGE_WORDS = 200  # words in a passage
CALL_PASSAGE_STEP = 100   # a passage starts every this many words, so they overlap by half
CALL_PASSAGE_MIN_S = 0.3  # left as found when less time than this remains


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


FAST = _load("life_archive_fast_search", "life-archive-fast-search.py")
_LIFE = None


def stable_path(value):
    """The indexer's own release-proof spelling of a stored path. The indexer
    module is loaded only when a path names a release folder."""
    global _LIFE
    text = str(value or "")
    if "releases" in text:
        if _LIFE is None:
            _LIFE = _load("life_archive", "life-archive.py")
        text = str(_LIFE.stable_path(text))
    return text.replace("\\", "/").lower()


def item_key(row):
    """One item, however many index rows were written for it."""
    return (row.get("source"), stable_path(row.get("source_id")), stable_path(row.get("raw_path")))


def copy_mark(copy):
    """A copy group as one string, for the answer layer."""
    return "\x1f".join(copy)


def first_copy(row, copies):
    """Recall fix 5 (owner decision): False for a copy of a message already
    listed (life-archive-fast-search.py copy_key). A first copy carries its
    group, so the answer layer lists it once beside its labels too."""
    copy = FAST.copy_key(row)
    if copy is None:
        return True
    if copy in copies:
        return False
    copies.add(copy)
    row["copy_key"] = copy_mark(copy)
    return True


def label_copy(row):
    """copy_key of the item a label row came from (COPY_COLUMNS)."""
    return FAST.copy_key({"source": row.get("source"), "kind": row.get("item_kind"),
                          "created_at": row.get("created_at"), "title": row.get("item_title"),
                          "source_id": row.get("source_id"),
                          "attachment_sha256": FAST.attachment_sha(row.get("attachment_meta"))})


def open_read_only(path):
    con = sqlite3.connect(f"file:{Path(path).as_posix()}?mode=ro", uri=True, timeout=2)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=2000")
    return con


def timed(con, deadline, work):
    """Run `work` on `con`, stopping it at `deadline`. Returns (value, state)."""
    if time.monotonic() >= deadline:
        return None, "timed_out"
    con.set_progress_handler(lambda: 1 if time.monotonic() >= deadline else 0, 4000)
    try:
        return work(), "ok"
    except sqlite3.Error as exc:
        if time.monotonic() >= deadline or "interrupt" in str(exc).lower():
            return None, "timed_out"
        return None, f"error: {exc}"
    finally:
        con.set_progress_handler(None, 0)


def store(name, started, state="ok", mode="none", missing=(), rows=(), skipped=False, counts=None):
    failed = state.startswith("error")
    return {
        "name": name,
        "state": "error" if failed else state,
        "error": state[7:] if failed else None,
        "mode": mode if rows else "none",
        "words_not_found": list(missing),
        "rows": list(rows),
        "took_ms": int((time.monotonic() - started) * 1000),
        "skipped": bool(skipped),
        "window_counts": counts or None,
    }


def worst(states):
    for wanted in ("timed_out", "error"):
        for state in states:
            if state.startswith(wanted):
                return state
    return "ok"


def clean_filters(raw):
    """The request's filter with only the fields the engine understands, or None."""
    if not isinstance(raw, dict):
        return None
    out = {}
    for key in ("since", "until"):
        try:
            if raw.get(key) is not None:
                out[key] = int(raw[key])
        except (TypeError, ValueError):
            pass
    channels = raw.get("channels")
    if isinstance(channels, list) and channels:
        out["channels"] = [str(channel) for channel in channels if str(channel)]
    if raw.get("order") == "newest":
        out["order"] = "newest"
    people = raw.get("people")
    if isinstance(people, list):
        names = []
        for value in people:
            text = " ".join(str(value or "").split())[:80]
            if text and text not in names:
                names.append(text)
        if names:
            out["people"] = names[:3]
    return out or None


def resolve_people(dbs, names):
    """FAST.resolve_person for each asked name, against the first archive that
    holds a contact list. With none, an email or number is still matched as
    asked and a name is searched as words."""
    for db in dbs:
        try:
            con = open_read_only(db)
        except sqlite3.Error:
            continue
        try:
            if FAST.has_identity(con):
                return [FAST.resolve_person(con, name) for name in names]
        except sqlite3.Error:
            pass
        finally:
            con.close()
    con = sqlite3.connect(":memory:")
    try:
        return [FAST.resolve_person(con, name) for name in names]
    finally:
        con.close()


def tag_states(dbs):
    """The weakest tag state among the archives: a filter is only as good as
    the least-tagged index it runs on. None when no archive is here, so the
    reply never blames tags for an archive that did not answer."""
    if not dbs:
        return None
    states = []
    for db in dbs:
        try:
            con = open_read_only(db)
            try:
                states.append(FAST.tag_state(con))
            finally:
                con.close()
        except sqlite3.Error:
            states.append("missing")
    for wanted in ("missing", "partial"):
        if wanted in states:
            return wanted
    return "ok"


def archive_pass(name, dbs, question, fetch, deadline, scope, filters=None, windows=None, browse=False,
                 handles=None):
    """One search of the archives. `windows` caches each archive's
    filter_window, so the two passes of one question build it once.
    `handles` are the asked people's (resolve_person): only records they
    took part in sit inside the filter."""
    started = time.monotonic()
    terms = FAST.effective_terms(question)
    newest = bool(filters and filters.get("order") == "newest")
    windows = {} if windows is None else windows
    answered, states, counts = [], [], {}
    for db in dbs:
        try:
            con = open_read_only(db)
        except sqlite3.Error as exc:
            states.append(f"error: {exc}")
            continue
        try:
            def work():
                con.execute("BEGIN")  # one read snapshot, as in search_db
                if browse:
                    found, inside = FAST.browse_con(con, db, filters, fetch, handles)
                    return found, "browse", [], inside
                window = None
                if filters or handles:
                    if str(db) not in windows:
                        windows[str(db)] = FAST.filter_window(con, filters, handles)
                    window = windows[str(db)]
                # The first-hand pass leads with its rare words and fills to `fetch`
                # (recall fix 1); the session pass searches as before.
                found, mode, not_found = FAST.search_con(
                    con, db, question, fetch, scope, window, newest, deadline=deadline,
                    first_hand=not (scope and scope[0] == "AND"))
                return found, mode, not_found, {}

            value, state = timed(con, deadline, work)
        finally:
            con.close()
        states.append(state)
        if state == "ok":
            answered.append(value)
    # A word is found nowhere only when no database that answered holds it, so
    # the order the databases are read in cannot change the answer (review R7).
    missing = [word for word in (answered[0][2] if answered else [])
               if all(word in not_found for _, _, not_found, _ in answered)]
    candidates = []
    for found, _mode, not_found, inside in answered:
        for channel, count in inside.items():
            counts[channel] = counts.get(channel, 0) + count
        # A database that dropped a word another one holds matched only some of
        # the words that exist: 'any_word', as orderedCandidates does in JS.
        dropped_held = any(word not in missing for word in not_found)
        for row in found:
            for field in ("match_mode", "ladder_step"):
                if dropped_held and row.get(field) == "present_words":
                    row[field] = "any_word"
            candidates.append(row)

    def outside(row):
        return 1 if row.get("in_filter") is False else 0

    def tie(row):
        return (str(row.get("database") or ""),)

    # Rows found by a tighter step first, then rows inside the filter, then the
    # newest (when asked) or the search's own ranking. The database path only
    # breaks exact ties, so one item read from two databases keeps the same
    # copy whatever the read order. A browse keeps the engine's order: each
    # channel in turn.
    if newest and not browse:
        candidates.sort(key=lambda row: (MODES.index(row["ladder_step"]), outside(row),
                                         -(row.get("ts_epoch") or 0)) + tie(row))
    elif not browse:
        candidates.sort(key=lambda row: (MODES.index(row["ladder_step"]), outside(row))
                        + tuple(FAST.ranking_key(row, terms, question)) + tie(row))
    rows, seen, copies = [], set(), set()
    for row in candidates:
        key = item_key(row)
        if key not in seen and first_copy(row, copies):
            seen.add(key)
            rows.append(row)
    rows = rows[:fetch]
    return store(name, started, worst(states), rows[0]["ladder_step"] if rows else "none", missing, rows,
                 counts=counts)


def call_texts(calls, deadline):
    """Each call's own transcript, without Amy's label text, by its key in
    `calls` ({key: row}), read through the search row that found it. A call
    whose search row was rewritten since is left out."""
    texts, by_db = {}, {}
    for key, row in calls.items():
        by_db.setdefault(row.get("database"), []).append((key, row))
    for db, members in by_db.items():
        try:
            con = open_read_only(db)
        except sqlite3.Error:
            continue
        try:
            def work():
                for key, row in members:
                    found = con.execute("SELECT item_id, body FROM item_fts WHERE rowid = ?",
                                        (row["fts_rowid"],)).fetchone()
                    if found and found[0] == row.get("id"):
                        body = str(found[1] or "")
                        cut = body.rfind(LABEL_MARK)
                        texts[key] = body[:cut] if cut >= 0 else body

            timed(con, deadline, work)
        finally:
            con.close()
    return texts


def best_passages(texts, words, deadline):
    """{key: ((-words held, rank), snippet)}: each call's best passage, the
    one holding the most of the question's words, then the best ranked. Empty
    when time ran out."""
    mem = sqlite3.connect(":memory:")
    try:
        def work():
            mem.execute("CREATE VIRTUAL TABLE p USING fts5(body, call UNINDEXED, tokenize='porter unicode61')")
            parts = []
            for key, text in texts.items():
                tokens = text.split()
                last = max(len(tokens) - CALL_PASSAGE_WORDS, 0)
                starts = list(range(0, last + 1, CALL_PASSAGE_STEP))
                if starts[-1] != last:
                    starts.append(last)
                parts.extend((" ".join(tokens[start:start + CALL_PASSAGE_WORDS]), key) for start in starts)
            mem.executemany("INSERT INTO p (body, call) VALUES (?, ?)", parts)
            held = {}
            for word in words:
                for (rowid,) in mem.execute("SELECT rowid FROM p WHERE p MATCH ?", (FAST.phrase_query((word,)),)):
                    held[rowid] = held.get(rowid, 0) + 1
            best = {}
            for rowid, key, rank, snippet in mem.execute(
                    "SELECT rowid, call, bm25(p), snippet(p, 0, '[', ']', ' ... ', 28) FROM p WHERE p MATCH ?",
                    (FAST.fts_query(words, "OR"),)):
                order = (-held.get(rowid, 0), rank)
                if key not in best or order < best[key][0]:
                    best[key] = (order, snippet)
            return best

        best, _state = timed(mem, deadline, work)
        return best or {}
    finally:
        mem.close()


def rerank_calls(first_hand, question, deadline):
    """Recall fix 4: the first-hand rows with the calls reordered among the
    calls found by the same step on the same side of the filter, the order
    the door keeps. The calls whose best passage holds the most of the
    question's words that any of them holds together are ranked by that
    passage, and each takes the better of that place and its whole-record
    place; the rest are placed by their whole-record rank alone. A call's
    excerpt becomes its best passage."""
    rows = first_hand["rows"]
    calls = {index: row for index, row in enumerate(rows)
             if row.get("source") in CALL_SOURCES and row.get("fts_rowid") is not None}
    words = FAST.search_words(FAST.effective_terms(question))
    if not calls or not words or time.monotonic() + CALL_PASSAGE_MIN_S > deadline:
        return
    best = best_passages(call_texts(calls, deadline), words, deadline)
    if not best:
        return
    groups = {}
    for index, row in calls.items():
        groups.setdefault((row.get("ladder_step"), row.get("in_filter") is False), []).append(index)
    for slots in groups.values():
        found = [index for index in slots if index in best]
        if not found:
            continue
        most = min(best[index][0][0] for index in found)  # minus the most words one passage holds
        together = sorted((index for index in found if best[index][0][0] == most), key=lambda index: best[index][0])
        passage_rank = {index: place for place, index in enumerate(together)}
        whole_rank = {index: place for place, index in enumerate(slots)}
        unplaced = len(slots)

        def place(index):
            passage = passage_rank.get(index, unplaced)
            return (min(whole_rank[index], passage), passage, whole_rank[index])

        moved = [rows[index] for index in sorted(slots, key=place)]
        for slot, row in zip(slots, moved):
            rows[slot] = row
    for index, row in calls.items():
        if index in best:
            row["body_snippet"] = best[index][1]


PASSAGE_COLUMNS = "rowid, session_id, repo, ts, byte_range, snippet(fts, 0, '[', ']', ' ... ', 48) AS snippet"
PASSAGES_SQL = f"SELECT {PASSAGE_COLUMNS} FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?"
PASSAGE_ROW_SQL = f"SELECT {PASSAGE_COLUMNS} FROM fts WHERE fts MATCH ? AND rowid = ?"


def passage_row(row, mode, in_filter, at=None):
    at = FAST.epoch_seconds(row["ts"]) if at is None else at
    return dict(row, match_mode=mode, ts_epoch=at, ts_basis="record", channel="session", in_filter=in_filter)


def passages_pass(name, db, question, limit, deadline, filters=None, people=False):
    started = time.monotonic()
    filters = filters or {}
    since, until = filters.get("since"), filters.get("until")
    channels = filters.get("channels") or []
    # Every passage is an assistant session. A channel filter that leaves
    # sessions out still gets them searched; they come back marked outside it.
    # A passage names no participants, so a person filter leaves it outside.
    sessions_in = (not channels or "session" in channels) and not people
    windowed = sessions_in and (since is not None or until is not None)
    newest = filters.get("order") == "newest"

    def marked(inside_window=True):
        """in_filter for a passage: None when no filter narrows anything."""
        if not sessions_in:
            return False
        if windowed:
            return inside_window
        return True if channels else None
    try:
        con = open_read_only(db)
    except sqlite3.Error as exc:
        return store(name, started, f"error: {exc}")

    def word_exists(word):
        return con.execute(
            "SELECT 1 FROM fts WHERE fts MATCH ? LIMIT 1", (FAST.phrase_query((word,)),)
        ).fetchone() is not None

    def holds(terms, rowid=None):
        """Some passage (or passage `rowid`) holds every word in `terms`."""
        if rowid is None:
            sql, params = "SELECT 1 FROM fts WHERE fts MATCH ? LIMIT 1", (FAST.fts_query(terms, "AND"),)
        else:
            sql, params = "SELECT 1 FROM fts WHERE fts MATCH ? AND rowid = ?", (FAST.fts_query(terms, "AND"), rowid)
        return con.execute(sql, params).fetchone() is not None

    def work():
        # As in search_con: a step widened by a side-by-side pair runs only when
        # some passage holds every word, and each row is labeled by what it holds.
        missing = []
        for mode, terms, operator, missing in FAST.ladder_steps(question, word_exists):
            loose = FAST.widened(terms, question, operator)
            if loose and not holds(terms):
                continue
            query = FAST.match_query(terms, question, operator)

            def labeled(row, inside, at=None, step=mode, check=terms if loose else None):
                """A passage row with the step that found it and what it holds."""
                item = dict(row)
                rowid = item.pop("rowid")
                item = passage_row(item, step, inside, at)
                item["ladder_step"] = step
                if check is not None and not holds(check, rowid):
                    item["match_mode"] = "any_word"
                return item

            if not windowed and not newest:
                found = con.execute(PASSAGES_SQL, (query, limit)).fetchall()
                if found:
                    return [labeled(row, marked()) for row in found], mode, missing
                continue
            pool = [(rowid, FAST.epoch_seconds(ts)) for rowid, ts in con.execute(
                "SELECT rowid, ts FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?", (query, PASSAGE_POOL)
            )]
            if not pool:
                continue
            kept = [(rowid, at) for rowid, at in pool if at is not None
                    and (since is None or at >= since) and (until is None or at < until)]
            inside = bool(kept)
            if not kept:
                kept = pool  # the words outrank the window, as in the archive
            elif newest:
                kept.sort(key=lambda pair: -pair[1])
            rows = []
            for rowid, at in kept[:limit]:
                row = con.execute(PASSAGE_ROW_SQL, (query, rowid)).fetchone()
                if row is not None:
                    rows.append(labeled(row, marked(inside), at))
            return rows, mode, missing
        return [], "none", missing

    try:
        value, state = timed(con, deadline, work)
    finally:
        con.close()
    if state != "ok":
        return store(name, started, state)
    rows, mode, missing = value
    return store(name, started, "ok", mode, missing, rows)


def label_request(raw):
    """The request's label ask with only the fields the engine understands, or None."""
    if not isinstance(raw, dict) or raw.get("ask") not in LABEL_ASKS:
        return None
    words = []
    for value in raw.get("words") if isinstance(raw.get("words"), list) else []:
        for word in re.findall(r"[a-z0-9]+", FAST.fold_text(value)):
            if word not in words:
                words.append(word)
    try:
        now = None if raw.get("now") is None else int(raw["now"])
    except (TypeError, ValueError):
        now = None
    return {"ask": raw["ask"], "words": words[:8], "now": now, "open_only": bool(raw.get("open_only"))}


def folded_words(*texts):
    return set(re.findall(r"[a-z0-9]+", FAST.fold_text(" ".join(str(text or "") for text in texts))))


def word_hit(word, have):
    """`word` is in `have`, or one of them starts the other and the shorter has four letters or more."""
    if word in have:
        return True
    for other in have:
        short, long_ = (word, other) if len(word) <= len(other) else (other, word)
        if len(short) >= 4 and long_.startswith(short):
            return True
    return False


def name_matcher(people, names):
    """A test for whether a label row names an asked person: a name as whole
    words in who, the titles, author or recipients; an email or number in
    author or recipients. None when no person was asked."""
    terms, emails, phones = [], [], []
    for name in names:
        term = FAST.handle_name(name)
        if term and term not in terms:
            terms.append(term)
    for person in people:
        for kind, handle in person["handles"]:
            if kind in ("name", "alias") and handle not in terms:
                terms.append(handle)
            elif kind == "email":
                emails.append(handle)
            elif kind == "phone":
                phones.append(handle)
    if not (terms or emails or phones):
        return None

    def named(row):
        said = " %s " % FAST.handle_name(" ".join(str(row.get(field) or "") for field in
                                                  ("who", "title", "item_title", "author", "recipients")))
        if any(" %s " % term in said for term in terms):
            return True
        parties = " ".join(str(row.get(field) or "") for field in ("author", "recipients")).lower()
        if any(email in parties for email in emails):
            return True
        numbers = [re.sub(r"\D", "", part) for part in re.split(r"[,;]", parties)]
        return any(phone in number for phone in phones for number in numbers)

    return named


def label_query(con, label, since, until):
    """One archive's label query for an ask, newest first (a promise still
    open before a closed one), as (sql, values, tagged); sql is None when the
    archive holds no labels. It reads every label row: a fixed cap left older
    matching labels out unseen (review R5)."""
    tables = {name for (name,) in con.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('item_judgments', 'timeline', 'item_tags')")}
    tagged = "item_tags" in tables
    tag_join = "LEFT JOIN item_tags t ON t.item_id = i.id" if tagged else ""
    ts, channel = ("t.ts", "t.channel") if tagged else ("NULL", "NULL")
    kind, direction = LABEL_ASKS[label["ask"]]
    where, values = [], []
    if kind is None:
        if "item_judgments" not in tables:
            return None, None, tagged
        at = ts
        sql = f"""SELECT j.item_id AS item_id, {at} AS at, j.areas AS areas, j.kinds AS kinds,
                         i.title AS item_title, i.author AS author, i.recipients AS recipients, {channel} AS channel, {COPY_COLUMNS}
                  FROM item_judgments j JOIN items i ON i.id = j.item_id {tag_join}
                  WHERE j.needs_reply = 1"""
        order = f" ORDER BY {at} IS NULL, {at} DESC"
    else:
        if "timeline" not in tables:
            return None, None, tagged
        columns = {row[1] for row in con.execute("PRAGMA table_info(timeline)")}
        if direction and "direction" not in columns:
            return None, None, tagged
        judged = "item_judgments" in tables
        at = f"coalesce(tl.happened_ts, {ts}, tl.first_seen)"
        sql = f"""SELECT tl.evidence AS item_id, {at} AS at, tl.kind AS kind, tl.status AS status,
                         tl.title AS title, {"tl.who" if "who" in columns else "NULL"} AS who,
                         {"tl.direction" if "direction" in columns else "NULL"} AS direction,
                         {"j.areas" if judged else "NULL"} AS areas, {"j.kinds" if judged else "NULL"} AS kinds,
                         i.title AS item_title, i.author AS author, i.recipients AS recipients, {channel} AS channel, {COPY_COLUMNS}
                  FROM timeline tl JOIN items i ON i.id = tl.evidence {tag_join}
                  {"LEFT JOIN item_judgments j ON j.item_id = i.id" if judged else ""}
                  WHERE tl.entry_key >= 'msg:' AND tl.entry_key < 'msg;' AND tl.replaced_by IS NULL
                    AND tl.kind = ?"""
        values.append(kind)
        if direction:
            where.append("tl.direction = ?")
            values.append(direction)
        if label["open_only"]:
            where.append("coalesce(tl.status, '') NOT IN ('done', 'cancelled')")
        closed_last = "(tl.status IN ('done', 'cancelled')), " if kind == "promise" else ""
        order = f" ORDER BY {closed_last}{at} IS NULL, {at} DESC"
    if since is not None:
        where.append(f"{at} >= ?")
        values.append(int(since))
    if until is not None:
        where.append(f"{at} < ?")
        values.append(int(until))
    if label["now"] is not None:
        where.append(f"({at} IS NULL OR {at} <= ?)")
        values.append(label["now"])
    sql += "".join(f" AND {clause}" for clause in where) + order
    return sql, values, tagged


def label_item(con, item_id, tagged):
    """An item's columns and tags, and the start of its own text."""
    row = con.execute(
        f"SELECT {FAST.ITEM_COLUMNS}, {FAST.TAG_COLUMNS if tagged else FAST.NO_TAG_COLUMNS} FROM items i "
        f"{'LEFT JOIN item_tags t ON t.item_id = i.id' if tagged else ''} WHERE i.id = ?",
        (item_id,),
    ).fetchone()
    head = ""
    if row is not None:
        try:
            found = con.execute(
                "SELECT substr(c3, 1, 600) FROM item_fts_content WHERE c0 = ? ORDER BY id LIMIT 1", (item_id,)
            ).fetchone()
            head = (found[0] or "") if found else ""
        except sqlite3.OperationalError:
            head = ""
    at = head.rfind(LABEL_MARK)
    text = " ".join((head if at < 0 else head[:at]).replace("\u2063", "").split())
    if len(text) > LABEL_HEAD:
        text = text[:LABEL_HEAD].rsplit(" ", 1)[0] + " ..."
    return row, text


def labels_pass(dbs, label, filters, people, names, limit, deadline):
    """Recall fix 3: the items Amy's labels say answer the question, best
    first. A time window narrows in SQL; channels and people only mark a row
    outside them; at least half the asked words must match the label, the
    item's title or who took part, and a word naming a contact must (review
    R4). Every label row is read until the deadline; a read it cuts short is
    reported timed out with what it matched, never as complete (review R5),
    and what it matched is still looked up and shown (LABEL_SHOW_SECONDS).
    One row per item, its entries beside it."""
    started = time.monotonic()
    name = "life_archive_labels"
    if not dbs:
        out = store(name, started, "unavailable")
        out.update(total=0, ask=label["ask"])
        return out
    kind = LABEL_ASKS[label["ask"]][0]
    filters = filters or {}
    channels = filters.get("channels") or []
    words = label["words"]
    need = (len(words) + 1) // 2
    named = name_matcher(people, names)
    # A word naming a contact ("what does PRIVATE_NAME still owe me for the lease")
    # is the counterparty: a row must name them, however many of the other
    # words it matches (review R4). The owner takes part in every record.
    asked = [word for word in words if word != "owner"]
    required = [(word, name_matcher([person], [word]))
                for word, person in zip(asked, resolve_people(dbs, asked) if asked else [])
                if person["state"] in ("ok", "ambiguous")]
    topic = [word for word in words if word not in {word for word, _ in required}]
    states, items, cons, tagged_dbs, labeled = [], {}, {}, {}, False

    def inside(item):
        if not channels and named is None:
            return None
        return (not channels or item["channel"] in channels) and (named is None or item["named"])

    def take(row, db):
        """Count one label row toward its item when it fits the question."""
        if not all(names_them(row) for _, names_them in required):
            return
        have = folded_words(*(row.get(field) for field in LABEL_FIELDS)) if topic else set()
        matched = len(required) + sum(1 for word in topic if word_hit(word, have))
        if matched < need:
            return
        key = str(row["item_id"])
        item = items.get(key)
        if item is None:
            item = items[key] = {"id": key, "db": db, "matched": 0, "named": False, "open": False, "at": None,
                                 "channel": row.get("channel"), "areas": row.get("areas"),
                                 "kinds": row.get("kinds"), "entries": [], "copy": label_copy(row)}
        elif item["db"] != db:
            return  # the first archive that holds an item answers for it
        item["matched"] = max(item["matched"], matched)
        item["named"] = item["named"] or bool(named and named(row))
        item["open"] = item["open"] or row.get("status") not in CLOSED
        try:
            item["at"] = max(item["at"] or 0, int(row["at"])) if row.get("at") is not None else item["at"]
        except (TypeError, ValueError):
            pass
        if len(item["entries"]) < LABEL_ENTRIES:
            item["entries"].append({"kind": "needs_reply"} if kind is None else {
                field: row.get(field) or None for field in ("kind", "status", "direction", "who", "title")})

    rows = []
    try:
        for db in dbs:
            try:
                con = open_read_only(db)
            except sqlite3.Error as exc:
                states.append(f"error: {exc}")
                continue
            cons[str(db)] = con
            value, state = timed(con, deadline, lambda: label_query(con, label, filters.get("since"), filters.get("until")))
            if state == "ok":
                sql, values, tagged_dbs[str(db)] = value
                if sql is not None:
                    labeled = True

                    def read(con=con, sql=sql, values=values, db=db):
                        # Each row is matched as it is read, so a read the
                        # deadline stops keeps what it matched.
                        for row in con.execute(sql, values):
                            take(dict(row), db)

                    state = timed(con, deadline, read)[1]
            states.append(state)
        ranked = sorted(items.values(), key=lambda item: (
            -item["matched"], 1 if inside(item) is False else 0, 0 if item["open"] else 1, -(item["at"] or 0)))
        shown = set()
        show_by = max(deadline, time.monotonic() + LABEL_SHOW_SECONDS)
        for item in ranked:
            if len(rows) >= limit:
                break
            if item["copy"] in shown:
                continue  # each copy of a message was labeled; one answers for it (recall fix 5)
            con = cons[str(item["db"])]
            value, state = timed(con, show_by, lambda: label_item(con, item["id"], tagged_dbs.get(str(item["db"]))))
            if state != "ok":
                states.append(state)
                break
            found, head = value
            if found is None:
                continue
            row = FAST.finished_item(found, item["db"], "label", inside(item))
            if item["copy"] is not None:
                shown.add(item["copy"])
                row["copy_key"] = copy_mark(item["copy"])
            if row.get("ts_epoch") is None and item["at"]:
                row["ts_epoch"], row["ts_basis"] = item["at"], "record"
            row.update(ladder_step="label", body_snippet=head, attachment_snippet="", label_ask=label["ask"],
                       labels=item["entries"], areas=item["areas"], kinds=item["kinds"])
            rows.append(row)
    finally:
        for con in cons.values():
            con.close()
    state = worst(states)
    if state == "ok" and not labeled:
        state = "unavailable"  # no archive here holds labels yet
    out = store(name, started, state, "label", (), rows)
    # A message stored as copies counts once (recall fix 5).
    out.update(total=len({item["copy"] or item["id"] for item in items.values()}), ask=label["ask"],
               open_only=label["open_only"])
    return out


def answer(request):
    started = time.monotonic()
    question = str(request.get("question") or "").strip()
    limit = max(1, min(50, int(request.get("limit") or 10)))
    budget_ms = request.get("budget_ms")
    budget = (DEFAULT_BUDGET_MS if budget_ms is None else max(0.0, float(budget_ms))) / 1000.0
    dbs, seen = [], set()
    for raw in request.get("archive_dbs") or []:
        path = Path(str(raw))
        if path.exists() and str(path.resolve()).lower() not in seen:
            seen.add(str(path.resolve()).lower())
            dbs.append(path)
    own = FAST.source_filter(request.get("session_sources") or [])
    raw = clean_filters(request.get("filters")) or {}
    names = raw.pop("people", [])
    asked = raw or None  # the window, channels and order: the parts read from tags
    # A window, channel or order needs the archive's tags. Without them the
    # search still runs, unfiltered, and the reply says so. A person filter
    # needs no tags.
    tags = tag_states(dbs) if (asked or names) else None
    tagged = tags in ("ok", "partial")
    filters = asked if tagged else None
    people = resolve_people(dbs, names) if names else []
    handles = [handle for person in people for handle in person["handles"]]
    # A name no contact has is searched as words, so nothing asked is dropped.
    spoken = [person["asked"] for person in people if not person["handles"]]
    if spoken:
        question = " ".join([question] + spoken).strip()
    session_db = request.get("session_db")
    have_passages = bool(session_db and Path(str(session_db)).exists())
    windows = {}
    deadline = started + budget * SHARE_FIRST_HAND
    label = label_request(request.get("label_ask"))
    labels = []  # the labels store, which leads the reply when a label was asked about

    def read_labels():
        if label and not labels:
            labels.append(labels_pass(dbs, label, asked, people, names, limit, started + budget * SHARE_LABELS))

    def reply(stores, browsed=False):
        stores = labels + stores
        out = {"ok": True, "took_ms": int((time.monotonic() - started) * 1000), "tags": tags,
               "browse": browsed, "stores": stores}
        if people:
            out["people"] = [{key: person[key] for key in ("asked", "state", "matched", "total")}
                             for person in people]
        return out

    def skipped_passages():
        return store("session_passages", started, skipped=True) if have_passages \
            else store("session_passages", started, "unavailable")

    if (asked or handles) and not question:
        # No search words: list what the archive's tags hold inside the filter,
        # newest first. The whole archive is listed, sessions included.
        read_labels()
        first_hand = None
        if not dbs:
            first_hand = store("life_archive", started, "unavailable")
        elif not tagged:
            if not handles:
                first_hand = store("life_archive", started, skipped=True)  # no tags to list by
        else:
            first_hand = archive_pass(
                "life_archive", dbs, "", limit + 5, deadline, None, filters, windows, browse=True, handles=handles,
            )
            if handles and first_hand["state"] == "ok" and not first_hand["rows"]:
                first_hand = None
                narrows = bool(filters and (filters.get("since") is not None or filters.get("until") is not None
                                            or filters.get("channels")))
                if narrows:
                    # Nothing with them inside the window or channel: their newest
                    # records from outside it, marked, as a word search does.
                    wider = archive_pass(
                        "life_archive", dbs, "", limit + 5, deadline, None, {}, None, browse=True, handles=handles,
                    )
                    if wider["state"] != "ok" or wider["rows"]:
                        for row in wider["rows"]:
                            row["in_filter"] = False
                        wider["window_counts"] = None
                        first_hand = wider
                if first_hand is None:
                    # No record lists them as a participant: search their names.
                    for person in people:
                        if person["handles"]:
                            person["state"] = "no_records"
                    handles = []
        if first_hand is not None:
            return reply([first_hand, skipped_passages()], browsed=True)
        # Every asked person had handles (a name searched as words would have
        # made this a word search already): search their names as words.
        question = " ".join(person["asked"] for person in people)

    # Run order: quick stores first. Reply order: first-hand evidence first.
    if have_passages:
        passages = passages_pass(
            "session_passages", str(session_db), question, limit, started + budget * SHARE_PASSAGES, filters,
            people=bool(handles),
        )
    else:
        passages = store("session_passages", started, "unavailable")
    stores = []
    if dbs:
        archived_sessions = None
        if own:
            archived_sessions = archive_pass(
                "life_archive_sessions", dbs, question, limit,
                started + budget * SHARE_ARCHIVE_SESSIONS, ("AND", own), filters, windows, handles=handles,
            )
        read_labels()
        first_hand = archive_pass(
            "life_archive", dbs, question, max(limit * 5, 25),
            deadline, ("NOT", own) if own else None, filters, windows, handles=handles,
        )
        if not (filters and filters.get("order") == "newest"):
            rerank_calls(first_hand, question, deadline)  # newest first stays in time order
        stores.append(first_hand)
        if archived_sessions:
            stores.append(archived_sessions)
    else:
        read_labels()
        stores.append(store("life_archive", started, "unavailable"))
    stores.append(passages)
    return reply(stores)


def reply_to(text):
    try:
        reply = answer(json.loads(text))
    except Exception as exc:  # the caller must always get a line back
        reply = {"ok": False, "error": f"{type(exc).__name__}: {exc}", "stores": []}
    # ASCII output survives any console code page; the caller parses JSON.
    return json.dumps(reply, ensure_ascii=True)


def main():
    sys.stdout.write(reply_to(sys.stdin.buffer.read().decode("utf-8", errors="replace")) + "\n")


if __name__ == "__main__":
    main()
