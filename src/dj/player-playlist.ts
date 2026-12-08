export function positionPlaylist<T extends { id: string }>(tracks: T[], current: T | null, afterId?: string): {
  tracks: T[];
  index: number;
} {
  const index = current ? tracks.findIndex((track) => track.id === current.id) : -1;
  if (!current || index >= 0) return { tracks, index };

  const position = afterId ? tracks.findIndex((track) => track.id === afterId) + 1 : 0;
  return {
    tracks: [...tracks.slice(0, position), current, ...tracks.slice(position)],
    index: position,
  };
}
