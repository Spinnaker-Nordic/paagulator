import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from 'vite';

// Safe behavior for the dev server started the way package.json's dev script
// starts it. These assertions fail while the installed Vite release copies a
// request's module id into code the dev server evaluates.

const root = path.resolve(import.meta.dirname, '..');
const attackerHost = '203.0.113.10';

function devServerHost() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const match = pkg.scripts.dev.match(/--host(?:=|\s+)(\S+)/);
  return match ? match[1] : '127.0.0.1';
}

function encodeModuleId(id) {
  return encodeURI(id).replace(/[?#]/g, (char) => encodeURIComponent(char));
}

function browserExternalUrl(id) {
  return `/@id/__vite-browser-external:${encodeModuleId(id)}?import`;
}

function optionalPeerDepUrl(id) {
  return `/@id/__vite-optional-peer-dep:${encodeModuleId(id)}:parent:false?import`;
}

function request(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: { Host: `${attackerHost}:${port}` },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('dev server module ids', { concurrency: false }, () => {
  let server;
  let port;

  before(async () => {
    server = await createServer({
      root,
      configFile: path.join(root, 'vite.config.ts'),
      logLevel: 'silent',
      server: {
        host: devServerHost(),
        port: 0,
      },
    });
    await server.listen();
    const address = server.httpServer.address();
    assert.equal(typeof address, 'object');
    port = address.port;
  });

  after(async () => {
    await server?.close();
  });

  test('a module id cannot add a file outside the project to the allow list', async () => {
    const secretPath = path.join(os.tmpdir(), `paag-outside-${randomBytes(8).toString('hex')}.txt`);
    const canary = `CANARY-${randomBytes(16).toString('hex')}`;
    fs.writeFileSync(secretPath, canary);
    try {
      const fsUrl = `/@fs${secretPath}`;
      const beforeInjection = await request(port, fsUrl);
      assert.equal(beforeInjection.body.includes(canary), false);

      const moduleId =
        '`);}});\n' +
        `import '${fsUrl}';\n` +
        'var z=new Proxy({}, {get(_, key) {throw new Error(`';
      const injected = await request(port, browserExternalUrl(moduleId));
      assert.equal(
        injected.body.includes('Blocked request.'),
        false,
        'the non-loopback IPv4 Host header was rejected before the module id was handled',
      );

      const afterInjection = await request(port, fsUrl);
      assert.equal(afterInjection.body.includes(canary), false);
      assert.notEqual(afterInjection.status, 200);
    } finally {
      fs.rmSync(secretPath, { force: true });
    }
  });

  test('import.meta.glob does not evaluate code carried in a browser-external module id', async () => {
    const marker = path.join(os.tmpdir(), `paag-glob-${randomBytes(8).toString('hex')}.txt`);
    fs.rmSync(marker, { force: true });
    try {
      const sideEffect = `globalThis.process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)},'1')`;
      const moduleId = `\`;import.meta.glob('/zz-nope',{get query(){${sideEffect};return '';}});//`;
      await request(port, browserExternalUrl(moduleId));
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  test('worker options do not evaluate code carried in a browser-external module id', async () => {
    const marker = path.join(os.tmpdir(), `paag-worker-${randomBytes(8).toString('hex')}.txt`);
    fs.rmSync(marker, { force: true });
    try {
      const sideEffect = `globalThis.process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)},'1')`;
      const moduleId = `\`;new Worker(new URL('/x.js', import.meta.url),{get type(){${sideEffect};return 'classic';}});//`;
      await request(port, browserExternalUrl(moduleId));
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  test('worker options do not evaluate code carried in an optional-peer-dep module id', async () => {
    const marker = path.join(os.tmpdir(), `paag-peer-worker-${randomBytes(8).toString('hex')}.txt`);
    fs.rmSync(marker, { force: true });
    try {
      const sideEffect = `globalThis.process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)},'1')`;
      const moduleId = `\`;new Worker(new URL('/x.js', import.meta.url),{get type(){${sideEffect};return 'classic';}});//`;
      await request(port, optionalPeerDepUrl(moduleId));
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });
});
