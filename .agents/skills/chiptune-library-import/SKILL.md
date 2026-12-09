---
name: chiptune-library-import
description: Find, download, organize, and verify requested tracks for the Chiptune DJ song collection. Use for requests such as "aggiungi 20 VGZ di Sonic", importing a track list or source links, or recovering companion libraries for cataloged tracks.
---

# Chiptune library import

Use the repository containing `public/song/catalog.json` as the working directory. Read [Song Collection](../../../doc/SONG-COLLECTION.md) for source-specific search and download links, platform codes, and remix naming rules. Inspect relevant entries in the catalog before making network requests.

## Select and obtain the files

- For an explicit list, resolve each item in order. A verified existing copy fulfills that item. For a quantity request such as “add 20 Sonic VGZ tracks”, seek 20 distinct additions matching the requested game or series and format. Keep any source or ordering constraint the user gives. If fewer qualify, add the matches and report the shortfall.
- Check the supplied links first, then use the appropriate source from the guide. Match title, game, platform, and arrangement or release when specified. Prefer documented endpoints or download links. If a link is stale, recover the original via its source ID or try another allowed source for the same version. Leave unresolved variants as ambiguous and continue with the other entries.
- Import track files up to 4,000,000 bytes inclusive (4 MB). Skip entries with a verified larger source size and check the actual byte count of each downloaded or extracted track before adding it. For packs, apply the limit to each extracted track. Required companion libraries are separate from the track limit. Report oversized tracks and their sizes, then continue with the eligible entries.
- Reuse a cataloged file once its size and SHA-256 match. Download new files to temporary paths and check the file signature or parse the format. Compare the source size when available and compute SHA-256 before moving a file into the collection. Deduplicate by source identity or content hash and preserve relevant chart and source references.
- Extract only the requested files and required companions from packs. Reject archive paths that escape the destination. Follow PSF-family `_lib`, `_lib2`, and later references, including nested references as needed. Keep companion names and relative paths intact, reuse shared libraries, and report any dependency that cannot be found.

## Store and verify the import

- Store tracks under `public/song/<lowercase-extension>/`. Follow the guide's remix filename convention using a three-character platform code, a game name of at most 16 characters, and a short track label when needed. Omit BPM from the filename if the player can display it from the file. Use `~123 BPM` for a supported estimate and `BPM ND` when no dependable tempo is available. Preserve the original filename and path in the catalog.
- Merge into `public/song/catalog.json` while keeping existing entries and source metadata. Follow its current field names for IDs, paths, source pages, byte counts, SHA-256, chart references, platform, game, and tempo provenance. Record attribution and terms where documented. Link track `dependencies` to companion files and add their track IDs to the corresponding `required_by` lists. Use a temporary manifest and replace the catalog after the files are in place. Keep missing or ambiguous items in the report.
- From the repository root, run `python .agents/skills/chiptune-library-import/scripts/verify_catalog.py` with Python 3.11 or later. The checker reads the catalog and verifies local paths, hashes, sizes, and dependency references. Check that the added files are eligible for Git. Run the normal build to confirm the imported assets reach `dist/song/` when build inclusion matters to the request.
- Keep imports local unless the user asks to publish them. Report how many tracks were requested, added, reused, oversized, ambiguous, or missing. Include the destination, companion files added, and any verification gap. Playback support in the app is separate from availability in the collection.
