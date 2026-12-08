/**
 * Icons from Tabler Icons 3.55.0 (https://tabler.io/icons), MIT License, Copyright (c) 2020-2026 Paweł Kuna.
 * Only the icons the UI uses are vendored here; licence text in public/licenses/tabler-icons.txt.
 */

const OUTLINE = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const FILLED = 'fill="currentColor"';

const ICONS = {
  volumeMatch: [OUTLINE, '<path d="M15 8a5 5 0 0 1 0 8"/><path d="M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5"/>'], // outline/volume-2
  transitionAuto: [OUTLINE, '<path d="M6 21l15 -15l-3 -3l-15 15l3 3"/><path d="M15 6l3 3"/><path d="M9 3a2 2 0 0 0 2 2a2 2 0 0 0 -2 2a2 2 0 0 0 -2 -2a2 2 0 0 0 2 -2"/><path d="M19 13a2 2 0 0 0 2 2a2 2 0 0 0 -2 2a2 2 0 0 0 -2 -2a2 2 0 0 0 2 -2"/>'], // outline/wand
  transitionFade: [OUTLINE, '<path d="M8 9.5a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0 -13 0"/><path d="M3 14.5a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0 -13 0"/>'], // outline/blend-mode
  transitionFilter: [OUTLINE, '<path d="M4 4h16v2.172a2 2 0 0 1 -.586 1.414l-4.414 4.414v7l-6 2v-8.5l-4.48 -4.928a2 2 0 0 1 -.52 -1.345v-2.227"/>'], // outline/filter
  transitionEcho: [OUTLINE, '<path d="M3 7c3 -2 6 -2 9 0s6 2 9 0"/><path d="M3 17c3 -2 6 -2 9 0s6 2 9 0"/><path d="M3 12c3 -2 6 -2 9 0s6 2 9 0"/>'], // outline/ripple
  transitionCut: [OUTLINE, '<path d="M3 7a3 3 0 1 0 6 0a3 3 0 1 0 -6 0"/><path d="M3 17a3 3 0 1 0 6 0a3 3 0 1 0 -6 0"/><path d="M8.6 8.6l10.4 10.4"/><path d="M8.6 15.4l10.4 -10.4"/>'], // outline/scissors
  transitionSwap: [OUTLINE, '<path d="M7 10h14l-4 -4"/><path d="M17 14h-14l4 4"/>'], // outline/arrows-exchange
  play: [FILLED, '<path d="M6 4v16a1 1 0 0 0 1.524 .852l13 -8a1 1 0 0 0 0 -1.704l-13 -8a1 1 0 0 0 -1.524 .852z"/>'],  // filled/player-play
  pause: [FILLED, '<path d="M9 4h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h2a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2z"/><path d="M17 4h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h2a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2z"/>'],  // filled/player-pause
  prev: [FILLED, '<path d="M19.496 4.136l-12 7a1 1 0 0 0 0 1.728l12 7a1 1 0 0 0 1.504 -.864v-14a1 1 0 0 0 -1.504 -.864z"/><path d="M4 4a1 1 0 0 1 .993 .883l.007 .117v14a1 1 0 0 1 -1.993 .117l-.007 -.117v-14a1 1 0 0 1 1 -1z"/>'],  // filled/player-skip-back
  next: [FILLED, '<path d="M3 5v14a1 1 0 0 0 1.504 .864l12 -7a1 1 0 0 0 0 -1.728l-12 -7a1 1 0 0 0 -1.504 .864z"/><path d="M20 4a1 1 0 0 1 .993 .883l.007 .117v14a1 1 0 0 1 -1.993 .117l-.007 -.117v-14a1 1 0 0 1 1 -1z"/>'],  // filled/player-skip-forward
  patternBack: [OUTLINE, '<path d="M15 6l-6 6l6 6"/>'],  // outline/chevron-left
  patternForward: [OUTLINE, '<path d="M9 6l6 6l-6 6"/>'],  // outline/chevron-right
  loop: [OUTLINE, '<path d="M4 12v-3a3 3 0 0 1 3 -3h13m-3 -3l3 3l-3 3"/><path d="M20 12v3a3 3 0 0 1 -3 3h-13m3 3l-3 -3l3 -3"/>'],  // outline/repeat
  solo: [OUTLINE, '<path d="M4 15a2 2 0 0 1 2 -2h1a2 2 0 0 1 2 2v3a2 2 0 0 1 -2 2h-1a2 2 0 0 1 -2 -2l0 -3"/><path d="M15 15a2 2 0 0 1 2 -2h1a2 2 0 0 1 2 2v3a2 2 0 0 1 -2 2h-1a2 2 0 0 1 -2 -2l0 -3"/><path d="M4 15v-3a8 8 0 0 1 16 0v3"/>'],  // outline/headphones
  remove: [OUTLINE, '<path d="M18 6l-12 12"/><path d="M6 6l12 12"/>'],  // outline/x
  add: [OUTLINE, '<path d="M12 5l0 14"/><path d="M5 12l14 0"/>'],  // outline/plus
  queueAdd: [OUTLINE, '<path d="M19 8h-14"/><path d="M5 12h9"/><path d="M11 16h-6"/><path d="M15 16h6"/><path d="M18 13v6"/>'], // outline/playlist-add
  queueReplace: [OUTLINE, '<path d="M3 4a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4"/><path d="M15 16a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4"/><path d="M21 11v-3a2 2 0 0 0 -2 -2h-6l3 3m0 -6l-3 3"/><path d="M3 13v3a2 2 0 0 0 2 2h6l-3 -3m0 6l3 -3"/>'], // outline/replace
  library: [OUTLINE, '<path d="M4 20v-16h4v16zm7 0v-16h3v16zm5 -14l3 -1l4 14l-3 1z"/>'],
  autoDj: [OUTLINE, '<path d="M16 3.937a9 9 0 1 0 5 8.063"/><path d="M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M19 4a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M20 4l-3.5 10l-2.5 2"/>'],  // outline/vinyl
  refresh: [OUTLINE, '<path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4"/><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"/>'], // outline/refresh
  download: [OUTLINE, '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2"/><path d="M7 11l5 5l5 -5"/><path d="M12 4l0 12"/>'], // outline/download
  check: [OUTLINE, '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/><path d="M9 12l2 2l4 -4"/>'], // outline/circle-check
  alert: [OUTLINE, '<path d="M12 9v4"/><path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0"/><path d="M12 16h.01"/>'], // outline/alert-triangle
  roleDrums: [OUTLINE, '<path d="M5 6a7 3 0 1 0 14 0a7 3 0 1 0 -14 0"/><path d="M5 6v12c0 1.657 3.134 3 7 3s7 -1.343 7 -3v-12"/>'], // outline/cylinder
  roleBass: [OUTLINE, '<path d="M16 18.5c2 -2.5 4 -6.5 4 -10.5c0 -2.946 -2.084 -4.157 -4.204 -4.654c-.864 -.23 -2.13 -.346 -3.796 -.346c-1.667 0 -2.932 .115 -3.796 .346c-2.12 .497 -4.204 1.708 -4.204 4.654c0 3.312 2 8 4 10.5c.297 .37 .618 .731 .963 1.081l.354 .347a3.9 3.9 0 0 0 5.364 0a14.05 14.05 0 0 0 1.319 -1.428"/>'], // outline/guitar-pick
  roleLead: [OUTLINE, '<path d="M15 12.9a5 5 0 1 0 -3.902 -3.9"/><path d="M15 12.9l-3.902 -3.899l-7.513 8.584a2 2 0 1 0 2.827 2.83l8.588 -7.515"/>'], // outline/microphone-2
  rolePad: [OUTLINE, '<path d="M12 4l-8 4l8 4l8 -4l-8 -4"/><path d="M4 12l8 4l8 -4"/><path d="M4 16l8 4l8 -4"/>'], // outline/stack-2
  waveSquare: [OUTLINE, '<path d="M3 12h5v8h4v-16h4v8h5"/>'], // outline/wave-square
  waveSaw: [OUTLINE, '<path d="M3 12h5l4 8v-16l4 8h5"/>'], // outline/wave-saw-tool
  waveSine: [OUTLINE, '<path d="M21 12h-2c-.894 0 -1.662 -.857 -1.761 -2c-.296 -3.45 -.749 -6 -2.749 -6s-2.5 3.582 -2.5 8s-.5 8 -2.5 8s-2.452 -2.547 -2.749 -6c-.1 -1.147 -.867 -2 -1.763 -2h-2"/>'], // outline/wave-sine
  waveTriangle: [OUTLINE, '<path d="M3 12h2l4 -8l6 16l4 -8h2"/>'], // drawn in the style of outline/wave-saw-tool (Tabler has no triangle wave)
  waveNoise: [OUTLINE, '<path d="M3.5 9.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M8.5 4.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M8.5 14.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M3.5 19.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M13.5 9.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M18.5 4.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M13.5 19.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M18.5 14.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/>'], // outline/grain
  waveSample: [OUTLINE, '<path d="M4 10.5v3"/><path d="M8 7v10"/><path d="M12 8v8"/><path d="M16 4v16"/><path d="M20 10v4"/>'], // outline/waveform
} as const;

export type IconName = keyof typeof ICONS;

/** Returns an inline SVG icon (24x24 viewBox, sized by CSS, colour from currentColor), hidden from screen readers. */
export function icon(name: IconName): SVGSVGElement {
  const [attrs, body] = ICONS[name];
  const t = document.createElement('template');
  t.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="icon" aria-hidden="true" focusable="false" ${attrs}>${body}</svg>`;
  return t.content.firstElementChild as SVGSVGElement;
}
