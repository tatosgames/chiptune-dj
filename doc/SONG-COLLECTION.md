# Song Collection

The collection lives in `public/song/<format>/`, grouped by lowercase file extension. The [JSON catalog](../public/song/catalog.json) records each local path, track page, original URL, chart positions, file size, and SHA-256 hash. Check it first to avoid repeat downloads and reuse verified references.

The first collection contains **168 unique tracks** from 200 entries across two Chiptune.app Top charts. The three *Super Mario 64* `.miniusf` files share `miniusf/NUS-NSME-USA.usflib`. The catalog lists the library as a dependency. Keep it alongside all three tracks. The app plays tracker and MIDI files. The catalog also includes console formats for future playback support.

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
6. Verify that catalog entries point to existing files, Git includes
   public/song/, and the build copies the files into dist/song/. For
   internal use, keep the files local until I explicitly request publication.
   Preserve existing project changes.
7. Report the total requested, new downloads, reused files, ambiguous
   matches, and missing tracks. Give their location, list added dependencies,
   and describe the checks you ran.
```

For internal use, verify the site's visibility separately from the repository's visibility. A private GitHub repository can still have a public Pages site. [GitHub Pages documentation](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
