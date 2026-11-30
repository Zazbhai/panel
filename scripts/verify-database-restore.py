"""Offline restore checks: temporary storage and a local HTTP endpoint only."""
from contextlib import closing, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
import urllib.parse
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import restore_removed_databases as restore


class RestoreTests(unittest.TestCase):
    def test_recover_and_deduplicate_history_without_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            active = "https://active.firebaseio.com"
            removed = "https://removed.firebaseio.com"
            historic = "https://historic.firebasedatabase.app"
            (root / "rotation.json").write_text(json.dumps({"databaseUrls": [active]}))
            (root / "rotation.pre-sqlite.json").write_text(json.dumps({"databaseUrls": [active + "/", removed]}))
            extra = root / "older.csv"
            extra.write_text(f'url\n"{removed}/"\n"{historic}"\n"https://invalid.example.com"\n')
            runtime = root / "runtime.sqlite"
            with closing(sqlite3.connect(runtime)) as db:
                with db:
                    db.execute("CREATE TABLE numbers(database_url TEXT)")
                    db.execute("INSERT INTO numbers VALUES (?)", (historic,))
            before = runtime.read_bytes()
            urls, sources = restore.collect_urls(root, [extra])
            self.assertEqual(set(urls), {active, removed, historic})
            self.assertEqual(len(urls), 3)
            self.assertEqual(len(sources), 4)
            self.assertEqual(runtime.read_bytes(), before)
            self.assertEqual(restore.canonical_url("HTTPS://ACTIVE.FIREBASEIO.COM///"), active)
            for invalid in (active + "?auth=secret", active + "#frag", "https://u:p@active.firebaseio.com",
                            "http://active.firebaseio.com", active + ":443", "https://invalid.example.com"):
                self.assertEqual(restore.canonical_url(invalid), "", invalid)

    def test_endpoint_origin_rejections_and_safe_rerun(self):
        api_key = "test-secret"
        present = {"https://active.firebaseio.com"}
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                parts = urllib.parse.urlsplit(self.path)
                if (self.headers.get("Origin") != f"http://{self.headers['Host']}"
                        or urllib.parse.parse_qs(parts.query).get("api_key") != [api_key]):
                    self.send_error(403)
                    return
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append(payload["databaseUrls"])
                results = []
                for url in payload["databaseUrls"]:
                    if "locked" in url:
                        results.append({"url": url, "status": "error", "reason": "Firebase returned HTTP 423"})
                    else:
                        results.append({"url": url, "status": "duplicate" if url in present else "added"})
                        present.add(url)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"results": results}).encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            endpoint = restore.bulk_endpoint(f"http://127.0.0.1:{server.server_port}/api/addDatabaseUrl?api_key=stale")
            urls = ["https://active.firebaseio.com", "https://recovered.firebaseio.com", "https://locked.firebaseio.com"]
            with tempfile.TemporaryDirectory() as directory, redirect_stdout(io.StringIO()):
                report = Path(directory) / "report.json"
                self.assertEqual(restore.restore(urls, endpoint, api_key, 2, report, []), 0)
                results = json.loads(report.read_text())["results"]
                self.assertEqual([item["status"] for item in results], ["duplicate", "added", "error"])
                self.assertEqual(restore.restore(urls, endpoint, api_key, 2, report, []), 0)
                results = json.loads(report.read_text())["results"]
                self.assertEqual([item["status"] for item in results], ["duplicate", "duplicate", "error"])
                self.assertNotIn("https://locked.firebaseio.com", present)
                self.assertNotIn(api_key, report.read_text())
            self.assertTrue(all(len(batch) <= 2 for batch in calls))
        finally:
            server.shutdown()
            thread.join()
            server.server_close()

    def test_request_failure_preserves_completed_report(self):
        urls = ["https://recovered.firebaseio.com", "https://pending.firebaseio.com"]
        first = [{"url": urls[0], "status": "added"}]
        with tempfile.TemporaryDirectory() as directory, redirect_stdout(io.StringIO()):
            report = Path(directory) / "report.json"
            with patch.object(restore, "submit_batch", side_effect=[first, RuntimeError("Request failed")]):
                with self.assertRaisesRegex(RuntimeError, "Request failed"):
                    restore.restore(urls, "http://localhost/api/addDatabaseUrls", "secret", 1, report, [])
            saved = json.loads(report.read_text())
            self.assertEqual(saved["results"], first)
            self.assertEqual(saved["total"], 2)
            self.assertEqual(saved["error"], "Request failed")


if __name__ == "__main__":
    unittest.main()
