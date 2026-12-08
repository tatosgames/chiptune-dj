/**
 * Icons from Tabler Icons 3.55.0 (https://tabler.io/icons), MIT License, Copyright (c) 2020-2026 Paweł Kuna.
 * Instrument icons Tabler lacks come from Lucide 1.89.0 (https://lucide.dev, ISC License, same outline style) and
 * Material Design Icons 7.4.47 (https://pictogrammers.com, Pictogrammers Free License, filled); a few are drawn here
 * in the Tabler style. Only the icons the UI uses are vendored; licence texts in public/licenses/.
 */

const OUTLINE = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const FILLED = 'fill="currentColor"';
const FOLDER = '<path d="M3 7a2 2 0 0 1 2 -2h4l2 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2H5a2 2 0 0 1 -2 -2z"/>';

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
  folderNintendo: [OUTLINE, FOLDER + '<path d="M8 14h4m-2 -2v4m5 0h.01m2 -3h.01"/>'],
  folderSega: [OUTLINE, FOLDER + '<path d="M13 11l-4 4h5l-3 3"/>'],
  folderComputer: [OUTLINE, FOLDER + '<path d="M8 12l3 2.5L8 17m5 0h3"/>'],
  folderMidi: [OUTLINE, FOLDER + '<path d="M12 16v-5l4 1"/><ellipse cx="10.5" cy="16" rx="1.5" ry="1"/>'],
  folderTracker: [OUTLINE, FOLDER + '<path d="M7 15h2l2 -3l2 5l2 -3h2"/>'],
  folderMixed: [OUTLINE, FOLDER + '<path d="M8 12h8m-8 3h8m-8 3h8"/>'],
  eye: [OUTLINE, '<path d="M3 12s3.5 -6 9 -6s9 6 9 6s-3.5 6 -9 6s-9 -6 -9 -6z"/><circle cx="12" cy="12" r="2"/>'],
  eyeOff: [OUTLINE, '<path d="M3 3l18 18m-11.7 -11.7a2 2 0 0 0 2.7 2.7m-6 -5.3A16 16 0 0 0 3 12s3.5 6 9 6a9 9 0 0 0 4.7 -1.3M9.3 6.5A9 9 0 0 1 12 6c5.5 0 9 6 9 6a15 15 0 0 1 -2 2.6"/>'],
  autoDj: [OUTLINE, '<path d="M16 3.937a9 9 0 1 0 5 8.063"/><path d="M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M19 4a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M20 4l-3.5 10l-2.5 2"/>'],  // outline/vinyl
  refresh: [OUTLINE, '<path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4"/><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"/>'], // outline/refresh
  download: [OUTLINE, '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2"/><path d="M7 11l5 5l5 -5"/><path d="M12 4l0 12"/>'], // outline/download
  importFile: [OUTLINE, '<path d="M5 16v4h14v-4M12 4v11m-4-4 4 4 4-4"/>'],
  exportFile: [OUTLINE, '<path d="M5 16v4h14v-4M12 15V4m-4 4 4-4 4 4"/>'],
  search: [OUTLINE, '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m16 16 4 4"/>'],
  more: [OUTLINE, '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'],
  metronome: [OUTLINE, '<path d="M9 4h6l4 15H5L9 4Zm3 12 6-8"/><circle cx="12" cy="16" r=".7"/>'],
  check: [OUTLINE, '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/><path d="M9 12l2 2l4 -4"/>'], // outline/circle-check
  alert: [OUTLINE, '<path d="M12 9v4"/><path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0"/><path d="M12 16h.01"/>'], // outline/alert-triangle
  roleDrums: [OUTLINE, '<path d="m2 2 8 8"/><path d="m22 2-8 8"/><ellipse cx="12" cy="9" rx="10" ry="5"/><path d="M7 13.4v7.9"/><path d="M12 14v8"/><path d="M17 13.4v7.9"/><path d="M2 9v8a10 5 0 0 0 20 0V9"/>'], // Lucide drum
  roleGuitar: [OUTLINE, '<path d="m12.172 11.828 4.242-4.242"/><path d="M16.414 7.586A2 2 0 0 0 17 6.172V5a2 2 0 0 1 1.177-1.823L20.59 2.09a1 1 0 0 1 1.32 1.32l-1.088 2.412A2 2 0 0 1 19 7h-1a2 2 0 0 0-1.586.586"/><path d="m6 16 2 2"/><path d="M8.23 9.85a3 3 0 0 1 1.28-1.454 1 1 0 0 1 1.496.815 4 4 0 0 0 3.783 3.783 1 1 0 0 1 .815 1.496 3 3 0 0 1-1.454 1.28l-.92.38A2 2 0 0 0 12 18a4 4 0 0 1-4 4 6 6 0 0 1-6-6 4 4 0 0 1 4-4 2 2 0 0 0 1.85-1.23z"/>'], // Lucide guitar-electric
  rolePiano: [OUTLINE, '<path d="M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10"/><path d="M9 19v-6"/><path d="M8 5v8h2v-8"/><path d="M15 19v-6"/><path d="M14 5v8h2v-8"/>'], // outline/piano
  roleBells: [OUTLINE, '<path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6"/><path d="M9 17v1a3 3 0 0 0 6 0v-1"/>'], // outline/bell
  roleOrgan: [OUTLINE, '<path d="M3 21h18"/><path d="M4.5 8h3v8l-1.5 2l-1.5 -2z"/><path d="M10.5 3h3v13l-1.5 2l-1.5 -2z"/><path d="M16.5 6h3v10l-1.5 2l-1.5 -2z"/><path d="M6 18v3"/><path d="M12 18v3"/><path d="M18 18v3"/>'], // drawn: organ pipes
  roleFlute: [OUTLINE, '<path d="M3.5 21.5l-1 -1l16 -16l2 2l-16 16z"/><path d="M17 3.5l3.5 3.5"/><path d="M8.5 15.5h.01"/><path d="M11 13h.01"/><path d="M13.5 10.5h.01"/>'], // drawn: flute
  roleLead: [OUTLINE, '<path d="M3 12h5l4 8v-16l4 8h5"/>'], // outline/wave-saw-tool (synth lead)
  rolePad: [OUTLINE, '<path d="M12 4l-8 4l8 4l8 -4l-8 -4"/><path d="M4 12l8 4l8 -4"/><path d="M4 16l8 4l8 -4"/>'], // outline/stack-2
  roleFx: [OUTLINE, '<path d="M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6"/>'], // outline/sparkles
  roleEthnic: [OUTLINE, '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M11.5 3a17 17 0 0 0 0 18"/><path d="M12.5 3a17 17 0 0 1 0 18"/>'], // outline/world
  roleBass: [FILLED, '<path d="M18.5 5A1.5 1.5 0 1 1 17 6.5A1.5 1.5 0 0 1 18.5 5M18.5 11A1.5 1.5 0 1 1 17 12.5A1.5 1.5 0 0 1 18.5 11M10 4A5 5 0 0 0 5 9V10A2 2 0 1 0 7.18 8A3 3 0 0 1 10 6A4 4 0 0 1 14 10C14 13.59 11.77 16.19 7 18.2L7.76 20.04C13.31 17.72 16 14.43 16 10A6 6 0 0 0 10 4Z"/>'], // MDI music-clef-bass
  roleStrings: [FILLED, '<path d="M11,2A1,1 0 0,0 10,3V5L10,9A0.5,0.5 0 0,0 10.5,9.5H12A0.5,0.5 0 0,1 12.5,10A0.5,0.5 0 0,1 12,10.5H10.5C9.73,10.5 9,9.77 9,9V5.16C7.27,5.6 6,7.13 6,9V10.5A2.5,2.5 0 0,1 8.5,13A2.5,2.5 0 0,1 6,15.5V17C6,19.77 8.23,22 11,22H13C15.77,22 18,19.77 18,17V15.5A2.5,2.5 0 0,1 15.5,13A2.5,2.5 0 0,1 18,10.5V9C18,6.78 16.22,5 14,5V3A1,1 0 0,0 13,2H11M10.75,16.5H13.25L12.75,20H11.25L10.75,16.5Z"/>'], // MDI violin
  roleBrass: [FILLED, '<path d="M22 6C21 11 15 11 15 11H4C3 11 2 10 2 10H1V14H2C2 14 3 13 4 13H4.3C4.1 13.3 4 13.6 4 14V16C4 17.1 4.9 18 6 18H7V19H9V18H10V19H12V18H13V19H15V18H16C17.1 18 18 17.1 18 16V14C18 13.9 18 13.7 17.9 13.6C19.6 14.2 21.4 15.4 22 18H23V6H22M6 16.5C5.7 16.5 5.5 16.3 5.5 16V14C5.5 13.7 5.7 13.5 6 13.5H7V16.5H6M9 16.5V13.5H10V16.5H9M12 16.5V13.5H13V16.5H12M16.5 16C16.5 16.3 16.3 16.5 16 16.5H15V13.5H16C16.3 13.5 16.5 13.7 16.5 14V16M9 10H7V9H9V10M12 10H10V9H12V10M15 10H13V9H15V10Z"/>'], // MDI trumpet
  roleReed: [FILLED, '<path d="M4,2A1,1 0 0,0 3,3A1,1 0 0,0 4,4A3,3 0 0,1 7,7V8.66L7,15.5C7,19.1 9.9,22 13.5,22C17.1,22 20,19.1 20,15.5V13A1,1 0 0,0 21,12A1,1 0 0,0 20,11H14A1,1 0 0,0 13,12A1,1 0 0,0 14,13V15A1,1 0 0,1 13,16A1,1 0 0,1 12,15V11A1,1 0 0,0 13,10A1,1 0 0,0 12,9V8A1,1 0 0,0 13,7A1,1 0 0,0 12,6V5.5A3.5,3.5 0 0,0 8.5,2H4Z"/>'], // MDI saxophone
  roleChoir: [FILLED, '<path d="M9,5A4,4 0 0,1 13,9A4,4 0 0,1 9,13A4,4 0 0,1 5,9A4,4 0 0,1 9,5M9,15C11.67,15 17,16.34 17,19V21H1V19C1,16.34 6.33,15 9,15M16.76,5.36C18.78,7.56 18.78,10.61 16.76,12.63L15.08,10.94C15.92,9.76 15.92,8.23 15.08,7.05L16.76,5.36M20.07,2C24,6.05 23.97,12.11 20.07,16L18.44,14.37C21.21,11.19 21.21,6.65 18.44,3.63L20.07,2Z"/>'], // MDI account-voice
  rolePercussion: [FILLED, '<path d="M11.5 2H10.5V6.2C10.4 6.3 10.3 6.3 10.2 6.5L2.1 20.7C1.8 21.3 2.2 22 2.9 22H16V20H4.8L11 9.2L16.7 19.2L18.4 18.2L11.8 6.4L11.5 6.1V2M21 6H20V18L19.5 22H21.5L21 18V6Z"/>'], // MDI instrument-triangle
  clearQueue: [OUTLINE, '<path d="M4 7l16 0"/><path d="M10 11l0 6"/><path d="M14 11l0 6"/><path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12"/><path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3"/>'], // outline/trash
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
