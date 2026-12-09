# Song Collection

The collection lives in `public/song/<format>/`, grouped by lowercase file extension. The [JSON catalog](../public/song/catalog.json) records each local path, track page, original URL, chart positions, file size, and SHA-256 hash. Check it first to avoid repeat downloads and reuse verified references.

Import track files up to 4,000,000 bytes inclusive. Check the original file size after downloading or extracting it. Required companion libraries have their own limits.

The first collection contains **168 unique tracks** from 200 entries across two Chiptune.app Top charts. The app plays every format represented in this collection: MIDI, XM, IT, S3M, NSF, NSFE, SPC, GBS, VGZ, and MiniUSF. The three *Super Mario 64* `.miniusf` files share `miniusf/NUS-NSME-USA.usflib`. The catalog lists that companion so both the decks and the Library preview can load it. Keep the companion at its cataloged path and preserve its original filename.

## Full Chiptune.app metadata snapshot

Run `npm run catalog:import` with Node.js 24 to index the entire public Chiptune.app library in `work/chiptune-app-catalog/`. The SQLite checkpoint resumes on the next run. Use `npm run catalog:import -- --status` for current progress. Use another `--out` directory for a fresh snapshot or to keep a previous export. An optional `--path` limits the scan to a subtree.

The importer traverses the public directory API and writes `catalog.json` and its verification summary only after it has visited every discovered directory and matched the track and distinct-ID counts published by the source. It preserves multiple paths that share a song ID. JSON records include the filename-derived name, format, path, size, source modification time, position in its directory and links. The directory API does not include per-track BPM, game or artist fields. [Directory API](https://chiptune.app/api/browse?path=) · [Catalog totals](https://chiptune.app/api/total)

A complete scan makes one request per directory and can take hours. The default allows four concurrent directory requests with at least 200 ms between request starts. A server backoff applies to every pending request. Use `--concurrency` and `--interval-ms` to adjust the workload. Successful directory batches update the same SQLite checkpoint used for resuming. The scan fetches metadata and runs independently of the app build.

`npm run build:release` builds the PWA and packages the verified archive under `dist/catalog/chiptune-app/`. The release omits tracks whose declared size exceeds 4,000,000 bytes. SQLite stays in the checkout with the full source snapshot. The release includes a manifest and small versioned JSON files that the Library reads on demand. The packer checks the directory, track and distinct-ID counts before accepting the snapshot. Its input must cover the entire catalog. To package a verified snapshot held elsewhere, run `npm run build:cloudflare` followed by `npm run catalog:pack -- --input <checkpoint-directory>`. The bundled songs and musicdisk credits remain in `dist/song/catalog.json`.

The archive also indexes file names, paths, formats and source eligibility. Searches accept a partial final word and group matching paths by song ID. The Library requests the relevant index files and track metadata on demand. **Playable** selects formats and source URLs eligible for the audio API. The Worker still validates the audio when requested.

The published catalog derives track names and formats from their paths. It stores a marker for source URLs that can be reconstructed byte for byte and keeps exceptional URLs in full. The app can read the previous archive format during the rollout.

## Musicdisks

The `musicdisks` list describes each release. Track records reference it by ID and one-based soundtrack position. Entries with `status: "linked"` preserve the original module URLs, source page and credits in the catalog. **Tracks** shows entries with playable audio. Saved favorites keep their source links. [Chipdisk 4 - The Essentials](https://demozoo.org/productions/182071/)

## Remix filenames

Use `PLATFORM - Game [ - Track] [ - BPM].extension`. Use a three-character platform code, such as `GEN` for Mega Drive/Genesis, `SNS` for Super Nintendo, `N64` for Nintendo 64, `NES`, `GBY`, `PSX`, `ARC`, `DOS`, or `WIN`. Use `MID` for MIDI files without an associated game, `TRK` for original tracker music, and `UNK` when the platform is unknown. For music without an associated game, use a short work, artist, or collection name. Keep the game name within 16 characters, including spaces, and add a track label when files share the same platform and game. Preserve the original title and path in the catalog.

When the player can read the tempo, display it beside the format. For MIDI, use Set Tempo events and show the range when the tempo changes. For tracker modules, show the current BPM calculated by the player. When the file lacks usable tempo metadata and audio analysis gives a reliable estimate, use the suffix `~123 BPM` and record the method in the catalog. Keep the existing `BPM ND` marker when the tempo cannot be determined. Preserve the filenames of companion libraries referenced by track tags.

## Sources and download methods

| Source | Useful for | How to locate files |
| --- | --- | --- |
| Chiptune.app Top | Charts and mixed collections of MIDI, tracker, and console formats. | The chart endpoints return `items` with `songId`, `path`, `href`, and `size` when available. Match the chart, rank, filename, and path. Download using the returned `href` and record `https://chiptune.app/?play=<songId>` as the public reference. [Top charts](https://chiptune.app/top) · [Page source](https://github.com/mmontag/chip-player-js/blob/master/src/components/TopCharts.js) · [Most played](https://chiptune.app/api/top?scope=global&range=all&limit=100) · [Most favorited](https://chiptune.app/api/top?metric=favorites&limit=100) |
| VGMusic | MIDI arrangements of video game music. | Open the console index, find the game, and select the arrangement by title and author. Resolve relative links against the console page. Check the information page for attribution and terms when available. Use the site as the public reference, as VGMusic asks visitors to avoid direct links to music files. [Music index](https://www.vgmusic.com/music/) · [Terms](https://www.vgmusic.com/information/legal.php) |
| The Mod Archive | MOD, XM, S3M, IT, and other tracker formats. | Search by title, author, or ID. Open the module page and use its **Download** link. For repeated searches, use the documented API if your key has the required access level. Before distributing a collection, check **License Attribution** on the module page and the terms for including it in the app. [The Mod Archive](https://modarchive.org/) · [XML API](https://modarchive.org/index.php?xml-api) · [Module licensing](https://modarchive.org/index.php?faq-licensing=) |
| Modland | Tracker modules and rips grouped by format and author. | Start with the index or the official `allmods.zip` path listing. Find the exact path and download the requested files. If you need a mirror, use one listed in the site's `mirrors.txt`. [Modland](https://modland.com/) · [Module index](https://ftp.modland.com/pub/modules/) |
| VGMRips | VGM and VGZ, often grouped by game. | Find the game and platform on the pack page. Use its download link. If the download is an archive, extract the requested tracks and keep the pack reference. [VGMRips](https://new.vgmrips.net/) |
| SNESMusic.org | SNES soundtracks in SPC format. | Use the soundtrack index or search by game. Follow the download link and select the requested SPC files from the RSN archive when applicable. [SNESMusic.org](https://snesmusic.org/v2/) |
| Battle of the Bits | Original chiptune music and less common formats. | Search by title and author or by entry ID. Use the entry page to locate the original file and record its attribution and licence. [Battle of the Bits](https://battleofthebits.com/) · [Entry licensing](https://battleofthebits.com/lyceum/View/BotB%20CC%20License) |

If a saved link expires, look for the same ID or path at the source. If the site offers the track as part of a pack, use the pack. If the file is unavailable, check the other sources for the same version by comparing platform, arranger, format, and variant. Two tracks with the same title may be different recordings.

## Reusable prompt

Replace the **Request** line with your selection and attach any track lists. Example requests include “Download the first 20 Sonic VGZ tracks” and “Add every IT and XM module in the attached list.”

```text
Request: <titles, games, URLs, or attachment; optional formats, count, and order>

Download and organize tracks in the Chiptune DJ project. Read
doc/SONG-COLLECTION.md and public/song/catalog.json before searching. Start with
the links I provide, then check the existing catalog and the guide's sources
for the requested format. Follow the requested order and count. When I give
you an explicit list, try to resolve every entry.

1. Match each entry by title, game, platform, format, and author or version
   where specified. Record the ID, source page, file URL, and chart rank or
   pack position. If you cannot distinguish between versions, mark the entry
   as ambiguous and continue with the rest.
2. Prefer the documented API, then indexes or Download links on source pages.
   Inspect only the pages needed for the request. For a dynamic page, use
   the browser or the public request that loads its list. Respect Retry-After
   when rate-limited. If access is denied, use another available source.
   Keep credentials and tokens outside the project and catalog.
3. Save the original files in public/song/<extension>/ and rename them using
   the Remix filenames section. Keep the original name and path in the
   catalog. Use a three-character platform code and a game name of at most
   16 characters. Add a short track label to distinguish tracks from the
   same game. Omit the tempo from the filename if the UI can display it.
   Use ~123 BPM for a reliable estimate and BPM ND when the value is unknown.
   From ZIP or RSN archives, extract only the requested files and verify
   that their paths stay within the destination directory. Preserve the
   filenames and relative paths of dependencies. For MiniUSF, miniGSF, and
   other PSF formats, read the _lib, _lib2, and subsequent tags and download
   the required libraries.
4. Before marking a file as complete, check its header or parse the format,
   compare its size with the source when available, and calculate SHA-256.
   Download to a temporary file and move it to the final path after checks.
   Reuse verified files. Deduplicate by source ID or hash and retain all
   chart appearances of the same track.
5. Update public/song/catalog.json and preserve existing entries. Record
   the name, format or extension, path, source, ID, size, SHA-256, attribution,
   and any documented terms. Include platform, game, BPM, and tempo source
   when available. Link each track to its dependencies. Report whether a
   file was downloaded separately from whether the player supports it.
6. Verify that catalog entries point to existing files and the Cloudflare
   build copies public/song/ into dist/song/. The project owner has authorized
   this deployment of the internal and licensed catalog; compilation needs no
   licensing or network check. Preserve existing project changes.
7. Report the total requested, new downloads, reused files, ambiguous
   matches, and missing tracks. Give their location, list added dependencies,
   and describe the checks you ran.
```

Cloudflare Workers hosts the catalog and the Online API. Site visibility is independent of the Git repository's visibility. [Cloudflare deployment](../README.md#cloudflare-deployment)
