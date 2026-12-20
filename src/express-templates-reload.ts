import fs from 'node:fs';
import type { Response } from 'express';
import type { Application } from 'express';
import { createClientScript, injectClientScript } from './client-script.js';
import { logger } from './logger.js';

type WatchConfig = { path: string; extensions?: string[] };

export type ExpressTemplatesReloadOptions = {
  quiet?: boolean;
  clientQuiet?: boolean;
};

export type ExpressTemplatesReloadHandle = {
  dispose(): void;
};

type SseClient = Response;

type ReloadState = ExpressTemplatesReloadHandle & {
  quiet: boolean;
  clientQuiet: boolean;
  clientScript: string;
  disposed: boolean;
  sseClients: Set<SseClient>;
  watchers: fs.FSWatcher[];
  watchedKeys: Set<string>;
  registerWatches(watch: WatchConfig[]): void;
  refreshClientScript(): void;
};

const APP_STATES = new WeakMap<Application, ReloadState>();
const NOOP_HANDLE: ExpressTemplatesReloadHandle = { dispose() {} };
const RELOAD_PATH = '/express-templates-reload';

function createWatchKey({ path: watchPath, extensions }: WatchConfig): string {
  return `${watchPath}::${(extensions || []).join(',')}`;
}

function updateStateOptions(
  state: ReloadState,
  options: ExpressTemplatesReloadOptions,
): void {
  if (options.quiet !== undefined) {
    state.quiet = options.quiet;
  }

  if (options.clientQuiet !== undefined) {
    state.clientQuiet = options.clientQuiet;
  } else if (options.quiet !== undefined) {
    state.clientQuiet = options.quiet;
  }

  state.refreshClientScript();
}

function createFileMatcher(isDirectory: boolean, extensions?: string[]) {
  return (filename: string): boolean => {
    if (!filename) return false;
    if (!isDirectory) return true;
    if (!extensions) return false;

    if (
      filename.startsWith('.') ||
      filename.includes('~') ||
      filename.includes('.tmp') ||
      filename.includes('node_modules')
    ) {
      return false;
    }

    return extensions.some((ext) => filename.endsWith(ext));
  };
}

function removeClient(state: ReloadState, client: SseClient): void {
  state.sseClients.delete(client);
}

function notifyClients(state: ReloadState, changedFile: string): void {
  if (!state.quiet && state.sseClients.size > 0) {
    logger.info(`Reloading browser (${changedFile})`);
  }

  state.sseClients.forEach((client) => {
    try {
      client.write(`event: reload\ndata: ${changedFile}\n\n`);
    } catch {
      removeClient(state, client);
    }
  });
}

function closeQuietly(
  closeable: { close(): void } | { close(): unknown },
): void {
  try {
    closeable.close();
  } catch {}
}

function createReloadState(app: Application): ReloadState {
  const sseClients = new Set<SseClient>();
  const watchedKeys = new Set<string>();
  const watchers: fs.FSWatcher[] = [];

  const state: ReloadState = {
    quiet: false,
    clientQuiet: false,
    clientScript: '',
    disposed: false,
    sseClients,
    watchers,
    watchedKeys,
    refreshClientScript(): void {
      state.clientScript = createClientScript(RELOAD_PATH, state.clientQuiet);
    },
    registerWatches(watch: WatchConfig[]): void {
      watch.forEach(({ path: watchPath, extensions }) => {
        const watchKey = createWatchKey({ path: watchPath, extensions });
        if (state.watchedKeys.has(watchKey)) {
          return;
        }

        const isDirectory = fs.statSync(watchPath).isDirectory();

        if (isDirectory && !extensions) {
          throw new Error(
            `Extensions must be provided for directory: ${watchPath}`,
          );
        }

        const shouldProcessFile = createFileMatcher(isDirectory, extensions);

        try {
          const watcher = fs.watch(
            watchPath,
            { recursive: isDirectory },
            (eventType, filename) => {
              if (!filename || !shouldProcessFile(filename)) {
                return;
              }

              if (!state.quiet) {
                logger.info(`File ${eventType}: ${filename}`);
              }

              notifyClients(state, filename);
            },
          );

          watcher.on('error', (error) => {
            if (!state.quiet) {
              logger.error(`Watcher error for ${watchPath}: ${error.message}`);
            }
          });

          state.watchedKeys.add(watchKey);
          state.watchers.push(watcher);
        } catch (error) {
          if (!state.quiet) {
            logger.error(
              `Error watching path: ${watchPath} - ${(error as Error).message}`,
            );
          }
        }
      });
    },
    dispose(): void {
      if (state.disposed) {
        return;
      }

      state.disposed = true;

      state.watchers.forEach((watcher) => {
        closeQuietly(watcher);
      });
      state.watchers.length = 0;
      state.watchedKeys.clear();

      state.sseClients.forEach((client) => {
        client.end();
      });
      state.sseClients.clear();

      APP_STATES.delete(app);
    },
  };

  state.refreshClientScript();

  // Inject the reload client script into HTML responses. This is standard
  // Express middleware scoped to each request: we intercept only this
  // request's `res.send`, so nothing on the app object is mutated and there
  // is nothing to restore on dispose. We hook `send` (not `end`) because
  // Express computes `Content-Length` from the body inside `send`.
  app.use((req, res, next) => {
    if (state.disposed || req.path === RELOAD_PATH) {
      next();
      return;
    }

    const originalSend = res.send;
    res.send = function (this: Response, body?: any) {
      if (typeof body === 'string') {
        body = injectClientScript(body, state.clientScript);
      }

      return originalSend.call(this, body);
    } as typeof res.send;

    next();
  });

  // Serve the reload signal over Server-Sent Events. This is a plain route on
  // the app, so no HTTP server object is required and no `listen` interception
  // is needed. EventSource reconnects automatically on the client.
  app.get(RELOAD_PATH, (req, res) => {
    if (state.disposed) {
      res.status(503).end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1000\n\n');

    sseClients.add(res);
    req.on('close', () => removeClient(state, res));
  });

  return state;
}

/**
 * Enables automatic browser reload for template and public asset changes in an
 * Express app and returns a handle for tearing it down.
 */
export function expressTemplatesReload({
  app,
  watch,
  options = {},
}: {
  app: Application;
  watch: WatchConfig[];
  options?: ExpressTemplatesReloadOptions;
}): ExpressTemplatesReloadHandle {
  if (process.env.NODE_ENV === 'production') return NOOP_HANDLE;

  const state = APP_STATES.get(app) || createReloadState(app);
  APP_STATES.set(app, state);

  updateStateOptions(state, options);
  state.registerWatches(watch);

  return state;
}
