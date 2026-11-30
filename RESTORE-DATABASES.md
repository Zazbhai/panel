Run the separate restore script from the panel folder while the dashboard server is running:

```powershell
python restore_removed_databases.py
```

It gathers unique Firebase URLs from `rotation*.json` backups, saved database history in `runtime.sqlite` (read only), and existing `firebase_batches/` exports. It sends them to `/api/addDatabaseUrls`, which skips databases already in rotation and rechecks removed databases using `clients.json?shallow=true`. Only HTTP 200 databases with valid JSON are restored. HTTP 423 and all other failed checks are skipped. Existing rotation entries, orders, and service locks are preserved. Rerunning the script is safe.

The script reads `DASHBOARD_API_KEY` and `DASHBOARD_ADD_DATABASE_URL_ENDPOINT` from the environment or `.env`. Without an endpoint setting it uses localhost and `PORT` (default 3000). To select a dashboard explicitly:

```powershell
python restore_removed_databases.py --endpoint https://your-panel.example
```

To recover URLs from another old rotation backup, TXT list, or CSV export:

```powershell
python restore_removed_databases.py --source old-rotation.json --source removed-urls.txt
```

Only URLs that remain in a saved source can be recovered. On this checkout, the initial preview found 213 unique saved URLs; the pre-SQLite backup contains the same URLs as the current rotation.

Preview available source counts without making requests or modifying rotation:

```powershell
python restore_removed_databases.py --dry-run
```

The preview does not check Firebase health. An actual run saves per-URL added, duplicate, or error results to `restore_removed_databases_report.json` after every batch (100 URLs by default). A database returning HTTP 423 during that run is rejected; a previously locked database can be restored if it now passes validation. Existing entries are skipped without a health check. If a dashboard request fails, the script stops and keeps completed batch results in the report; rerun after resolving the failure.

Offline verification:

```powershell
python scripts/verify-database-restore.py
node scripts/verify-database-restore.cjs
```
