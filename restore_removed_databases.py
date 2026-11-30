"""Restore saved Firebase databases through the dashboard's validated bulk-add API.

Run: python restore_removed_databases.py
Preview saved URLs without any requests: python restore_removed_databases.py --dry-run
Include an older backup or URL list: python restore_removed_databases.py --source old-rotation.json
"""
import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request

from firebase_batches import atomic_text
from import_firebase_batches import load_setting, read_urls


ROOT = Path(__file__).resolve().parent


def canonical_url(value):
    """Match the dashboard's Firebase URL identity (including trailing slashes)."""
    if not isinstance(value, str):
        return ""
    value = value.strip().replace(r"\/", "/").replace(r"\:", ":")
    if not value or len(value) > 2048 or re.search(r"[\s\\]", value):
        return ""
    try:
        parts = urllib.parse.urlsplit(value)
        host = parts.hostname or ""
        if (parts.scheme.lower() != "https"
                or not host.endswith((".firebaseio.com", ".firebasedatabase.app"))
                or parts.username is not None or parts.password is not None
                or parts.port is not None or parts.query or parts.fragment
                or "?" in value or "#" in value):
            return ""
        return f"https://{host}{parts.path.rstrip('/')}"
    except ValueError:
        return ""


def read_source(source):
    text = source.read_text(encoding="utf-8-sig")
    if source.suffix.lower() == ".json":
        def strings(value):
            if isinstance(value, str):
                yield value
            elif isinstance(value, list):
                for item in value:
                    yield from strings(item)
            elif isinstance(value, dict):
                for item in value.values():
                    yield from strings(item)
        return list(strings(json.loads(text)))
    # Accept one URL per line, numbered lists, and quoted CSV exports.
    return re.findall(r'https://[^\s<>"\',;]+', text.replace(r"\/", "/"), re.I)


def read_runtime(source):
    """Read history without migrating or changing the live runtime database."""
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        queries = [f"SELECT database_url FROM {table}" for table in
                   ("numbers", "orders", "database_checks", "message_owners") if table in tables]
        return [row[0] for row in db.execute(" UNION ".join(queries))] if queries else []


def collect_urls(base_dir, extra_sources=(), batch_dir=None):
    values = []
    sources = []
    # The current list is included too: the target dashboard may be on another host.
    files = sorted(base_dir.glob("rotation*.json"))
    files.extend(Path(source).resolve() for source in extra_sources)
    for source in dict.fromkeys(files):
        values.extend(read_source(source))
        sources.append(str(source))
    runtime = base_dir / "runtime.sqlite"
    if runtime.exists():
        values.extend(read_runtime(runtime))
        sources.append(str(runtime))
    batches = batch_dir if batch_dir is not None else base_dir / "firebase_batches"
    if batches.exists():
        urls, _invalid = read_urls(batches)
        values.extend(urls)
        # Older exporters also wrote aggregate lists alongside route batches.
        for source in sorted(batches.glob("all links of *.txt")):
            values.extend(read_source(source))
        sources.append(str(batches))
    elif batch_dir is not None:
        raise ValueError(f"Batch directory does not exist: {batches}")
    urls = list(dict.fromkeys(url for value in values if (url := canonical_url(value))))
    return urls, sources


def bulk_endpoint(value):
    parts = urllib.parse.urlsplit(value)
    if parts.scheme not in {"http", "https"} or not parts.netloc or parts.username or parts.password:
        raise ValueError("Use an HTTP(S) dashboard endpoint without embedded credentials.")
    route = parts.path.rstrip("/")
    if route.endswith("/api/addDatabaseUrl"):
        route += "s"
    elif not route.endswith("/api/addDatabaseUrls"):
        route += "/api/addDatabaseUrls"
    return urllib.parse.urlunsplit(parts._replace(path=route, fragment=""))


def submit_batch(endpoint, api_key, urls):
    parts = urllib.parse.urlsplit(endpoint)
    query = [(key, value) for key, value in urllib.parse.parse_qsl(parts.query)
             if key != "api_key"]
    query.append(("api_key", api_key))
    request = urllib.request.Request(
        urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query))),
        data=json.dumps({"databaseUrls": urls}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Origin": f"{parts.scheme}://{parts.netloc}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60 + 6 * len(urls)) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raise RuntimeError(
            f"Dashboard returned HTTP {error.code}. Check the endpoint, API key, and running server version."
        ) from None
    except (OSError, ValueError):
        # Do not print urllib exceptions: they can contain the API key in the URL.
        raise RuntimeError("Dashboard request failed or returned invalid JSON. Rerunning is safe: existing URLs are skipped.") from None
    results = payload.get("results") if isinstance(payload, dict) else None
    if (not isinstance(results, list) or len(results) != len(urls)
            or any(not isinstance(item, dict) or item.get("url") != url
                   or item.get("status") not in {"added", "duplicate", "error"}
                   for item, url in zip(results, urls))):
        raise RuntimeError("Dashboard returned an invalid bulk result; stopping restoration.")
    return results


def restore(urls, endpoint, api_key, batch_size, report, sources):
    results = []
    state = {"sources": sources, "total": len(urls), "results": results}
    atomic_text(report, json.dumps(state, indent=2) + "\n")
    try:
        for start in range(0, len(urls), batch_size):
            batch = urls[start:start + batch_size]
            print(f"Checking {start + 1}-{start + len(batch)} of {len(urls)} saved databases...", flush=True)
            results.extend(submit_batch(endpoint, api_key, batch))
            atomic_text(report, json.dumps(state, indent=2) + "\n")
    except RuntimeError as error:
        state["error"] = str(error)
        atomic_text(report, json.dumps(state, indent=2) + "\n")
        raise
    added = sum(item["status"] == "added" for item in results)
    duplicates = sum(item["status"] == "duplicate" for item in results)
    rejected = len(results) - added - duplicates
    locked = sum(item["status"] == "error" and re.search(r"\b423\b", item.get("reason", "")) is not None
                 for item in results)
    print(f"Done: {added} restored; {duplicates} already present; {locked} HTTP 423 skipped; "
          f"{rejected - locked} other failures skipped.")
    print(f"Report: {report}")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", action="append", type=Path, default=[], help="Additional JSON backup, TXT or CSV URL list (repeatable)")
    parser.add_argument("--batch-dir", type=Path, help="Export directory; defaults to firebase_batches beside this script")
    parser.add_argument("--endpoint", help="Dashboard base URL or addDatabaseUrl(s) endpoint; defaults to .env setting or localhost")
    parser.add_argument("--batch-size", type=int, default=100, help="URLs per request, 1-1000 (default: 100)")
    parser.add_argument("--report", type=Path, default=ROOT / "restore_removed_databases_report.json")
    parser.add_argument("--dry-run", action="store_true", help="Count saved URLs without network requests or rotation changes")
    args = parser.parse_args(argv)
    if not 1 <= args.batch_size <= 1000:
        parser.error("--batch-size must be between 1 and 1000")
    try:
        urls, sources = collect_urls(ROOT, args.source, args.batch_dir)
        print(f"Found {len(urls)} unique saved Firebase URLs in {len(sources)} sources.")
        if not urls:
            raise ValueError("No saved URLs found. Supply an older backup or list with --source.")
        if args.dry_run:
            print("Preview only. On restore, the dashboard skips existing URLs and accepts only HTTP 200 databases; HTTP 423 is rejected.")
            return 0
        endpoint = bulk_endpoint(args.endpoint or load_setting("DASHBOARD_ADD_DATABASE_URL_ENDPOINT", ROOT)
                                 or f"http://127.0.0.1:{load_setting('PORT', ROOT) or '3000'}")
        api_key = load_setting("DASHBOARD_API_KEY", ROOT)
        if not api_key:
            raise ValueError("DASHBOARD_API_KEY is missing from the environment or .env.")
        return restore(urls, endpoint, api_key, args.batch_size, args.report, sources)
    except (OSError, ValueError, sqlite3.Error, RuntimeError) as error:
        print(f"Restore stopped: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
