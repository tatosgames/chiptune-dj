export interface Step {
  text: string;
  targets: string[];
  library?: boolean;
  fallback?: string;
}

export const steps: readonly Step[] = [
  { text: 'Try the controls at your own pace.', targets: ['help'] },
  { text: 'Your music lives in the library.', targets: ['library'] },
  { text: 'Find tracks on your device or browse online.', targets: ['tabs'], library: true },
  {
    text: 'Preview, favorite or add a track here.',
    targets: ['track-actions', 'tabs'], library: true,
    fallback: 'Browse has more music to explore.',
  },
  {
    text: 'The queue sets what plays next.',
    targets: ['selection', 'track-actions', 'tabs'], library: true,
    fallback: 'Select tracks to build your queue.',
  },
  { text: 'Magic Mix picks tracks for you.', targets: ['magic-controls', 'magic'], library: true },
  { text: 'Play, pause or skip tracks here.', targets: ['transport'] },
  { text: 'BPM controls the speed of this track.', targets: ['tempo-panel', 'tempo'] },
  { text: 'The timeline lets you jump through the music.', targets: ['timeline'] },
  { text: 'Loop repeats a section until you turn it off.', targets: ['loop'] },
  {
    text: 'The meter mutes a channel and the headphones isolate it.',
    targets: ['channel', 'transport'],
    fallback: 'Some tracks let you mute or isolate channels.',
  },
  { text: 'Volume matching evens out loudness across tracks.', targets: ['normalize'] },
  { text: 'Auto DJ mixes in the next track automatically.', targets: ['auto'] },
  { text: 'Hold Auto DJ to choose a transition.', targets: ['transitions', 'auto'] },
  { text: 'With Auto DJ ready, Next starts the mix.', targets: ['next'] },
  { text: 'Tap ? to revisit the guide anytime.', targets: ['help'] },
];
