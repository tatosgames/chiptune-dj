import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);
const host = '127.0.0.1';
const shutdown = new AbortController();
const allowedReports = new Set([
  'report.txt', 'report.json', 'playback.webm', 'playback.mp4', 'playback.ogg', 'playback.wav', 'playback.m4a',
]);
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};

function run(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'inherit', signal: shutdown.signal });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Build failed (${code})`)));
  });
}

async function browserExecutable(requested) {
  const windowsPaths = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    .filter(Boolean).flatMap((base) => [join(base, 'Google/Chrome/Application/chrome.exe'), join(base, 'Microsoft/Edge/Application/msedge.exe')]);
  const names = ['google-chrome', 'chrome', 'chromium', 'chromium-browser', 'microsoft-edge'];
  const candidates = requested ? [resolve(requested)] : [
    ...(process.platform === 'win32' ? windowsPaths : [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ...(process.env.PATH ?? '').split(delimiter).flatMap((base) => names.map((name) => join(base, name))),
    ]),
  ];
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  throw new Error('Chrome or Edge not found. Set --browser to its executable path.');
}

async function poll(check, ms, error) {
  const deadline = Date.now() + ms;
  do {
    shutdown.signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    await wait(150, undefined, { signal: shutdown.signal });
  } while (Date.now() < deadline);
  throw new Error(error);
}

async function jsonAt(port, path) {
  try {
    const response = await fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(2000) });
    if (response.ok) return await response.json();
  } catch { /* Chrome may still be starting. */ }
}

async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const call = pending.get(id);
    if (call) {
      pending.delete(id);
      error ? call.reject(new Error(error.message)) : call.resolve(result);
    }
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) call.reject(new Error('Chrome closed its debugging connection'));
    pending.clear();
  });
  try {
    await poll(() => socket.readyState === WebSocket.OPEN, 5000, 'Could not connect to Chrome');
  } catch (error) {
    socket.close();
    throw error;
  }
  return {
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) {
          reject(new Error('Chrome debugging connection is unavailable'));
          return;
        }
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Chrome command timed out: ${method}`));
        }, 8000);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        try {
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        } catch (error) {
          pending.get(id)?.reject(error);
          pending.delete(id);
        }
      });
    },
  };
}

function reportServer(buildDir, reportDir, token, completed) {
  return createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { pathname } = new URL(req.url, `http://${host}`);
      const prefix = '/__benchmark/report/';
      if (pathname.startsWith(prefix)) {
        const name = pathname.slice(prefix.length);
        if (req.method !== 'POST' || !allowedReports.has(name) || req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(403).end();
          return;
        }
        const target = join(reportDir, name);
        const partial = `${target}.${randomUUID()}.part`;
        let report;
        try {
          let bytes = 0;
          async function* boundedBody() {
            for await (const chunk of req) {
              bytes += chunk.length;
              if (bytes > 128 * 1024 * 1024) throw new Error('Benchmark artifact exceeds 128 MB');
              yield chunk;
            }
          }
          await pipeline(Readable.from(boundedBody()), createWriteStream(partial, { flags: 'wx' }));
          if (name === 'report.json') {
            report = JSON.parse(await readFile(partial, 'utf8'));
            if (!Number.isInteger(report.failureCount) || report.failureCount < 0) throw new Error('Invalid benchmark report');
          }
          await rename(partial, target);
        } finally {
          await rm(partial, { force: true });
        }
        res.writeHead(201).end();
        if (report) completed(report);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      const name = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).slice(1);
      const target = resolve(buildDir, name);
      const relativeTarget = relative(buildDir, target);
      if (relativeTarget.startsWith('..') || isAbsolute(relativeTarget)) {
        res.writeHead(403).end();
        return;
      }
      const file = await stat(target).catch(() => undefined);
      if (!file?.isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentTypes[extname(target).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': file.size,
      });
      if (req.method === 'HEAD') res.end();
      else await pipeline(createReadStream(target), res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500).end(String(error));
      else res.destroy();
    }
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

async function runBenchmark(options) {
  const android = options.android || !!options.serial;
  const timeout = Number(options.timeout ?? 900) * 1000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 3_600_000) throw new Error('--timeout must be between 0 and 3600 seconds');
  if (android && (options.browser || options.headless)) throw new Error('Android uses the visible Chrome app on the phone');
  const adb = async (...args) => (await exec(process.env.ADB ?? 'adb', [
    ...(options.serial ? ['-s', options.serial] : []), ...args,
  ], { timeout: 12_000 })).stdout.trim();
  const executable = android ? undefined : await browserExecutable(options.browser ?? process.env.CHIPTUNE_BENCH_BROWSER);
  if (android) {
    try {
      if (await adb('get-state') !== 'device') throw new Error('Device not ready');
    } catch (error) {
      throw new Error('Connect and unlock an Android phone with ADB/USB debugging authorized. Use --serial if multiple devices are connected.', { cause: error });
    }
  }

  const output = resolve(options.out ?? 'local-demo/benchmarks');
  await mkdir(output, { recursive: true });
  const reportDir = await mkdtemp(join(output, `${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}-`));
  const scratchRoot = resolve(tmpdir());
  const scratch = await mkdtemp(join(scratchRoot, 'chiptune-dj-bench-'));
  const buildDir = join(scratch, 'dist');
  const profile = join(scratch, 'chrome-profile');
  const token = randomUUID();
  let report;
  const server = reportServer(buildDir, reportDir, token, (value) => { report = value; });
  let browser, browserExited, socket, targetId, reverse, forward;
  try {
    process.once('SIGINT', () => shutdown.abort(new Error('Benchmark cancelled')));
    process.once('SIGTERM', () => shutdown.abort(new Error('Benchmark cancelled')));
    await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
    await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'cloudflare', '--outDir', buildDir]);
    const appPort = await listen(server);
    const query = new URLSearchParams({ benchmark: 'runner', token });
    if (options.ab) query.set('suite', 'ab');
    if (options.arcade) query.set('suite', 'arcade');
    if (options.magic) query.set('suite', 'magic');
    if (options.pairs) query.set('pairs', options.pairs);
    const appUrl = `http://${host}:${appPort}/?${query}`;
    let debugPort;
    if (android) {
      const port = `tcp:${appPort}`;
      await adb('reverse', '--no-rebind', port, port);
      reverse = port;
      const assignedPort = await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote');
      debugPort = Number(assignedPort);
      if (!Number.isInteger(debugPort) || debugPort <= 0) throw new Error('ADB did not allocate a Chrome debugging port');
      forward = `tcp:${debugPort}`;
      await adb('shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', 'com.android.chrome');
    } else {
      let browserError;
      browser = spawn(executable, [
        '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
        '--window-size=1024,850', ...(options.headless ? ['--headless'] : []), 'about:blank',
      ], { stdio: 'ignore' });
      browser.once('error', (error) => { browserError = error; });
      browserExited = new Promise((resolve) => browser.once('exit', resolve));
      debugPort = await poll(async () => {
        if (browserError) throw browserError;
        if (browser.exitCode !== null) throw new Error(`Chrome closed before starting (${browser.exitCode})`);
        const value = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
        return Number(value.split('\n')[0]);
      }, 12_000, 'Chrome or Edge did not open a debugging port');
    }
    const version = await poll(() => jsonAt(debugPort, '/json/version'), 12_000, 'Chrome did not expose a debugging endpoint');
    const endpoint = new URL(version.webSocketDebuggerUrl);
    endpoint.hostname = host;
    endpoint.port = String(debugPort);
    socket = await connect(endpoint.href);
    ({ targetId } = await socket.send('Target.createTarget', { url: appUrl }));
    const { sessionId } = await socket.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => socket.send(method, params, sessionId);
    await send('Page.bringToFront');
    const point = await poll(async () => {
      const result = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => {
        const error = document.querySelector('.gate .error');
        if (error?.textContent) return { error: error.textContent };
        const button = document.querySelector('button[aria-label="Start audio"]') ??
          [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Start audio');
        if (!button || button.disabled) return;
        button.scrollIntoView({ block: 'center' });
        const rect = button.getBoundingClientRect();
        if (rect.width && rect.height) return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()` });
      if (result.result.value?.error) throw new Error(result.result.value.error);
      return result.result.value;
    }, 60_000, 'The benchmark audio gate did not become ready');
    if (android) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    }
    console.log(`Benchmark running in ${android ? 'Chrome on Android' : 'Chrome or Edge'}. Reports: ${reportDir}`);
    await poll(() => report, timeout, 'The benchmark timed out before it saved its report');
    console.log(`Benchmark ${report.status ?? 'finished'} (${report.failureCount} failed, ${report.skipCount ?? 0} skipped). Reports: ${reportDir}`);
    const exportFailures = (report.exports ?? []).filter(({ status }) => status === 'failed');
    for (const { name, error } of exportFailures) console.error(`Could not save ${name} (${error})`);
    if (report.failureCount > 0 || exportFailures.length) process.exitCode = 1;
    else if (report.status === 'incomplete') process.exitCode = 2;
  } catch (error) {
    const failure = { status: 'runner-error', failureCount: 1, error: error.message };
    await Promise.allSettled([
      writeFile(join(reportDir, 'report.json'), `${JSON.stringify(failure, null, 2)}\n`, { flag: 'wx' }),
      writeFile(join(reportDir, 'report.txt'), `Chiptune DJ benchmark runner error\n${error.message}\n`, { flag: 'wx' }),
    ]);
    console.error(`Reports: ${reportDir}`);
    throw error;
  } finally {
    if (targetId) await socket?.send('Target.closeTarget', { targetId }).catch(() => {});
    if (browser && socket) await socket.send('Browser.close').catch(() => {});
    socket?.close();
    if (browser?.pid && browser.exitCode === null) {
      await Promise.race([browserExited, wait(1500, undefined, { ref: false })]);
      if (browser.exitCode === null) browser.kill();
    }
    if (forward) await adb('forward', '--remove', forward).catch(() => {});
    if (reverse) await adb('reverse', '--remove', reverse).catch(() => {});
    server.close();
    if (/^chiptune-dj-bench-[a-z0-9]+$/i.test(relative(scratchRoot, resolve(scratch)))) {
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }
}

try {
  const { values } = parseArgs({ options: {
    android: { type: 'boolean' }, serial: { type: 'string' }, browser: { type: 'string' }, headless: { type: 'boolean' },
    out: { type: 'string' }, timeout: { type: 'string' }, help: { type: 'boolean' },
    ab: { type: 'boolean' }, arcade: { type: 'boolean' }, magic: { type: 'boolean' }, pairs: { type: 'string' },
  } });
  if (values.help) {
    console.log('Usage: npm run benchmark -- [--android [--serial ID] | --browser PATH] [--ab [--pairs 1..5] | --arcade | --magic] [--out DIR] [--timeout SECONDS] [--headless]');
  } else {
    if ([values.ab, values.arcade, values.magic].filter(Boolean).length > 1) throw new Error('Select one benchmark suite.');
    if (values.pairs !== undefined && (!values.ab || !/^[1-5]$/.test(values.pairs))) {
      throw new Error('--pairs requires --ab and a count from 1 to 5.');
    }
    await runBenchmark(values);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
