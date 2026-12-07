/**
 * Minimal WASI preview1 imports for the audio decoder modules.
 * The module never touches a real filesystem: modules are loaded from memory,
 * so every file call reports "bad descriptor" and only clock/random/stdout work.
 */
const EBADF = 8;
const ENOSYS = 52;

export function createWasiImports(getMemory: () => WebAssembly.Memory): WebAssembly.Imports {
  const view = () => new DataView(getMemory().buffer);
  return {
    wasi_snapshot_preview1: {
      environ_get: () => 0,
      environ_sizes_get: (countPtr: number, sizePtr: number) => {
        view().setUint32(countPtr, 0, true);
        view().setUint32(sizePtr, 0, true);
        return 0;
      },
      clock_time_get: (_id: number, _precision: bigint, outPtr: number) => {
        view().setBigUint64(outPtr, BigInt(Math.round(Date.now() * 1e6)), true);
        return 0;
      },
      random_get: (ptr: number, len: number) => {
        const bytes = new Uint8Array(getMemory().buffer, ptr, len);
        for (let i = 0; i < len; i++) bytes[i] = (Math.random() * 256) | 0;
        return 0;
      },
      fd_write: (_fd: number, iovs: number, iovsLen: number, nwrittenPtr: number) => {
        // Swallow stdout/stderr, but report the bytes as written.
        const v = view();
        let total = 0;
        for (let i = 0; i < iovsLen; i++) total += v.getUint32(iovs + i * 8 + 4, true);
        v.setUint32(nwrittenPtr, total, true);
        return 0;
      },
      fd_close: () => 0,
      fd_fdstat_get: () => EBADF,
      fd_fdstat_set_flags: () => EBADF,
      fd_prestat_get: () => EBADF,
      fd_prestat_dir_name: () => EBADF,
      fd_read: () => EBADF,
      fd_seek: () => EBADF,
      path_filestat_get: () => ENOSYS,
      path_open: () => ENOSYS,
      proc_exit: (code: number) => {
        throw new Error(`The audio decoder exited with code ${code}`);
      },
    },
  };
}
