import { describe, expect, it, vi } from 'vitest';
import { readTrackAudio, trackAudioAvailableOffline, type TrackAudioSource } from '../src/audio/track-audio';

describe('shared track audio reads', () => {
  it('uses the scheduled source without starting standalone reads', async () => {
    const data = new ArrayBuffer(8);
    const companions = { 'bank.pdx': new ArrayBuffer(4) };
    const signal = new AbortController().signal;
    const getAudio = vi.fn<NonNullable<TrackAudioSource['getAudio']>>().mockResolvedValue([data, companions]);
    const getData = vi.fn();
    const getCompanions = vi.fn();
    await expect(readTrackAudio({ getAudio, getData, getCompanions }, 'high', signal)).resolves.toEqual({ data, companions });
    expect(getAudio).toHaveBeenCalledWith('high', signal);
    expect(getData).not.toHaveBeenCalled();
    expect(getCompanions).not.toHaveBeenCalled();
  });

  it('rejects before and after a standalone read when its caller cancels', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const getData = vi.fn(async () => new ArrayBuffer(8));
    await expect(readTrackAudio({ getData }, 'low', cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(getData).not.toHaveBeenCalled();

    const reading = new AbortController();
    const pending = readTrackAudio({ getData }, 'low', reading.signal);
    reading.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(getData).toHaveBeenCalledOnce();
  });

  it('uses verified offline availability ahead of the local default', async () => {
    expect(trackAudioAvailableOffline({ source: 'local' })).toBe(true);
    expect(trackAudioAvailableOffline({ source: 'online' })).toBe(false);
    expect(trackAudioAvailableOffline({ source: 'local', availableOffline: () => false })).toBe(false);
    await expect(trackAudioAvailableOffline({ source: 'online', availableOffline: async () => true })).resolves.toBe(true);
  });
});
