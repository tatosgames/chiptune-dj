/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

/** Commit (first 7 characters) the build came from, or "local". Set in vite.config.ts. */
declare const __BUILD_ID__: string;
/** ISO time of the build. */
declare const __BUILD_TIME__: string;
