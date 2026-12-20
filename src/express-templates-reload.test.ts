import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  describe,
  expect,
  it,
  vi,
  beforeEach,
  afterEach,
} from 'vite-plus/test';
import { CLIENT_MARKER } from './client-script.js';
import {
  expressTemplatesReload,
  type ExpressTemplatesReloadHandle,
} from './express-templates-reload.js';

function setupFileWatchMocks(
  options: {
    isDirectory?: boolean;
    watcher?: { on: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
    implementation?: (...args: any[]) => any;
  } = {},
) {
  const {
    isDirectory = false,
    watcher = { on: vi.fn(), close: vi.fn() },
    implementation,
  } = options;
  const statSpy = vi.spyOn(fs, 'statSync');
  const watchSpy = vi.spyOn(fs, 'watch');

  statSpy.mockReturnValue({ isDirectory: () => isDirectory } as fs.Stats);

  if (implementation) {
    watchSpy.mockImplementation(implementation as any);
  } else {
    watchSpy.mockReturnValue(watcher as any);
  }

  return { statSpy, watchSpy, watcher };
}

function mountHtmlRoute(
  app: express.Application,
  html: string,
  routePath = '/test',
): void {
  app.get(routePath, (_req, res) => {
    res.send(html);
  });
}

async function requestOk(app: express.Application, routePath = '/test') {
  return await request(app).get(routePath).expect(200);
}

async function listenForTest(server: http.Server): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      if (error.code === 'EPERM' || error.code === 'EACCES') {
        resolve(false);
        return;
      }

      reject(error);
    };

    const onListening = () => {
      server.off('error', onError);
      resolve(true);
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

describe('expressTemplatesReload', () => {
  let app: express.Application;

  beforeEach(() => {
    app = express();
    delete process.env.NODE_ENV;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return a noop handle in production environment', () => {
    process.env.NODE_ENV = 'production';

    const handle = expressTemplatesReload({ app, watch: [{ path: './test' }] });

    expect(handle).toBeDefined();
    expect(() => handle.dispose()).not.toThrow();
  });

  it('should be idempotent for the same app', async () => {
    const { watchSpy } = setupFileWatchMocks();

    const firstHandle = expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true },
    });
    const secondHandle = expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true },
    });

    mountHtmlRoute(app, '<html><head></head><body>Test</body></html>');
    const response = await requestOk(app);

    expect(firstHandle).toBe(secondHandle);
    expect(watchSpy).toHaveBeenCalledTimes(1);
    expect(
      response.text.match(/data-express-templates-reload/g)?.length || 0,
    ).toBe(1);
  });

  it('should not patch app.listen or app.response.send', () => {
    setupFileWatchMocks();
    const appWithResponse = app as typeof app & {
      response: { send: unknown };
    };
    const originalListen = Reflect.get(app, 'listen');
    const originalSend = Reflect.get(appWithResponse.response, 'send');

    expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true },
    });

    expect(Reflect.get(app, 'listen')).toBe(originalListen);
    expect(Reflect.get(appWithResponse.response, 'send')).toBe(originalSend);
  });

  it('should serve the reload endpoint as server-sent events', async () => {
    setupFileWatchMocks();

    expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true },
    });

    const response = await request(app)
      .get('/express-templates-reload')
      .buffer(false)
      .parse((res, callback) => {
        res.setEncoding('utf8');
        res.on('data', () => {
          callback(null, undefined);
          (res as unknown as { destroy(): void }).destroy();
        });
        res.on('error', () => callback(null, undefined));
      })
      .expect(200);

    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.headers['cache-control']).toBe('no-cache');
  });

  it('should suppress client logs when quiet is enabled', async () => {
    setupFileWatchMocks();

    expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true },
    });

    mountHtmlRoute(app, '<html><head></head><body>Test</body></html>');
    const response = await requestOk(app);

    expect(response.text).toContain('const quiet = true;');
  });

  it('should allow client logs to be enabled separately from server quiet mode', async () => {
    setupFileWatchMocks();

    expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true, clientQuiet: false },
    });

    mountHtmlRoute(app, '<html><head></head><body>Test</body></html>');
    const response = await requestOk(app);

    expect(response.text).toContain('const quiet = false;');
  });

  it('should throw error when watching directory without extensions', () => {
    setupFileWatchMocks({ isDirectory: true });

    expect(() => {
      expressTemplatesReload({ app, watch: [{ path: './views' }] });
    }).toThrow('Extensions must be provided for directory: ./views');
  });

  it('should dispose watchers and stop injecting the client script', async () => {
    const watcher = { on: vi.fn(), close: vi.fn() };
    setupFileWatchMocks({ watcher });

    const handle = expressTemplatesReload({
      app,
      watch: [{ path: './test.txt' }],
      options: { quiet: true },
    });

    mountHtmlRoute(app, '<html><head></head><body>Test</body></html>');

    const beforeDispose = await requestOk(app);
    handle.dispose();
    const afterDispose = await requestOk(app);

    expect(beforeDispose.text).toContain(CLIENT_MARKER);
    expect(afterDispose.text).not.toContain(CLIENT_MARKER);
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(() => handle.dispose()).not.toThrow();
  });

  it('should not inject script into non-HTML responses', async () => {
    setupFileWatchMocks();

    expressTemplatesReload({ app, watch: [{ path: './test.txt' }] });

    app.get('/api', (_req, res) => {
      res.json({ message: 'API response' });
    });

    const response = await request(app).get('/api').expect(200);

    expect(response.text).not.toContain('WebSocket');
    expect(response.text).not.toContain('<script');
  });

  it('should inject before body when head is missing', async () => {
    setupFileWatchMocks();

    expressTemplatesReload({ app, watch: [{ path: './test.txt' }] });
    mountHtmlRoute(app, '<html><body>Test</body></html>');
    const response = await requestOk(app);

    expect(response.text).toContain('new EventSource(');
    expect(response.text.indexOf(CLIENT_MARKER)).toBeLessThan(
      response.text.indexOf('</body>'),
    );
  });

  it('should inject client script into HTML responses with case-insensitive head matching', async () => {
    setupFileWatchMocks();

    expressTemplatesReload({ app, watch: [{ path: './test.txt' }] });
    mountHtmlRoute(app, '<HTML><HEAD></HEAD><BODY>Test</BODY></HTML>');
    const response = await requestOk(app);

    expect(response.text).toContain('new EventSource(');
    expect(response.text).toContain(CLIENT_MARKER);
  });

  it('should establish a real SSE connection and send reload when sockets are available', async () => {
    const tmpFile = path.join(
      os.tmpdir(),
      `express-templates-reload-${Date.now()}-${Math.random()}.txt`,
    );
    fs.writeFileSync(tmpFile, 'before');

    const server = http.createServer(app);
    let handle: ExpressTemplatesReloadHandle | undefined;

    try {
      handle = expressTemplatesReload({
        app,
        watch: [{ path: tmpFile }],
        options: { quiet: true },
      });

      const didListen = await listenForTest(server);
      if (!didListen) {
        return;
      }

      const port = (server.address() as AddressInfo).port;
      const events = await new Promise<string[]>((resolve, reject) => {
        const seen: string[] = [];
        const timeout = setTimeout(() => {
          req.destroy();
          reject(new Error('Timed out waiting for SSE reload'));
        }, 5_000);

        const req = http.get(
          `http://127.0.0.1:${port}/express-templates-reload`,
          (res) => {
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              const text = String(chunk);
              seen.push(text);

              if (text.includes('retry:')) {
                fs.writeFileSync(tmpFile, `after-${Date.now()}`);
              }

              if (text.includes('event: reload')) {
                clearTimeout(timeout);
                req.destroy();
                resolve(seen);
              }
            });
          },
        );

        req.on('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });

      expect(events.join('')).toContain('event: reload');
    } finally {
      handle?.dispose();
      if (server.listening) {
        await closeServer(server);
      }
      fs.rmSync(tmpFile, { force: true });
    }
  });
});
