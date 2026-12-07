#!/usr/bin/env python3
"""Verify the Chiptune DJ song catalog against local files."""

import argparse
import hashlib
import json
from pathlib import Path
import unicodedata


def verify_catalog(catalog_path: Path) -> tuple[int, int]:
    root = catalog_path.resolve().parent
    with catalog_path.open(encoding="utf-8-sig") as file:
        catalog = json.load(file)
    tracks = catalog["tracks"]
    dependencies = catalog.get("dependencies", [])
    track_ids = set()
    required_by = {}
    seen_paths = set()

    for entry in [*tracks, *dependencies]:
        name = entry["file"]
        parts = name.split("/")
        if any(part in {"", ".", ".."} or ":" in part or "\\" in part for part in parts):
            raise ValueError(f"{name!r} is not a relative catalog path")
        key = unicodedata.normalize("NFC", name).casefold()
        if key in seen_paths:
            raise ValueError(f"{name}: duplicate path")
        seen_paths.add(key)
        path = root.joinpath(*parts).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError(f"{name}: file missing or outside the collection")
        if path.stat().st_size != entry["bytes"]:
            raise ValueError(f"{name}: file size does not match the catalog")
        with path.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        if digest != entry["sha256"].lower():
            raise ValueError(f"{name}: SHA-256 does not match the catalog")

    for track in tracks:
        track_id = track["id"]
        if track_id in track_ids:
            raise ValueError(f"{track_id}: duplicate track ID")
        track_ids.add(track_id)
        for dependency in track.get("dependencies", []):
            required_by.setdefault(dependency, set()).add(track_id)

    for dependency in dependencies:
        name = dependency["file"]
        expected = required_by.pop(name, set())
        if set(dependency.get("required_by", [])) != expected:
            raise ValueError(f"{name}: required_by does not match track references")
    if required_by:
        raise ValueError(f"Uncataloged dependencies: {', '.join(sorted(required_by))}")

    return len(tracks), len(dependencies)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", nargs="?", type=Path, default=Path("public/song/catalog.json"))
    args = parser.parse_args()
    try:
        tracks, dependencies = verify_catalog(args.catalog)
    except (OSError, ValueError, TypeError, KeyError) as error:
        parser.exit(1, f"Catalog verification failed: {error}\n")
    noun = "dependency" if dependencies == 1 else "dependencies"
    print(f"Verified {tracks} tracks and {dependencies} {noun}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
