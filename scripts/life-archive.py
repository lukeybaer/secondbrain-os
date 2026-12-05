#!/usr/bin/env python3
"""
life-archive.py -- raw-first searchable archive for SecondBrain.

This script does not rebuild memory. It creates and maintains a durable local
search index over raw communications and transcripts, and can backfill Gmail
into data/gmail/raw before indexing.
"""

import argparse
import email
import hashlib
import html
import imaplib
import json
import mimetypes
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import zipfile
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone
from email.header import decode_header
from email.utils import parsedate_to_datetime
from pathlib import Path

try:
    from PIL import Image
except Exception:
    Image = None

try:
    import pypdf
except Exception:
    pypdf = None

try:
    import pdfplumber
except Exception:
    pdfplumber = None

try:
    import docx
except Exception:
    docx = None

try:
    import pptx
except Exception:
    pptx = None

try:
    import openpyxl
except Exception:
    openpyxl = None

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# A deploy lives in a release folder (server: /opt/secondbrain-releases/<sha>,
# PC: sb-runtime/releases/<hex>) and a symlink or junction names the current one.
# Index identity must not change with each deploy, so these spellings collapse to
# the stable alias. Both separator styles are accepted and the input's own style
# is kept. Anything without a release folder is returned unchanged.
_RELEASE_DIR_RE = re.compile(r"-releases(?=[/\\])([/\\])[0-9a-fA-F]{40}(?:\.reland-\d+-\d+)?(?=[/\\]|$)")
_RUNTIME_RELEASE_RE = re.compile(r"(^|[/\\])sb-runtime([/\\])releases[/\\][0-9a-fA-F]{7,40}(?=[/\\]|$)")


def stable_path(value):
    if not value or not isinstance(value, str):
        return value
    value = _RELEASE_DIR_RE.sub("", value)
    return _RUNTIME_RELEASE_RE.sub(lambda m: f"{m.group(1)}sb-runtime{m.group(2)}amy-code", value)


def _stable_repo_root():
    resolved = Path(__file__).resolve().parents[1]
    mapped = Path(stable_path(str(resolved)))
    try:
        if mapped != resolved and mapped.exists() and mapped.resolve() == resolved:
            return mapped
    except OSError:
        pass
    return resolved


REPO = _stable_repo_root()
APPDATA = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
DATA_ROOT = Path(os.environ.get("SECONDBRAIN_DATA_DIR") or (REPO / "data"))
DEFAULT_DB = DATA_ROOT / "life-archive" / "life-archive.db"
DEFAULT_GMAIL_RAW = DATA_ROOT / "gmail" / "raw"
DEFAULT_GMAIL_BACKFILL_STATE = DATA_ROOT / "life-archive" / "gmail-backfill-state.json"
SIGNAL_RAW_S3_PREFIX = "s3://your-account-secondbrain-backups/data-lake/secondbrain/life-archive/data/signal/raw"
DEFAULT_LOCK = DEFAULT_DB.with_suffix(".lock")
SECRETS = Path.home() / ".secrets"
GMAIL_FULL_BACKLOG_PLAN_SCHEMA = "gmail_full_backlog_plan.v1"
GMAIL_FULL_BACKLOG_CONFIRMATION = "RUN_FULL_GMAIL_BACKLOG_AFTER_CLEANUP"
TESSERACT_CANDIDATES = [
    Path(os.environ.get("TESSERACT_EXE", "")) if os.environ.get("TESSERACT_EXE") else None,
    Path("C:/Program Files/Tesseract-OCR/tesseract.exe"),
]
SMS_ARCHIVE_EXTENSIONS = {".csv", ".txt", ".xlsx", ".pdf", ".vcf", ".url"}
SMS_MEDIA_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".mov", ".mp4",
    ".mp3", ".m4a", ".3gp", ".wav", ".amr",
}
MIGRATED_TEXT_EXTENSIONS = {
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl",
    ".html", ".htm", ".xml", ".yaml", ".yml", ".toml", ".ini", ".cfg",
    ".conf", ".log", ".adoc", ".rst", ".sql", ".py", ".js", ".jsx",
    ".ts", ".tsx", ".css", ".scss", ".less", ".vim", ".pl", ".pm",
    ".rb", ".go", ".rs", ".java", ".c", ".cc", ".cpp", ".h", ".hpp",
    ".sh", ".ps1", ".bat", ".cmd", ".properties", ".gradle", ".sln",
    ".csproj", ".vcxproj", ".tex", ".rtf", ".url", ".vcf", ".rels",
    ".svg", ".xsd", ".xslt", ".dtd", ".manifest", ".config",
}
MIGRATED_DOCUMENT_EXTENSIONS = {
    ".pdf", ".docx", ".pptx", ".xlsx", ".xlsm",
}
MIGRATED_IMAGE_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff",
}
MIGRATED_CONTENT_MAX_BYTES = 16 * 1024 * 1024
MIGRATED_SENSITIVE_PARTS = {
    ".ssh", ".gnupg", "session storage", "sessions", "cookies", "local storage",
    "indexeddb", "password stores", "password-store", "credential stores",
}
MIGRATED_SENSITIVE_NAMES = {
    ".env", "login data", "web data", "cookies", "credentials", "secrets.json",
    "key4.db", "logins.json", "signons.sqlite", "wallet.dat", "id_rsa", "id_dsa",
    "id_ecdsa", "id_ed25519", ".npmrc", ".pypirc", ".netrc", "auth.json",
    "service-account.json",
}
MIGRATED_PRIVATE_KEY_EXTENSIONS = {".pem", ".p12", ".pfx", ".key", ".ppk", ".kdbx"}
MIGRATED_NOISY_PARTS = {
    "node_modules", ".git", "vendor", "dist", "build", "target", "coverage",
    "__pycache__", ".cache", "cache", "temp", "tmp",
}
MIGRATED_CODE_EXTENSIONS = {
    ".py", ".js", ".jsx", ".ts", ".tsx", ".css", ".scss", ".less", ".vim",
    ".pl", ".pm", ".rb", ".go", ".rs", ".java", ".c", ".cc", ".cpp",
    ".h", ".hpp", ".sh", ".ps1", ".bat", ".cmd", ".dll", ".exe",
}


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def safe_segment(value, fallback="item", max_len=120):
    value = str(value or fallback).strip()
    value = re.sub(r"[^A-Za-z0-9._@+-]+", "-", value)
    value = value.strip(".-") or fallback
    return value[:max_len]


def decode_hdr(value):
    if not value:
        return ""
    out = []
    for part, enc in decode_header(value):
        if isinstance(part, bytes):
            try:
                out.append(part.decode(enc or "utf-8", errors="replace"))
            except LookupError:
                out.append(part.decode("utf-8", errors="replace"))
        else:
            out.append(str(part))
    return "".join(out)


def parse_email_date(value):
    try:
        dt = parsedate_to_datetime(value or "")
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def received_date_header(msg):
    for header in reversed(msg.get_all("Received", []) or []):
        if ";" not in header:
            continue
        candidate = header.rsplit(";", 1)[-1].strip()
        if parse_email_date(candidate) is not None:
            return candidate
    return ""


def date_parts(value):
    dt = None
    if isinstance(value, datetime):
        dt = value
    elif value:
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except Exception:
            try:
                dt = parsedate_to_datetime(str(value))
            except Exception:
                dt = None
    if dt is None:
        dt = datetime.now(timezone.utc)
    return f"{dt.year:04d}", f"{dt.month:02d}", f"{dt.day:02d}"


def utf8_safe(value):
    return str(value or "").encode("utf-8", errors="replace").decode("utf-8", errors="replace")


def unmarked(value):
    """utf8_safe text without U+2063, the character that marks where an item's
    label text starts in its search body (recall fix 3), so no source text can
    fake the start of the labels (review R7)."""
    return utf8_safe(value).replace("\u2063", "")


def safe_json_dumps(value, **kwargs):
    kwargs.setdefault("ensure_ascii", False)
    return json.dumps(value, **kwargs).encode("utf-8", errors="replace").decode("utf-8", errors="replace")


def clean_text(value):
    text = utf8_safe(value)
    text = re.sub(r"<(script|style)\b[^>]*>[\s\S]*?</\1>", " ", text, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", html.unescape(text))
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def ensure_parent(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)


def connect_db(db_path=DEFAULT_DB):
    db_path = Path(db_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path))
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=30000")
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS items (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          source_id TEXT,
          kind TEXT,
          title TEXT,
          author TEXT,
          recipients TEXT,
          created_at TEXT,
          raw_path TEXT,
          url TEXT,
          checksum TEXT,
          metadata_json TEXT,
          indexed_at TEXT NOT NULL
        )
        """
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS attachments (
          id TEXT PRIMARY KEY,
          item_id TEXT NOT NULL,
          filename TEXT,
          content_type TEXT,
          path TEXT,
          size INTEGER,
          checksum TEXT,
          extracted_text TEXT,
          metadata_json TEXT,
          FOREIGN KEY(item_id) REFERENCES items(id)
        )
        """
    )
    con.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS item_fts USING fts5(
          item_id UNINDEXED,
          source,
          title,
          body,
          attachment_text,
          participants,
          raw_path UNINDEXED,
          tokenize='porter unicode61'
        )
        """
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_items_source ON items(source, created_at)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_items_raw_path ON items(raw_path)")
    # Path + size + mtime of every file a walk already processed, so the nightly
    # index-existing pass skips unchanged files instead of re-hashing all of them.
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS file_stat_cache (
          path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime_ns INTEGER NOT NULL,
          checked_at TEXT NOT NULL
        )
        """
    )
    # Derived tags, one row per item: when it happened (UTC seconds, with the
    # basis of that time), which channel it came through, and its thread. The
    # stored created_at keeps each source's own format (RFC 2822, ISO, epoch),
    # so no date filter can run on it. Keyed by item id and reached from search
    # through the content-table index below, so nothing else is kept in step.
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS item_tags (
          item_id TEXT PRIMARY KEY,
          ts INTEGER,
          ts_basis TEXT NOT NULL,
          channel TEXT NOT NULL,
          thread_key TEXT,
          tag_version INTEGER NOT NULL
        ) WITHOUT ROWID
        """
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_item_tags_ts ON item_tags(ts, channel)")
    con.execute("CREATE TABLE IF NOT EXISTS archive_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    # The contact list a person filter resolves names against, rebuilt from the
    # contact files whenever they change (build_identity). Handles are stored
    # normalized: names as folded words, emails lowercased, phones as digits.
    con.execute(
        "CREATE TABLE IF NOT EXISTS people (person_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, rel_path TEXT NOT NULL)"
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS person_handles (
          handle TEXT NOT NULL,
          kind TEXT NOT NULL,
          person_id TEXT NOT NULL,
          PRIMARY KEY (handle, kind, person_id)
        ) WITHOUT ROWID
        """
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_person_handles_person ON person_handles(person_id)")
    # item_fts.item_id is UNINDEXED, so finding an item's search rows through
    # the FTS table reads every row's full text: over three minutes per lookup
    # on the 10 GB EC2 archive, which held index-existing past its 12-minute
    # cron on 50 of 54 runs (2026-11-10). FTS5 keeps item_id as column c0 of
    # its own content table on every write, so an index there makes the lookup
    # a seek with nothing extra to keep in step.
    try:
        con.execute("CREATE INDEX IF NOT EXISTS idx_item_fts_content_item ON item_fts_content(c0)")
    except sqlite3.OperationalError as e:
        print(f"[life-archive] search-row index unavailable, replacing rows by full scan: {e}", file=sys.stderr)
    # Which label text each item's search body holds (sync_label_text).
    con.execute("CREATE TABLE IF NOT EXISTS item_label_sync (item_id TEXT PRIMARY KEY, digest TEXT NOT NULL) WITHOUT ROWID")
    # An item's attachments, found by item: the labeler counts them when it
    # compares copies of one message (life-archive-tagger.py, review R2).
    con.execute("CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(item_id)")
    return con


def delete_item_fts(con, item_id):
    """Delete an item's search rows by rowid, found through FTS5's content table."""
    try:
        # The new search row starts without the item's label text; the next
        # label sync writes it again.
        con.execute("DELETE FROM item_label_sync WHERE item_id = ?", (item_id,))
    except sqlite3.OperationalError:
        pass
    try:
        rowids = [r[0] for r in con.execute("SELECT id FROM item_fts_content WHERE c0 = ?", (item_id,))]
    except sqlite3.OperationalError:
        con.execute("DELETE FROM item_fts WHERE item_id = ?", (item_id,))
        return
    for rowid in rowids:
        con.execute("DELETE FROM item_fts WHERE rowid = ?", (rowid,))


def stable_identity(value):
    """The release-independent form of a stored path or path-like source id.

    A relative value that exists under the repo is made absolute under the
    stable repo root. Values that are not paths pass through unchanged.
    """
    if not value or not isinstance(value, str):
        return value
    value = stable_path(value)
    if len(value) < 1024 and ("/" in value or chr(92) in value) and not re.match(r"^([A-Za-z]:)?[/\\]", value) and "://" not in value:
        try:
            candidate = REPO / value
            if candidate.exists():
                # REPO is a release folder when this run is pinned to a release
                # that is no longer the live one; the identity must not carry it.
                return stable_path(str(candidate))
        except (OSError, ValueError):
            pass
    return value


def file_stat_unchanged(con, path, st):
    if FORCE_REINDEX:
        return False  # index-path --force reads every file again
    row = con.execute("SELECT size, mtime_ns FROM file_stat_cache WHERE path = ?", (stable_identity(str(path)),)).fetchone()
    return bool(row and row[0] == st.st_size and row[1] == st.st_mtime_ns)


def remember_file_stat(con, path, st):
    con.execute(
        "INSERT OR REPLACE INTO file_stat_cache(path, size, mtime_ns, checked_at) VALUES (?, ?, ?, ?)",
        (stable_identity(str(path)), st.st_size, st.st_mtime_ns, now_iso()),
    )


def process_is_running(pid):
    try:
        pid = int(pid)
    except Exception:
        return False
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            result = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            return f'"{pid}"' in (result.stdout or "")
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def acquire_lock(path=DEFAULT_LOCK, stale_seconds=1800):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    now = time.time()
    if path.exists():
        lock_pid = None
        try:
            lock_pid = (json.loads(path.read_text(encoding="utf-8", errors="replace")) or {}).get("pid")
        except Exception:
            lock_pid = None
        if lock_pid and not process_is_running(lock_pid):
            try:
                path.unlink()
            except OSError:
                return None
        if not path.exists():
            pass
        else:
            try:
                age = now - path.stat().st_mtime
            except OSError:
                age = 0
            if age < stale_seconds:
                return None
            try:
                path.unlink()
            except OSError:
                return None
    if path.exists():
        try:
            path.unlink()
        except OSError:
            return None
    try:
        fd = os.open(str(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(fd, safe_json_dumps({"pid": os.getpid(), "createdAt": now_iso()}).encode("utf-8"))
        return fd
    except FileExistsError:
        return None


def release_lock(fd, path=DEFAULT_LOCK):
    if fd is None:
        return
    try:
        os.close(fd)
    except OSError:
        pass
    try:
        Path(path).unlink()
    except OSError:
        pass


def lock_path_for_db(db_path):
    try:
        return Path(db_path).with_suffix(".lock")
    except Exception:
        return DEFAULT_LOCK


def item_id_for(source, source_id, raw_path):
    source_id = stable_identity(source_id)
    raw_path = stable_identity(raw_path)
    basis = f"{source}|{source_id or ''}|{Path(raw_path).as_posix() if raw_path else ''}"
    return hashlib.sha1(basis.encode("utf-8", errors="replace")).hexdigest()[:32]


def source_checksum_indexed(con, source, checksum):
    # A copied external file is identified by content: the same bytes from the
    # same source are already archived even if an older run copied them under
    # another root (raw_path, and so item id, would differ).
    if not checksum:
        return False
    return con.execute("SELECT 1 FROM items WHERE source = ? AND checksum = ? LIMIT 1", (source, checksum)).fetchone() is not None


def is_archived_path(path):
    resolved = str(Path(path).resolve()).lower()
    return any(resolved.startswith(str(root.resolve()).lower()) for root in (REPO, DATA_ROOT))


# index-path --force: write every record again even when its bytes have not
# changed, so a fix to how a source is read reaches the rows already stored.
FORCE_REINDEX = False


def item_checksum_matches(con, item_id, checksum):
    if not checksum or FORCE_REINDEX:
        return False
    row = con.execute("SELECT checksum FROM items WHERE id = ?", (item_id,)).fetchone()
    return bool(row and row["checksum"] == checksum)


TAG_VERSION = 1
TAG_EPOCH_MIN = 631152000   # 1990-01-01T00:00:00Z
TAG_EPOCH_MAX = 4102444800  # 2100-01-01T00:00:00Z
TAG_MIN_SECONDS = 5  # an index run with less time left than this skips tagging
TAG_BASES = ("header", "record", "file_time", "embedded", "filename", "undated", "unknown")
TAG_CHANNELS = {
    "gmail": "email", "eml": "email", "otter": "call", "vapi": "amy-call",
    "signal": "signal", "signal-history": "signal", "telegram": "telegram",
    "sms": "text", "imessage": "text", "linkedin": "linkedin", "linkedin-dm": "linkedin",
    "people": "contact", "generic": "file", "migrated-file": "file", "file": "file",
    "dispatch": "dispatch",
}
# Where a structured raw record keeps its own time, most trustworthy first.
RECORD_TIME_FIELDS = (
    (("referenceTime",), "header"),
    (("timestamp",), "header"),
    (("envelope", "timestamp"), "header"),
    (("params", "envelope", "timestamp"), "header"),
    (("message", "date"), "header"),
    (("date",), "header"),
    (("generatedAt",), "record"),
    (("taggedAt",), "record"),
)


def epoch_from(value):
    """UTC epoch seconds from any time shape a source stores, else None.

    Numbers and digit strings are epoch seconds (milliseconds above 1e11),
    ISO 8601 without a zone is read as UTC, a bare date is noon UTC, and
    anything else is tried as an email Date header.
    """
    try:
        if value is None or isinstance(value, bool):
            return None
        if isinstance(value, datetime):
            dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
            seconds = dt.timestamp()
        elif isinstance(value, (int, float)):
            seconds = float(value)
            if seconds > 1e11:
                seconds /= 1000.0
        else:
            text = str(value).strip()
            if not text:
                return None
            if re.fullmatch(r"\d{9,16}(\.\d+)?", text):
                return epoch_from(float(text))
            try:
                dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
                if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
                    dt = dt.replace(hour=12)
            except ValueError:
                dt = parse_email_date(text)
                if dt is None:
                    return None
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            seconds = dt.timestamp()
        seconds = int(seconds)
    except (ValueError, OverflowError, OSError, TypeError):
        return None
    return seconds if TAG_EPOCH_MIN <= seconds < TAG_EPOCH_MAX else None


def _dig(data, *path):
    for key in path:
        if not isinstance(data, dict):
            return None
        data = data.get(key)
    return data


def record_time(data):
    """[epoch seconds, basis] from a structured raw record's own fields, else None."""
    for path, basis in RECORD_TIME_FIELDS:
        ts = epoch_from(_dig(data, *path))
        if ts is not None:
            return [ts, basis]
    return None


def tag_channel(source, meta):
    source = str(source or "")
    if source in SESSION_SOURCES:
        return "session"
    if source == "whatsapp":
        # A tagged recording carries its recorder id: it is a call, whichever
        # folder holds it (992 of the 2,844 rows under this source, 2026-11-15).
        keys = meta.get("json_keys") if isinstance(meta.get("json_keys"), list) else []
        return "call" if meta.get("otterId") or "otterId" in keys else "whatsapp"
    if source == "quo":
        # Amy's own phone number: a record is a call (its transcript or
        # recording) or a text (its words or a photo sent with it).
        context = meta.get("context") if isinstance(meta.get("context"), dict) else {}
        event_type = str(context.get("type") or "")
        if event_type.startswith("call.") or meta.get("method") == "quo-provider-transcript":
            return "call"
        if event_type.startswith("message."):
            return "text"
        # A media record written before the worker carried the event type:
        # a photo or video came with a text, a recording came from a call.
        attachment = meta.get("attachment") if isinstance(meta.get("attachment"), dict) else {}
        content_type = str(attachment.get("contentType") or "").lower()
        if content_type.startswith(("image/", "video/")):
            return "text"
        if content_type.startswith("audio/"):
            return "call"
        return "other"
    return TAG_CHANNELS.get(source, "other")


def _raw_record(raw_path):
    try:
        path = Path(str(raw_path or ""))
        if path.suffix.lower() != ".json" or not path.is_file():
            return None
        return json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return None


def _derive_tags(item, read_raw):
    def field(name):
        return item[name] if name in item.keys() else None

    source = str(field("source") or "")
    kind = str(field("kind") or "")
    created = field("created_at")
    try:
        meta = json.loads(field("metadata_json") or "{}")
    except Exception:
        meta = {}
    if not isinstance(meta, dict):
        meta = {}
    channel = tag_channel(source, meta)
    thread = None
    # (value, basis) in order of trust; the first one that parses is the time.
    if kind.endswith("-attachment"):
        times = [(meta.get("referenceTime"), "header"), (meta.get("generatedAt"), "record"), (created, "record")]
    elif source in ("gmail", "eml"):
        if meta.get("thread_hex"):
            thread = f"gmail:{meta['thread_hex']}"
        times = [(created, "header"), (meta.get("date"), "header"), (meta.get("archived_at"), "record")]
    elif source == "otter":
        times = [(meta.get("created_at"), "header"), (meta.get("start_time"), "header"),
                 (meta.get("ingested_at"), "record"), (created, "record")]
    elif source == "vapi":
        msg = meta.get("msg") if isinstance(meta.get("msg"), dict) else meta
        call = meta.get("callObj") if isinstance(meta.get("callObj"), dict) else _dig(msg, "call")
        times = [(_dig(msg, "startedAt"), "header"), (_dig(call, "startedAt"), "header"),
                 (meta.get("savedAt"), "record"), (meta.get("createdAt"), "record"),
                 (_dig(call, "createdAt"), "record"), (created, "record")]
    elif source == "signal-history":
        if meta.get("chat_id"):
            thread = f"signal:{meta['chat_id']}"
        times = [(created, "header")]
    elif source in ("linkedin", "linkedin-dm"):
        times = [(created, "record"), (meta.get("capturedAt"), "record"), (meta.get("scanned_at"), "record")]
    elif source == "dispatch":
        times = [(created, "record")]
    elif source == "migrated-file":
        provenance = str(meta.get("timestamp_provenance") or "")
        if provenance.startswith("embedded_"):
            times = [(created, "embedded")]
        elif provenance == "filename_date":
            times = [(created, "filename")]
        else:
            # The only time left is the copy to AWS, which is known wrong.
            times = []
    elif source == "people":
        # A contact file is reference material; its file time is the last deploy.
        return None, "undated", channel, thread
    elif source in ("signal", "telegram", "whatsapp"):
        times = []
        stored = meta.get("record_time")
        if not (isinstance(stored, list) and len(stored) == 2) and read_raw:
            stored = record_time(_raw_record(field("raw_path")))
        if isinstance(stored, list) and len(stored) == 2 and stored[1] in TAG_BASES:
            times.append((stored[0], stored[1]))
        times += [(meta.get("date"), "header"), (meta.get("taggedAt"), "record"), (created, "file_time")]
    else:
        # Sessions, text exports and loose files: the indexer stored the file's modified time.
        times = [(created, "file_time")]
    for value, basis in times:
        ts = epoch_from(value)
        if ts is not None:
            return ts, basis, channel, thread
    return None, "unknown", channel, thread


def derive_tags(item, read_raw=False):
    """(ts, ts_basis, channel, thread_key) for one item; never raises.

    ts is UTC epoch seconds, or None when the item has no trustworthy time.
    ts_basis says where the time came from, so an answer can say how far to
    trust a date: header (the record's own event time), record (when it was
    saved or captured), file_time (the file's modified time), embedded and
    filename (migrated documents), undated (reference material), unknown.
    read_raw lets the backfill open a structured raw record whose time the
    stored row never kept.
    """
    try:
        return _derive_tags(item, read_raw)
    except Exception:
        return None, "unknown", "other", None


def write_item_tags(con, item, read_raw=False):
    ts, basis, channel, thread = derive_tags(item, read_raw=read_raw)
    con.execute(
        "INSERT OR REPLACE INTO item_tags (item_id, ts, ts_basis, channel, thread_key, tag_version) VALUES (?, ?, ?, ?, ?, ?)",
        (item["id"], ts, basis, channel, thread, TAG_VERSION),
    )


def tags_complete(con):
    row = con.execute("SELECT value FROM archive_meta WHERE key = 'tags_complete'").fetchone()
    return bool(row and row[0] == str(TAG_VERSION))


def tag_missing(con, max_seconds=0, batch=2000):
    """Tag every item with no current tag row, and drop tag rows whose item is gone.

    upsert_item tags what it writes; this covers rows an older release wrote.
    It walks the item ids in order, so a run cut short by max_seconds resumes
    cheaply, and it records a completed pass for readers that filter by tag.
    """
    started = time.monotonic()
    tagged = 0
    after = ""
    while True:
        rows = con.execute(
            """
            SELECT i.id, i.source, i.kind, i.created_at, i.raw_path, i.metadata_json
            FROM items i LEFT JOIN item_tags t ON t.item_id = i.id
            WHERE i.id > ? AND (t.item_id IS NULL OR t.tag_version <> ?)
            ORDER BY i.id LIMIT ?
            """,
            (after, TAG_VERSION, batch),
        ).fetchall()
        for row in rows:
            write_item_tags(con, row, read_raw=True)
        tagged += len(rows)
        con.commit()
        if len(rows) < batch:
            break
        after = rows[-1]["id"]
        if max_seconds and (time.monotonic() - started) >= max_seconds:
            return {"tagged": tagged, "complete": False}
    orphans = con.execute("DELETE FROM item_tags WHERE item_id NOT IN (SELECT id FROM items)").rowcount
    con.execute("INSERT OR REPLACE INTO archive_meta (key, value) VALUES ('tags_complete', ?)", (str(TAG_VERSION),))
    con.commit()
    return {"tagged": tagged, "orphans_removed": orphans, "complete": True}


# ---------------------------------------------------------------------------
# Identity: who each contact is, so "emails from Sam" can match the records
# whose sender, recipients or speaker is Sam. Built from the contact files (the
# same folder the indexer reads as source "people") into the people and
# person_handles tables. The handle normalizers live in the search module so
# both sides read a name, an email or a phone number the same way.
# ---------------------------------------------------------------------------

IDENTITY_VERSION = 1
IDENTITY_MIN_SECONDS = 2  # an index run with less time left than this skips the contact list
IDENTITY_KINDS = ("name", "first", "alias", "email", "phone")
HONORIFICS = {"dr", "mr", "mrs", "ms", "miss", "mx", "prof", "rev", "pastor", "sir"}
_CONTACT_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_CONTACT_PHONE = re.compile(r"\+?\d[\d\s().-]{7,}\d")
_EMAIL_LINE = re.compile(r"e-?mail", re.I)
_PHONE_LINE = re.compile(r"\b(?:phone|mobile|cell|tel|signal|whatsapp|text)\b", re.I)
_ALIAS_LINE = re.compile(r"(?:\bgoes by\b|\bnicknamed?\b|\baka\b|\ba\.k\.a\.?)\s*[:-]?\s*(.+)", re.I)
_ALIAS_KEYS = ("aliases", "alias", "nickname", "nicknames", "goes_by", "aka")
_FAST_SEARCH = None


def _fast_search():
    """The search module, loaded once, for its handle normalizers."""
    global _FAST_SEARCH
    if _FAST_SEARCH is None:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "life_archive_fast_search", Path(__file__).with_name("life-archive-fast-search.py")
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _FAST_SEARCH = module
    return _FAST_SEARCH


def _contact_root():
    for path, source, _external in default_existing_paths():
        if source == "people":
            return Path(path)
    return None


def _contact_files(root):
    try:
        return sorted(
            p for p in root.glob("*.md")
            if p.name != "INDEX.md" and not p.name.startswith(("_", "unknown_voice_")) and p.is_file()
        )
    except OSError:
        return []


def _yaml_scalar(value):
    value = str(value or "").strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
        value = value[1:-1]
    return value.strip()


def _yaml_list(values):
    """The items of an inline list, a comma list or '- item' lines."""
    out = []
    for value in values:
        value = value.strip()
        if value.startswith("- "):
            value = value[2:]
        for part in re.split(r"[,;]", value.strip().strip("[]")):
            part = _yaml_scalar(part)
            if part:
                out.append(part)
    return out


def _split_frontmatter(lines):
    """({key: [value, continuation lines]}, body lines). An unterminated block
    is not frontmatter."""
    if not lines or lines[0].strip() != "---":
        return {}, lines
    fields, key = {}, None
    for index in range(1, len(lines)):
        line = lines[index]
        if line.strip() == "---":
            return fields, lines[index + 1:]
        match = re.match(r"^([A-Za-z_][\w -]*):\s*(.*)$", line)
        if match:
            key = match.group(1).strip().lower().replace(" ", "_")
            fields[key] = [match.group(2).strip()]
        elif key is not None and line[:1] in (" ", "\t"):
            fields[key].append(line.strip())
    return {}, lines


def read_contact(path):
    """(display name, {kind: set of handles}) from one contact file, else None.

    Names: the frontmatter name (else the first heading, else the file name),
    and the file name's words without numbers; 'first' is the first word of a
    name of two or more words; aliases come from alias keys and 'goes by',
    'nickname' or 'aka' lines. Emails are read only from lines that say email
    and phone numbers only from lines that say phone, mobile, cell, tel,
    signal, whatsapp or text, so a number in passing is not taken as theirs."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    fast = _fast_search()
    lines = text.splitlines()
    fields, body = _split_frontmatter(lines)
    display = _yaml_scalar((fields.get("name") or [""])[0])
    if not display:
        for line in body:
            match = re.match(r"^#\s+(.+?)\s*#*\s*$", line)
            if match:
                display = match.group(1).strip()
                break
    stem_words = [word for word in re.findall(r"[^\W_]+", fast.fold_text(path.stem)) if not word.isdigit()]
    display = re.sub(r"\s*\([^)]*\)", "", display).strip() or display
    if not display:
        display = " ".join(word.capitalize() for word in stem_words) or path.stem
    handles = {kind: set() for kind in IDENTITY_KINDS}
    for value in (display, " ".join(stem_words)):
        name = fast.handle_name(value)
        if name:
            handles["name"].add(name)
    tokens = [token for token in fast.handle_name(display).split() if token not in HONORIFICS]
    if len(tokens) >= 2:
        handles["first"].add(tokens[0])
    aliases = []
    for key in _ALIAS_KEYS:
        aliases += _yaml_list(fields.get(key) or [])
    for line in lines:
        match = _ALIAS_LINE.search(line)
        if match:
            segment = re.split(r"[.;()]", match.group(1))[0]
            aliases += re.split(r",|/|\bor\b", segment)
    for alias in aliases:
        name = fast.handle_name(_yaml_scalar(alias.strip(" *_`'\"")))
        if name and len(name.split()) <= 3:
            handles["alias"].add(name)
    for line in lines:
        if _EMAIL_LINE.search(line):
            for found in _CONTACT_EMAIL.findall(line):
                handle = fast.handle_email(found)
                if handle:
                    handles["email"].add(handle)
        if _PHONE_LINE.search(line):
            for found in _CONTACT_PHONE.findall(line):
                if re.match(r"\d{4}-\d{2}-\d{2}", found):
                    continue  # a date, not a number
                handle = fast.handle_phone(found)
                if handle:
                    handles["phone"].add(handle)
    return display, handles


def _owner_sources():
    """Where the owner's own addresses live: the private owner profile fixture
    (beside this code, and in the data folder) and the profile memory file."""
    fixtures = []
    for path in (
        Path(__file__).resolve().parents[1] / "data" / "agent" / "owner-profile.json",
        REPO / "data" / "agent" / "owner-profile.json",
        DATA_ROOT / "agent" / "owner-profile.json",
    ):
        if path not in fixtures:
            fixtures.append(path)
    return fixtures, REPO / "memory" / "user_profile.md"


def _owner_handles(fixtures, profile):
    """The owner's emails and phone numbers. No contact may claim one: a
    contact file that mentions the owner's address would otherwise match
    every record the owner is on."""
    fast = _fast_search()
    emails, phones = set(), set()
    raw_emails = re.split(r"[,;]", os.environ.get("SECONDBRAIN_OWNER_EMAILS", ""))
    for path in fixtures:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and isinstance(data.get("ownedEmails"), list):
            raw_emails += [str(value) for value in data["ownedEmails"]]
    try:
        text = profile.read_text(encoding="utf-8", errors="replace")
    except OSError:
        text = ""
    raw_emails += _CONTACT_EMAIL.findall(text)
    for raw in raw_emails:
        handle = fast.handle_email(raw)
        if handle:
            emails.add(handle)
    for raw in _CONTACT_PHONE.findall(text):
        handle = fast.handle_phone(raw)
        if handle:
            phones.add(handle)
    return emails, phones


def _identity_fingerprint(paths):
    digest = hashlib.sha1(f"identity-v{IDENTITY_VERSION}".encode())
    for path in paths:
        try:
            stat = path.stat()
            digest.update(f"|{path}|{stat.st_mtime_ns}|{stat.st_size}".encode("utf-8", "replace"))
        except OSError:
            digest.update(f"|{path}|-".encode("utf-8", "replace"))
    digest.update(("|" + os.environ.get("SECONDBRAIN_OWNER_EMAILS", "")).encode("utf-8", "replace"))
    return digest.hexdigest()


def build_identity(con, force=False):
    """Rebuild the people tables from the contact files when any of them, or
    the owner's profile, changed since the last build. Returns counts only and
    prints nothing; an archive with no contact folder is left as it is."""
    root = _contact_root()
    if root is None or not root.is_dir():
        return {"rebuilt": False, "reason": "no contact folder"}
    files = _contact_files(root)
    fixtures, profile = _owner_sources()
    fingerprint = _identity_fingerprint(files + fixtures + [profile])
    stored = con.execute("SELECT value FROM archive_meta WHERE key = 'identity_fingerprint'").fetchone()
    people_now = con.execute("SELECT count(*) FROM people").fetchone()[0]
    if not force and people_now and stored and stored[0] == fingerprint:
        return {"rebuilt": False, "reason": "unchanged", "people": people_now}
    owner_emails, owner_phones = _owner_handles(fixtures, profile)
    people, claims = [], {}
    for path in files:
        parsed = read_contact(path)
        if parsed is None:
            continue
        display, handles = parsed
        people.append((path.stem, display, path.name, handles))
        for kind in ("email", "phone"):
            for handle in handles[kind]:
                claims.setdefault((kind, handle), set()).add(path.stem)
    # An address two contacts both list says nothing about which one it is.
    shared = {key for key, owners in claims.items() if len(owners) > 1}
    owner = {key for key in claims if (key[0] == "email" and key[1] in owner_emails)
             or (key[0] == "phone" and key[1] in owner_phones)}
    counts = dict.fromkeys(IDENTITY_KINDS, 0)
    con.execute("DELETE FROM person_handles")
    con.execute("DELETE FROM people")
    for person_id, display, rel_path, handles in people:
        con.execute(
            "INSERT OR REPLACE INTO people (person_id, display_name, rel_path) VALUES (?, ?, ?)",
            (person_id, display, rel_path),
        )
        for kind in IDENTITY_KINDS:
            for handle in sorted(handles[kind]):
                if (kind, handle) in shared or (kind, handle) in owner:
                    continue
                con.execute(
                    "INSERT OR IGNORE INTO person_handles (handle, kind, person_id) VALUES (?, ?, ?)",
                    (handle, kind, person_id),
                )
                counts[kind] += 1
    con.execute(
        "INSERT OR REPLACE INTO archive_meta (key, value) VALUES ('identity_fingerprint', ?)", (fingerprint,)
    )
    con.commit()
    return {
        "rebuilt": True,
        "people": len(people),
        "handles": counts,
        "shared_dropped": len(shared),
        "owner_excluded": len(owner),
    }


def upsert_item(con, item, body="", attachments=None):
    attachments = attachments or []
    item = dict(item)
    # Store the release-independent path so a redeploy does not make a second copy.
    item["raw_path"] = stable_identity(item.get("raw_path"))
    item["source_id"] = stable_identity(item.get("source_id"))
    item.setdefault("id", item_id_for(item.get("source"), item.get("source_id"), item.get("raw_path")))
    item.setdefault("indexed_at", now_iso())
    item.setdefault("metadata_json", "{}")
    fields = [
        "id", "source", "source_id", "kind", "title", "author", "recipients",
        "created_at", "raw_path", "url", "checksum", "metadata_json", "indexed_at",
    ]
    for field in fields:
        if isinstance(item.get(field), str):
            item[field] = utf8_safe(item[field])
    # Only an item that already exists can have search rows to replace.
    existed = con.execute("SELECT 1 FROM items WHERE id = ?", (item["id"],)).fetchone() is not None
    con.execute(
        """
        INSERT INTO items ({fields}) VALUES ({marks})
        ON CONFLICT(id) DO UPDATE SET
          source=excluded.source,
          source_id=excluded.source_id,
          kind=excluded.kind,
          title=excluded.title,
          author=excluded.author,
          recipients=excluded.recipients,
          created_at=excluded.created_at,
          raw_path=excluded.raw_path,
          url=excluded.url,
          checksum=excluded.checksum,
          metadata_json=excluded.metadata_json,
          indexed_at=excluded.indexed_at
        """.format(fields=", ".join(fields), marks=", ".join(["?"] * len(fields))),
        [item.get(f) for f in fields],
    )
    if existed:
        delete_item_fts(con, item["id"])
    body = unmarked(body or "")
    attachment_text = "\n".join(unmarked(a.get("extracted_text") or "") for a in attachments)
    participants = " ".join([item.get("author") or "", item.get("recipients") or ""])
    # Signal tells same-named people apart with a number ("PRIVATE_NAME 3 Millar"):
    # the name without it is listed too, so a contact's name finds them.
    plain = re.sub(r"(?<=[^\W\d_]) \d{1,2} (?=[^\W\d_])", " ", participants)
    if plain != participants:
        participants = f"{participants} {plain}"
    participants = utf8_safe(participants)
    con.execute(
        """
        INSERT INTO item_fts (item_id, source, title, body, attachment_text, participants, raw_path)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            item["id"],
            item.get("source") or "",
            item.get("title") or "",
            body or "",
            attachment_text,
            participants,
            item.get("raw_path") or "",
        ),
    )
    if existed:
        con.execute("DELETE FROM attachments WHERE item_id = ?", (item["id"],))
    for att_idx, att in enumerate(attachments):
        att_id = hashlib.sha1(
            f"{item['id']}|{att_idx}|{att.get('path') or att.get('filename')}".encode("utf-8", errors="replace")
        ).hexdigest()[:32]
        con.execute(
            """
            INSERT INTO attachments
            (id, item_id, filename, content_type, path, size, checksum, extracted_text, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                att_id,
                item["id"],
                utf8_safe(att.get("filename")),
                utf8_safe(att.get("content_type")),
                utf8_safe(att.get("path")),
                att.get("size"),
                utf8_safe(att.get("checksum")),
                utf8_safe(att.get("extracted_text")),
                safe_json_dumps(att.get("metadata") or {}),
            ),
        )
    write_item_tags(con, item)
    return item["id"]


def tesseract_path():
    for p in TESSERACT_CANDIDATES:
        if p and p.exists():
            return str(p)
    found = shutil.which("tesseract")
    return found


def extract_text_from_image(path):
    exe = tesseract_path()
    if not exe:
        return ""
    try:
        with tempfile.TemporaryDirectory() as td:
            out_base = Path(td) / "ocr"
            subprocess.run(
                [exe, str(path), str(out_base), "--psm", "6"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=60,
                check=False,
            )
            out = out_base.with_suffix(".txt")
            if out.exists():
                return clean_text(out.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return ""
    return ""


def extract_text_from_pdf(path):
    texts = []
    if pdfplumber:
        try:
            with pdfplumber.open(str(path)) as pdf:
                for page in pdf.pages[:50]:
                    texts.append(page.extract_text() or "")
        except Exception:
            pass
    if not any(t.strip() for t in texts) and pypdf:
        try:
            reader = pypdf.PdfReader(str(path))
            for page in reader.pages[:50]:
                texts.append(page.extract_text() or "")
        except Exception:
            pass
    return clean_text("\n".join(texts))


def extract_text_from_docx(path):
    if not docx:
        return ""
    try:
        d = docx.Document(str(path))
        return clean_text("\n".join(p.text for p in d.paragraphs))
    except Exception:
        return ""


def extract_text_from_pptx(path):
    if not pptx:
        return ""
    try:
        deck = pptx.Presentation(str(path))
        texts = []
        for slide in deck.slides:
            for shape in slide.shapes:
                if hasattr(shape, "text"):
                    texts.append(shape.text)
        return clean_text("\n".join(texts))
    except Exception:
        return ""


def extract_text_from_xlsx(path):
    if not openpyxl:
        return ""
    try:
        wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
        values = []
        for ws in wb.worksheets[:10]:
            values.append(ws.title)
            for row in ws.iter_rows(max_row=300, values_only=True):
                vals = [str(v) for v in row if v is not None]
                if vals:
                    values.append(" | ".join(vals))
        return clean_text("\n".join(values))
    except Exception:
        return ""


def extract_text_from_zip_xml(path):
    try:
        with zipfile.ZipFile(path) as z:
            texts = []
            for name in z.namelist():
                if not name.endswith(".xml"):
                    continue
                if not any(part in name for part in ("word/", "ppt/", "xl/")):
                    continue
                raw = z.read(name).decode("utf-8", errors="ignore")
                texts.append(clean_text(raw))
            return clean_text("\n".join(texts))
    except Exception:
        return ""


def extract_attachment_text(path, content_type="", write_sidecar=True):
    path = Path(path)
    ext = path.suffix.lower()
    text = ""
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff") or content_type.startswith("image/"):
        text = extract_text_from_image(path)
    elif ext == ".pdf" or content_type == "application/pdf":
        text = extract_text_from_pdf(path)
    elif ext == ".docx":
        text = extract_text_from_docx(path)
    elif ext == ".pptx":
        text = extract_text_from_pptx(path)
    elif ext in (".xlsx", ".xlsm"):
        text = extract_text_from_xlsx(path)
    elif ext in (".txt", ".md", ".csv", ".json", ".html", ".htm", ".log", ".ics"):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            text = ""
    if not text and ext in (".docx", ".pptx", ".xlsx", ".xlsm"):
        text = extract_text_from_zip_xml(path)
    text = clean_text(text)
    if text and write_sidecar:
        sidecar = path.with_suffix(path.suffix + ".text.txt")
        try:
            sidecar.write_text(text, encoding="utf-8")
        except Exception:
            pass
    return text


def iso_utc(value):
    if not value:
        return None
    if isinstance(value, str):
        raw = value.strip()
        if raw.startswith("D:") and len(raw) >= 16:
            raw = raw[2:16]
            try:
                return datetime.strptime(raw, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc).isoformat()
            except Exception:
                return None
        try:
            value = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except Exception:
            return None
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def filename_date(path):
    stem = Path(path).stem
    patterns = [
        (r"(?<!\d)((?:19|20)\d{2})[-_. ]([01]\d)[-_. ]([0-3]\d)(?!\d)", "%Y%m%d"),
        (r"(?<!\d)((?:19|20)\d{2})([01]\d)([0-3]\d)(?!\d)", "%Y%m%d"),
        (r"(?<!\d)([01]\d)[-_. ]([0-3]\d)[-_. ]((?:19|20)\d{2})(?!\d)", "%m%d%Y"),
    ]
    for pattern, fmt in patterns:
        match = re.search(pattern, stem)
        if not match:
            continue
        try:
            dt = datetime.strptime("".join(match.groups()), fmt).replace(hour=12, tzinfo=timezone.utc)
            return dt.isoformat()
        except ValueError:
            continue
    return None


def embedded_file_times(path):
    path = Path(path)
    ext = path.suffix.lower()
    created = None
    modified = None
    try:
        if ext == ".docx" and docx:
            props = docx.Document(str(path)).core_properties
            created, modified = props.created, props.modified
        elif ext == ".pptx" and pptx:
            props = pptx.Presentation(str(path)).core_properties
            created, modified = props.created, props.modified
        elif ext in (".xlsx", ".xlsm") and openpyxl:
            wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
            created, modified = wb.properties.created, wb.properties.modified
            wb.close()
        elif ext == ".pdf" and pypdf:
            meta = pypdf.PdfReader(str(path)).metadata or {}
            created = getattr(meta, "creation_date", None) or meta.get("/CreationDate")
            modified = getattr(meta, "modification_date", None) or meta.get("/ModDate")
        elif ext in MIGRATED_IMAGE_EXTENSIONS and Image:
            with Image.open(str(path)) as image:
                exif = image.getexif()
                raw_created = exif.get(36867) or exif.get(306)
                if raw_created:
                    created = datetime.strptime(str(raw_created), "%Y:%m:%d %H:%M:%S")
    except Exception:
        pass
    return iso_utc(created), iso_utc(modified)


def migrated_file_sensitivity(relative_path):
    rel = Path(relative_path)
    parts = [part.lower() for part in rel.parts]
    name = rel.name.lower()
    ext = rel.suffix.lower()
    if any(part in MIGRATED_SENSITIVE_PARTS for part in parts):
        return "secret_or_session_store"
    if name in MIGRATED_SENSITIVE_NAMES or name.startswith(".env."):
        return "credential_or_secret_file"
    if re.search(r"(?:credential|secret|password|access[-_]?token|refresh[-_]?token)", name):
        return "credential_or_secret_file"
    if ext in MIGRATED_PRIVATE_KEY_EXTENSIONS:
        return "private_key_or_encrypted_vault"
    if re.fullmatch(r"id_(rsa|dsa|ecdsa|ed25519)(\.pub)?", name) and not name.endswith(".pub"):
        return "private_key"
    return None


def migrated_file_is_noisy(relative_path):
    return any(part.lower() in MIGRATED_NOISY_PARTS for part in Path(relative_path).parts)


def migrated_file_looks_textual(path):
    try:
        sample = Path(path).read_bytes()[:8192]
    except Exception:
        return False
    if not sample or b"\x00" in sample:
        return False
    printable = sum(1 for byte in sample if byte in b"\t\n\r" or 32 <= byte <= 126 or byte >= 128)
    return printable / len(sample) >= 0.90


def migrated_graphiti_eligible(relative_path, extension, extraction_status, sensitivity):
    rel = Path(relative_path)
    parts = [part.lower() for part in rel.parts]
    if sensitivity or extraction_status != "text_extracted":
        return False
    if extension in MIGRATED_CODE_EXTENSIONS or migrated_file_is_noisy(rel):
        return False
    if any(part in {"taxes", "recruiting", "resumes", "personal", "_job applications"} for part in parts):
        return False
    return extension in (MIGRATED_DOCUMENT_EXTENSIONS | MIGRATED_TEXT_EXTENSIONS)


def migrated_timestamp_metadata(path):
    stat = Path(path).stat()
    fs_created = datetime.fromtimestamp(stat.st_ctime, timezone.utc).isoformat()
    fs_modified = datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()
    embedded_created, embedded_modified = embedded_file_times(path)
    dated_name = filename_date(path)
    if embedded_modified:
        best, provenance = embedded_modified, "embedded_modified"
    elif embedded_created:
        best, provenance = embedded_created, "embedded_created"
    elif dated_name:
        best, provenance = dated_name, "filename_date"
    else:
        best, provenance = fs_modified, "filesystem_modified_after_aws_transfer"
    return {
        "best_timestamp": best,
        "timestamp_provenance": provenance,
        "filesystem_created": fs_created,
        "filesystem_modified": fs_modified,
        "filesystem_mtime_ns": stat.st_mtime_ns,
        "embedded_created": embedded_created,
        "embedded_modified": embedded_modified,
        "filename_date": dated_name,
    }


def prepare_migrated_file(path, source_root):
    path = Path(path).resolve()
    source_root = Path(source_root).resolve()
    relative_path = path.relative_to(source_root).as_posix()
    stat = path.stat()
    extension = path.suffix.lower()
    content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    sensitivity = migrated_file_sensitivity(relative_path)
    noisy = migrated_file_is_noisy(relative_path)
    checksum = sha256_file(path)
    source_id = relative_path
    item_id = item_id_for("migrated-file", source_id, str(path))

    extraction_status = "metadata_only_unsupported"
    extracted = ""
    if sensitivity:
        extraction_status = "metadata_only_sensitive"
    elif noisy:
        extraction_status = "metadata_only_vendor_or_generated"
    elif stat.st_size > MIGRATED_CONTENT_MAX_BYTES:
        extraction_status = "metadata_only_size_limit"
    elif extension in MIGRATED_TEXT_EXTENSIONS or (not extension and migrated_file_looks_textual(path)):
        try:
            extracted = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            extracted = ""
        extraction_status = "text_extracted" if extracted.strip() else "text_empty_or_unreadable"
    elif extension in (MIGRATED_DOCUMENT_EXTENSIONS | MIGRATED_IMAGE_EXTENSIONS):
        extracted = extract_attachment_text(path, content_type, write_sidecar=False)
        extraction_status = "text_extracted" if extracted else (
            "ocr_unavailable" if extension in MIGRATED_IMAGE_EXTENSIONS and not tesseract_path()
            else "text_empty_or_unreadable"
        )

    times = migrated_timestamp_metadata(path)
    graphiti_eligible = migrated_graphiti_eligible(
        relative_path, extension, extraction_status, sensitivity
    )
    catalog = (
        f"Migrated file catalog entry. Relative path: {relative_path}. "
        f"Filename: {path.name}. Extension: {extension or '[none]'}. MIME: {content_type}."
    )
    body = catalog + (("\n\n" + extracted) if extracted else "")
    metadata = {
        "absolute_path": str(path),
        "source_relative_path": relative_path,
        "migration_root": str(source_root),
        "filename": path.name,
        "extension": extension,
        "mime_type": content_type,
        "size": stat.st_size,
        "sha256": checksum,
        **times,
        "extraction_status": extraction_status,
        "extracted_text_chars": len(clean_text(extracted)) if extracted else 0,
        "sensitivity": sensitivity,
        "vendor_or_generated": noisy,
        "graphiti_eligible": graphiti_eligible,
        "original_timestamp_note": (
            "AWS S3 sync did not retain source filesystem timestamps; embedded document/image "
            "metadata or a filename date is preferred when present."
        ),
    }
    item = {
        "id": item_id,
        "source": "migrated-file",
        "source_id": source_id,
        "kind": "migrated-file",
        "title": path.name,
        "author": "",
        "recipients": "The owner",
        "created_at": times["best_timestamp"],
        "raw_path": str(path),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(metadata),
    }
    return {"item": item, "body": body, "metadata": metadata}


def prepare_migrated_file_safe(job):
    path, source_root = job
    try:
        return {"ok": True, "prepared": prepare_migrated_file(path, source_root)}
    except Exception as exc:
        return {"ok": False, "path": str(path), "error": str(exc)[:500]}


def store_prepared_migrated_file(con, prepared):
    item = prepared["item"]
    if item_checksum_matches(con, item["id"], item.get("checksum")):
        return 0
    upsert_item(con, item, prepared.get("body") or "", [])
    return 1


def index_migrated_file(con, path, source_root):
    return store_prepared_migrated_file(con, prepare_migrated_file(path, source_root))


def html_to_text(value):
    return clean_text(value)


def body_from_email_message(msg):
    plain = []
    html_parts = []
    for part in msg.walk():
        ctype = part.get_content_type()
        disp = str(part.get("Content-Disposition") or "").lower()
        if "attachment" in disp:
            continue
        if ctype not in ("text/plain", "text/html"):
            continue
        payload = part.get_payload(decode=True) or b""
        try:
            text = payload.decode(part.get_content_charset() or "utf-8", errors="replace")
        except LookupError:
            text = payload.decode("utf-8", errors="replace")
        if ctype == "text/html":
            html_parts.append(html_to_text(text))
        else:
            plain.append(clean_text(text))
    return "\n".join([p for p in plain if p] or [p for p in html_parts if p])


def index_gmail_message_json(con, path, force=False):
    data = json.loads(Path(path).read_text(encoding="utf-8", errors="replace"))
    raw_path = Path(data.get("raw_saved_to") or Path(path).with_name("raw.eml"))
    checksum = sha256_file(raw_path) if raw_path.exists() else sha256_file(path)
    source_id = data.get("message_id") or data.get("id") or str(path)
    raw_for_id = str(raw_path if raw_path.exists() else path)
    item_id = item_id_for("gmail", source_id, raw_for_id)
    if not force and item_checksum_matches(con, item_id, checksum):
        return 0
    body = clean_text(data.get("body") or data.get("text") or data.get("snippet") or "")
    if not body and raw_path.exists():
        try:
            body = body_from_email_message(email.message_from_bytes(raw_path.read_bytes()))
        except Exception:
            body = ""
    attachments = []
    for att in data.get("attachments") or []:
        att_path = att.get("archive_saved_to") or att.get("saved_to")
        if att_path and not Path(att_path).exists():
            # archive_saved_to can name a release directory a later deploy pruned.
            # The same bytes stay beside this message.json.
            beside = Path(path).with_name("attachments") / Path(att_path).name
            if beside.exists():
                att_path = str(beside)
        extracted = ""
        checksum_att = None
        size = att.get("size")
        if att_path and Path(att_path).exists():
            checksum_att = sha256_file(att_path)
            extracted = extract_attachment_text(att_path, att.get("content_type") or "")
            size = Path(att_path).stat().st_size
        attachments.append({
            "filename": att.get("filename"),
            "content_type": att.get("content_type"),
            "path": att_path,
            "size": size,
            "checksum": checksum_att,
            "extracted_text": extracted,
            "metadata": att,
        })
    item = {
        "source": "gmail",
        "source_id": source_id,
        "kind": "email",
        "title": data.get("subject") or "(no subject)",
        "author": data.get("from"),
        "recipients": data.get("to"),
        "created_at": data.get("date"),
        "raw_path": raw_for_id,
        "url": data.get("gmail_url"),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(data),
    }
    return upsert_item(con, item, body, attachments)


def index_eml(con, path, source="gmail"):
    raw = Path(path).read_bytes()
    msg = email.message_from_bytes(raw)
    source_id = (msg.get("Message-ID") or "").strip("<>") or sha256_bytes(raw)[:24]
    checksum = sha256_bytes(raw)
    if item_checksum_matches(con, item_id_for(source, source_id, str(path)), checksum):
        return 0
    body = body_from_email_message(msg)
    item = {
        "source": source,
        "source_id": source_id,
        "kind": "email",
        "title": decode_hdr(msg.get("Subject")) or "(no subject)",
        "author": decode_hdr(msg.get("From")),
        "recipients": decode_hdr(msg.get("To")),
        "created_at": decode_hdr(msg.get("Date")),
        "raw_path": str(path),
        "url": None,
        "checksum": checksum,
        "metadata_json": safe_json_dumps({"message_id": source_id}),
    }
    return upsert_item(con, item, body, [])


def index_otter_json(con, path):
    data = json.loads(Path(path).read_text(encoding="utf-8", errors="replace"))
    checksum = sha256_file(path)
    source_id = data.get("id") or data.get("otid") or data.get("speech_id") or str(path)
    if item_checksum_matches(con, item_id_for("otter", source_id, str(path)), checksum):
        return 0
    transcript = otter_text(data)  # recall fix 4: what was said, once
    if not transcript:
        # No spoken text where recorder keeps it: every string in the data, as before.
        transcript = data.get("transcript") or data.get("body") or data.get("summary") or ""
        nested_text = clean_text(" ".join(flatten_json_text(data)))
        if nested_text and nested_text not in transcript:
            transcript = "\n".join([transcript, nested_text]).strip()
    item = {
        "source": "otter",
        "source_id": source_id,
        "kind": "transcript",
        "title": data.get("title") or "Recorder transcript",
        "author": data.get("speaker") or "",
        "recipients": "",
        "created_at": data.get("created_at") or data.get("start_time") or data.get("ingested_at"),
        "raw_path": str(path),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(data),
    }
    return upsert_item(con, item, transcript, [])


def index_vapi_json(con, path):
    data = json.loads(Path(path).read_text(encoding="utf-8", errors="replace"))
    checksum = sha256_file(path)
    msg = data.get("msg") or data
    call_obj = data.get("callObj") or msg.get("call") or {}
    call_id = (call_obj.get("id") if isinstance(call_obj, dict) else None) or msg.get("callId") or Path(path).stem
    if item_checksum_matches(con, item_id_for("vapi", call_id, str(path)), checksum):
        return 0
    transcript = msg.get("transcript") or data.get("transcript") or ""
    summary = (msg.get("analysis") or {}).get("summary") if isinstance(msg.get("analysis"), dict) else ""
    body = "\n\n".join(x for x in [summary, transcript] if x)
    item = {
        "source": "vapi",
        "source_id": call_id,
        "kind": "amy-call",
        "title": f"Amy call: {call_id}",
        "author": str((call_obj.get("customer") or {}).get("number") if isinstance(call_obj, dict) else ""),
        "recipients": "Amy",
        "created_at": data.get("savedAt") or data.get("created_at") or msg.get("startedAt"),
        "raw_path": str(path),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(data),
    }
    return upsert_item(con, item, body, [])


def index_linkedin_json(con, path):
    data = json.loads(Path(path).read_text(encoding="utf-8", errors="replace"))
    checksum = sha256_file(path)
    if isinstance(data.get("threads"), list):
        count = 0
        for i, thread in enumerate(data["threads"]):
            source_id = f"{path}:{i}:{thread.get('name') or thread.get('contact') or ''}"
            if item_checksum_matches(con, item_id_for("linkedin-dm", source_id, str(path)), checksum):
                continue
            item = {
                "source": "linkedin-dm",
                "source_id": source_id,
                "kind": "linkedin-message",
                "title": thread.get("name") or "LinkedIn DM",
                "author": thread.get("name") or "",
                "recipients": "The owner",
                "created_at": data.get("lastCrawl") or thread.get("time"),
                "raw_path": str(path),
                "checksum": checksum,
                "metadata_json": safe_json_dumps(thread),
            }
            upsert_item(con, item, thread.get("snippet") or thread.get("body") or thread.get("text") or "", [])
            count += 1
        return count
    contact = data.get("contact") or {}
    body = data.get("body") or "\n".join(
        p.get("text", "") if isinstance(p, dict) else str(p)
        for p in (data.get("posts") or data.get("recentPosts") or [])
    )
    source_id = data.get("id") or data.get("url") or str(path)
    if item_checksum_matches(con, item_id_for("linkedin", source_id, str(path)), checksum):
        return 0
    item = {
        "source": "linkedin",
        "source_id": source_id,
        "kind": "linkedin-posts",
        "title": f"LinkedIn: {contact.get('name') or data.get('name') or Path(path).stem}",
        "author": contact.get("name") or data.get("name"),
        "recipients": "The owner network",
        "created_at": data.get("scanned_at") or data.get("lastCrawlAt"),
        "raw_path": str(path),
        "url": data.get("url") or contact.get("url"),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(data),
    }
    return upsert_item(con, item, body, [])


def index_jsonl(con, path, source):
    # Nov 10: the dispatch log reached 282 MB and 216,753 lines for 390 items.
    # Hashing the whole file once per line and rewriting every line outlasted the
    # 12-minute cron, so each run rolled back and started over. Rows sharing an
    # item id overwrite each other, so only the last row per id is written, with
    # its own line hash, and an unchanged row is skipped. Same final index.
    latest = {}
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            try:
                data = json.loads(line)
            except Exception:
                continue
            source_id = data.get("id") or data.get("gmail_message_id") or data.get("thread_id") or f"{path}:{n}"
            latest.pop(str(source_id), None)
            latest[str(source_id)] = (source_id, line, data)
    count = 0
    for source_id, line, data in latest.values():
        checksum = sha256_bytes(line.encode("utf-8", errors="replace"))
        if item_checksum_matches(con, item_id_for(source, source_id, str(path)), checksum):
            continue
        body = data.get("comment") or data.get("text") or data.get("prompt") or data.get("action_summary") or safe_json_dumps(data)
        item = {
            "source": source,
            "source_id": source_id,
            "kind": data.get("source") or data.get("kind") or "jsonl",
            "title": data.get("title") or data.get("subject") or f"{source} row",
            "author": data.get("from") or data.get("origin") or data.get("source"),
            "recipients": data.get("to") or "",
            "created_at": data.get("ts") or data.get("createdAt") or data.get("dispatched_at"),
            "raw_path": str(path),
            "checksum": checksum,
            "metadata_json": safe_json_dumps(data),
        }
        upsert_item(con, item, body, [])
        count += 1
    return count


class SessionReadError(Exception):
    """A session file this machine cannot read (no zstd decoder)."""


def read_zst_text(path, strict=False):
    try:
        from compression import zstd  # Python 3.14+ stdlib
        with zstd.open(path, "rb") as f:
            return f.read().decode("utf-8", errors="replace")
    except ImportError:
        pass
    try:
        import zstandard
    except ImportError:
        if strict:  # review R3: the re-read keeps the row instead of emptying it
            raise SessionReadError(f"no zstd decoder for {path}")
        print(f"[life-archive] no zstd decoder for {path}", file=sys.stderr)
        return ""
    with open(path, "rb") as f:
        return zstandard.ZstdDecompressor().stream_reader(f).read().decode("utf-8", errors="replace")


# Recall fix 2b (owner decision): a session is indexed as what was said in
# it. The text a harness puts into every session is left out: Claude Code's
# system reminders, the request copies it saves (api-request-blob lines), the
# turns it marks isMeta (skill text, startup context reloaded after a folder
# change, hook feedback) and that context when it is queued; Codex's
# developer instructions and its AGENTS.md and environment blocks. So
# are pasted pictures, which were indexed as long runs of base64 letters (one
# matched "jev" by chance). Raw files are never touched; reextract_sessions
# re-reads the rows an older release wrote.
SESSION_SKIP_LINE_TYPES = frozenset(("api-request-blob", "api-request", "api-request-shape"))
SESSION_SKIP_ROLES = frozenset(("developer", "system"))
INJECTED_BLOCK_RE = re.compile(
    r"<(system-reminder|environment_context|user_instructions|permissions instructions|local-command-caveat"
    r"|collaboration_mode|skills_instructions|multi_agent_role|multi_agent_mode|recommended_plugins"
    r"|app-context|codex_apps_client_time_context)\b[^>]*>[\s\S]*?</\1\s*>",
    re.I,
)
AGENTS_BLOCK_RE = re.compile(r"#\s*AGENTS\.md instructions[^\n]*\s*<INSTRUCTIONS>[\s\S]*?</INSTRUCTIONS>")
STARTUP_CONTEXT_RE = re.compile(r"Codebase and user instructions are shown below\.[\s\S]*")
PICTURE_RE = re.compile(
    r"data:[\w.+-]+/[\w.+-]+;base64,[A-Za-z0-9+/=]*|(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{200,}={0,2}"
)


def strip_pictures(text):
    """Text without base64 picture data: data URIs and long unbroken base64 runs."""
    return PICTURE_RE.sub(" ", str(text or ""))


def session_block_text(value, depth=0):
    """The words in a message's content: text blocks and tool results, never a
    picture's data."""
    if isinstance(value, str):
        return value
    if value is None or depth > 8:
        return ""
    if isinstance(value, list):
        return "\n".join(t for t in (session_block_text(v, depth + 1) for v in value) if t)
    if isinstance(value, dict):
        if "image" in str(value.get("type") or "").lower():
            return ""
        for key in ("text", "content"):
            if value.get(key):
                return session_block_text(value[key], depth + 1)
        return ""
    return str(value)


# Review R8 (owner decision): Amy's runner opens each Codex prompt with her
# preload (scripts/lib/codex-amy-prelude.js): a header line, the persona and
# never-list, an end line, the Gravity laws, then a task line before what was
# asked. It was 82% of the words stored for Codex sessions. A turn that opens
# with the header and holds the end line and, after it, the task line keeps
# only the words after the task line. A turn that holds the header anywhere
# else, or lacks either line, is kept whole.
CODEX_PRELOAD_HEAD = "=== CODEX_AMY_PRELOAD_V1 ==="
CODEX_PRELOAD_END = "=== END CODEX_AMY_PRELOAD_V1 ==="
CODEX_TASK_LINE = "=== TASK PROMPT ==="


def strip_codex_preload(said):
    """A turn's words after Amy's Codex preload when the turn opens with it."""
    text = str(said or "")
    opened = text.lstrip()
    if not opened.startswith(CODEX_PRELOAD_HEAD):
        return text
    end = opened.find(CODEX_PRELOAD_END)
    task = opened.find(CODEX_TASK_LINE, end) if end >= 0 else -1
    return text if task < 0 else opened[task + len(CODEX_TASK_LINE):].strip()


def session_said(text):
    """A turn's words without injected blocks, Amy's Codex preload and pictures."""
    text = AGENTS_BLOCK_RE.sub(" ", INJECTED_BLOCK_RE.sub(" ", text))
    return strip_codex_preload(clean_text(strip_pictures(STARTUP_CONTEXT_RE.sub(" ", text))))


def extract_session_text_from_jsonl(path, strict=False):
    turns = []
    path = Path(path)
    if path.name.lower().endswith(".jsonl.zst"):
        lines = read_zst_text(path, strict=strict).splitlines()
    else:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if not isinstance(obj, dict) or obj.get("type") in SESSION_SKIP_LINE_TYPES or obj.get("isMeta") is True:
            continue
        # Codex rollouts wrap each message in {"type": ..., "payload": {...}}.
        if isinstance(obj.get("payload"), dict) and "content" not in obj and "message" not in obj:
            obj = obj["payload"]
        role = obj.get("role") or obj.get("type") or obj.get("speaker") or ""
        msg = obj.get("message")
        if role in SESSION_SKIP_ROLES or (isinstance(msg, dict) and msg.get("role") in SESSION_SKIP_ROLES):
            continue
        text = session_block_text(msg.get("content")) if isinstance(msg, dict) else ""
        if not text:
            text = session_block_text(obj.get("content"))
        said = session_said(text) if text else ""
        if said:  # a turn left with no words is not a turn
            turns.append(f"{role}: {said}")
    return "\n".join(turns)


def archive_external_file(path, source, archive_root=None):
    path = Path(path)
    # Copies land in the canonical data dir, not whichever checkout runs the job.
    archive_root = Path(archive_root or (DATA_ROOT / "sessions" / "raw"))
    try:
        created = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
    except Exception:
        created = datetime.now(timezone.utc)
    y, m, d = date_parts(created)
    checksum = sha256_file(path)
    dest_dir = archive_root / safe_segment(source) / y / m / d
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"{checksum[:16]}-{safe_segment(path.name)}"
    if not dest.exists():
        shutil.copy2(path, dest)
    return dest


# Recall fix 2a (owner decision): the archive labeler asks Claude about each
# new item. Until it passed --no-session-persistence, Claude Code saved every
# ask as a session, and this index stored 1,512 of them as the owner's own sessions:
# search answered with Amy's labeling prompts. Such a session is known by its
# first turn, which opens with the labeler's instructions. A session that only
# quotes them later is real work and stays indexed.
LABELER_SESSION_OPENING = "You tag new items from the owner"
LABELER_DROP_KEY = "labeler_sessions_dropped"
LABELER_DROP_MAX_S = 60  # per index run; what is left waits for the next run


def is_labeler_session(text):
    """True when a session's first turn with words opens with the archive labeler's instructions."""
    _role, said, words = str(text or "").split("\n", 1)[0].partition(": ")
    return bool(said) and words.startswith(LABELER_SESSION_OPENING)


def drop_items(con, item_ids):
    """Take items out of the index: search rows, attachments, tags. Raw files are untouched."""
    for item_id in item_ids:
        con.execute("DELETE FROM attachments WHERE item_id = ?", (item_id,))
        delete_item_fts(con, item_id)
        con.execute("DELETE FROM item_tags WHERE item_id = ?", (item_id,))
        con.execute("DELETE FROM items WHERE id = ?", (item_id,))


def drop_labeler_sessions(con, max_seconds=0):
    """Remove the labeler sessions an older release indexed; returns how many.

    Candidates are session rows whose text holds the labeler's opening words;
    each is kept unless is_labeler_session says its first turn opens with
    them. A run that finds none left records it, and later runs skip the
    search. Raw files are untouched."""
    if con.execute("SELECT 1 FROM archive_meta WHERE key = ?", (LABELER_DROP_KEY,)).fetchone():
        return 0
    started = time.monotonic()
    marks = ",".join("?" * len(SESSION_SOURCES))
    rows = con.execute(
        f"""
        SELECT item_fts.item_id, substr(item_fts.body, 1, 200) FROM item_fts
        JOIN items i ON i.id = item_fts.item_id
        WHERE item_fts MATCH ? AND i.source IN ({marks})
        """,
        (f'body : "{LABELER_SESSION_OPENING}"', *SESSION_SOURCES),
    ).fetchall()
    found = [row[0] for row in rows if is_labeler_session(row[1])]
    removed = 0
    for item_id in found:
        if max_seconds and time.monotonic() - started >= max_seconds:
            break
        drop_items(con, [item_id])
        removed += 1
        if removed % 100 == 0:
            con.commit()
    if removed == len(found):
        con.execute(
            "INSERT OR REPLACE INTO archive_meta (key, value) VALUES (?, ?)", (LABELER_DROP_KEY, now_iso())
        )
    con.commit()
    if removed:
        print(f"[life-archive] removed {removed} labeler sessions from search", file=sys.stderr)
    return removed


# Recall fix 3 (owner decision): an item's labels (life-archive-tagger.py:
# its areas and kinds, whether it waits on the owner's reply, and the promises,
# decisions and plans read from it) join its search body, so a word only a
# label holds ("raising", "deadline") finds the item. The text follows three
# U+2063 marks, which no tokenizer reads as a word; the answer uses them to
# show which words came from a label (unified-knowledge-search.js), and the
# labeler cuts there so it never reads its own labels back. The raw record
# is never touched. Source text is indexed without U+2063 (unmarked) and label
# text never holds one; only an item item_label_sync lists holds label text,
# which starts at the last full mark of its first search row (review R7).
# Every entry an item has is written (review R6).
LABEL_MARK_CORE = "\u2063" * 3
LABEL_MARK = "\n\n" + LABEL_MARK_CORE + " "
LABEL_SYNC_KEY = "label_sync_fingerprint"
LABEL_SYNC_MAX_S = 60  # per index run; what is left waits for the next run
LABEL_KIND_WORDS = {"event": "Event", "plan": "Plan", "booking": "Booking", "deadline": "Deadline",
                    "decision": "Decision", "promise": "Promise"}
LABEL_DIRECTION_WORDS = {"owner_owes": "The owner owes", "owed_to_owner": "owed to the owner"}


def strip_label_block(text):
    """An item's search body without the label text sync_label_text appended:
    what comes before the last full mark (review R7)."""
    text = str(text or "")
    at = text.rfind(LABEL_MARK)
    return text if at < 0 else text[:at]


def label_synced(con, item_id):
    """Whether sync_label_text wrote label text for the item. Only such an
    item's first search row ends in label text; any other row is all its own
    text, whatever marks an older release left in it (review R7)."""
    try:
        return con.execute("SELECT 1 FROM item_label_sync WHERE item_id = ?", (item_id,)).fetchone() is not None
    except sqlite3.OperationalError:
        return False


def label_tables(con):
    return {name for (name,) in con.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
        " AND name IN ('item_judgments', 'timeline', 'item_label_sync')")}


def judgment_has_summary(con):
    columns = {row[1] for row in con.execute("PRAGMA table_info(item_judgments)")}
    return "summary" in columns and "topics" in columns


def label_fingerprint(con, tables):
    """A cheap summary of the label tables and the sync record: when it is
    unchanged since the last finished sync, no item's label text changed."""
    parts = []
    if "item_judgments" in tables:
        parts.append(list(con.execute(
            "SELECT count(*), max(judged_at), total(judged_at), total(length(areas) + length(kinds) + needs_reply)"
            + (", total(length(summary) + length(topics))" if judgment_has_summary(con) else "")
            + " FROM item_judgments").fetchone()))
    if "timeline" in tables:
        parts.append(list(con.execute(
            "SELECT count(*), max(first_seen), count(replaced_by) FROM timeline"
            " WHERE entry_key >= 'msg:' AND entry_key < 'msg;'").fetchone()))
    parts.append(list(con.execute("SELECT count(*) FROM item_label_sync").fetchone()))
    return json.dumps(parts, default=str)


def label_texts(con, tables):
    """{item_id: label text} for every labeled item. Every version of an
    entry is written, so a word an older version used still finds it."""
    sentences = {}

    def add(item_id, sentence):
        sentence = sentence.replace("\u2063", "")  # only the mark holds U+2063 (review R7)
        said = sentences.setdefault(str(item_id), [])
        if sentence not in said:
            said.append(sentence)

    if "item_judgments" in tables:
        extra = ", summary, topics" if judgment_has_summary(con) else ", '', ''"
        for item_id, areas, kinds, needs_reply, summary, topics in con.execute(
                "SELECT item_id, areas, kinds, needs_reply" + extra + " FROM item_judgments"):
            # The summary and topics are searchable words too (owner decision).
            said = " ".join(str(summary or "").split()).rstrip(". ")
            if said:
                add(item_id, said + ".")
            for value in (areas, kinds, topics):
                words = ", ".join(word.strip() for word in str(value or "").split(",") if word.strip())
                if words:
                    add(item_id, words + ".")
            if needs_reply:
                add(item_id, "Waiting on the owner's reply.")
    if "timeline" in tables:
        columns = {row[1] for row in con.execute("PRAGMA table_info(timeline)")}
        who = "who" if "who" in columns else "NULL"
        direction = "direction" if "direction" in columns else "NULL"
        for item_id, kind, status, title, person, way in con.execute(
                f"SELECT evidence, kind, status, title, {who}, {direction} FROM timeline"
                " WHERE entry_key >= 'msg:' AND entry_key < 'msg;' AND evidence IS NOT NULL"
                " ORDER BY evidence, entry_key, first_seen, entry_id"):
            facts = [" ".join(str(fact).split()) for fact in (status, LABEL_DIRECTION_WORDS.get(way), person) if fact]
            said = " ".join(str(title or "").split()).rstrip(". ")
            sentence = (LABEL_KIND_WORDS.get(kind) or str(kind or "entry").capitalize()) \
                + (f" ({', '.join(facts)})" if facts else "") + (f": {said}" if said else "") + "."
            add(item_id, sentence)
    return {item_id: " ".join(said) for item_id, said in sentences.items() if said}


def label_digest(text):
    return hashlib.sha1(text.encode("utf-8", errors="replace")).hexdigest()


def sync_label_text(con, max_seconds=0):
    """Bring each item's search body in step with its labels; returns how many
    items changed. Only items whose label text changed are rewritten, and an
    item that lost its labels loses the text. A run cut short by max_seconds
    leaves the rest for the next run. Raw files are untouched."""
    try:
        tables = label_tables(con)
        if "item_label_sync" not in tables or not tables & {"item_judgments", "timeline"}:
            return 0
        stored = con.execute("SELECT value FROM archive_meta WHERE key = ?", (LABEL_SYNC_KEY,)).fetchone()
        if stored and stored[0] == label_fingerprint(con, tables):
            return 0
        started = time.monotonic()
        texts = label_texts(con, tables)
        synced = dict(con.execute("SELECT item_id, digest FROM item_label_sync"))
        work = [(item_id, text) for item_id, text in texts.items() if synced.get(item_id) != label_digest(text)]
        work += [(item_id, None) for item_id in synced if item_id not in texts]
        changed, finished = 0, True
        for item_id, text in work:
            if max_seconds and time.monotonic() - started >= max_seconds:
                finished = False
                break
            rows = con.execute("SELECT id, c3 FROM item_fts_content WHERE c0 = ? ORDER BY id", (item_id,)).fetchall()
            if text is not None and not rows:
                continue  # not in search (yet): nothing to add the text to
            for n, (rowid, body) in enumerate(rows):
                own = strip_label_block(body) if item_id in synced and n == 0 else (body or "")
                new = own + LABEL_MARK + text if text is not None and n == 0 else own
                if new != (body or ""):
                    con.execute("UPDATE item_fts SET body = ? WHERE rowid = ?", (new, rowid))
            if text is None:
                con.execute("DELETE FROM item_label_sync WHERE item_id = ?", (item_id,))
            else:
                con.execute("INSERT OR REPLACE INTO item_label_sync (item_id, digest) VALUES (?, ?)",
                            (item_id, label_digest(text)))
            changed += 1
            if changed % 200 == 0:
                con.commit()
        if finished:
            con.execute("INSERT OR REPLACE INTO archive_meta (key, value) VALUES (?, ?)",
                        (LABEL_SYNC_KEY, label_fingerprint(con, tables)))
        con.commit()
        if changed:
            print(f"[life-archive] label text synced for {changed} items"
                  f"{'' if finished else ' (more next run)'}", file=sys.stderr)
        return changed
    except sqlite3.OperationalError as exc:
        print(f"[life-archive] label sync skipped: {exc}", file=sys.stderr)
        return 0


# Recall fix 2b: session rows an older release indexed are re-read from their
# raw files with the extractor above. The pass walks session items in id order
# from a cursor, so a run cut short resumes where it stopped, and the finished
# pass records SESSION_TEXT_VERSION. Item checksums are unchanged, so nothing
# is indexed twice; a new session is read the new way from the start.
SESSION_TEXT_VERSION = "2"
SESSION_TEXT_KEY = "session_text_version"
SESSION_TEXT_CURSOR_KEY = "session_text_cursor"
SESSION_REEXTRACT_MAX_S = 120  # per index run; what is left waits for the next run
SESSION_REEXTRACT_BATCH = 25


def central_time(moment=None):
    """A moment (aware datetime; now when None) in US Central time."""
    moment = moment or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    try:
        from zoneinfo import ZoneInfo
        return moment.astimezone(ZoneInfo("America/Chicago"))
    except Exception:
        pass
    # No time zone database (Windows without tzdata): the US rule, daylight
    # time from 2 AM on the second Sunday of March to 2 AM on the first Sunday
    # of November.
    utc = moment.astimezone(timezone.utc)

    def sunday(month, nth):
        first = datetime(utc.year, month, 1, tzinfo=timezone.utc)
        return first + timedelta(days=(6 - first.weekday()) % 7 + 7 * (nth - 1))

    daylight = sunday(3, 2) + timedelta(hours=8) <= utc < sunday(11, 1) + timedelta(hours=7)
    return utc.astimezone(timezone(timedelta(hours=-5 if daylight else -6)))


def heavy_work_held(moment=None):
    """True from 11 PM to 5:30 AM Central, while heavy archive work waits for
    the overnight run (The owner's rule)."""
    local = central_time(moment)
    minutes = local.hour * 60 + local.minute
    return minutes >= 23 * 60 or minutes < 5 * 60 + 30


# Review R3: a row whose source cannot be read now keeps its text and is
# tried again on later runs, REREAD_TRIES runs in all; one bad file never
# stops a pass.
REREAD_TRIES = 3
SESSION_TEXT_RETRY_KEY = "session_text_retry"


def replace_own_text(con, item_id, new_text):
    """Give each of an item's search rows the own text new_text(own) returns,
    keeping any label text after it; 1 when a row changed."""
    changed, labeled = 0, label_synced(con, item_id)
    rows = con.execute("SELECT id, c3 FROM item_fts_content WHERE c0 = ? ORDER BY id", (item_id,)).fetchall()
    for n, (rowid, body) in enumerate(rows):
        body = body or ""
        own = strip_label_block(body) if labeled and n == 0 else body
        new = new_text(own)
        if new != own:
            con.execute("UPDATE item_fts SET body = ? WHERE rowid = ?", (new + body[len(own):], rowid))
            changed = 1
    return changed


def reread_rows(con, label, version, keys, columns, where, params, reread_one, max_seconds=0, moment=None):
    """Re-read the item rows `where` selects with reread_one(con, row): 1 when
    the row's search text changed, 0 when not, None when its source cannot be
    read now (an exception counts the same). Rows are walked in id order from
    a cursor, so a run cut short by max_seconds resumes where it stopped, and
    the finished walk records `version` under keys[0]. A row that could not be
    read keeps its text and is tried again first on later runs (keys[2]), up
    to REREAD_TRIES runs in all. Held from 11 PM to 5:30 AM Central; returns
    how many rows changed."""
    version_key, cursor_key, retry_key = keys
    if heavy_work_held(moment):
        return 0
    meta = dict(con.execute(
        "SELECT key, value FROM archive_meta WHERE key IN (?, ?, ?)", (version_key, cursor_key, retry_key)
    ).fetchall())
    try:
        retry = {str(item_id): int(tries) for item_id, tries in json.loads(meta.get(retry_key) or "{}").items()}
    except (ValueError, TypeError, AttributeError):
        retry = {}
    finished = meta.get(version_key) == version
    if finished and not retry:
        return 0
    started = time.monotonic()
    cursor = meta.get(cursor_key) or ""
    changed, gave_up = 0, 0

    def out_of_time():
        return bool(max_seconds) and time.monotonic() - started >= max_seconds

    def read(row):
        nonlocal changed
        try:
            result = reread_one(con, row)
        except Exception as exc:  # noqa: BLE001 - one unreadable row never stops the pass
            print(f"[life-archive] {label} re-read failed for one row: {type(exc).__name__}", file=sys.stderr)
            result = None
        changed += 1 if result else 0
        return result

    def save():
        values = [(retry_key, json.dumps(retry, sort_keys=True))] if retry else []
        if not finished:
            values.append((cursor_key, cursor))
        con.executemany("INSERT OR REPLACE INTO archive_meta (key, value) VALUES (?, ?)", values)
        if not retry:
            con.execute("DELETE FROM archive_meta WHERE key = ?", (retry_key,))
        con.commit()

    for item_id in sorted(retry):
        if out_of_time():
            break
        row = con.execute(f"SELECT {columns} FROM items WHERE id = ? AND ({where})", (item_id, *params)).fetchone()
        result = 0 if row is None else read(row)
        if result is None and retry[item_id] + 1 < REREAD_TRIES:
            retry[item_id] += 1
        else:
            gave_up += result is None
            del retry[item_id]
    while not finished and not out_of_time():
        rows = con.execute(
            f"SELECT {columns} FROM items WHERE id > ? AND ({where}) ORDER BY id LIMIT ?",
            (cursor, *params, SESSION_REEXTRACT_BATCH),
        ).fetchall()
        if not rows:
            finished = True
            break
        for row in rows:
            if out_of_time():
                break
            if read(row) is None:
                retry[str(row[0])] = 1
            cursor = row[0]
        save()
    if finished:
        con.execute("INSERT OR REPLACE INTO archive_meta (key, value) VALUES (?, ?)", (version_key, version))
        con.execute("DELETE FROM archive_meta WHERE key = ?", (cursor_key,))
    save()
    if changed or gave_up or retry:
        print(f"[life-archive] {label} re-read for {changed} rows"
              f"{f'; {len(retry)} unreadable for now, tried again next run' if retry else ''}"
              f"{f'; {gave_up} still unreadable keep their old text' if gave_up else ''}"
              f"{'' if finished else ' (more next run)'}", file=sys.stderr)
    return changed


def reextract_session_item(con, item_id, raw_path):
    """Re-read one session row: 1 when its search text changed, 0 when not,
    None when its raw file is there but cannot be read now (it keeps its text,
    review R3). A row whose raw file is gone, or is not a .jsonl session, keeps
    its text without pictures. Label text the row holds (sync_label_text) is kept."""
    path = Path(str(raw_path or ""))
    name = path.name.lower()
    text = None
    if name.endswith(".jsonl") or name.endswith(".jsonl.zst"):
        try:
            if path.is_file():
                text = unmarked(extract_session_text_from_jsonl(path, strict=True))
        except Exception as exc:  # noqa: BLE001 - corrupt or undecodable: the row stays as it is
            print(f"[life-archive] session re-read failed: {type(exc).__name__}", file=sys.stderr)
            return None
        if text is not None and is_labeler_session(text):
            drop_items(con, [item_id])  # fix 2a: the labeler's own session
            return 1
    return replace_own_text(
        con, item_id, lambda own: text if text is not None else unmarked(re.sub(r"[ \t]{2,}", " ", strip_pictures(own))))


def reextract_sessions(con, max_seconds=0, moment=None):
    """Bring session rows an older release wrote in step with the extractor;
    returns how many changed. Held from 11 PM to 5:30 AM Central."""
    marks = ",".join("?" * len(SESSION_SOURCES))
    return reread_rows(
        con, "session text", SESSION_TEXT_VERSION, (SESSION_TEXT_KEY, SESSION_TEXT_CURSOR_KEY, SESSION_TEXT_RETRY_KEY),
        "id, raw_path", f"kind = 'prompt-session' AND source IN ({marks})", tuple(SESSION_SOURCES),
        lambda con, row: reextract_session_item(con, row[0], row[1]), max_seconds, moment)


# Review R8: session rows an older release wrote keep the preload. This pass
# takes it out of their stored turns the way session_said does for a new
# session; no raw file is read, and label text is kept.
CODEX_PRELOAD_VERSION = "1"
CODEX_PRELOAD_KEYS = ("codex_preload_version", "codex_preload_cursor", "codex_preload_retry")


def strip_stored_preload(own):
    """Stored session text, one "role: words" turn a line, without the preload."""
    if CODEX_PRELOAD_HEAD not in own:
        return own
    turns = []
    for turn in own.split("\n"):
        role, sep, said = turn.partition(": ")
        if sep and CODEX_PRELOAD_HEAD in said:
            said = strip_codex_preload(said)
            if not said:
                continue  # a turn left with no words is not a turn
            turn = f"{role}: {said}"
        turns.append(turn)
    return "\n".join(turns)


def strip_session_preloads(con, max_seconds=0, moment=None):
    """Take the Codex preload out of session rows an older release wrote;
    returns how many changed. Held from 11 PM to 5:30 AM Central."""
    marks = ",".join("?" * len(SESSION_SOURCES))
    return reread_rows(
        con, "codex preload", CODEX_PRELOAD_VERSION, CODEX_PRELOAD_KEYS,
        "id", f"kind = 'prompt-session' AND source IN ({marks})", tuple(SESSION_SOURCES),
        lambda con, row: replace_own_text(con, row[0], strip_stored_preload), max_seconds, moment)


# Recall fix 4 (owner decision): a call is indexed as what was said on it.
# Its body held the transcript and then every string in recorder's stored data
# (flatten_json_text): each segment's text again, every word a third time,
# and the ids and keys, about 25 times what was said, so length weighting
# sank long calls under short items that use the words once. The body is now
# the summary, the outline, the speakers' names and the fullest one copy of
# the transcript. reextract_calls rewrites the rows an older release wrote
# from the stored data; the raw file is never touched.
CALL_TEXT_VERSION = "1"
CALL_TEXT_KEY = "call_text_version"
CALL_TEXT_CURSOR_KEY = "call_text_cursor"
CALL_TEXT_RETRY_KEY = "call_text_retry"


def otter_text(data):
    """What was said on a recorder call, from its stored data: the summary, the
    outline, the speakers' names and the fullest copy of the transcript (the
    transcript field, the segments' text, or the detail's transcripts). ""
    when the data holds none of them."""
    if not isinstance(data, dict):
        return ""
    detail = data.get("detail") if isinstance(data.get("detail"), dict) else {}

    def strings(items, key):
        items = items if isinstance(items, list) else []
        return [part[key] for part in items if isinstance(part, dict) and isinstance(part.get(key), str)]

    copies = [data.get("transcript") or data.get("body") or "", " ".join(strings(data.get("otter_segments"), "text"))]
    copies += [" ".join(strings(source.get("transcripts"), "transcript")) for source in (data, detail)]
    spoken = max((clean_text(copy) for copy in copies if isinstance(copy, str)), key=len, default="")
    lines = []
    for summary in (data.get("summary"), detail.get("summary")):
        summary = clean_text(summary) if isinstance(summary, str) else ""
        if summary and summary not in lines:
            lines.append(summary)
    outline = []
    for source in (data, detail):
        for part in source.get("speech_outline") if isinstance(source.get("speech_outline"), list) else []:
            if isinstance(part, dict):
                outline += [part.get("text")] + strings(part.get("segments"), "text")
    outline = " ".join(dict.fromkeys(clean_text(t) for t in outline if isinstance(t, str) and clean_text(t)))
    if outline:
        lines.append(outline)
    names = [data.get("speaker")] + strings(data.get("speakers"), "speaker_name")
    tracks = data.get("otter_speaker_tracks")
    names += strings(list(tracks.values()) if isinstance(tracks, dict) else [], "speaker_model_label")
    names += strings(data.get("otter_segments"), "speaker_model_label")
    names = ", ".join(dict.fromkeys(clean_text(n) for n in names if isinstance(n, str) and clean_text(n)))
    if not (spoken or lines):
        return ""
    return "\n".join(lines + ([names] if names else []) + ([spoken] if spoken else []))


def reextract_call_item(con, item_id, raw_path, metadata_json):
    """Rewrite one call row as otter_text of its stored data (of its raw file
    when nothing is stored): 1 when it changed, 0 when not or when no spoken
    text is found (the row keeps its text), None when the raw file cannot be
    read now. Label text the row holds is kept."""
    try:
        data = json.loads(metadata_json or "null")
    except ValueError:
        data = None
    if not isinstance(data, dict) or not data:
        path = Path(str(raw_path or ""))
        if not path.is_file():
            return 0
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))  # an error here: tried again
    text = unmarked(otter_text(data))
    return replace_own_text(con, item_id, lambda own: text) if text else 0


def reextract_calls(con, max_seconds=0, moment=None):
    """Bring call rows an older release wrote in step with otter_text; returns
    how many changed. Held from 11 PM to 5:30 AM Central."""
    return reread_rows(
        con, "call text", CALL_TEXT_VERSION, (CALL_TEXT_KEY, CALL_TEXT_CURSOR_KEY, CALL_TEXT_RETRY_KEY),
        "id, raw_path, metadata_json", "source = 'otter' AND kind = 'transcript'", (),
        lambda con, row: reextract_call_item(con, row[0], row[1], row[2]), max_seconds, moment)


def index_session_file(con, path, source="session", copy_external=False):
    indexed_path = Path(path)
    if copy_external and source_checksum_indexed(con, source, sha256_file(indexed_path)):
        if not is_archived_path(indexed_path):
            archive_external_file(indexed_path, source)
        return None
    if copy_external and not is_archived_path(indexed_path):
        indexed_path = archive_external_file(indexed_path, source)
    checksum = sha256_file(indexed_path)
    item_id = item_id_for(source, str(indexed_path), str(indexed_path))
    if item_checksum_matches(con, item_id, checksum):
        return None
    suffix = indexed_path.suffix.lower()
    if suffix == ".jsonl" or indexed_path.name.lower().endswith(".jsonl.zst"):
        text = extract_session_text_from_jsonl(indexed_path)
        if is_labeler_session(text):
            drop_items(con, [item_id])  # a row an older release stored
            return None
    elif suffix in (".json", ".txt", ".md", ".log"):
        text = strip_pictures(indexed_path.read_text(encoding="utf-8", errors="replace"))
    else:
        text = extract_attachment_text(indexed_path)
    item = {
        "source": source,
        "id": item_id,
        "source_id": str(indexed_path),
        "kind": "prompt-session",
        "title": f"{source}: {indexed_path.name}",
        "author": "The owner / assistant",
        "recipients": "",
        "created_at": datetime.fromtimestamp(indexed_path.stat().st_mtime, timezone.utc).isoformat(),
        "raw_path": str(indexed_path),
        "checksum": checksum,
        "metadata_json": safe_json_dumps({"original_path": str(path)}),
    }
    return upsert_item(con, item, text, [])


def flatten_json_text(value, out=None):
    out = out if out is not None else []
    if isinstance(value, dict):
        for k, v in value.items():
            out.append(str(k))
            flatten_json_text(v, out)
    elif isinstance(value, list):
        for v in value:
            flatten_json_text(v, out)
    elif value is not None:
        out.append(str(value))
    return out


def index_structured_raw_file(con, path, source, kind):
    path = Path(path)
    checksum = sha256_file(path)
    item_id = item_id_for(source, str(path), str(path))
    if item_checksum_matches(con, item_id, checksum):
        return None
    text = ""
    metadata = {"original_path": str(path)}
    # The local file is an immutable mirror. Keep the exact S3 origin as
    # evidence metadata while retaining the local raw_path for index upkeep.
    # This does not modify raw content or make a second index.
    if source == "signal":
        try:
            relative = path.resolve().relative_to((DATA_ROOT / "signal" / "raw").resolve()).as_posix()
            metadata["original_provenance"] = f"{SIGNAL_RAW_S3_PREFIX}/{relative}"
        except ValueError:
            pass
    if path.suffix.lower() == ".json":
        try:
            data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
            metadata["json_keys"] = list(data.keys())[:50] if isinstance(data, dict) else []
            # The row's created_at is this file's modified time; keep the
            # record's own time beside it so the item can be dated by it.
            metadata["record_time"] = record_time(data)
            text = clean_text(" ".join(flatten_json_text(data)))
        except Exception:
            text = path.read_text(encoding="utf-8", errors="replace")
    else:
        text = path.read_text(encoding="utf-8", errors="replace")
    item = {
        "source": source,
        "id": item_id,
        "source_id": str(path),
        "kind": kind,
        "title": f"{source}: {path.name}",
        "author": "",
        "recipients": "The owner",
        "created_at": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(),
        "raw_path": str(path),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(metadata),
    }
    return upsert_item(con, item, text, [])


ATTACHMENT_SOURCE_LABELS = {"signal": "Signal", "gmail": "Email"}


def index_attachment_understanding(con, path):
    """Index one attachment understanding record (scripts/lib/attachment-understanding.js).

    The record carries what the attachment says (visible text, transcript or
    document text) and what it shows (a vision description), plus the message
    it came with, so a search for its contents finds the screenshot itself.
    """
    path = Path(path)
    if path.suffix.lower() != ".json":
        return None
    try:
        record = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return None
    if not isinstance(record, dict) or record.get("schema") != "amy.attachment-understanding.v1":
        return None
    if record.get("status") != "complete":
        return None
    checksum = sha256_file(path)
    source = record.get("source") or "attachment"
    item_id = item_id_for(source, f"attachment-understanding:{path.as_posix()}", str(path))
    if item_checksum_matches(con, item_id, checksum):
        return None
    context = record.get("context") or {}
    attachment = record.get("attachment") or {}
    kind = record.get("kind") or "attachment"
    description = clean_text(record.get("description") or "")
    text = clean_text(record.get("text") or "")
    label = ATTACHMENT_SOURCE_LABELS.get(source, source.title())
    who = context.get("senderName") or context.get("counterparty") or context.get("from") or ""
    if source == "signal" and context.get("direction") == "outbound":
        # senderName on an outbound message is the owner; the other side is the
        # group or the counterparty.
        who = context.get("group") or context.get("counterparty") or ""
    if source == "signal":
        who = f"{'to' if context.get('direction') == 'outbound' else 'from'} {who}".strip()
    headline = (description.split(". ")[0] if description else text[:100]).strip()
    title = f"{label} {kind}{(' ' + who) if who else ''}: {headline or attachment.get('filename') or 'attachment'}"[:300]
    body = "\n\n".join(
        part for part in (
            description and f"Description: {description}",
            text and f"Text: {text}",
            context.get("subject") and f"Subject: {context.get('subject')}",
            context.get("text") and f"Message: {clean_text(context.get('text'))}",
        ) if part
    )
    metadata = {k: v for k, v in record.items() if k not in ("text", "description")}
    # Recall cites the archived original, not this derived record.
    metadata["original_provenance"] = attachment.get("s3Uri") or attachment.get("originalPath") or context.get("gmailUrl") or str(path)
    author = context.get("from") or (who if context.get("direction") != "outbound" else "The owner")
    recipients = context.get("to") or ("The owner" if context.get("direction") != "outbound" else who)
    # Everyone the record lists is searchable, not only its sender and To
    # line: a Quo call record names its people only as participants.
    listed = context.get("participants") if isinstance(context.get("participants"), list) else []
    named = f"{author} {recipients}"
    others = [p.strip() for p in listed if isinstance(p, str) and p.strip() and p.strip() not in named]
    if others:
        recipients = ", ".join(([recipients] if recipients else []) + list(dict.fromkeys(others)))
    item = {
        "source": source,
        "source_id": f"attachment-understanding:{path.as_posix()}",
        "kind": f"{source}-attachment",
        "title": title,
        "author": author,
        "recipients": recipients,
        "created_at": record.get("referenceTime") or record.get("generatedAt"),
        "raw_path": str(path),
        "url": context.get("gmailUrl") or None,
        "checksum": checksum,
        "metadata_json": safe_json_dumps(metadata),
    }
    attachments = [{
        "filename": attachment.get("filename") or attachment.get("id"),
        "content_type": attachment.get("contentType"),
        "path": attachment.get("s3Uri") or "",
        "size": attachment.get("bytes"),
        "checksum": attachment.get("sha256"),
        "extracted_text": "\n".join(p for p in (description, text) if p),
        "metadata": attachment,
    }]
    return upsert_item(con, item, body, attachments)


def index_whatsapp_conversation(con, path):
    path = Path(path)
    checksum = sha256_file(path)
    if item_checksum_matches(con, item_id_for("whatsapp", str(path), str(path)), checksum):
        return 0
    transcript = path.read_text(encoding="utf-8", errors="replace")
    meta_path = path.with_name("meta.json")
    meta = {}
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            meta = {}
    first_line = transcript.splitlines()[0] if transcript.splitlines() else "WhatsApp conversation"
    item = {
        "source": "whatsapp",
        "source_id": str(path),
        "kind": "whatsapp-conversation",
        "title": meta.get("summary") or first_line,
        "author": meta.get("peopleMentioned", [""])[0] if isinstance(meta.get("peopleMentioned"), list) and meta.get("peopleMentioned") else "",
        "recipients": "The owner",
        "created_at": meta.get("taggedAt") or datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(),
        "raw_path": str(path),
        "checksum": checksum,
        "metadata_json": safe_json_dumps(meta),
    }
    return upsert_item(con, item, transcript, [])


def detect_source(path):
    p = Path(path)
    norm = p.as_posix().lower()
    if "data/attachment-understanding/" in norm or "/attachment-understanding/" in norm:
        return "attachment-understanding"
    if "data/signal/raw/" in norm or "data/signal-ingest/events/" in norm:
        return "signal"
    if "data/telegram/raw/" in norm or "telegram-conversations.jsonl" in norm:
        return "telegram"
    if "memory/contacts/" in norm:
        return "people"
    if "data/sessions/raw/claude-code/" in norm:
        return "claude-code"
    if "data/sessions/raw/codex/" in norm:
        return "codex"
    if "data/sessions/raw/cursor/" in norm or "/.cursor/" in norm:
        return "cursor"
    if "data/sessions/raw/chatgpt/" in norm:
        return "chatgpt"
    if "data/sessions/raw/gemini/" in norm:
        return "gemini"
    if norm.endswith("message.json") and "data/gmail/raw/" in norm:
        return "gmail-json"
    if p.suffix.lower() == ".eml":
        return "eml"
    if "data/otter/raw/" in norm and p.suffix.lower() == ".json":
        return "otter"
    if "data/vapi/raw/" in norm and p.suffix.lower() == ".json":
        return "vapi"
    if "data/linkedin/raw/" in norm and p.suffix.lower() == ".json":
        return "linkedin"
    if "data/whatsapp/raw/" in norm and p.suffix.lower() == ".json":
        return "whatsapp-json"
    if "data/whatsapp/raw/" in norm and p.suffix.lower() == ".txt":
        return "whatsapp-conversation"
    if "data/sms/raw/" in norm or "data/imessage/raw/" in norm:
        return "sms"
    if p.name == "linkedin-dms.json":
        return "linkedin-dm"
    if p.name == "transcript.txt" and "conversation" in norm:
        return "whatsapp-conversation"
    if p.suffix.lower() == ".jsonl":
        return "jsonl"
    if p.suffix.lower() in (".json", ".txt", ".md"):
        return "generic"
    return "file"


def index_file(con, path, source=None, copy_external=False, source_root=None, raise_errors=False):
    path = Path(path)
    if not path.exists() or not path.is_file():
        return 0
    kind = source or detect_source(path)
    original_path = path
    if copy_external and source_checksum_indexed(con, kind, sha256_file(path)):
        if not is_archived_path(path):
            archive_external_file(path, kind)
        return 0
    if copy_external and not is_archived_path(path):
        path = archive_external_file(path, kind)
    try:
        if kind == "migrated-file":
            return index_migrated_file(con, path, source_root or path.parent)
        if kind == "gmail-json":
            return 1 if index_gmail_message_json(con, path) else 0
        if kind == "attachment-understanding":
            return 1 if index_attachment_understanding(con, path) else 0
        if kind == "eml":
            return 1 if index_eml(con, path) else 0
        if kind == "otter":
            return 1 if index_otter_json(con, path) else 0
        if kind == "vapi":
            return 1 if index_vapi_json(con, path) else 0
        if kind in ("linkedin", "linkedin-dm"):
            result = index_linkedin_json(con, path)
            return result if isinstance(result, int) else 1
        if kind == "whatsapp-conversation":
            return 1 if index_whatsapp_conversation(con, path) else 0
        if kind == "whatsapp-json":
            return 1 if index_structured_raw_file(con, path, "whatsapp", "conversation-metadata") else 0
        if kind in ("sms", "imessage"):
            if path.suffix.lower() not in SMS_ARCHIVE_EXTENSIONS:
                return 0
            checksum = sha256_file(path)
            if item_checksum_matches(con, item_id_for("sms", str(path), str(path)), checksum):
                return 0
            text = extract_attachment_text(path)
            if not text and path.suffix.lower() in (".csv", ".txt", ".vcf", ".url"):
                text = path.read_text(encoding="utf-8", errors="replace")
            if not text:
                text = path.name
            item = {
                "source": "sms",
                "source_id": str(path),
                "kind": "sms-export-file",
                "title": f"SMS export: {path.name}",
                "author": "",
                "recipients": "The owner",
                "created_at": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(),
                "raw_path": str(path),
                "checksum": checksum,
                "metadata_json": safe_json_dumps({"original_path": str(original_path), "extension": path.suffix.lower()}),
            }
            upsert_item(con, item, text, [])
            return 1
        if kind in ("claude-code", "codex", "cursor", "chatgpt", "gemini", "session"):
            return 1 if index_session_file(con, path, kind, copy_external=False) else 0
        if kind in ("signal", "telegram", "people"):
            # Keep binary attachments in their immutable raw archive. Search
            # their extracted derivatives through their owning ingest, rather
            # than treating arbitrary bytes as a text record.
            allowed = {".md"} if kind == "people" else {".json", ".jsonl", ".md", ".txt"}
            if path.suffix.lower() not in allowed:
                return 0
            return 1 if index_structured_raw_file(con, path, kind, f"{kind}-record") else 0
        if kind in ("jsonl", "dispatch"):
            return index_jsonl(con, path, "dispatch")
        if kind == "generic":
            checksum = sha256_file(path)
            if item_checksum_matches(con, item_id_for("generic", str(path), str(path)), checksum):
                return 0
            text = path.read_text(encoding="utf-8", errors="replace")
            item = {
                "source": "generic",
                "source_id": str(path),
                "kind": "file",
                "title": path.name,
                "author": "",
                "recipients": "",
                "created_at": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(),
                "raw_path": str(path),
                "checksum": checksum,
                "metadata_json": safe_json_dumps({"original_path": str(original_path)}),
            }
            upsert_item(con, item, text, [])
            return 1
    except Exception as e:
        if raise_errors:
            raise
        print(f"[life-archive] index failed {path}: {e}", file=sys.stderr)
        return 0
    return 0


SESSION_SOURCES = ("claude-code", "codex", "cursor", "chatgpt", "gemini", "session")
SESSION_BUDGET_SHARE = 0.5  # share of index-existing's budget reserved for session stores


def index_file_if_changed(con, path, source=None, copy_external=False):
    """Index a file unless its path, size and mtime match the last successful pass."""
    path = Path(path)
    try:
        st = path.stat()
    except OSError:
        return 0
    if file_stat_unchanged(con, path, st):
        return 0
    try:
        count = index_file(con, path, source=source, copy_external=copy_external, raise_errors=True)
    except Exception as e:
        print(f"[life-archive] index failed {path}: {e}", file=sys.stderr)
        return 0  # not remembered, so the next run retries it
    remember_file_stat(con, path, st)
    return count


def iter_files(root, patterns=None):
    root = Path(root)
    if not root.exists():
        return
    patterns = patterns or ["*"]
    for pat in patterns:
        yield from root.rglob(pat)


def _files_newest_first(root, name=None):
    """Every file under root, newest first, in one scandir pass.

    Like rglob, it descends junctions but not symlinks. DirEntry.stat is free
    on Windows, so the sort costs one walk rather than a stat per file.
    """
    found = []
    stack = [str(root)]
    while stack:
        d = stack.pop()
        try:
            with os.scandir(d) as entries:
                for e in entries:
                    try:
                        if e.is_dir() and not e.is_symlink():
                            stack.append(e.path)
                        elif e.is_file() and (name is None or e.name == name):
                            found.append((e.stat().st_mtime, e.path))
                    except OSError:  # removed mid-walk
                        continue
        except OSError:
            continue
    found.sort(reverse=True)
    return [Path(p) for _, p in found]


def index_path(con, path, source=None, copy_external=False, limit=0, max_seconds=0):
    path = Path(path)
    count = 0
    started = time.monotonic()
    if path.is_file():
        count += index_file_if_changed(con, path, source=source, copy_external=copy_external)
    elif path.is_dir():
        norm_root = path.as_posix().lower()
        # Newest first for every source, so a time-sliced run always reaches
        # the records that just changed (2026-11-04: an unordered walk left 7
        # fresh attachment records unindexed on the PC for a day).
        candidates = _files_newest_first(path, "message.json" if "data/gmail/raw" in norm_root else None)
        # The walk counts against the slice, so one source cannot starve the
        # rest: the file loop stops at the slice's original deadline once it
        # has settled a changed file (review 8b16547989ac F3: a fresh slice
        # after the walk let quiet sources starve later ones). Only when the
        # walk alone spent the slice does a short grace (a quarter slice) let
        # the run settle one changed file, so a slow walk still progresses. A
        # walk that finished inside the slice gets no grace (review
        # acec65deaadf: the grace let quiet sources overrun and starve later
        # ones).
        deadline = started + max_seconds
        walk_end = time.monotonic()
        grace_deadline = walk_end + max_seconds / 4 if walk_end >= deadline else deadline
        for f in candidates:
            if f.is_file():
                if f.name.endswith((".tmp", ".lock", ".text.txt")):
                    continue
                norm = f.as_posix().lower()
                if "data/gmail/raw/" in norm and "/attachments/" in norm:
                    continue
                if "data/gmail/raw/" in norm and f.name.lower() == "raw.eml" and f.with_name("message.json").exists():
                    continue
                count += index_file_if_changed(con, f, source=source, copy_external=copy_external)
                if count % 100 == 0:
                    con.commit()
                if limit and count >= limit:
                    break
                now = time.monotonic()
                if max_seconds and now >= deadline and (count or now >= grace_deadline):
                    break
    con.commit()
    return count


def write_json_atomic(path, value):
    path = Path(path)
    ensure_parent(path)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(safe_json_dumps(value, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def migrated_rows(con, source_root):
    wanted_root = str(Path(source_root).resolve()).lower()
    rows = []
    for row in con.execute(
        "SELECT id, source_id, title, created_at, raw_path, checksum, metadata_json, indexed_at "
        "FROM items WHERE source = 'migrated-file' ORDER BY source_id"
    ):
        try:
            meta = json.loads(row["metadata_json"] or "{}")
        except Exception:
            meta = {}
        if str(meta.get("migration_root") or "").lower() != wanted_root:
            continue
        rows.append((row, meta))
    return rows


def write_migrated_manifest(con, source_root, manifest_path):
    manifest_path = Path(manifest_path)
    ensure_parent(manifest_path)
    tmp = manifest_path.with_suffix(manifest_path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as out:
        for row, meta in migrated_rows(con, source_root):
            record = {
                "item_id": row["id"],
                "absolute_path": row["raw_path"],
                "source_relative_path": meta.get("source_relative_path") or row["source_id"],
                "filename": meta.get("filename") or row["title"],
                "extension": meta.get("extension"),
                "mime_type": meta.get("mime_type"),
                "size": meta.get("size"),
                "sha256": row["checksum"],
                "created_at": row["created_at"],
                "filesystem_created": meta.get("filesystem_created"),
                "filesystem_modified": meta.get("filesystem_modified"),
                "embedded_created": meta.get("embedded_created"),
                "embedded_modified": meta.get("embedded_modified"),
                "filename_date": meta.get("filename_date"),
                "timestamp_provenance": meta.get("timestamp_provenance"),
                "extraction_status": meta.get("extraction_status"),
                "extracted_text_chars": meta.get("extracted_text_chars", 0),
                "sensitivity": meta.get("sensitivity"),
                "graphiti_eligible": bool(meta.get("graphiti_eligible")),
                "indexed_at": row["indexed_at"],
            }
            out.write(safe_json_dumps(record) + "\n")
    os.replace(tmp, manifest_path)


def migrated_coverage(con, source_root, scanned_files, scanned_bytes, errors, complete):
    rows = migrated_rows(con, source_root)
    status_counts = {}
    provenance_counts = {}
    indexed_bytes = 0
    graphiti_eligible = 0
    sensitive = 0
    extracted_items = 0
    extracted_chars = 0
    for _, meta in rows:
        status = meta.get("extraction_status") or "unknown"
        status_counts[status] = status_counts.get(status, 0) + 1
        provenance = meta.get("timestamp_provenance") or "unknown"
        provenance_counts[provenance] = provenance_counts.get(provenance, 0) + 1
        indexed_bytes += int(meta.get("size") or 0)
        graphiti_eligible += 1 if meta.get("graphiti_eligible") else 0
        sensitive += 1 if meta.get("sensitivity") else 0
        chars = int(meta.get("extracted_text_chars") or 0)
        if chars:
            extracted_items += 1
            extracted_chars += chars
    return {
        "schema_version": 1,
        "generated_at": now_iso(),
        "source_root": str(Path(source_root).resolve()),
        "complete": bool(complete),
        "scanned_files": scanned_files,
        "scanned_bytes": scanned_bytes,
        "indexed_items": len(rows),
        "indexed_bytes": indexed_bytes,
        "coverage_matches_scan": len(rows) == scanned_files and indexed_bytes == scanned_bytes,
        "sha256_coverage": len(rows),
        "extracted_text_items": extracted_items,
        "extracted_text_chars": extracted_chars,
        "metadata_only_items": len(rows) - extracted_items,
        "sensitive_metadata_only_items": sensitive,
        "graphiti_eligible_items": graphiti_eligible,
        "extraction_status_counts": status_counts,
        "timestamp_provenance_counts": provenance_counts,
        "ocr_available": bool(tesseract_path()),
        "errors": errors,
        "incremental_refresh": (
            "Rerun index-migrated with the same root, database, manifest, and receipt. "
            "Files with unchanged size and nanosecond mtime retain their prior SHA-256 and extraction; "
            "changed files are re-hashed and re-extracted."
        ),
        "timestamp_limitation": (
            "The AWS transfer did not preserve original filesystem mtimes. Embedded metadata and "
            "filename dates are recorded when available; otherwise the filesystem time reflects migration."
        ),
    }


def index_migrated_path(con, source_root, manifest_path, receipt_path, limit=0, max_seconds=0, workers=1):
    source_root = Path(source_root).resolve()
    if not source_root.exists() or not source_root.is_dir():
        raise ValueError(f"Migration root is missing or is not a directory: {source_root}")
    started = time.monotonic()
    scanned_files = 0
    scanned_bytes = 0
    changed = 0
    unchanged = 0
    pruned_stale = 0
    errors = []
    complete = True
    seen_relative_paths = set()
    existing = {
        (meta.get("source_relative_path") or row["source_id"]): meta
        for row, meta in migrated_rows(con, source_root)
    }
    candidates = sorted((p for p in source_root.rglob("*") if p.is_file()), key=lambda p: p.as_posix().lower())
    jobs = []
    for path in candidates:
        try:
            stat = path.stat()
            relative_path = path.relative_to(source_root).as_posix()
            seen_relative_paths.add(relative_path)
            scanned_files += 1
            scanned_bytes += stat.st_size
            prior = existing.get(relative_path) or {}
            if (
                int(prior.get("size") or -1) == stat.st_size
                and int(prior.get("filesystem_mtime_ns") or -1) == stat.st_mtime_ns
                and prior.get("sha256")
            ):
                unchanged += 1
            else:
                jobs.append((str(path), str(source_root)))
        except Exception as exc:
            errors.append({"path": str(path), "error": str(exc)[:500]})
        if limit and scanned_files >= limit:
            complete = False
            break
        if max_seconds and (time.monotonic() - started) >= max_seconds:
            complete = False
            break
    worker_count = max(1, int(workers or 1))
    if max_seconds:
        # A bounded partial run must be able to stop promptly; queued process-pool
        # work would violate that contract, so keep it serial.
        worker_count = 1
    if worker_count > 1 and jobs:
        with ProcessPoolExecutor(max_workers=worker_count) as pool:
            prepared_results = pool.map(prepare_migrated_file_safe, jobs, chunksize=1)
            for completed, result in enumerate(prepared_results, start=1):
                if result.get("ok"):
                    changed += store_prepared_migrated_file(con, result["prepared"])
                else:
                    errors.append({"path": result.get("path"), "error": result.get("error")})
                if completed % 100 == 0:
                    con.commit()
    else:
        for completed, job in enumerate(jobs, start=1):
            result = prepare_migrated_file_safe(job)
            if result.get("ok"):
                changed += store_prepared_migrated_file(con, result["prepared"])
            else:
                errors.append({"path": result.get("path"), "error": result.get("error")})
            if completed % 100 == 0:
                con.commit()
            if max_seconds and (time.monotonic() - started) >= max_seconds:
                complete = False
                break
    con.commit()
    if complete:
        for row, meta in migrated_rows(con, source_root):
            relative_path = meta.get("source_relative_path") or row["source_id"]
            if relative_path in seen_relative_paths:
                continue
            con.execute("DELETE FROM attachments WHERE item_id = ?", (row["id"],))
            delete_item_fts(con, row["id"])
            con.execute("DELETE FROM item_tags WHERE item_id = ?", (row["id"],))
            con.execute("DELETE FROM items WHERE id = ?", (row["id"],))
            pruned_stale += 1
        con.commit()
        # Re-scan totals after indexing so the receipt proves the exact final source view.
        final_files = [p for p in source_root.rglob("*") if p.is_file()]
        scanned_files = len(final_files)
        scanned_bytes = sum(p.stat().st_size for p in final_files)
    write_migrated_manifest(con, source_root, manifest_path)
    receipt = migrated_coverage(con, source_root, scanned_files, scanned_bytes, errors, complete)
    receipt["changed_or_new_items"] = changed
    receipt["unchanged_items_fast_path"] = unchanged
    receipt["pruned_stale_index_items"] = pruned_stale
    receipt["extraction_workers"] = worker_count
    receipt["database"] = str(Path(con.execute("PRAGMA database_list").fetchone()[2]).resolve())
    receipt["manifest"] = str(Path(manifest_path).resolve())
    write_json_atomic(receipt_path, receipt)
    return receipt


def default_existing_paths():
    # Session stores come first so every run's budget reaches them before the
    # large mail and media sources.
    paths = [
        (Path.home() / ".codex" / "sessions", "codex", True),
        (Path.home() / ".codex" / "archived_sessions", "codex", True),
        (Path.home() / ".claude" / "projects", "claude-code", True),
        (DATA_ROOT / "sessions" / "raw" / "codex", "codex", False),
        (DATA_ROOT / "sessions" / "raw" / "claude-code", "claude-code", False),
        (DATA_ROOT / "sessions" / "raw" / "claude-code-mirror", "claude-code", False),
        # Attachment understanding records are small and recent-first, and
        # carry the searchable text of every secure chat and Gmail attachment.
        (DATA_ROOT / "attachment-understanding", "attachment-understanding", False),
        (DATA_ROOT / "gmail" / "raw", None, False),
        (DATA_ROOT / "otter" / "raw", None, False),
        (DATA_ROOT / "vapi" / "raw", None, False),
        # These source roots feed the existing Life Archive FTS5 index. The
        # unified reader is read-only; this normal scheduled indexing remains
        # the sole ingestion path and does not create another database.
        (DATA_ROOT / "signal" / "raw", "signal", False),
        (DATA_ROOT / "signal-ingest" / "events", "signal", False),
        (DATA_ROOT / "telegram" / "raw", "telegram", False),
        (REPO / "memory" / "contacts", "people", False),
        (DATA_ROOT / "linkedin" / "raw", None, False),
        (DATA_ROOT / "sms" / "raw", "sms", False),
        (DATA_ROOT / "imessage" / "raw", "imessage", False),
        (DATA_ROOT / "whatsapp" / "raw", None, False),
        (DATA_ROOT / "sessions" / "raw" / "cursor", "cursor", False),
        (DATA_ROOT / "sessions" / "raw" / "chatgpt", "chatgpt", False),
        (DATA_ROOT / "sessions" / "raw" / "gemini", "gemini", False),
        (DATA_ROOT / "agent" / "dispatch-queue.jsonl", "dispatch", False),
        (DATA_ROOT / "agent" / "amy-dispatch-log.jsonl", "dispatch", False),
        (DATA_ROOT / "agent" / "dispatch-resolutions.jsonl", "dispatch", False),
        (DATA_ROOT / "agent" / "linkedin-dms.json", "linkedin-dm", False),
        (APPDATA / "secondbrain" / "data" / "agent" / "linkedin-dms.json", None, True),
        (APPDATA / "secondbrain" / "data" / "conversations", None, True),
        (APPDATA / "secondbrain" / "data" / "calls", "vapi", True),
        (Path.home() / ".cursor" / "projects", "cursor", True),
    ]
    return paths


def index_existing(con, include_external=True, limit=0, max_seconds=0):
    total = 0
    started = time.monotonic()
    # Recall fix 2a: labeler sessions an older release stored leave search
    # first, within a tenth of this run's budget (at most a minute).
    if callable(getattr(con, "execute", None)):
        drop_labeler_sessions(con, max_seconds=min(LABELER_DROP_MAX_S, max_seconds / 10) if max_seconds else 0)
        # Recall fix 3: label text follows the labels, within a tenth of the budget.
        sync_label_text(con, max_seconds=min(LABEL_SYNC_MAX_S, max_seconds / 10) if max_seconds else 0)
        # Recall fixes 4 and 2b, then review R8: call and session rows an older
        # release wrote are re-read, calls first, then sessions, then the
        # Codex preload leaves stored sessions, within a fifth of the budget
        # together (at most two minutes); held overnight. A limited run never
        # passes 0, which means no limit.
        reread_slice = min(SESSION_REEXTRACT_MAX_S, max_seconds / 5) if max_seconds else 0
        reread_started = time.monotonic()
        reextract_calls(con, max_seconds=reread_slice)
        for reread in (reextract_sessions, strip_session_preloads):
            reread_left = reread_slice - (time.monotonic() - reread_started)
            if not reread_slice or reread_left >= 1:
                reread(con, max_seconds=reread_left if reread_slice else 0)
    paths = [p for p in default_existing_paths() if include_external or not p[2]]
    session_leaders = 0
    while session_leaders < len(paths) and paths[session_leaders][1] in SESSION_SOURCES:
        session_leaders += 1
    for index, (path, source, external) in enumerate(paths):
        remaining_limit = max(0, limit - total) if limit else 0
        # Fair share: each remaining source gets an equal slice of the time left, so an
        # early large source (Gmail) can no longer starve every source after it.
        # Unused time rolls forward to the sources that follow.
        # The leading session stores share a reserved part of the budget instead
        # of one 1/N slice each, so a cold cache still reaches recent sessions.
        elapsed = time.monotonic() - started
        if not max_seconds:
            remaining_seconds = 0
        elif index < session_leaders:
            remaining_seconds = max(1, (max_seconds * SESSION_BUDGET_SHARE - elapsed) / (session_leaders - index))
        else:
            remaining_seconds = max(1, (max_seconds - elapsed) / (len(paths) - index))
        total += index_path(con, path, source=source, copy_external=external, limit=remaining_limit, max_seconds=remaining_seconds)
        if limit and total >= limit:
            break
        if max_seconds and (time.monotonic() - started) >= max_seconds:
            break
    con.commit()
    # Rows an older release wrote carry no tags. Tagging gets only the time left
    # in this run's budget, never more: the half-hourly cron and the briefing's
    # bounded pre-grading index both hold it. On a tagged index this is one walk
    # of the id index; `tag-existing` runs the first full pass on its own.
    if not max_seconds:
        tag_missing(con)
    else:
        left = max_seconds - (time.monotonic() - started)
        if left >= TAG_MIN_SECONDS:
            # Small batches: the clock is read between batches.
            tag_missing(con, max_seconds=left, batch=500)
    # The contact list people filters use: a stat of each contact file, and a
    # rebuild (well under a second) only when one changed. It too runs only on
    # time the budget has left. A stand-in connection (tests) has no execute.
    if callable(getattr(con, "execute", None)) and (
        not max_seconds or max_seconds - (time.monotonic() - started) >= IDENTITY_MIN_SECONDS
    ):
        try:
            build_identity(con)
        except sqlite3.Error as e:
            print(f"[life-archive] contact list not rebuilt: {e}", file=sys.stderr)
    return total


def normalize_fts_query(query):
    query = str(query or "").strip()
    if not query:
        return '""'
    if re.search(r'["*:(){}+\-^]', query):
        terms = re.findall(r"[A-Za-z0-9_@.]+", query)
        return " ".join(terms) if terms else '"' + query.replace('"', '""') + '"'
    return query


def search(con, query, limit=20, source=None):
    fts_query = normalize_fts_query(query)
    source_filter = source or None
    rows = con.execute(
        """
        SELECT i.*, bm25(item_fts) AS rank,
               snippet(item_fts, 3, '[', ']', ' ... ', 24) AS body_snippet,
               snippet(item_fts, 4, '[', ']', ' ... ', 24) AS attachment_snippet
        FROM item_fts
        JOIN items i ON i.id = item_fts.item_id
        WHERE item_fts MATCH ?
          AND (? IS NULL OR i.source = ?)
        ORDER BY rank
        LIMIT ?
        """,
        (fts_query, source_filter, source_filter, limit),
    ).fetchall()
    return [dict(r) for r in rows]


def gmail_hex_ids(meta_bytes):
    msgid_match = re.search(rb"X-GM-MSGID (\d+)", meta_bytes or b"")
    thrid_match = re.search(rb"X-GM-THRID (\d+)", meta_bytes or b"")
    gm_msg_hex = format(int(msgid_match.group(1)), "x") if msgid_match else None
    gm_thr_hex = format(int(thrid_match.group(1)), "x") if thrid_match else None
    return gm_msg_hex, gm_thr_hex


def gmail_fetch_meta_bytes(fetched):
    parts = []
    for item in fetched or []:
        if isinstance(item, tuple):
            if isinstance(item[0], bytes):
                parts.append(item[0])
            else:
                parts.append(str(item[0]).encode())
        elif isinstance(item, bytes):
            parts.append(item)
    return b" ".join(parts)


def gmail_fetch_raw_batch(client, eids):
    if not eids:
        return []
    request_ids = b",".join(eids).decode("ascii", errors="ignore")
    typ, fetched = client.fetch(request_ids, "(X-GM-THRID X-GM-MSGID RFC822)")
    if typ != "OK":
        return []
    rows = []
    fallback = iter(eids)
    for item in fetched or []:
        if not isinstance(item, tuple):
            continue
        meta = item[0] if isinstance(item[0], bytes) else str(item[0]).encode()
        raw = item[1]
        m = re.match(rb"\s*(\d+)\s+", meta)
        eid = m.group(1) if m else next(fallback, b"")
        if raw:
            rows.append((eid, meta, raw))
    return rows


def load_existing_gmail_seen(raw_dir):
    seen = set()
    root = Path(raw_dir)
    if not root.exists():
        return seen
    for msg_json in root.rglob("message.json"):
        try:
            item = json.loads(msg_json.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            continue
        gm_msg_hex = item.get("gmail_message_hex")
        if gm_msg_hex:
            seen.add(str(gm_msg_hex))
    return seen


CALENDAR_CONTENT_TYPES = ("text/calendar", "application/ics")


def gmail_part_is_attachment(part, bare_invites=True):
    """A part saved as an attachment: named, content-id, attachment/inline
    disposition, or (with bare_invites) an unnamed calendar invite part."""
    if part.is_multipart():
        return False
    disp = str(part.get("Content-Disposition") or "").lower()
    return bool(
        part.get_filename()
        or (part.get("Content-ID") or "").strip("<>")
        or "attachment" in disp
        or "inline" in disp
        or (bare_invites and part.get_content_type() in CALENDAR_CONTENT_TYPES)
    )


def gmail_bare_invites_needed(msg):
    """Google sends an invite twice (a bare text/calendar alternative and a
    named invite.ics); keep the bare one only when no named one exists."""
    return not any(
        p.get_content_type() in CALENDAR_CONTENT_TYPES and gmail_part_is_attachment(p, bare_invites=False)
        for p in msg.walk()
    )


def gmail_part_name(idx, part):
    filename = part.get_filename()
    cid = (part.get("Content-ID") or "").strip("<>")
    fallback = f"invite-{idx}.ics" if part.get_content_type() in CALENDAR_CONTENT_TYPES else f"part-{idx}"
    name = safe_segment(decode_hdr(filename or cid or fallback))
    if "." not in name and part.get_content_subtype():
        name += "." + part.get_content_subtype()
    return name


def save_gmail_part(out_dir, idx, part):
    """Write one attachment part plus its text sidecar; None when empty."""
    payload = part.get_payload(decode=True) or b""
    if not payload:
        return None
    filename = part.get_filename()
    disp = str(part.get("Content-Disposition") or "")
    cid = (part.get("Content-ID") or "").strip("<>")
    att_dir = Path(out_dir) / "attachments"
    att_dir.mkdir(exist_ok=True)
    name = gmail_part_name(idx, part)
    att_path = att_dir / name
    att_path.write_bytes(payload)
    text = extract_attachment_text(att_path, part.get_content_type())
    return {
        "filename": decode_hdr(filename or cid or name),
        "content_type": part.get_content_type(),
        "size": len(payload),
        "content_id": cid or None,
        "disposition": disp or None,
        "archive_saved_to": str(att_path),
        "text_saved_to": str(att_path.with_suffix(att_path.suffix + ".text.txt")) if text else None,
    }


def backfill_gmail_invite(msg_json):
    """Number of invite parts recovered for one archived message."""
    out_dir = msg_json.parent
    raw_path = out_dir / "raw.eml"
    item = json.loads(msg_json.read_text(encoding="utf-8", errors="replace"))
    if not isinstance(item, dict) or item.get("attachments_embedded_in_raw_eml") or not raw_path.exists():
        return 0
    existing = [a for a in (item.get("attachments") or []) if isinstance(a, dict)]
    if any(str(a.get("content_type") or "").lower() in CALENDAR_CONTENT_TYPES for a in existing):
        return 0
    raw = raw_path.read_bytes()
    lowered = raw.lower()
    if b"text/calendar" not in lowered and b"application/ics" not in lowered:
        return 0
    msg = email.message_from_bytes(raw)
    have = {Path(str(a.get("archive_saved_to") or "")).name for a in existing}
    bare = gmail_bare_invites_needed(msg)
    added = []
    for idx, part in enumerate(msg.walk()):
        if part.get_content_type() not in CALENDAR_CONTENT_TYPES or not gmail_part_is_attachment(part, bare_invites=bare):
            continue
        if gmail_part_name(idx, part) in have:
            continue
        att = save_gmail_part(out_dir, idx, part)
        if att:
            added.append(att)
    if not added:
        return 0
    item["attachments"] = (item.get("attachments") or []) + added
    item["invites_backfilled_at"] = now_iso()
    write_json_atomic(msg_json, item)
    return len(added)


def backfill_gmail_invites(raw_dir, limit=0, max_seconds=0):
    """Additive repair: save calendar-invite parts that older archive passes
    dropped. Reads raw.eml (never rewrites it) and appends to message.json."""
    root = Path(raw_dir)
    result = {"scanned": 0, "repaired": 0, "saved": 0, "errors": 0, "complete": True}
    if not root.exists():
        return result
    started = time.monotonic()
    for msg_json in sorted(root.rglob("message.json"), reverse=True):
        if (limit and result["repaired"] >= limit) or (max_seconds and time.monotonic() - started >= max_seconds):
            result["complete"] = False
            break
        result["scanned"] += 1
        try:
            count = backfill_gmail_invite(msg_json)
        except Exception:
            result["errors"] += 1
            continue
        if count:
            result["repaired"] += 1
            result["saved"] += count
    return result


def save_gmail_message(root, eid, raw_bytes, meta_bytes, extract_attachments=True, include_body=True):
    msg = email.message_from_bytes(raw_bytes)
    message_id = (msg.get("Message-ID") or "").strip("<>") or eid.decode()
    date_hdr = decode_hdr(msg.get("Date"))
    if parse_email_date(date_hdr) is None:
        date_hdr = received_date_header(msg)
    dt = parse_email_date(date_hdr)
    y, m, d = date_parts(dt)
    gm_msg_hex, gm_thr_hex = gmail_hex_ids(meta_bytes or b"")
    stable = gm_msg_hex or message_id
    out_dir = Path(root) / y / m / d / safe_segment(stable)
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_path = out_dir / "raw.eml"
    raw_path.write_bytes(raw_bytes)
    attachments = []
    # #b 2026-12-01: Gmail flags some mail has:attachment with nothing to read
    # (no attachment part, or only empty ones). Record what was seen so the
    # coverage report can settle that message from this proof, not a guess.
    # Any leaf part that is neither body text nor a saved attachment counts as
    # unsaved, so the report never settles a message holding something unread.
    parts_seen = 0
    parts_empty = 0
    parts_unsaved = 0
    if extract_attachments:
        bare_invites = gmail_bare_invites_needed(msg)
        for idx, part in enumerate(msg.walk()):
            if not gmail_part_is_attachment(part, bare_invites=bare_invites):
                if not part.is_multipart() and part.get_content_type() not in ("text/plain", "text/html"):
                    parts_unsaved += 1
                continue
            parts_seen += 1
            att = save_gmail_part(out_dir, idx, part)
            if att:
                attachments.append(att)
            else:
                parts_empty += 1
    item = {
        "id": eid.decode() if isinstance(eid, bytes) else str(eid),
        "message_id": message_id,
        "gmail_message_hex": gm_msg_hex,
        "thread_hex": gm_thr_hex,
        "gmail_url": f"https://mail.google.com/mail/u/0/#all/{gm_thr_hex}" if gm_thr_hex else None,
        "from": decode_hdr(msg.get("From")),
        "to": decode_hdr(msg.get("To")),
        "cc": decode_hdr(msg.get("Cc")),
        "subject": decode_hdr(msg.get("Subject")),
        "date": date_hdr,
        "body": body_from_email_message(msg) if include_body else "",
        "attachments": attachments,
        "attachments_embedded_in_raw_eml": not extract_attachments,
        **({
            "attachment_parts_seen": parts_seen,
            "attachment_parts_empty": parts_empty,
            "attachment_parts_unsaved": parts_unsaved,
        } if extract_attachments else {}),
        "archive_dir": str(out_dir),
        "raw_saved_to": str(raw_path),
        "archived_at": now_iso(),
    }
    (out_dir / "message.json").write_text(safe_json_dumps(item, indent=2), encoding="utf-8")
    return out_dir / "message.json"


GMAIL_ATTACHMENT_QUERY_PREFIX = "has:attachment ("


def is_canonical_attachment_query(query):
    """True only for `has:attachment (<inner>)` whose opening parenthesis
    closes at the final character, so the outer AND cannot be escaped.
    Double-quoted segments are skipped while counting depth."""
    prefix = GMAIL_ATTACHMENT_QUERY_PREFIX
    if not isinstance(query, str) or not query.startswith(prefix):
        return False
    if not query[len(prefix):-1].strip():
        return False
    depth = 0
    quoted = False
    for index in range(len(prefix) - 1, len(query)):
        char = query[index]
        if char == '"':
            quoted = not quoted
        elif not quoted and char == "(":
            depth += 1
        elif not quoted and char == ")":
            depth -= 1
            if depth == 0:
                return index == len(query) - 1
    return False


def validate_full_gmail_backlog_authorization(args):
    """Refuse an unplanned full All Mail drain before opening Gmail.

    Any All Mail archive pass can run only while the manual controller has an
    active, unexpired, post-cleanup plan. Other mailboxes keep their existing
    bounded maintenance behavior.
    """
    if args.mailbox != "[Gmail]/All Mail":
        return None
    plan_path = Path(args.authorization_plan) if args.authorization_plan else None
    if not plan_path or not plan_path.exists():
        raise RuntimeError("full Gmail backlog requires an active authorization plan")
    try:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise RuntimeError(f"full Gmail backlog authorization plan is unreadable: {exc}") from exc
    problems = []
    if plan.get("schema") != GMAIL_FULL_BACKLOG_PLAN_SCHEMA:
        problems.append("schema")
    if plan.get("status") != "running" or plan.get("execution_enabled") is not True:
        problems.append("running status")
    if plan.get("plan_id") != args.authorization_plan_id:
        problems.append("plan id")
    attachment_scope = plan.get("scope") == "attachments"
    if attachment_scope:
        # Owner-approved attachment pass: never claims Gmail cleanup, so it
        # must carry the owner's quoted approval and run exactly the planned query.
        approval = plan.get("owner_approval") if isinstance(plan.get("owner_approval"), dict) else {}
        if not (approval.get("by") and approval.get("at") and approval.get("quote")):
            problems.append("owner approval")
        if not is_canonical_attachment_query(plan.get("query")):
            problems.append("attachment query")
        if (args.query or None) != plan.get("query"):
            problems.append("query mismatch")
    elif plan.get("cleanup_attestation", {}).get("completed") is not True:
        problems.append("cleanup attestation")
    expected_hash = hashlib.sha256(
        f"{plan.get('plan_id', '')}:{GMAIL_FULL_BACKLOG_CONFIRMATION}".encode("utf-8")
    ).hexdigest()
    if plan.get("approval_token_hash") != expected_hash:
        problems.append("approval identity")
    try:
        expires_at = datetime.fromisoformat(str(plan.get("expires_at") or "").replace("Z", "+00:00"))
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if datetime.now(timezone.utc) >= expires_at:
            problems.append("expiry")
    except Exception:
        problems.append("expiry")
    if plan.get("mailbox") != args.mailbox or (not attachment_scope and plan.get("query") not in (None, "")):
        problems.append("scope")
    if bool(plan.get("cursor_rebase_required")) != bool(args.restart_scan):
        problems.append("cursor rebase mode")
    if problems:
        raise RuntimeError(
            "full Gmail backlog authorization rejected: " + ", ".join(sorted(set(problems)))
        )
    return plan


def gmail_backfill(args):
    validate_full_gmail_backlog_authorization(args)
    user = (SECRETS / "gmail_sender.txt").read_text().strip()
    password = (SECRETS / "gmail_app_password.txt").read_text().strip()
    con = None if args.defer_index else connect_db(args.db)
    state_path = Path(args.state_file) if args.state_file and not args.no_state else None
    state = {"seen": [], "updatedAt": None}
    seen = set()
    if state_path and state_path.exists():
        try:
            state = json.loads(state_path.read_text(encoding="utf-8", errors="replace"))
            seen = set(state.get("seen") or [])
        except Exception:
            state = {"seen": [], "updatedAt": None}
            seen = set()
    local_seen = set() if args.skip_local_seen_scan else load_existing_gmail_seen(args.raw_dir)
    seen.update(local_seen)
    if args.restart_scan:
        scan_matched_message_ids = set()
        scan_started_at = now_iso()
    else:
        scan_matched_message_ids = set(state.get("scanMatchedMessageIds") or [])
        scan_started_at = state.get("scanStartedAt") or now_iso()
    started = time.monotonic()
    client = imaplib.IMAP4_SSL("imap.gmail.com", timeout=45)
    client.login(user, password)
    try:
        client.select(f'"{args.mailbox}"', readonly=True)
        if args.query:
            q = '"' + args.query.replace('"', '\\"') + '"'
            typ, data = client.search(None, "X-GM-RAW", q)
        else:
            typ, data = client.search(None, "ALL")
        ids = data[0].split() if data and data[0] else []
        if args.newest_first:
            ids = list(reversed(ids))
        start_index = 0
        if not args.restart_scan:
            try:
                if state.get("mailbox") == args.mailbox and state.get("query") == args.query:
                    start_index = max(0, min(int(state.get("lastScanIndex") or 0), len(ids)))
            except Exception:
                start_index = 0
        processed = 0
        skipped = 0
        scanned = start_index
        stopped_reason = None

        def write_state():
            if not state_path:
                return
            state_path.parent.mkdir(parents=True, exist_ok=True)
            state_path.write_text(safe_json_dumps({
                "seen": sorted(seen),
                "scanMatchedMessageIds": sorted(scan_matched_message_ids),
                "scanStartedAt": scan_started_at,
                "localSeeded": len(local_seen),
                "lastMatched": len(ids),
                "lastScanIndex": scanned,
                "lastProcessed": processed,
                "lastSkipped": skipped,
                "mailbox": args.mailbox,
                "query": args.query,
                "newestFirst": bool(args.newest_first),
                "complete": scanned >= len(ids),
                "stoppedReason": stopped_reason,
                "updatedAt": now_iso(),
            }, indent=2), encoding="utf-8")

        batch_size = max(1, int(args.batch_size or 1))
        state_flush_interval = max(1, int(getattr(args, "state_flush_interval", 25) or 25))
        remaining_ids = ids[start_index:]
        for batch_start in range(0, len(remaining_ids), batch_size):
            if args.mailbox == "[Gmail]/All Mail":
                # A cancelled or expired plan must stop a live run at the next
                # small batch boundary, not only when the multi-hour process exits.
                validate_full_gmail_backlog_authorization(args)
            if args.max_seconds and time.monotonic() - started >= args.max_seconds:
                stopped_reason = "max_seconds"
                break
            batch = remaining_ids[batch_start:batch_start + batch_size]
            fetched_rows = gmail_fetch_raw_batch(client, batch)
            fetched_by_eid = {eid: (meta, raw) for eid, meta, raw in fetched_rows}
            for eid in batch:
                if args.max_seconds and time.monotonic() - started >= args.max_seconds:
                    stopped_reason = "max_seconds"
                    break
                scanned += 1
                meta, raw = fetched_by_eid.get(eid, (b"", None))
                if not raw:
                    typ, fetched = client.fetch(eid, "(X-GM-THRID X-GM-MSGID RFC822)")
                    raw = None
                    meta = b""
                    for item in fetched:
                        if isinstance(item, tuple):
                            meta += item[0] if isinstance(item[0], bytes) else str(item[0]).encode()
                            raw = item[1]
                gm_msg_hex, _ = gmail_hex_ids(meta)
                if gm_msg_hex:
                    scan_matched_message_ids.add(gm_msg_hex)
                if gm_msg_hex and gm_msg_hex in seen and not args.reprocess_seen:
                    skipped += 1
                    continue
                if not raw:
                    skipped += 1
                    continue
                msg_json = save_gmail_message(
                    args.raw_dir,
                    eid,
                    raw,
                    meta,
                    extract_attachments=not args.raw_only,
                    include_body=not args.defer_body,
                )
                if not args.defer_index:
                    index_gmail_message_json(con, msg_json, force=args.reprocess_seen)
                if gm_msg_hex:
                    seen.add(gm_msg_hex)
                processed += 1
                if (processed + skipped) % state_flush_interval == 0:
                    if con is not None:
                        con.commit()
                    write_state()
                    print(f"[life-archive] gmail backfill scanned={scanned}/{len(ids)} processed={processed} skipped={skipped}", file=sys.stderr)
                if args.limit and processed >= args.limit:
                    stopped_reason = "limit"
                    break
            if stopped_reason:
                break
            if len(fetched_rows) < len(batch):
                skipped += 1
        if con is not None:
            con.commit()
        write_state()
        print(json.dumps({"processed": processed, "skipped": skipped, "scanned": scanned, "matched": len(ids), "complete": scanned >= len(ids), "stateFile": str(state_path) if state_path else None}, indent=2))
    finally:
        client.logout()


def print_stats(con):
    by_source = con.execute("SELECT source, COUNT(*) c FROM items GROUP BY source ORDER BY c DESC").fetchall()
    attachments = con.execute("SELECT COUNT(*) c, SUM(CASE WHEN extracted_text IS NOT NULL AND length(extracted_text) > 0 THEN 1 ELSE 0 END) t FROM attachments").fetchone()
    print(json.dumps({
        "items_by_source": [dict(r) for r in by_source],
        "attachments": dict(attachments),
    }, indent=2, ensure_ascii=False))


def print_item(con, item_id):
    row = con.execute("SELECT * FROM items WHERE id = ? LIMIT 1", (item_id,)).fetchone()
    print(safe_json_dumps(dict(row) if row else None, indent=2))


def compact_stale(con):
    rows = con.execute("SELECT id, source, raw_path FROM items").fetchall()
    stale = []
    seen_sms_paths = set()
    for row in rows:
        raw_path = row["raw_path"]
        if not raw_path:
            continue
        p = Path(raw_path)
        remove = False
        if row["source"] in {"sms", "imessage"}:
            remove = (not p.exists()) or p.suffix.lower() not in SMS_ARCHIVE_EXTENSIONS
            try:
                canonical = str(p.resolve()).lower()
            except Exception:
                canonical = str(p).lower()
            if not remove and canonical in seen_sms_paths:
                remove = True
            seen_sms_paths.add(canonical)
        else:
            # A row stored under an old release folder still names a real file
            # when that file exists under the stable root. Only a file that is
            # gone from both spellings is stale.
            stable = Path(stable_path(str(p)))
            if str(stable).lower().startswith(str(REPO).lower()) and not stable.exists() and not p.exists():
                remove = True
        if remove:
            stale.append(row["id"])
    if not stale:
        print(json.dumps({"removed": 0}, indent=2))
        return
    fts_rowids = {
        row["item_id"]: row["rowid"]
        for row in con.execute("SELECT rowid, item_id FROM item_fts").fetchall()
    }
    for item_id in stale:
        con.execute("DELETE FROM attachments WHERE item_id = ?", (item_id,))
        rowid = fts_rowids.get(item_id)
        if rowid is not None:
            con.execute("DELETE FROM item_fts WHERE rowid = ?", (rowid,))
        con.execute("DELETE FROM item_tags WHERE item_id = ?", (item_id,))
        con.execute("DELETE FROM items WHERE id = ?", (item_id,))
    con.commit()
    print(json.dumps({"removed": len(stale)}, indent=2))


def main():
    global FORCE_REINDEX
    parser = argparse.ArgumentParser(description="Build and search the SecondBrain life archive.")
    parser.add_argument("--db", default=str(DEFAULT_DB))
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("index-path")
    p.add_argument("--path", required=True)
    p.add_argument("--source")
    p.add_argument("--copy-external", action="store_true")
    p.add_argument("--limit", type=int, default=0, help="Maximum new or changed items to index.")
    p.add_argument("--max-seconds", type=int, default=0, help="Stop after this many seconds.")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")
    p.add_argument("--force", action="store_true", help="Write every record again even when it has not changed.")

    p = sub.add_parser("index-existing")
    p.add_argument("--no-external", action="store_true")
    p.add_argument("--limit", type=int, default=0, help="Maximum new or changed items to index.")
    p.add_argument("--max-seconds", type=int, default=0, help="Stop after this many seconds.")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")

    p = sub.add_parser("index-migrated")
    p.add_argument("--path", required=True, help="Root of the landed migration tree.")
    p.add_argument("--manifest", required=True, help="Rebuildable JSONL file manifest output.")
    p.add_argument("--receipt", required=True, help="Coverage receipt JSON output.")
    p.add_argument("--limit", type=int, default=0, help="Maximum files to scan in this run.")
    p.add_argument("--max-seconds", type=int, default=0, help="Stop after this many seconds and write a partial receipt.")
    p.add_argument("--workers", type=int, default=min(6, os.cpu_count() or 1), help="Parallel extraction worker processes.")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")

    p = sub.add_parser("search")
    p.add_argument("query")
    p.add_argument("--limit", type=int, default=20)
    p.add_argument("--source", help="Filter to one source, e.g. gmail, recorder, linkedin, whatsapp, claude-code, codex.")

    p = sub.add_parser("stats")

    p = sub.add_parser("extract-text", help="Print the extracted text of one document; writes nothing.")
    p.add_argument("--path", required=True)

    p = sub.add_parser("item")
    p.add_argument("item_id")

    p = sub.add_parser("compact-stale")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")

    p = sub.add_parser("tag-existing", help="Give every untagged item its time, channel and thread tags; rerun to continue.")
    p.add_argument("--max-seconds", type=int, default=0, help="Stop after this many seconds.")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")

    p = sub.add_parser("identity", help="Rebuild the contact list people filters use from the contact files; prints counts only.")
    p.add_argument("--force", action="store_true", help="Rebuild even when no contact file changed.")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")

    p = sub.add_parser("backfill-gmail-invites", help="Save calendar-invite parts older archive passes dropped; additive.")
    p.add_argument("--raw-dir", default=str(DEFAULT_GMAIL_RAW))
    p.add_argument("--limit", type=int, default=0, help="Maximum messages to repair.")
    p.add_argument("--max-seconds", type=int, default=0, help="Stop after this many seconds; rerun to continue.")

    p = sub.add_parser("backfill-gmail")
    p.add_argument("--mailbox", default="[Gmail]/All Mail")
    p.add_argument("--raw-dir", default=str(DEFAULT_GMAIL_RAW))
    p.add_argument("--query", help='Gmail X-GM-RAW query, e.g. newer_than:30d')
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--max-seconds", type=int, default=0, help="Stop after this many seconds.")
    p.add_argument("--batch-size", type=int, default=25, help="Gmail messages to fetch per IMAP request.")
    p.add_argument("--raw-only", action="store_true", help="Save raw .eml and index body first; defer attachment extraction/OCR.")
    p.add_argument("--defer-index", action="store_true", help="Save raw Gmail files and state first; leave SQLite indexing for index-existing.")
    p.add_argument("--defer-body", action="store_true", help="Save raw Gmail bytes and metadata first; parse body later during indexing.")
    p.add_argument("--newest-first", action="store_true")
    p.add_argument("--restart-scan", action="store_true", help="Ignore the saved Gmail scan cursor and rescan from the beginning.")
    p.add_argument("--skip-local-seen-scan", action="store_true", help="Trust the saved Gmail state seen set instead of rescanning local raw files before backfill.")
    p.add_argument("--state-flush-interval", type=int, default=25, help="Write Gmail backfill state every N scanned messages, plus once at the end.")
    p.add_argument("--wait-lock-seconds", type=int, default=0, help="Wait up to this long for another archive writer to finish.")
    p.add_argument("--state-file", default=str(DEFAULT_GMAIL_BACKFILL_STATE))
    p.add_argument("--no-state", action="store_true")
    p.add_argument("--authorization-plan", help="Active plan created by gmail-full-backlog-control.py.")
    p.add_argument("--authorization-plan-id", help="Exact active plan id for a full All Mail run.")
    p.add_argument("--reprocess-seen", action="store_true", help="Re-fetch and re-index seen live messages to rebuild a complete post-cleanup attachment catalog.")

    args = parser.parse_args()
    lock_fd = None
    lock_path = lock_path_for_db(args.db)
    mutating = args.cmd in ("backfill-gmail", "backfill-gmail-invites", "index-path", "index-existing", "index-migrated", "compact-stale", "tag-existing", "identity")
    if mutating:
        deadline = time.monotonic() + max(0, int(getattr(args, "wait_lock_seconds", 0) or 0))
        while True:
            lock_fd = acquire_lock(lock_path)
            if lock_fd is not None:
                break
            if time.monotonic() >= deadline:
                print(json.dumps({"skipped": True, "reason": "life archive index/backfill already running", "lock": str(lock_path)}, indent=2))
                return
            time.sleep(5)
    if args.cmd == "extract-text":
        sys.stdout.write(extract_attachment_text(args.path, write_sidecar=False))
        return
    try:
        if args.cmd == "backfill-gmail":
            gmail_backfill(args)
            return
        if args.cmd == "backfill-gmail-invites":
            print(json.dumps(backfill_gmail_invites(args.raw_dir, limit=args.limit, max_seconds=args.max_seconds), indent=2))
            return
        con = connect_db(args.db)
        if args.cmd == "index-path":
            FORCE_REINDEX = bool(args.force)
            count = index_path(con, args.path, source=args.source, copy_external=args.copy_external, limit=args.limit, max_seconds=args.max_seconds)
            print(json.dumps({"indexed": count, "db": args.db}, indent=2))
        elif args.cmd == "index-migrated":
            receipt = index_migrated_path(
                con, args.path, args.manifest, args.receipt,
                limit=args.limit, max_seconds=args.max_seconds, workers=args.workers,
            )
            print(safe_json_dumps(receipt, indent=2))
        elif args.cmd == "index-existing":
            count = index_existing(con, include_external=not args.no_external, limit=args.limit, max_seconds=args.max_seconds)
            print(json.dumps({"indexed": count, "db": args.db}, indent=2))
        elif args.cmd == "search":
            print(safe_json_dumps(search(con, args.query, args.limit, source=args.source), indent=2))
        elif args.cmd == "stats":
            print_stats(con)
        elif args.cmd == "item":
            print_item(con, args.item_id)
        elif args.cmd == "compact-stale":
            compact_stale(con)
        elif args.cmd == "tag-existing":
            result = tag_missing(con, max_seconds=args.max_seconds)
            result["by_basis"] = {
                f"{channel}/{basis}": count
                for channel, basis, count in con.execute(
                    "SELECT channel, ts_basis, count(*) FROM item_tags GROUP BY channel, ts_basis ORDER BY 3 DESC"
                )
            }
            print(json.dumps(result, indent=2))
        elif args.cmd == "identity":
            print(json.dumps(build_identity(con, force=args.force), indent=2))
    finally:
        release_lock(lock_fd, lock_path)


if __name__ == "__main__":
    main()
