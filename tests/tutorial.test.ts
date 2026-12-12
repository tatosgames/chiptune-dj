import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tutorial } from '../src/tutorial/tutorial';
import { steps } from '../src/tutorial/steps';

const view = vi.hoisted(() => ({ show: vi.fn(), destroy: vi.fn() }));
vi.mock('../src/tutorial/spotlight', () => ({ Spotlight: class {
  show = view.show;
  destroy = view.destroy;
} }));

describe('interactive tutorial', () => {
  let tutorial: Tutorial;
  let open: boolean;
  let refresh: () => void;
  const help = { dataset: { tutorial: 'help' }, focus: vi.fn(), scrollIntoView: vi.fn(), offsetWidth: 44, offsetHeight: 44 };
  const dialog = { hasAttribute: () => open };
  const controls = new Map<string, unknown>([
    ['help', help], ['library-dialog', dialog],
    ['library', { click: () => { open = true; } }],
    ['return', { click: () => { open = false; }, focus: vi.fn() }],
  ]);
  const current = () => view.show.mock.lastCall?.[3];

  beforeEach(() => {
    vi.clearAllMocks();
    open = false;
    vi.stubGlobal('document', Object.assign(new EventTarget(), {
      body: {},
      querySelector: (selector: string) => controls.get(selector.split('"')[1]) ?? null,
    }));
    vi.stubGlobal('MutationObserver', class {
      constructor(callback: () => void) { refresh = callback; }
      observe() {}
      disconnect() {}
    });
    tutorial = new Tutorial();
  });

  afterEach(() => {
    tutorial.destroy();
    vi.unstubAllGlobals();
  });

  it('only advances on request, even when the user opens or closes Library', () => {
    tutorial.start();
    tutorial.back();
    expect(current()).toBe(0);
    tutorial.next();
    open = true;
    refresh();
    expect(current()).toBe(1);
    expect(view.show.mock.lastCall?.[0]).toBe(dialog);
    tutorial.next();
    open = false;
    refresh();
    expect(current()).toBe(2);
    expect(view.show.mock.lastCall?.[0]).toBe(document.body);
    tutorial.next();
    expect(open).toBe(true);
    tutorial.back();
    tutorial.back();
    expect(open).toBe(false);
  });

  it('can finish with missing controls and restart at the beginning', () => {
    tutorial.start();
    for (let i = 0; i < steps.length; i++) {
      expect(current()).toBe(i);
      expect(view.show.mock.lastCall?.[2]).toMatch(/^[^.!]+[.!]$/);
      expect(open).toBe(i >= 2 && i <= 5);
      tutorial.next();
    }
    expect(view.destroy).toHaveBeenCalledOnce();
    expect(help.focus).toHaveBeenCalledOnce();
    tutorial.next();
    tutorial.start();
    expect(current()).toBe(0);
  });

  it('exits on Escape without closing a user-opened dialog or leaving a listener', () => {
    tutorial.start();
    open = true;
    const escape = () => document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
    expect(escape()).toBe(false);
    expect(open).toBe(true);
    expect(escape()).toBe(true);
    expect(view.destroy).toHaveBeenCalledOnce();
  });
});
