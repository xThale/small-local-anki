"""HTTP integration tests against a disposable Anki collection."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from anki.collection import Collection


ROOT = Path(__file__).resolve().parent


class UndoTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="anki-undo-")
        self.addCleanup(self.tmp.cleanup)
        home = Path(self.tmp.name)
        db = home / "collection" / "collection.anki2"
        db.parent.mkdir()
        (db.parent / "collection.media").mkdir()
        col = Collection(str(db))
        deck = col.decks.selected()
        model = col.models.by_name("Basic")
        for i in range(4):
            note = col.new_note(model)
            note["Front"], note["Back"] = f"question {i}", f"answer {i}"
            col.add_note(note, deck)
        self.card_ids = list(col.find_cards(""))
        col.close()
        import socket
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        self.port = sock.getsockname()[1]
        sock.close()
        env = os.environ.copy()
        env["ANKIWEB_CLI_HOME"] = str(home)
        env["ANKI_LOCAL_PORT"] = str(self.port)
        self.proc = subprocess.Popen(
            [sys.executable, str(ROOT / "server.py")], env=env,
            cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        self.addCleanup(self.stop_server)
        for _ in range(100):
            try:
                self.initial = self.get("state")
                break
            except (urllib.error.URLError, TimeoutError):
                time.sleep(0.05)
        else:
            self.fail("Server failed to start")

    def stop_server(self):
        self.proc.terminate()
        try:
            self.proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.communicate()

    def get(self, endpoint, **params):
        url = f"http://127.0.0.1:{self.port}/api/{endpoint}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        with urllib.request.urlopen(url, timeout=5) as response:
            return json.load(response)

    def post(self, endpoint, **data):
        url = f"http://127.0.0.1:{self.port}/api/{endpoint}"
        req = urllib.request.Request(
            url, data=json.dumps(data).encode(), headers={
                "Origin": f"http://127.0.0.1:{self.port}",
                "Content-Type": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as response:
            return json.load(response)

    def setup(self, mode="review", **kwargs):
        return self.post("setup", deck=self.initial["deck"], mode=mode, **kwargs)

    def test_rating_undo_restores_scheduler_and_allows_corrected_rating(self):
        first = self.setup(track=False)
        card_id = first["card"]["id"]
        counts = first["counts"]
        rated = self.post("rate", rating=3)
        self.assertNotEqual(card_id, rated["card"]["id"])
        self.assertEqual(rated["counts"]["new"], counts["new"] - 1)
        self.assertEqual(rated["eventId"], 1)
        undone = self.post("undo", eventId=rated["eventId"])
        self.assertEqual(undone["card"]["id"], card_id)
        self.assertTrue(undone["canRate"])
        self.assertEqual(undone["counts"], counts)
        corrected = self.post("rate", rating=1)
        self.assertEqual(corrected["counts"]["new"], counts["new"] - 1)
        self.assertNotEqual(corrected["eventId"], rated["eventId"])

    def test_lifo_across_navigation_mode_switch_and_two_ratings(self):
        first = self.setup(track=False)
        first_id = first["card"]["id"]
        next_state = self.post("next")
        self.assertNotEqual(next_state["card"]["id"], first_id)
        back = self.post("back")
        self.assertEqual(back["card"]["id"], first_id)
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.post("undo", eventId=next_state["eventId"])
        self.assertEqual(error.exception.code, 400)
        restored = self.post("undo", eventId=back["eventId"])
        self.assertEqual(restored["card"]["id"], next_state["card"]["id"])
        restored = self.post("undo", eventId=next_state["eventId"])
        self.assertEqual(restored["card"]["id"], first_id)
        one = self.post("rate", rating=3)
        two = self.post("rate", rating=3)
        switch = self.setup("learn")
        self.assertEqual(switch["mode"], "learn")
        self.assertEqual(self.post("undo", eventId=switch["eventId"])["mode"], "review")
        try:
            undone_two = self.post("undo", eventId=two["eventId"])
        except urllib.error.HTTPError as error:
            self.fail(error.read().decode())
        self.assertEqual(undone_two["card"]["id"], one["card"]["id"])
        self.assertEqual(self.post("undo", eventId=one["eventId"])["card"]["id"], first_id)
        self.assertEqual(self.get("state")["counts"]["new"], 4)

    def test_learning_filter_navigation_and_undo_do_not_schedule(self):
        start = self.setup("learn", track=False)
        first = start["card"]["id"]
        second = self.post("next")["card"]["id"]
        selected = self.setup("learn", hardOnly=True, hard=[first, second])
        self.assertEqual(selected["card"]["id"], first)
        advance = self.post("next", hardOnly=True, hard=[first, second], excluded=[first])
        self.assertEqual(advance["card"]["id"], second)
        rollback = self.post("undo", eventId=advance["eventId"],
                             hardOnly=True, hard=[first, second], excluded=[])
        self.assertEqual(rollback["card"]["id"], first)
        self.assertEqual(rollback["counts"], start["counts"])
        empty = self.setup("learn", hardOnly=True, hard=[])
        self.assertIsNone(empty["card"])
        self.assertEqual(self.post("undo", eventId=empty["eventId"],
                                   hardOnly=True, hard=[first, second])["card"]["id"], first)
        self.assertEqual(self.post("undo", eventId=selected["eventId"])["card"]["id"], second)

    def test_sync_attempt_ends_undo_window(self):
        self.setup(track=False)
        rated = self.post("rate", rating=3)
        self.post("sync")
        for _ in range(100):
            if self.get("sync-status")["status"] != "running":
                break
            time.sleep(0.05)
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.post("undo", eventId=rated["eventId"])
        self.assertEqual(error.exception.code, 400)
        self.assertEqual(self.get("state")["counts"]["new"], 3)

    def test_undo_learned_when_it_was_the_last_visible_card(self):
        first = self.setup("learn", track=False)["card"]["id"]
        others = [card_id for card_id in self.card_ids if card_id != first]
        self.setup("learn", excluded=others, track=False)
        marked = self.post("next", excluded=self.card_ids)
        self.assertIsNone(marked["card"])
        restored = self.post("undo", eventId=marked["eventId"], excluded=others)
        self.assertEqual(restored["card"]["id"], first)
        self.assertEqual(restored["counts"]["new"], 4)


if __name__ == "__main__":
    unittest.main()
