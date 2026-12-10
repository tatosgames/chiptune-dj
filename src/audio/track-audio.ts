export interface TrackAudio {
  data: ArrayBuffer;
  companions?: Record<string, ArrayBuffer>;
}

export function trackAudioByteLength({ data, companions }: TrackAudio): number {
  return Object.values(companions ?? {}).reduce((total, buffer) => total + buffer.byteLength, data.byteLength);
}

export function collectTrackAudioBuffers({ data, companions }: TrackAudio, buffers: Set<ArrayBuffer>): void {
  buffers.add(data);
  if (companions) for (const buffer of Object.values(companions)) buffers.add(buffer);
}

export interface TrackAudioSource {
  getData(priority?: RequestPriority): Promise<ArrayBuffer>;
  getCompanions?(priority?: RequestPriority): Promise<Record<string, ArrayBuffer>>;
  /** Shared preparation may fetch both audio and companions in one scheduled job. */
  getAudio?(priority: RequestPriority, signal?: AbortSignal): Promise<[TrackAudio['data'], TrackAudio['companions']]>;
  /** Checks whether the complete track is readable without a remote request. */
  availableOffline?(): boolean | Promise<boolean>;
}

export async function readTrackAudio(source: TrackAudioSource, priority: RequestPriority, signal?: AbortSignal): Promise<TrackAudio> {
  signal?.throwIfAborted();
  const [data, companions] = await (source.getAudio?.(priority, signal) ??
    Promise.all([source.getData(priority), source.getCompanions?.(priority)]));
  signal?.throwIfAborted();
  return { data, companions };
}

export function trackAudioAvailableOffline(track: Pick<TrackAudioSource, 'availableOffline'> & { source: string }): boolean | Promise<boolean> {
  return track.availableOffline?.() ?? track.source === 'local';
}
