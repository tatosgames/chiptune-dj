import type { CollectionTrack } from '../library/collection';
import { camelotLabel, keyColor, keyCompatibility, keyName } from '../dj/key';
import { bpmNumber, button, el, setPressed } from './library-dom';

interface MagicMixRow {
  position: number;
  playing: boolean;
  played: boolean;
  ready: boolean;
  offline: boolean;
  replace: boolean;
}

export interface LibraryTrackRow {
  track: CollectionTrack;
  liked: boolean;
  selected: boolean;
  previewing: boolean;
  available: boolean;
  aliases?: CollectionTrack[];
  importing: boolean;
  magic?: MagicMixRow;
}

interface TrackRowHandlers {
  onLike(track: CollectionTrack): void;
  onSelect(track: CollectionTrack): void;
  onPreview(track: CollectionTrack): void;
  onStopPreview(): void;
  onOnlineImport(track: CollectionTrack): void;
  onMagicMix?(action: 'replace', id: string): void;
}

function tempoLabel(track: CollectionTrack): string {
  if (!track.bpm) return '';
  const min = bpmNumber.format(track.bpm.min);
  const max = bpmNumber.format(track.bpm.max);
  return `${track.estimated ? '≈ ' : ''}${min === max ? min : `${min}-${max}`} BPM`;
}

function httpsLink(value?: string): URL | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return url;
  } catch {
    return;
  }
}

/** Camelot code on the key's wheel colour; outlined when it mixes harmonically with the playing track. */
function keyChip(key: number, ref: number | null | undefined): HTMLElement {
  const chip = el('span', 'library-track-key', camelotLabel(key));
  chip.style.setProperty('--key-color', keyColor(key));
  const harmonic = ref !== null && ref !== undefined && keyCompatibility(ref, key) >= 0.9;
  chip.classList.toggle('is-harmonic', harmonic);
  chip.title = `${keyName(key)}${harmonic ? ', mixes harmonically with the playing track' : ''}`;
  return chip;
}

export function renderLibraryTrackRow(
  row: LibraryTrackRow, referenceKey: number | null | undefined, handlers: TrackRowHandlers,
): HTMLLIElement {
  const { track, liked, selected, previewing, available, aliases, importing, magic } = row;
  const item = el('li', 'library-track');
  item.classList.toggle('is-selected', selected);
  item.classList.toggle('is-previewing', previewing);
  item.classList.toggle('is-magic-playing', !!magic?.playing);
  if (magic?.playing) item.setAttribute('aria-current', 'true');
  const swipeIndicator = el('span', 'library-swipe-icon');
  swipeIndicator.setAttribute('aria-hidden', 'true');
  const face = el('div', 'library-track-face');
  const content = el('div', 'library-track-content');
  const title = el('strong', 'library-track-title', track.name);
  const metadata = el('div', 'library-track-meta');
  metadata.append(el('span', 'library-track-platform', track.platform ?? track.ext));
  if (track.game && track.game !== track.name && !track.name.startsWith(`${track.game} — `)) {
    metadata.append(el('span', 'library-track-game', track.game));
  }
  if (track.ext && track.platform) metadata.append(el('span', 'library-track-format', track.ext));
  const tempo = tempoLabel(track);
  if (tempo) metadata.append(el('span', 'library-track-bpm', tempo));
  if (track.key !== undefined) metadata.append(keyChip(track.key, referenceKey));
  if (magic) {
    const status = [
      magic.playing ? 'Playing' : magic.played ? 'Played' : '',
      magic.offline ? 'Offline' : magic.ready ? 'Ready' : '',
    ].filter(Boolean).join(' · ');
    if (status) metadata.append(el('span', 'library-magic-track-status', status));
  }
  const publicPage = httpsLink(track.page);
  if (publicPage) {
    const link = el('a', 'library-track-source', 'source');
    link.href = publicPage.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', `Source page of ${track.name}`);
    metadata.append(link);
  }
  if (magic) {
    const heading = el('div', 'library-magic-track-heading');
    const position = el('span', 'library-magic-track-position', String(magic.position).padStart(2, '0'));
    position.setAttribute('aria-hidden', 'true');
    heading.append(position, title);
    content.append(heading);
  } else content.append(title);
  content.append(metadata);
  const canPlay = !track.unavailable && track.playable && (available || !!publicPage);
  if (!canPlay) {
    const reason = track.description ?? (!available && track.source !== 'online'
      ? 'File unavailable' : !track.playable ? 'Playback unsupported' : 'Import unavailable');
    content.append(el('small', 'library-track-note', reason));
  }

  const actions = el('div', 'library-track-actions');
  const play = button(previewing ? `Stop preview of ${track.name}` : `Preview ${track.name}`, 'library-track-action', previewing ? 'pause' : 'play');
  play.dataset.libraryFocus = `preview:${track.id}`;
  play.disabled = !canPlay;
  play.onclick = () => previewing ? handlers.onStopPreview() : handlers.onPreview(track);
  const heart = button(liked ? `Remove ${track.name} from favorites` : `Add ${track.name} to favorites`, 'library-track-action library-like', 'heart');
  heart.dataset.libraryFocus = `like:${track.id}`;
  setPressed(heart, liked);
  const glyph = heart.querySelector('.library-heart');
  if (glyph && liked) glyph.textContent = '♥';
  heart.onclick = () => handlers.onLike(track);
  actions.append(play, heart);
  let swipeSelect: (() => void) | undefined;
  if (magic) {
    const replace = button(`Replace ${track.name}`, 'library-track-action', 'queueReplace');
    replace.disabled = !magic.replace;
    replace.title = 'Replace track';
    replace.dataset.libraryFocus = `replace:${track.id}`;
    replace.onclick = () => handlers.onMagicMix?.('replace', track.id);
    actions.append(replace);
  } else {
    // An online track not yet on this device: + saves it here and adds it to the queue in one go.
    const fetchAndQueue = canPlay && !available && track.source === 'online';
    const select = fetchAndQueue
      ? button(`Download and add ${track.name} to the queue`, 'library-track-action library-select library-fetch', 'add')
      : button(selected ? `Deselect ${track.name}` : `Select ${track.name}`, 'library-track-action library-select', selected ? 'check' : 'add');
    select.dataset.libraryFocus = `select:${track.id}`;
    if (fetchAndQueue) {
      select.disabled = importing;
      select.classList.toggle('is-busy', importing);
      select.setAttribute('aria-busy', String(importing));
      select.onclick = () => handlers.onOnlineImport(track);
    } else {
      select.disabled = !canPlay || !available;
      setPressed(select, selected);
      select.onclick = () => handlers.onSelect(track);
    }
    if (!select.disabled) swipeSelect = () => select.click();
    actions.append(select);
  }
  face.append(content, actions);

  item.append(swipeIndicator, face);
  if (aliases?.length) {
    const alternatives = el('details', 'library-track-aliases');
    alternatives.append(el('summary', '', aliases.length === 1
      ? '1 alternate path' : `${aliases.length.toLocaleString('en')} alternate paths`));
    const paths = el('ul');
    for (const alias of aliases) paths.append(el('li', '', alias.description ?? alias.name));
    alternatives.append(paths);
    item.append(alternatives);
  }
  bindSwipe(item, face, swipeIndicator, () => heart.click(), swipeSelect);
  return item;
}

function bindSwipe(item: HTMLLIElement, face: HTMLElement, indicator: HTMLElement,
  like: () => void, select?: () => void): void {
  let start: { id: number; x: number; y: number; horizontal: boolean } | undefined;
  const reset = () => {
    start = undefined;
    item.removeAttribute('data-swipe');
    face.style.removeProperty('--library-offset');
  };
  item.onpointerdown = (event) => {
    if (event.pointerType !== 'touch' || !event.isPrimary
      || (event.target instanceof Element && event.target.closest('button, a'))) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
  };
  item.onpointermove = (event) => {
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.horizontal) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) return reset();
      if (Math.abs(dx) < 14 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
      start.horizontal = true;
      item.setPointerCapture(event.pointerId);
    }
    if (dx > 0 && !select) {
      item.removeAttribute('data-swipe');
      face.style.removeProperty('--library-offset');
      return;
    }
    const direction = dx < 0 ? 'like' : 'select';
    if (item.dataset.swipe !== direction) indicator.textContent = dx < 0 ? '♥' : '+';
    item.dataset.swipe = direction;
    face.style.setProperty('--library-offset', `${Math.max(-80, Math.min(80, dx * 0.8))}px`);
  };
  item.onpointerup = (event) => {
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x;
    const action = start.horizontal && Math.abs(dx) >= 64 ? (dx < 0 ? like : select) : undefined;
    reset();
    action?.();
  };
  item.onpointercancel = reset;
}
