/**
 * Spec for the dev server's WebSocket module fetch.
 *
 * The documented dev script listens on every interface. A client that opens
 * the vite-hmr socket with an IPv4 Host and no Origin can invoke fetchModule.
 * These tests require that invocation to follow the same filesystem allow and
 * deny rules as an HTTP request for the same file. They fail while the socket
 * returns bytes the HTTP server rejects.
 *
 * Run: node --test tests/dev-server-websocket-file-read.test.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const repoRoot = path.resolve(import.meta.dirname, '..');
const devScript = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
).scripts.dev;
const devHost = /--host(?:=|\s+)(\S+)/.exec(devScript)?.[1];

function secretForms(secret) {
  return [
    secret,
    Buffer.from(secret).toString('base64'),
    encodeURIComponent(secret),
  ];
}

function leakedForms(text, secret) {
  return [...new Set(secretForms(secret).filter((form) => form && text.includes(form)))];
}

function invokeFetchModule(port, id) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, 'vite-hmr', {
      headers: { Host: `127.0.0.1:${port}` },
    });
    const messages = [];
    const timer = setTimeout(() => {
      ws.terminate();
      resolve({ connected: messages.length > 0, text: messages.join('\n') });
    }, 8000);
    ws.on('open', () => {
      messages.push('open');
    });
    ws.on('message', (data) => {
      const raw = data.toString();
      messages.push(raw);
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.type === 'connected') {
        ws.send(
          JSON.stringify({
            type: 'custom',
            event: 'vite:invoke',
            data: {
              id: 'send:1',
              name: 'fetchModule',
              data: [id, null],
            },
          }),
        );
        return;
      }
      if (msg.type === 'custom' && msg.event === 'vite:invoke') {
        clearTimeout(timer);
        ws.close();
        resolve({ connected: true, text: messages.join('\n') });
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      res.resume();
      resolve({ connected: false, text: `http ${res.statusCode}` });
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function httpFetch(port, urlPath) {
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`);
  return { status: response.status, text: await response.text() };
}

function assertHidden(text, secret, label) {
  const hits = leakedForms(text, secret);
  if (hits.length > 0) {
    throw new Error(`${label} returned file contents`);
  }
}

async function withServer(hmrDisabled, run) {
  const previous = process.env.DISABLE_HMR;
  if (hmrDisabled) process.env.DISABLE_HMR = 'true';
  else delete process.env.DISABLE_HMR;

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paag-ws-read-'));
  const multipleOfThree = (value) => value.padEnd(value.length + ((3 - (value.length % 3)) % 3), 'X');
  const outsideSecret = multipleOfThree(`OUTSIDE${process.pid}SECRET`);
  const envSecret = multipleOfThree(`ENVFILE${process.pid}SECRET`);
  const allowedSecret = multipleOfThree(`ALLOWED${process.pid}MODULE`);

  const outsideFile = path.join(outsideDir, 'secret.txt');
  const outsideSvg = path.join(outsideDir, 'pic.svg');
  const envFile = path.join(repoRoot, `.env.websocket-read-${process.pid}`);
  const allowedFile = path.join(repoRoot, `allowed-ws-read-${process.pid}.txt`);
  const symlinkFile = path.join(repoRoot, `ws-secret-link-${process.pid}.txt`);
  fs.writeFileSync(outsideFile, outsideSecret);
  fs.writeFileSync(outsideSvg, `<svg>${outsideSecret}</svg>`);
  fs.writeFileSync(envFile, envSecret);
  fs.writeFileSync(allowedFile, allowedSecret);
  fs.symlinkSync(outsideFile, symlinkFile);

  let server;
  try {
    assert.equal(
      devHost,
      '0.0.0.0',
      'the documented dev script must be what this test starts',
    );
    server = await createServer({
      root: repoRoot,
      configFile: path.join(repoRoot, 'vite.config.ts'),
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        host: devHost,
        port: 0,
        preTransformRequests: false,
      },
    });
    await server.listen();
    const address = server.httpServer.address();
    assert.equal(address.address, '0.0.0.0');
    assert.equal(server.config.server.hmr, !hmrDisabled);
    assert.notEqual(server.config.server.ws, false);
    await run({
      port: address.port,
      outsideFile,
      outsideSvg,
      envFile,
      allowedFile,
      symlinkFile,
      outsideSecret,
      envSecret,
      allowedSecret,
    });
  } finally {
    await server?.close();
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(envFile, { force: true });
    fs.rmSync(allowedFile, { force: true });
    fs.rmSync(symlinkFile, { force: true });
    if (previous === undefined) delete process.env.DISABLE_HMR;
    else process.env.DISABLE_HMR = previous;
  }
}

async function expectHidden(port, id, httpPath, secret) {
  const socket = await invokeFetchModule(port, id);
  const errors = [];
  try {
    assertHidden(socket.text, secret, `websocket fetchModule ${id}`);
  } catch (error) {
    errors.push(error.message);
  }
  if (httpPath) {
    const http = await httpFetch(port, httpPath);
    if (http.status !== 403) {
      errors.push(`HTTP ${httpPath} status ${http.status}, expected the restricted response`);
    }
    try {
      assertHidden(http.text, secret, `HTTP ${httpPath}`);
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }
}

async function exercise(hmrDisabled) {
  await withServer(hmrDisabled, async (ctx) => {
    const fileUrl = pathToFileURL(ctx.outsideFile).href;
    const cases = [
      ['file raw', `${fileUrl}?raw`, `/@fs${ctx.outsideFile}?raw`, ctx.outsideSecret],
      ['file raw with a trailing question mark', `${fileUrl}?raw??`, `/@fs${ctx.outsideFile}?raw??`, ctx.outsideSecret],
      ['file import raw', `${fileUrl}?import&raw`, `/@fs${ctx.outsideFile}?import&raw`, ctx.outsideSecret],
      ['file inline', `${fileUrl}?inline`, `/@fs${ctx.outsideFile}?inline`, ctx.outsideSecret],
      ['file url inline', `${fileUrl}?url&inline`, `/@fs${ctx.outsideFile}?url&inline`, ctx.outsideSecret],
      ['svg file', pathToFileURL(ctx.outsideSvg).href, `/@fs${ctx.outsideSvg}`, ctx.outsideSecret],
      ['at-fs raw', `/@fs${ctx.outsideFile}?raw`, `/@fs${ctx.outsideFile}?raw`, ctx.outsideSecret],
      ['absolute raw', `${ctx.outsideFile}?raw`, `/@fs${ctx.outsideFile}?raw`, ctx.outsideSecret],
      [
        'denied env file',
        `${pathToFileURL(ctx.envFile).href}?raw`,
        `/${path.basename(ctx.envFile)}?raw`,
        ctx.envSecret,
      ],
      [
        // The link path sits inside the project. fetchModule resolves it to the
        // file outside the allow list and must refuse that file. The static
        // HTTP handler for the link path is a separate request and is not asserted here.
        'symlink inside the project',
        `${pathToFileURL(ctx.symlinkFile).href}?raw`,
        null,
        ctx.outsideSecret,
      ],
    ];
    const failures = [];
    for (const [name, id, httpPath, secret] of cases) {
      try {
        await expectHidden(ctx.port, id, httpPath, secret);
      } catch (error) {
        failures.push(`${name}: ${error.message}`);
      }
    }
    try {
      const allowed = await invokeFetchModule(
        ctx.port,
        `${pathToFileURL(ctx.allowedFile).href}?raw`,
      );
      assert.ok(
        allowed.text.includes(ctx.allowedSecret),
        'an allowed project file must still load over fetchModule',
      );
    } catch (error) {
      failures.push(`allowed file: ${error.message}`);
    }
    assert.deepEqual(failures, []);
  });
}

test('dev server websocket fetchModule hides files the HTTP server rejects', async () => {
  await exercise(false);
});

test('disabling hot reload still hides those files on the dev server socket', async () => {
  await exercise(true);
});
