import json
import mimetypes
import os
import shutil
import sqlite3
import subprocess
import tomllib
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Lock, Thread
from urllib.parse import unquote, urlsplit

from anki.collection import Collection
from ankiweb_cli.config import Config, load_config, save_config
from ankiweb_cli.sync import get_password, login_and_get_hkey, store_password


ROOT = Path(__file__).resolve().parent
HOME = Path(os.environ.get("ANKIWEB_CLI_HOME", Path(os.environ["APPDATA"]) / "ankiweb-cli"))
DB = HOME / "collection" / "collection.anki2"
MEDIA = HOME / "collection" / "collection.media"
PORT = int(os.environ.get("ANKI_LOCAL_PORT", "8754"))
if not DB.is_file():
    raise SystemExit(f"Collection not found: {DB}\nRun ankiweb-cli sync --full download first.")

def snapshot():
    dest = HOME / "backups" / f"collection-{datetime.now():%Y%m%d-%H%M%S-%f}-review.anki2"
    dest.parent.mkdir(parents=True, exist_ok=True)
    src = sqlite3.connect(f"file:{DB.as_posix()}?mode=ro", uri=True)
    out = sqlite3.connect(dest)
    try:
        src.backup(out)
    finally:
        src.close()
        out.close()


snapshot()
col = Collection(str(DB))
deck_id = col.decks.selected()
mode = "review"
history = []
cursor = -1
# Session-local action log. Anki itself owns the durable review undo data.
events = []
next_event_id = 1
sync_lock = Lock()
sync_job = {"status": "idle", "message": ""}
sync_thread = None


def auth_status():
    cfg = load_config(HOME / "config.toml")
    return {"username": cfg.username or "", "signedIn": bool(cfg.username and get_password(cfg.username))}


def login(username, password):
    username = username.strip()
    if not username or not password:
        raise ValueError("Enter your AnkiWeb email and password.")
    cfg = load_config(HOME / "config.toml")
    _, endpoint = login_and_get_hkey(username, password, cfg.endpoint)
    store_password(username, password)
    save_config(Config(username=username, endpoint=endpoint), HOME / "config.toml")
    return auth_status()


def sync_collection():
    global col, deck_id, history, cursor
    cli = shutil.which("ankiweb-cli")
    if not cli:
        raise RuntimeError("ankiweb-cli is not on PATH.")
    config_path = HOME / "config.toml"
    config = tomllib.loads(config_path.read_text(encoding="utf-8")) if config_path.is_file() else {}
    if not config.get("username"):
        raise RuntimeError(
            f"No AnkiWeb username configured in {config_path}. "
            "Run ankiweb-cli config set username YOUR_EMAIL and ankiweb-cli login "
            "using the same ANKIWEB_CLI_HOME as this server."
        )
    if not get_password(config["username"]):
        raise RuntimeError("No AnkiWeb password in this user's keyring. Use Account to sign in.")
    events.clear()  # Never undo an operation across a sync/collection reopen.
    col.close()
    try:
        snapshot()
        env = os.environ.copy()
        env["ANKIWEB_CLI_HOME"] = str(HOME)
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

        def invoke(*args):
            return subprocess.run(
                [cli, "sync", *args], env=env, capture_output=True,
                text=True, errors="replace", timeout=1800, creationflags=flags,
            )

        with sync_lock:
            sync_job["message"] = "Syncing collection and media..."
        first = invoke()
        if first.returncode == 0:
            result = "Synced. Reviews uploaded and collection refreshed."
        else:
            details = (first.stderr or first.stdout).strip()
            if "full sync" not in details.lower():
                raise RuntimeError(f"Sync failed (no full upload attempted): {details[-500:]}")
            with sync_lock:
                sync_job["message"] = "Full upload in progress..."
            second = invoke("--full", "upload")
            if second.returncode:
                details = (second.stderr or second.stdout or first.stderr or first.stdout).strip()
                raise RuntimeError(f"Sync and full upload failed: {details[-500:]}")
            with sync_lock:
                sync_job["message"] = "Full upload finished; syncing media..."
            media_sync = invoke()
            if media_sync.returncode:
                details = (media_sync.stderr or media_sync.stdout).strip()
                raise RuntimeError(
                    f"Full upload succeeded, but media sync failed: {details[-500:]}"
                )
            result = "Full upload completed after sync error; media synced and collection refreshed."
        return result
    finally:
        col = Collection(str(DB))
        if deck_id not in {d["id"] for d in col.decks.all()}:
            deck_id = col.decks.selected()
        col.decks.select(deck_id)
        history, cursor = [], -1
        next_card()


def start_sync():
    global sync_thread
    with sync_lock:
        if sync_job["status"] == "running":
            return dict(sync_job)
        events.clear()  # A sync attempt ends this session's undo window.
        sync_job.update(status="running", message="Syncing with AnkiWeb...")

        def worker():
            try:
                message = sync_collection()
                status = "done"
            except Exception as exc:
                message, status = str(exc), "error"
            with sync_lock:
                sync_job.update(status=status, message=message)

        sync_thread = Thread(target=worker, name="ankiweb-sync")
        try:
            sync_thread.start()
        except Exception:
            sync_job.update(status="idle", message="")
            raise
        return dict(sync_job)


def queued():
    cards = col.sched.get_queued_cards(fetch_limit=200).cards
    if mode == "learn":
        cards = [item for item in cards if col.get_card(item.card.id).type in (0, 1, 3)]
    return cards


def current(excluded=()):
    if 0 <= cursor < len(history):
        item = history[cursor]
        if mode != "learn" or item["id"] not in excluded:
            return item
    return None


def counts():
    q = col.sched.get_queued_cards(fetch_limit=1)
    return {"new": q.new_count, "learn": q.learning_count, "review": q.review_count}


def deck_counts():
    # Anki's due tree already includes each deck's own cards and its descendants,
    # with today's scheduler limits applied. Do not sum child nodes again.
    result = {}

    def visit(node):
        if node.deck_id:
            result[node.deck_id] = {
                "new": node.new_count,
                "learn": node.learn_count,
                "review": node.review_count,
            }
        for child in node.children:
            visit(child)

    visit(col.sched.deck_due_tree())
    return result


def card_data(card_id):
    card = col.get_card(card_id)
    output = card.render_output()
    note = card.note()
    return {
        "id": card.id,
        "question": output.question_and_style(),
        "answer": output.answer_and_style(),
        "questionAudio": audio_files(card.question_av_tags()),
        "answerAudio": audio_files(card.answer_av_tags()),
        "noteType": note.note_type()["name"],
        "cardType": card.template()["name"],
        "kind": "New" if card.type == 0 else "Learn" if card.type in (1, 3) else "Review",
    }


def audio_files(tags):
    files = []
    for tag in tags:
        filename = getattr(tag, "filename", None)
        if filename:
            files.append({"file": filename, "available": (MEDIA / filename).is_file()})
        elif getattr(tag, "field_text", None):
            files.append({"text": tag.field_text, "lang": tag.lang, "speed": tag.speed})
    return files


def checked_ids(data, key):
    values = data.get(key, [])
    if not isinstance(values, list) or len(values) > 10000 or any(type(value) is not int for value in values):
        raise ValueError(f"Invalid {key} cards")
    return values


def hard_ids(data):
    values = checked_ids(data, "hard")
    if mode != "learn":
        return []
    selected_name = col.decks.get(deck_id)["name"]
    eligible = []
    for card_id in dict.fromkeys(values):
        try:
            card_name = col.decks.get(col.get_card(card_id).did)["name"]
        except Exception:
            continue
        if card_name == selected_name or card_name.startswith(selected_name + "::"):
            eligible.append(card_id)
    return eligible


def next_card(excluded=(), hard=None):
    global cursor
    for pos in range(cursor + 1, len(history)):
        if (mode != "learn" or history[pos]["id"] not in excluded) and (hard is None or history[pos]["id"] in hard):
            cursor = pos
            return
    seen = {entry["id"] for entry in history}
    candidates = hard if mode == "learn" and hard is not None else [item.card.id for item in queued()]
    for card_id in candidates:
        if card_id not in seen and (mode != "learn" or card_id not in excluded):
            try:
                details = card_data(card_id)
            except Exception:
                continue  # A locally marked card may have been deleted during sync.
            history.append(details)
            cursor = len(history) - 1
            return
    cursor = len(history)


def back_card(excluded=(), hard=None):
    global cursor
    for pos in range(min(cursor - 1, len(history) - 1), -1, -1):
        if (mode != "learn" or history[pos]["id"] not in excluded) and (hard is None or history[pos]["id"] in hard):
            cursor = pos
            return


def excluded_ids(data):
    values = checked_ids(data, "excluded")
    return set(values) if mode == "learn" else set()


def record_action(kind, card_id=None, undo_name=None):
    global next_event_id
    entry = {
        "id": next_event_id, "kind": kind, "card": card_id,
        "undo_name": undo_name, "deck": deck_id, "mode": mode,
        "history": list(history), "cursor": cursor,
    }
    next_event_id += 1
    events.append(entry)
    return entry


def undo_action(event_id):
    global deck_id, mode, history, cursor
    if not events or events[-1]["id"] != event_id:
        raise ValueError("This action is no longer the latest undoable action.")
    entry = events[-1]
    if entry["kind"] in ("rate", "note_action"):
        status = col.undo_status()
        # Selecting a deck increments last_step even when the undo entry is
        # unchanged; the top undo operation's name is the reliable guard.
        if not status.undo or status.undo != entry["undo_name"]:
            raise ValueError("Anki's undo history changed; this rating cannot safely be undone.")
        col.undo()
    deck_id, mode = entry["deck"], entry["mode"]
    col.decks.select(deck_id)
    history, cursor = entry["history"], entry["cursor"]
    events.pop()


def state(excluded=(), hard=None):
    item = current(excluded)
    if item and hard is not None and item["id"] not in hard:
        item = None
    if mode == "learn" and item is None and cursor < len(history):
        next_card(excluded, hard)
        item = current(excluded)
    queue = queued()
    eligible = {entry.card.id: entry for entry in queue}
    seen = {h["id"] for h in history}
    candidates = hard if mode == "learn" and hard is not None else [entry.card.id for entry in queue]
    can_rate = bool(mode == "review" and item and item["id"] in eligible)
    due = deck_counts()
    return {
        "apiVersion": 2,
        "decks": [{"id": d["id"], "name": d["name"],
                   "counts": due.get(d["id"], {"new": 0, "learn": 0, "review": 0})}
                  for d in sorted(col.decks.all(), key=lambda d: d["name"].casefold())],
        "deck": deck_id,
        "mode": mode,
        "counts": counts(),
        "card": item,
        "canRate": can_rate,
        "ratingIntervals": list(col.sched.describe_next_states(eligible[item["id"]].states))
                           if can_rate else None,
        "canBack": any((mode != "learn" or h["id"] not in excluded) and (hard is None or h["id"] in hard)
                       for h in history[:cursor]),
        "canNext": bool(any((mode != "learn" or h["id"] not in excluded) and (hard is None or h["id"] in hard)
                            for h in history[cursor + 1:])
                        or any(card_id not in seen and (mode != "learn" or card_id not in excluded)
                               for card_id in candidates)),
    }


class Handler(BaseHTTPRequestHandler):
    def respond(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def file(self, path, mime=None):
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime or mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        # Sandboxed srcdoc cards have an opaque ("null") origin. Fonts require
        # CORS even when loaded from our own /media/ URL.
        if path.parent == MEDIA and path.suffix.lower() in (".woff", ".woff2", ".ttf", ".otf"):
            self.send_header("Access-Control-Allow-Origin", "*")
        if path.parent == ROOT:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlsplit(self.path).path
        try:
            if path == "/api/state":
                if sync_job["status"] == "running":
                    self.respond({"error": "Sync in progress; the collection is temporarily unavailable."}, 409)
                else:
                    params = urlsplit(self.path).query
                    from urllib.parse import parse_qs
                    query = parse_qs(params)
                    ids = query.get("excluded", [""])[0]
                    excluded = excluded_ids({"excluded": [int(v) for v in ids.split(",") if v]})
                    hard = None
                    if query.get("hardOnly") == ["1"]:
                        hard = hard_ids({"hard": [int(v) for v in query.get("hard", [""])[0].split(",") if v]})
                    self.respond(state(excluded, hard))
            elif path == "/api/sync-status":
                with sync_lock:
                    self.respond(dict(sync_job))
            elif path == "/api/auth":
                self.respond(auth_status())
            elif path in ("/", "/index.html", "/app.js", "/style.css", "/favicon.ico"):
                name = "index.html" if path == "/" else path[1:]
                self.file(ROOT / name, mimetypes.guess_type(name)[0] or "text/html")
            elif path.startswith("/media/"):
                name = unquote(path[len("/media/"):])
                if not name or name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
                    return self.send_error(404)
                target = MEDIA / name
                if not target.is_file():
                    return self.send_error(404)
                self.file(target)
            else:
                self.send_error(404)
        except Exception as exc:
            self.respond({"error": str(exc)}, 500)

    def do_POST(self):
        global deck_id, mode, cursor, history
        if self.headers.get("Origin") != f"http://127.0.0.1:{self.server.server_port}":
            return self.respond({"error": "Invalid origin"}, 403)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size < 262144:
                raise ValueError("Invalid request")
            data = json.loads(self.rfile.read(size))
            path = urlsplit(self.path).path
            if path == "/api/sync":
                self.respond(start_sync())
                return
            if sync_job["status"] == "running":
                return self.respond({"error": "Sync in progress; try again when it finishes."}, 409)
            if path == "/api/setup":
                target_deck = int(data["deck"])
                if target_deck not in {d["id"] for d in col.decks.all()}:
                    raise ValueError("Unknown deck")
                target_mode = data["mode"]
                if target_mode not in ("review", "learn"):
                    raise ValueError("Unknown mode")
                excluded_ids(data)
                checked_ids(data, "hard")
                entry = record_action("setup") if data.get("track", True) else None
                deck_id, mode = target_deck, target_mode
                col.decks.select(deck_id)
                history, cursor = [], -1
                excluded = excluded_ids(data)
                hard = hard_ids(data) if data.get("hardOnly") and mode == "learn" else None
                next_card(excluded, hard)
            elif path == "/api/login":
                self.respond(login(data["username"], data["password"]))
                return
            elif path == "/api/next":
                excluded = excluded_ids(data)
                hard = hard_ids(data) if data.get("hardOnly") and mode == "learn" else None
                entry = record_action("next", current(excluded)["id"] if current(excluded) else None)
                next_card(excluded, hard)
            elif path == "/api/back":
                excluded = excluded_ids(data)
                hard = hard_ids(data) if data.get("hardOnly") and mode == "learn" else None
                entry = record_action("back", current(excluded)["id"] if current(excluded) else None)
                back_card(excluded, hard)
            elif path == "/api/rate":
                if mode != "review":
                    raise ValueError("Ratings are available only in Review mode.")
                rating = int(data["rating"])
                if rating not in (1, 2, 3, 4) or current() is None:
                    raise ValueError("Invalid rating")
                eligible = {entry.card.id: entry for entry in queued()}
                card_id = current()["id"]
                if card_id not in eligible:
                    raise ValueError("This card is not currently due; go forward to continue.")
                card = col.get_card(card_id)
                card.start_timer()
                queued_card = eligible[card_id]
                col.sched.answer_card(col.sched.build_answer(card=card, states=queued_card.states, rating=rating))
                entry = record_action("rate", card_id, col.undo_status().undo)
                # The pre-rating position is captured below; the scheduler has
                # changed, but navigation history has not.
                history, cursor = [], -1
                next_card()
            elif path == "/api/note-action":
                action = data.get("action")
                if action not in ("bury", "suspend", "delete"):
                    raise ValueError("Invalid note action")
                item = current(excluded_ids(data))
                if item is None or type(data.get("cardId")) is not int or item["id"] != data["cardId"]:
                    raise ValueError("The current card changed; reopen the menu.")
                marked_hard = checked_ids(data, "hard")
                note = col.get_card(item["id"]).note()
                affected = [card.id for card in note.cards()]
                if action == "bury":
                    col.sched.bury_notes([note.id])
                elif action == "suspend":
                    col.sched.suspend_notes([note.id])
                else:
                    col.remove_notes([note.id])
                entry = record_action("note_action", item["id"], col.undo_status().undo)
                history, cursor = [], -1
                # Return the sibling ids so the browser can remove any local Learning marks.
                data["affectedCardIds"] = affected
                data["hard"] = [card_id for card_id in marked_hard if card_id not in affected]
                hard = hard_ids(data) if data.get("hardOnly") and mode == "learn" else None
                next_card(excluded_ids(data), hard)
            elif path == "/api/undo":
                undo_action(int(data["eventId"]))
                entry = None
            else:
                return self.send_error(404)
            hard = hard_ids(data) if data.get("hardOnly") and mode == "learn" else None
            result = state(excluded_ids(data), hard)
            result["eventId"] = entry["id"] if entry else None
            if path == "/api/note-action":
                result["affectedCardIds"] = data["affectedCardIds"]
            self.respond(result)
        except (ValueError, KeyError, TypeError) as exc:
            self.respond({"error": str(exc)}, 400)
        except Exception as exc:
            self.respond({"error": str(exc)}, 500)


try:
    with HTTPServer(("127.0.0.1", PORT), Handler) as server:
        print(f"Open http://127.0.0.1:{PORT} — close this server before running ankiweb-cli sync", flush=True)
        server.serve_forever()
finally:
    if sync_thread is not None and sync_thread.is_alive():
        print("Waiting for sync to finish before shutting down...", flush=True)
        sync_thread.join()
    col.close()
