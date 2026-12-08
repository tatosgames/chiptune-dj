/**
 * What each channel plays, shown as an icon on its strip. One fixed answer per channel for the whole song, and only
 * when the file says so clearly: a channel without enough evidence gets no role rather than a guess.
 *
 * - MIDI: channel 10 is drums; otherwise the General MIDI program most of the channel's notes use, or a note range
 *   that stays below C3 (absolute pitch is reliable in MIDI).
 * - Trackers: instrument names ("kick", "snare", "bass", "pad"...), which most composers write. Tracker pitch depends
 *   on how each sample was recorded, so note range alone decides nothing there.
 * - Console chips: the voice type is fixed by the hardware (square, triangle, noise, FM, samples); a noise voice is
 *   percussion.
 */
export type ChannelRole = 'drums' | 'bass' | 'lead' | 'pad';
export type VoiceWave = 'square' | 'triangle' | 'saw' | 'noise' | 'wavetable' | 'fm' | 'sample';

/** Share of a channel's notes that must agree on one role. */
const AGREE = 0.7;
/** Fewer notes than this say nothing. */
const MIN_NOTES = 8;
/** MIDI note C3 (middle C is 60). */
const BASS_BELOW = 48;

// Drum words also inside compact sample names ("Basskick", "D4SNA~26", "D4CYMB38").
const DRUM_NAME = /(?:kick|snare|\bsn[ar]?\b|sna[\W\d]|hi-?hat|\bo?hh\b|\bc?hh\b|\bhats?\b|cymb|crash|\bride\b|\btoms?\b|tom\d|drums?|\bperc|clap|\brim\b|rimshot|cowbell|conga|bongo|shaker|tambo|\bbd\b|\bsd\b|\b(?:808|909)\b)/i;
const BASS_NAME = /\b(?:bass|bas|sub ?bass|slap)\b/i;
const LEAD_NAME = /\b(?:lead|melody|mel|solo)\b/i;
const PAD_NAME = /\b(?:pads?|strings?|strngs?|str|choir|ensemble|ens|aah|ooh)\b/i;

/** Role from an instrument name, or null when the name says nothing (most names are a single word or a greeting). */
export function roleFromName(name: string): ChannelRole | null {
  const n = name.replace(/[_.\-:]+/g, ' ');
  if (DRUM_NAME.test(n)) return 'drums';
  if (BASS_NAME.test(n)) return 'bass';
  if (PAD_NAME.test(n)) return 'pad';
  if (LEAD_NAME.test(n)) return 'lead';
  return null;
}

/** Role from a General MIDI program (0..127), for the families whose job in a mix is clear. */
export function roleFromProgram(program: number): ChannelRole | null {
  if (program >= 32 && program <= 39) return 'bass'; // acoustic, electric, fretless, slap and synth basses
  if (program >= 80 && program <= 87) return 'lead'; // synth leads
  if (program >= 88 && program <= 95) return 'pad'; // synth pads
  if (program >= 48 && program <= 54) return 'pad'; // string ensembles, synth strings, choir
  return null;
}

/** Chip voice type from the decoder's voice name, or null when the name does not tell. */
export function waveFromVoiceName(name: string): VoiceWave | null {
  if (/^(?:square|pulse)\b/i.test(name)) return 'square';
  if (/^triangle\b/i.test(name)) return 'triangle';
  if (/^saw\b/i.test(name)) return 'saw';
  if (/^noise\b/i.test(name)) return 'noise';
  if (/^wave$/i.test(name)) return 'wavetable'; // Game Boy wave channel (numbered "Wave n" voices are other chips)
  if (/^fm\b/i.test(name)) return 'fm';
  if (/^(?:dmc|pcm|adpcm|dsp)\b/i.test(name)) return 'sample';
  return null;
}

export function roleFromWave(wave: VoiceWave | null): ChannelRole | null {
  return wave === 'noise' ? 'drums' : null;
}

/** Counts per channel how many notes point at each role, then keeps the roles a clear majority agrees on. */
export class RoleTally {
  private readonly votes: Map<ChannelRole, number>[];
  private readonly notes: number[];
  private readonly low: number[];
  private readonly pitched: number[];

  constructor(readonly channels: number) {
    this.votes = Array.from({ length: channels }, () => new Map());
    this.notes = new Array(channels).fill(0);
    this.low = new Array(channels).fill(0);
    this.pitched = new Array(channels).fill(0);
  }

  /** One note on a channel: the role its instrument suggests, and its absolute MIDI pitch when that is meaningful. */
  note(channel: number, role: ChannelRole | null, midiPitch?: number): void {
    if (channel < 0 || channel >= this.channels) return;
    this.notes[channel]++;
    if (role) this.votes[channel].set(role, (this.votes[channel].get(role) ?? 0) + 1);
    if (midiPitch !== undefined) {
      this.pitched[channel]++;
      if (midiPitch < BASS_BELOW) this.low[channel]++;
    }
  }

  roles(): (ChannelRole | null)[] {
    return this.votes.map((votes, ch) => {
      const n = this.notes[ch];
      if (n < MIN_NOTES) return null;
      for (const [role, count] of votes) if (count >= n * AGREE) return role;
      if (this.pitched[ch] >= MIN_NOTES && this.low[ch] >= this.pitched[ch] * 0.85) return 'bass';
      return null;
    });
  }
}
