/**
 * One role per channel for the whole song. A clear instrument vote takes precedence
 * over tentative NoteProfile estimates for otherwise unidentified parts.
 *
 * - MIDI: channel 10 is drums; otherwise the General MIDI family of the program most of the channel's notes use
 *   (piano, organ, guitar, brass...), or a note range that stays below C3 (absolute pitch is reliable in MIDI).
 * - Trackers: instrument names ("kick", "snare", "bass", "piano", "strings"...), when the composer wrote them. Tracker pitch depends
 *   on how each sample was recorded, so note range alone decides nothing there.
 * - Console chips: the voice type is fixed by the hardware (square, triangle, noise, FM, samples); a noise voice is
 *   percussion.
 */
import type { NoteProfile, RoleEstimate } from './note-profile';

export type ChannelRole =
  | 'drums' | 'percussion' | 'bass' | 'piano' | 'bells' | 'organ' | 'guitar' | 'strings'
  | 'choir' | 'brass' | 'reed' | 'flute' | 'lead' | 'pad' | 'fx' | 'ethnic';
/** Waveform when known, otherwise the decoder's hardware or synth family. */
export type VoiceWave = 'square' | 'triangle' | 'saw' | 'noise' | 'wavetable' | 'fm' | 'sample'
  | 'psg' | 'sid' | 'v2' | 'ay' | 'beeper';

/** Share of a channel's notes that must agree on one role. */
const AGREE = 0.7;
/** Fewer notes than this say nothing. */
const MIN_NOTES = 8;
/** MIDI note C3 (middle C is 60). */
const BASS_BELOW = 48;

// Tested in order: the first match wins ("bass drum" is drums, "bass guitar" is bass).
// Drum words also inside compact sample names ("Basskick", "D4SNA~26", "D4CYMB38").
const NAME_ROLES: [RegExp, ChannelRole][] = [
  [/(?:kick|snare|\bsn[ar]?\b|sna[\W\d]|hi-?hat|\bo?hh\b|\bc?hh\b|\bhats?\b|cymb|crash|\bride\b|\btoms?\b|tom\d|drums?|clap|\brim\b|rimshot|\bbd\b|\bsd\b|\b(?:808|909)\b)/i, 'drums'],
  [/\b(?:perc(?:ussion)?|cowbell|conga|bongo|shaker|tambo\w*|timpani|timp|wood ?block|agogo|taiko|triangle)\b/i, 'percussion'],
  [/\b(?:bass|bas|(?:sub|synth) ?bass|slap)\b/i, 'bass'],
  [/\b(?:piano|pno|e-?piano|epiano|rhodes|wurli\w*|clav\w*|(?:night ?)?harpsi\w*)\b/i, 'piano'],
  [/\b(?:organ|orgn|org|accordion|harmonium)\b/i, 'organ'],
  [/\b(?:bells?|glock\w*|vibra\w*|marimba|xylo\w*|celest\w*|chimes?|music ?box|kalimba)\b/i, 'bells'],
  [/\b(?:guitar|gtr|guit|dist(?:ortion)?|overdrive|acoustic|nylon|pluck|pwrcrd|power ?chord)\b/i, 'guitar'],
  [/\b(?:jaw ?harp|sitar|shamisen|koto|banjo)\b/i, 'ethnic'],
  [/\b(?:strings?|strngs?|str|str(?:ing)? ?sect(?:ion)?|violin|viola|cello|fiddle|harp|pizz\w*|ensemble|ens)\b/i, 'strings'],
  [/\b(?:choir|voice|vox|vocal|aah|ooh|sing\w*)\b/i, 'choir'],
  [/\b(?:brass(?: ?sect(?:ion)?)?|trumpet|trp|tpt|horns?|trombone|tbn|tuba)\b/i, 'brass'],
  [/\b(?:sax\w*|clarinet|clar|oboe|bassoon)\b/i, 'reed'],
  [/\b(?:flute|piccolo|recorder|pan ?pipes?|ocarina|whistle)\b/i, 'flute'],
  [/\b(?:pads?)\b/i, 'pad'],
  [/\b(?:lead|melody|mel|solo)\b/i, 'lead'],
  [/\b(?:s?fx|effects?|sweep|riser|zap)\b/i, 'fx'],
];

/** Role from an instrument name, or null when the name says nothing (most names are a single word or a greeting). */
export function roleFromName(name: string): ChannelRole | null {
  const n = name.replace(/[_.\-:]+/g, ' ').replace(/([a-z])(?=\d+\b)/gi, '$1 ');
  for (const [pattern, role] of NAME_ROLES) if (pattern.test(n)) return role;
  return null;
}

/** Instrument family of a General MIDI program (0..127). */
export function roleFromProgram(program: number): ChannelRole | null {
  if (!(program >= 0 && program <= 127)) return null;
  if (program === 47) return 'percussion'; // timpani
  if (program === 55) return 'fx'; // orchestra hit
  if (program >= 52 && program <= 54) return 'choir'; // choir aahs, voice oohs, synth voice
  const families: ChannelRole[] = [
    'piano', 'bells', 'organ', 'guitar', 'bass', 'strings', 'strings', 'brass',
    'reed', 'flute', 'lead', 'pad', 'fx', 'ethnic', 'percussion', 'fx',
  ];
  return families[program >> 3];
}

/** Chip voice type from the decoder's voice name, or null when the name does not tell. */
export function waveFromVoiceName(name: string, format?: string): VoiceWave | null {
  if (/^(?:square|pulse)\b/i.test(name)) return 'square';
  if (/^triangle\b/i.test(name)) return 'triangle';
  if (/^saw\b/i.test(name)) return 'saw';
  if (/^noise\b/i.test(name)) return 'noise';
  if (/^wave$/i.test(name)) return 'wavetable'; // Game Boy wave channel (numbered "Wave n" voices are other chips)
  if (/^fm\b/i.test(name)) return 'fm';
  if (/^(?:dmc|pcm|adpcm|dsp)\b/i.test(name)) return 'sample';
  if (/^PSG\b/i.test(name)) return 'psg';
  if (/^SID \d+$/i.test(name)) return 'sid';
  if (/^V2 \d+$/i.test(name)) return 'v2';
  if (format === 'AY' && /^Wave \d+$/i.test(name)) return 'ay';
  if (/^Beeper$/i.test(name)) return 'beeper';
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
    return this.classify().roles;
  }

  classify(profiles?: readonly NoteProfile[]) {
    const estimates = this.votes.map((votes, ch): RoleEstimate | null => {
      const n = this.notes[ch];
      if (n < MIN_NOTES) return null;
      let agreed: RoleEstimate | null = null;
      for (const [role, count] of votes) {
        if (count >= n * AGREE) agreed = { role, confidence: count / n };
      }
      // A pitched part that stays below C3 is the bass line, whatever instrument plays it.
      const low = this.pitched[ch] >= MIN_NOTES && this.low[ch] >= this.pitched[ch] * 0.85;
      if (low && agreed?.role !== 'drums' && agreed?.role !== 'percussion' && agreed?.role !== 'fx') {
        return { role: 'bass', confidence: this.low[ch] / this.pitched[ch] };
      }
      if (agreed) return agreed;
      // Do not turn conflicting named instruments into a single inferred role.
      if (votes.size > 1) return null;
      const estimate = profiles?.[ch]?.estimate(n);
      return estimate && (!votes.size || votes.has(estimate.role)) ? estimate : null;
    });
    return {
      roles: estimates.map(e => e?.role ?? null),
      roleConfidence: estimates.map(e => e?.confidence ?? 0),
    };
  }
}
