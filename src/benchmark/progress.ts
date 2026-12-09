export function benchmarkProgress() {
  const element = document.createElement('div');
  element.className = 'benchmark-progress';
  const bar = document.createElement('progress');
  bar.setAttribute('aria-label', 'Benchmark progress');
  const label = document.createElement('p');
  element.append(bar, label);

  let total = 0;
  let done = 0;
  let fraction = 0;
  let started = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  function render(estimate: boolean) {
    if (!total) return;
    const completed = done + fraction;
    bar.value = completed;
    let remaining = '';
    if (estimate && completed > 0 && completed < total) {
      const seconds = Math.max(1, Math.ceil((performance.now() - started) * (total / completed - 1) / 1000));
      const minutes = Math.floor(seconds / 60);
      remaining = ` · ~${minutes ? `${minutes}m ` : ''}${seconds % 60}s left`;
    }
    const count = total === 1 ? `${Math.floor(completed * 100)}%` : `${done}/${total}`;
    label.textContent = `${count} completed${remaining}`;
  }

  return {
    element,
    start(count: number) {
      total = count;
      bar.max = count;
      started = performance.now();
      render(true);
      timer = setInterval(() => render(true), 1000);
    },
    partial(value: number) {
      const next = Math.min(0.99, value);
      if (next === fraction) return;
      fraction = next;
      render(true);
    },
    complete() {
      done++;
      fraction = 0;
      render(true);
    },
    stop() {
      clearInterval(timer);
      if (!total) element.hidden = true;
      render(false);
    },
  };
}
