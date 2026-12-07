import { toErrorInfo, type ErrorInfo } from './errors';

/**
 * Main-thread error center: the one place every failure goes through.
 * - logs each error to the console with its code, location, details, cause and stack
 * - keeps the last errors in memory (window.__djErrors in the browser) for bug reports
 * - notifies listeners (the UI shows the short English message)
 */

type Listener = (info: ErrorInfo) => void;

const HISTORY_SIZE = 50;
const history: ErrorInfo[] = [];
const listeners = new Set<Listener>();

export function onError(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function errorHistory(): readonly ErrorInfo[] {
  return history;
}

function log(info: ErrorInfo) {
  const title = `[Chiptune DJ] ${info.code} in ${info.where}: ${info.message}`;
  const c = globalThis.console;
  if (typeof c.groupCollapsed === 'function') {
    c.groupCollapsed(`%c${title}`, 'color:#ff5d73;font-weight:bold');
    c.error(title);
    c.log('code:', info.code);
    c.log('where:', info.where);
    c.log('time:', info.at);
    if (Object.keys(info.details).length) {
      if (typeof c.table === 'function') c.table(info.details);
      c.log('details:', info.details);
    }
    if (info.cause) {
      c.log('cause:', `${info.cause.name}: ${info.cause.message}`);
      if (info.cause.stack) c.log(info.cause.stack);
    }
    c.groupEnd();
  } else {
    c.error(title, info);
  }
}

/** Reports an error and returns its normalised form (use `.message` for the UI). */
export function reportError(err: unknown, where: string, details: Record<string, unknown> = {}): ErrorInfo {
  const info = toErrorInfo(err, where, details);
  if (typeof __BUILD_ID__ !== 'undefined') info.details = { build: __BUILD_ID__, ...info.details };
  history.push(info);
  if (history.length > HISTORY_SIZE) history.shift();
  log(info);
  for (const fn of listeners) {
    try {
      fn(info);
    } catch {
      // A broken listener must not hide the original error.
    }
  }
  return info;
}

/** Catches what nobody handled: script errors and rejected promises. Call once at startup. */
export function installGlobalErrorHandlers(): void {
  if (typeof window === 'undefined') return;
  Object.assign(window, { __djErrors: history });
  window.addEventListener('error', (e) => {
    reportError(e.error ?? e.message, 'window.onerror', { file: e.filename, line: e.lineno, column: e.colno });
  });
  window.addEventListener('unhandledrejection', (e) => {
    reportError(e.reason, 'unhandledrejection');
  });
}
