import type { CollectionTrack } from './collection';
import { selectMagicTracks } from './magic-selection';

export interface MagicSelectionRequest {
  candidates: readonly CollectionTrack[];
  count: number;
  anchor?: CollectionTrack;
  excluded: ReadonlySet<string>;
}

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = ({ data }: MessageEvent<MagicSelectionRequest>) => {
  const { candidates, count, anchor, excluded } = data;
  scope.postMessage(selectMagicTracks(candidates, count, anchor, excluded));
};
