"""Read only people by stable asset UUID. CLI user output comes from sync-people.mjs."""

import hashlib
import json
import os
import sys


def collect(db, asset_ids):
    rows = []
    for asset_id in asset_ids:
        photo = db.get_photo(asset_id)
        if photo is None or photo.uuid != asset_id or photo.intrash:
            raise ValueError("asset missing or deleted")
        # The same full names emitted in PhotoInfo.asdict()['persons'].
        rows.append([photo.uuid, photo.original_filename, photo.persons])
    library = os.path.realpath(db.library_path)
    return {"librarySha256": hashlib.sha256(os.fsencode(library)).hexdigest(), "rows": rows}


if __name__ == "__main__":
    import osxphotos

    json.dump(collect(osxphotos.PhotosDB(), json.load(sys.stdin)), sys.stdout)
