import { icon, type IconName } from './icons';

export const bpmNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', value = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value) element.textContent = value;
  return element;
}

export function button(label: string, className = '', glyph?: IconName | 'heart'): HTMLButtonElement {
  const element = el('button', className);
  element.type = 'button';
  if (glyph) {
    const shape = glyph === 'heart' ? el('span', 'library-heart', '♡') : icon(glyph);
    shape.setAttribute('aria-hidden', 'true');
    element.append(shape);
    element.setAttribute('aria-label', label);
  } else {
    element.textContent = label;
  }
  return element;
}

export function setPressed(element: HTMLButtonElement, value: boolean) {
  element.setAttribute('aria-pressed', String(value));
}
