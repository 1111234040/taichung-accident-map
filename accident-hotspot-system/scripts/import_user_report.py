#!/usr/bin/env python3
"""Import community user reports into SQLite table `user_report`.

Usage:
  python scripts/import_user_report.py --db ./accidents.db --source ./scripts/sample_data/user_reports.sample.csv

Supports .csv and .json source files.
- Validates required fields and lat/lng ranges.
- Skips invalid rows and reports counts.
- Creates/backups DB, migrates user_report schema safely when needed.
- Uses transaction + executemany + ON CONFLICT(id) DO UPDATE for idempotent upsert.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import shutil
import sqlite3
import sys
from datetime import datetime
from typing import Any, Dict, Iterable, List, Tuple

REQUIRED_FIELDS = ["id", "type", "description", "lat", "lng", "confidence", "status", "createdAt", "deviceId"]
# description may be empty string but field must exist in source row; we normalize missing to "".
REQUIRED_NONEMPTY = ["id", "type", "lat", "lng", "confidence", "status", "createdAt", "deviceId"]

TARGET_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS user_report (
    id TEXT PRIMARY KEY NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    confidence TEXT NOT NULL,
    status TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    deviceId TEXT NOT NULL
);
"""


def eprint(msg: str) -> None:
    print(msg, file=sys.stderr)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Import user reports into SQLite user_report table")
    p.add_argument("--db", required=True, help="Path to SQLite .db file")
    p.add_argument("--source", required=True, help="Path to source .csv or .json file")
    p.add_argument("--backup-dir", default=None, help="Directory for DB backup (default: <db_dir>/backups)")
    return p.parse_args()


def backup_db(db_path: str, backup_dir: str | None) -> str:
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    base = os.path.basename(db_path)
    out_dir = backup_dir or os.path.join(os.path.dirname(os.path.abspath(db_path)), "backups")
    os.makedirs(out_dir, exist_ok=True)
    backup_path = os.path.join(out_dir, f"{base}.{ts}.bak")
    shutil.copy2(db_path, backup_path)
    return backup_path


def load_source(source_path: str) -> List[Dict[str, Any]]:
    ext = os.path.splitext(source_path)[1].lower()
    if ext == ".csv":
        with open(source_path, "r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            return [dict(row) for row in reader]
    if ext == ".json":
        with open(source_path, "r", encoding="utf-8-sig") as f:
            data = json.load(f)
        if isinstance(data, dict):
            # allow {"reports": [...]} or {"data": [...]}
            for key in ("reports", "data", "items", "user_report"):
                if key in data and isinstance(data[key], list):
                    data = data[key]
                    break
        if not isinstance(data, list):
            raise ValueError("JSON source must be an array of objects (or an object containing a reports/data/items array)")
        out = []
        for i, item in enumerate(data):
            if not isinstance(item, dict):
                raise ValueError(f"JSON item at index {i} is not an object")
            out.append(item)
        return out
    raise ValueError(f"Unsupported source format: {ext} (supported: .csv, .json)")


def normalize_row(row: Dict[str, Any]) -> Dict[str, Any]:
    # keep only known fields; normalize keys exactly as expected
    out: Dict[str, Any] = {}
    for k in REQUIRED_FIELDS:
        v = row.get(k, "")
        if isinstance(v, str):
            v = v.strip()
        out[k] = v
    # description is optional content but field exists
    if out["description"] is None:
        out["description"] = ""
    return out


def validate_row(row: Dict[str, Any], row_num: int) -> Tuple[bool, str, Dict[str, Any] | None]:
    for k in REQUIRED_NONEMPTY:
        v = row.get(k)
        if v is None or (isinstance(v, str) and v == ""):
            return False, f"row {row_num}: missing required field '{k}'", None
    # type/ids basic
    rid = str(row["id"]).strip()
    if not rid:
        return False, f"row {row_num}: empty id", None
    try:
        lat = float(row["lat"])
        lng = float(row["lng"])
    except (TypeError, ValueError):
        return False, f"row {row_num} ({rid}): lat/lng not numeric", None
    if not (-90.0 <= lat <= 90.0):
        return False, f"row {row_num} ({rid}): lat out of range ({lat})", None
    if not (-180.0 <= lng <= 180.0):
        return False, f"row {row_num} ({rid}): lng out of range ({lng})", None

    clean = {
        "id": rid,
        "type": str(row["type"]).strip(),
        "description": "" if row.get("description") is None else str(row.get("description")),
        "lat": lat,
        "lng": lng,
        "confidence": str(row["confidence"]).strip(),
        "status": str(row["status"]).strip(),
        "createdAt": str(row["createdAt"]).strip(),
        "deviceId": str(row["deviceId"]).strip(),
    }
    # description may be empty but not None
    if clean["type"] == "" or clean["confidence"] == "" or clean["status"] == "" or clean["createdAt"] == "" or clean["deviceId"] == "":
        return False, f"row {row_num} ({rid}): required text field is empty", None
    return True, "", clean


def get_table_info(con: sqlite3.Connection, table: str) -> List[Dict[str, Any]]:
    rows = con.execute(f"PRAGMA table_info('{table}')").fetchall()
    return [{"cid": r[0], "name": r[1], "type": (r[2] or "").upper(), "notnull": r[3], "dflt": r[4], "pk": r[5]} for r in rows]


def table_exists(con: sqlite3.Connection, table: str) -> bool:
    row = con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
    return row is not None


def ensure_user_report_schema(con: sqlite3.Connection) -> Dict[str, Any]:
    """Ensure user_report exists with REAL lat/lng and PRIMARY KEY/UNIQUE id.
    Returns migration info.
    """
    info = {"existed": False, "migrated": False, "reason": "created"}
    if not table_exists(con, "user_report"):
        con.execute(TARGET_SCHEMA_SQL)
        return info

    info["existed"] = True
    cols = get_table_info(con, "user_report")
    by_name = {c["name"]: c for c in cols}
    lat_type = by_name.get("lat", {}).get("type", "")
    lng_type = by_name.get("lng", {}).get("type", "")
    id_pk = by_name.get("id", {}).get("pk", 0)

    # also detect unique index on id
    has_id_unique = bool(id_pk)
    if not has_id_unique:
        idx_list = con.execute("PRAGMA index_list('user_report')").fetchall()
        for idx in idx_list:
            # idx: seq, name, unique, origin, partial
            if int(idx[2]) != 1:
                continue
            idx_name = idx[1]
            idx_cols = con.execute(f"PRAGMA index_info('{idx_name}')").fetchall()
            names = [r[2] for r in idx_cols]
            if names == ["id"]:
                has_id_unique = True
                break

    needs_migration = (lat_type != "REAL" or lng_type != "REAL" or not has_id_unique)
    if not needs_migration:
        info["reason"] = "ok"
        return info

    # safe migration preserving data
    con.execute("ALTER TABLE user_report RENAME TO user_report__old")
    con.execute(TARGET_SCHEMA_SQL)
    # copy existing rows; CAST lat/lng to REAL
    con.execute(
        """
        INSERT OR REPLACE INTO user_report (id, type, description, lat, lng, confidence, status, createdAt, deviceId)
        SELECT
            CAST(id AS TEXT),
            CAST(type AS TEXT),
            description,
            CAST(lat AS REAL),
            CAST(lng AS REAL),
            CAST(confidence AS TEXT),
            CAST(status AS TEXT),
            CAST(createdAt AS TEXT),
            CAST(deviceId AS TEXT)
        FROM user_report__old
        """
    )
    old_count = con.execute("SELECT COUNT(*) FROM user_report__old").fetchone()[0]
    new_count = con.execute("SELECT COUNT(*) FROM user_report").fetchone()[0]
    con.execute("DROP TABLE user_report__old")
    info["migrated"] = True
    info["reason"] = f"migrated (lat:{lat_type or 'MISSING'}->REAL, lng:{lng_type or 'MISSING'}->REAL, id_unique:{has_id_unique}->PRIMARY KEY); copied {old_count}->{new_count}"
    return info


def upsert_reports(con: sqlite3.Connection, rows: List[Dict[str, Any]]) -> Dict[str, int]:
    before = con.execute("SELECT COUNT(*) FROM user_report").fetchone()[0]
    # count how many ids already exist
    existing_ids = set()
    if rows:
        ids = [r["id"] for r in rows]
        # query in chunks
        for i in range(0, len(ids), 500):
            chunk = ids[i:i+500]
            qmarks = ",".join(["?"] * len(chunk))
            for (rid,) in con.execute(f"SELECT id FROM user_report WHERE id IN ({qmarks})", chunk).fetchall():
                existing_ids.add(rid)
    sql = (
        "INSERT INTO user_report (id, type, description, lat, lng, confidence, status, createdAt, deviceId) "
        "VALUES (:id, :type, :description, :lat, :lng, :confidence, :status, :createdAt, :deviceId) "
        "ON CONFLICT(id) DO UPDATE SET "
        "type=excluded.type, description=excluded.description, lat=excluded.lat, lng=excluded.lng, "
        "confidence=excluded.confidence, status=excluded.status, createdAt=excluded.createdAt, deviceId=excluded.deviceId"
    )
    con.executemany(sql, rows)
    after = con.execute("SELECT COUNT(*) FROM user_report").fetchone()[0]
    updated = sum(1 for r in rows if r["id"] in existing_ids)
    inserted = after - before
    # note: updated count is rows whose id existed; inserted is net new rows
    return {"inserted": inserted, "updated": updated, "total_in_table": after, "before": before}


def main() -> int:
    args = parse_args()
    db_path = os.path.abspath(args.db)
    source_path = os.path.abspath(args.source)

    if not os.path.exists(db_path):
        eprint(f"ERROR: DB not found: {db_path}")
        return 2
    if not os.path.exists(source_path):
        eprint(f"ERROR: source not found: {source_path}")
        return 2

    backup_path = backup_db(db_path, args.backup_dir)
    print(f"Backup created: {backup_path}")

    raw_rows = load_source(source_path)
    print(f"Source rows loaded: {len(raw_rows)} ({os.path.basename(source_path)})")

    valid_rows: List[Dict[str, Any]] = []
    skipped: List[str] = []
    seen_ids: set[str] = set()
    for i, raw in enumerate(raw_rows, start=1):
        row = normalize_row(raw)
        ok, reason, clean = validate_row(row, i)
        if not ok:
            skipped.append(reason)
            continue
        # dedupe within same source batch (last wins) while preserving count transparency
        if clean["id"] in seen_ids:
            # replace previous occurrence to keep latest
            valid_rows = [r for r in valid_rows if r["id"] != clean["id"]]
            skipped.append(f"row {i} ({clean['id']}): duplicate id in source (last wins, previous replaced)")
        seen_ids.add(clean["id"])
        valid_rows.append(clean)

    con = sqlite3.connect(db_path)
    try:
        con.execute("PRAGMA foreign_keys = ON")
        con.execute("BEGIN")
        migration = ensure_user_report_schema(con)
        print(f"Schema: {migration['reason']}")
        result = upsert_reports(con, valid_rows)
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()

    print("=== Import result ===")
    print(f"source_total={len(raw_rows)}")
    print(f"valid={len(valid_rows)}")
    print(f"inserted={result['inserted']}")
    print(f"updated={result['updated']}")
    print(f"skipped={len(skipped)}")
    print(f"table_count_before={result['before']}")
    print(f"table_count_after={result['total_in_table']}")
    if skipped:
        print("--- skipped details ---")
        for s in skipped:
            print(f" - {s}")

    # verification hints
    print("--- verify SQL ---")
    print("SELECT COUNT(*) FROM user_report;")
    print("SELECT id,type,lat,lng,confidence,status,createdAt FROM user_report ORDER BY createdAt DESC LIMIT 10;")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
