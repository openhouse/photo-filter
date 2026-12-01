"""Resolve album members against indexed canonical JPEG paths without writing the library."""
import json
from pathlib import Path
import re
import sqlite3
import sys
import unicodedata


def normalized(text, form="NFC"):
    return unicodedata.normalize(form, str(text)).lower()


def find_resource(root, conn, item):
    requested = Path(item["relative"])
    if requested.is_absolute() or ".." in requested.parts:
        raise ValueError("Library candidate is outside the library")
    stem = normalized(requested.with_suffix(""))
    extension = re.escape(normalized(requested.suffix))
    pattern = re.compile(re.escape(stem) + r"(?:(?:-(\d+))|(?: \((\d+)\)))?" + extension + "$")
    if conn:
        # Indexed point lookup for the common case. Bound both collision-range
        # searches by the full directory and timestamped stem, even for a large library.
        keys = tuple(normalized(requested, form) for form in ("NFC", "NFD"))
        exact = conn.execute("SELECT filepath,uuid FROM export_data WHERE filepath_normalized IN (?,?)", keys)
        rows = list(exact)
        if not any((not item.get("uuid") or row[1] == item["uuid"]) and (root / row[0]).is_file() for row in rows):
            for prefix in set(normalized(requested.with_suffix(""), form) for form in ("NFC", "NFD")):
                rows.extend(conn.execute("SELECT filepath,uuid FROM export_data WHERE filepath_normalized >= ? AND filepath_normalized < ?",
                                         (prefix, prefix + chr(0x10ffff))))
    else:
        # Without the producer index only the exact name is a candidate. A known
        # asset ID still requires an independently verified tag at the caller.
        rows = [(str(requested), None)]
    candidates = []
    for raw, asset in rows:
        candidate = Path(raw)
        match = pattern.fullmatch(normalized(candidate))
        if not match or (conn and item.get("uuid") and asset != item["uuid"]):
            continue
        full = root / candidate
        if candidate.is_absolute() or ".." in candidate.parts or root not in full.resolve().parents:
            raise ValueError("Export record is outside the library")
        if full.is_file() and not full.is_symlink():
            sequence = int(match[1] or match[2] or 0)
            candidates.append((sequence, str(candidate), asset))
    if candidates:
        _, relative, asset = min(candidates)
        return {"relative": relative, "assetId": asset}
    return None


def resolve(root, conn, item):
    if item.get("requireExact"):
        requested = item["relative"]
        if not conn or not item.get("uuid") or any(p in ("", ".", "..") for p in requested.split("/")):
            return None
        columns = {row[1] for row in conn.execute("PRAGMA table_info(export_data)")}
        status = "error" if "error" in columns else "NULL"
        keys = tuple(normalized(requested, form) for form in ("NFC", "NFD"))
        rows = conn.execute(f"SELECT filepath,uuid,{status} FROM export_data WHERE filepath_normalized IN (?,?) AND filepath=? AND uuid=?",
                            (*keys, requested, item["uuid"])).fetchall()
        if len(rows) != 1 or rows[0][2]:
            return None
        file = root / requested
        if not file.is_file() or file.is_symlink() or root not in file.resolve().parents:
            return None
        return {"relative": requested, "assetId": rows[0][1]}
    original = find_resource(root, conn, item)
    if not item.get("edited"):
        return original
    # OSXPhotos exports adjusted JPEGs with its default _edited suffix. Keep
    # the album filename stable when a photo acquires its first adjustment.
    base = Path(item["relative"])
    guesses = [base]
    if original and original["relative"] != str(base):
        guesses.append(Path(original["relative"]))
    for guess in guesses:
        edited_path = guess.with_name(guess.stem + "_edited" + guess.suffix)
        edited = find_resource(root, conn, {**item, "relative": str(edited_path)})
        if edited:
            name = Path(edited["relative"]).name
            edited["filename"] = Path(original["relative"]).name if original else base.stem + name[len(base.stem + "_edited"):]
            return edited
    # An indexed original cannot substitute for an unavailable chosen edit.
    return None


def main():
    root = Path(sys.argv[1]).resolve()
    db = root / ".osxphotos_export.db"
    conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) if db.is_file() else None
    try:
        if conn:
            conn.execute("BEGIN")
        json.dump([resolve(root, conn, item) for item in json.load(sys.stdin)], sys.stdout)
    finally:
        if conn:
            conn.close()


if __name__ == "__main__":
    main()
