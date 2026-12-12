import { reportError } from '../error-center';
import { AppError } from '../errors';
import type { DownloadList, StorageEdit } from '../library/magic-storage';
import { button, el } from './library-dom';

export type ManageDownloads = (edit?: StorageEdit) => Promise<DownloadList>;
const MIB = 1024 * 1024;
const PAGE_SIZE = 48;
const size = (n: number) => n < 1024 ? n + ' B' : n < MIB ? (n / 1024).toFixed(1) + ' KiB' : (n / MIB).toFixed(1) + ' MiB';

export function showDownloads(parent: HTMLElement, manage: ManageDownloads): void {
  const dialog = el('dialog', 'mix-downloads');
  dialog.setAttribute('aria-label', 'Magic Mix downloads');
  const header = el('header');
  const done = button('Done');
  done.onclick = () => dialog.close();
  header.append(el('strong', '', 'Magic Mix downloads'), done);
  const status = el('p', '', 'Reading downloads…');
  status.setAttribute('role', 'status');
  const limit = el('select');
  limit.setAttribute('aria-label', 'Download limit');
  for (const mib of [0, 64, 128, 256, 512, 1024, 2048]) {
    limit.add(new Option(mib ? mib + ' MiB' : 'No limit', String(mib * MIB)));
  }
  const label = el('label', '', 'Download limit');
  label.append(limit);
  const list = el('ul');
  const pages = el('nav');
  pages.setAttribute('aria-label', 'Download pages');
  const previous = button('Previous downloads', '', 'patternBack');
  const position = el('span');
  const next = button('Next downloads', '', 'patternForward');
  pages.append(previous, position, next);
  pages.hidden = true;
  let page = 0;
  const clear = button('Remove all downloads');
  clear.onclick = () => {
    if (confirm('Remove all Magic Mix downloads, including earlier mixes? Imported files will stay in your library.')) {
      void update({ clear: true });
    }
  };
  limit.onchange = () => void update({ limit: Number(limit.value) });
  dialog.append(header, status, label, list, pages, clear);
  dialog.onclose = () => dialog.remove();
  dialog.addEventListener('cancel', event => event.stopPropagation());
  parent.append(dialog);
  dialog.showModal();
  void update();

  async function update(edit?: StorageEdit): Promise<void> {
    pages.inert = list.inert = true;
    clear.disabled = limit.disabled = true;
    try {
      const data = await manage(edit);
      if (!dialog.open) return;
      status.textContent = data.files.length + (data.files.length === 1 ? ' track' : ' tracks') + ' · ' + size(data.bytes)
        + (data.limit && data.bytes >= data.limit ? ' · Limit reached' : '');
      limit.value = String(data.limit);
      limit.disabled = false;
      clear.disabled = !data.files.length;
      renderPage(data.files, page);
      pages.inert = list.inert = false;
    } catch (cause) {
      status.textContent = reportError(new AppError('STORAGE_FAILED', 'Could not access downloads. Reopen to retry.', { cause }),
        'library.magicMix.storage').message;
    }
  }

  function renderPage(files: DownloadList['files'], target: number): void {
    const count = Math.max(1, Math.ceil(files.length / PAGE_SIZE));
    page = Math.min(target, count - 1);
    pages.hidden = count === 1;
    position.textContent = (page + 1) + ' / ' + count;
    previous.disabled = !page;
    next.disabled = page + 1 === count;
    previous.onclick = () => renderPage(files, page - 1);
    next.onclick = () => renderPage(files, page + 1);
    const rows = files.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(file => {
      const row = el('li');
      const title = el('span', '', file.name);
      title.append(el('small', '', size(file.bytes)));
      const remove = button('Remove ' + file.name, '', 'remove');
      remove.onclick = () => {
        if (confirm('Remove “' + file.name + '” from offline downloads?')) void update({ remove: file.key });
      };
      row.append(title, remove);
      return row;
    });
    list.replaceChildren(...rows);
    list.scrollTop = 0;
  }
}
