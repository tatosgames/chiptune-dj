import { keyCompatibility } from '../dj/key';
import { distanceToTempoRange } from '../dj/tempo';
import { formatsForExtension } from '../formats/registry';
import { archiveGameKey } from './archive-platforms';
import type { CollectionTrack } from './collection';

const MAX_DRAW = 8;
const SCORE_WINDOW = 4;

function profile(track: CollectionTrack) {
  const folders = (track.description ?? '').split('/').slice(0, -1);
  const [collection, platformFolder] = folders;
  const sourcePlatform = collection === 'VGM Rips' || collection === 'vgmusic.com MIDI' ? platformFolder : collection;
  const gameFolder = folders.length > 1 ? folders.at(-1) : undefined;
  // A number or soundtrack disc is not a separate game.
  const game = track.game ?? (gameFolder && /^(?:disc|disk|cd)\s*\d+$|^\d+$/i.test(gameFolder)
    ? folders.at(-2) : gameFolder);
  return {
    track,
    game: game ? archiveGameKey(game) : undefined,
    platform: track.platform?.toLowerCase() ?? sourcePlatform?.toLowerCase(),
    family: formatsForExtension(track.ext)[0]?.family,
  };
}

// Keep the existing rounding in scores used by the weighted draw.
const tempoDistance = (candidate: number, target: number) => Math.abs(candidate - target) / target;

function tempoCost(previous: CollectionTrack, next: CollectionTrack): number {
  const { bpm } = previous;
  const nextBpm = next.bpm;
  if (!bpm || !nextBpm || bpm.min <= 0 || nextBpm.min <= 0) return 3.5;
  const reference = (bpm.min + bpm.max) / 2;
  const distance = distanceToTempoRange(reference, nextBpm, tempoDistance);
  return Math.min(0.35, distance) * 45;
}

/** Weighted draws from the best remaining candidates. Every returned song ID is unique. */
export function selectMagicTracks(candidates: readonly CollectionTrack[], count: number, anchor?: CollectionTrack,
  excluded: ReadonlySet<string> = new Set(), random: () => number = Math.random): CollectionTrack[] {
  const distinct = new Map<string, CollectionTrack>();
  for (const track of candidates) {
    if (track.playable && !track.unavailable && track.id !== anchor?.id && !excluded.has(track.id) && !distinct.has(track.id)) {
      distinct.set(track.id, track);
    }
  }
  const pool = [...distinct.values()].map(profile);
  // With sparse metadata, ties are common. Shuffle before ranking so the archive's file order never breaks ties.
  for (let i = pool.length - 1; i > 0; i--) {
    const other = Math.floor(random() * (i + 1));
    [pool[i], pool[other]] = [pool[other], pool[i]];
  }
  const games = new Map<string | undefined, number>();
  const platforms = new Map<string | undefined, number>();
  const families = new Map<string | undefined, number>();
  const chosen: CollectionTrack[] = [];
  let previous = anchor ? profile(anchor) : undefined;

  while (pool.length && chosen.length < count) {
    const ranked: { index: number; score: number }[] = [];
    for (const [index, { track, game, platform, family }] of pool.entries()) {
      let score = game ? (games.get(game) ?? 0) * 3 : 0;
      if (platform) score += (platforms.get(platform) ?? 0) * 0.65;
      if (family) score += (families.get(family) ?? 0) * 0.2;
      if (previous) {
        score += tempoCost(previous.track, track) + (1 - keyCompatibility(previous.track.key, track.key)) * 3.5;
        if (game && game === previous.game) score += 14;
        if (platform && platform === previous.platform) score += 2;
        else if (family && family === previous.family) score -= 0.75;
      }
      if (ranked.length === MAX_DRAW && ranked[MAX_DRAW - 1].score <= score) continue;
      ranked.push({ index, score });
      ranked.sort((a, b) => a.score - b.score);
      if (ranked.length > MAX_DRAW) ranked.pop();
    }
    const draw = ranked.filter(({ score }) => score <= ranked[0].score + SCORE_WINDOW);
    const [selected] = pool.splice(draw[Math.floor(random() * draw.length)].index, 1);
    chosen.push(selected.track);
    games.set(selected.game, (games.get(selected.game) ?? 0) + 1);
    platforms.set(selected.platform, (platforms.get(selected.platform) ?? 0) + 1);
    families.set(selected.family, (families.get(selected.family) ?? 0) + 1);
    previous = selected;
  }
  return chosen;
}
