import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, setDefaultCACertificates } from 'node:tls';
import { rex, stream } from '../package/bin/transport.mjs';

const dir = mkdtempSync(join(tmpdir(), 'rex-test-'));
let server;
try {
  // A stand-in for the installed Rex CLI. Only this process can see its socket.
  process.env.REX_BIN = join(dir, 'rex');
  writeFileSync(process.env.REX_BIN, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { statSync } = require('node:fs');
const { dirname } = require('node:path');
const [autostart, flag, endpoint, ...args] = process.argv.slice(2);
assert.equal(autostart, '--autostart=false');
assert.equal(flag, '-S');
assert.deepEqual(args, ['whoami', '--json']);
assert.ok(endpoint.startsWith('unix:///'));
const path = decodeURIComponent(new URL(endpoint).pathname);
assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
const socket = require('node:net').connect(path);
socket.write('client data');
let response = '';
socket.on('data', data => response += data);
socket.on('end', () => { process.exitCode = response === 'reply' ? 0 : 4; });
`, { mode: 0o700 });

  execFileSync('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-keyout', 'key.pem', '-out', 'cert.pem', '-subj', '/CN=studio.slicc.test',
    '-addext', 'subjectAltName=DNS:studio.slicc.test'], { cwd: dir, stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'cert.pem'));
  setDefaultCACertificates([cert]);
  let requests = 0;
  server = createServer({ cert, key: readFileSync(join(dir, 'key.pem')) }, (socket) => {
    assert.equal(socket.servername, 'studio.slicc.test');
    socket.once('data', (data) => {
      requests++;
      assert.equal(data.toString(), 'client data');
      socket.end('reply');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const ipn = {
    async dial(network, addr) {
      assert.equal(network, 'tcp');
      assert.equal(addr, '100.64.0.1:443');
      const socket = connect(server.address().port, '127.0.0.1');
      const reader = socket[Symbol.asyncIterator]();
      return {
        read: async () => (await reader.next()).value ?? null,
        write: async (bytes) => { socket.write(bytes); return bytes.length; },
        closeWrite: () => socket.end(),
        close: () => socket.destroy(),
      };
    },
  };
  const dial = async (addr) => stream(await ipn.dial('tcp', addr));
  const peer = { dnsName: 'studio.slicc.test.', addresses: ['100.64.0.1'] };
  const args = ['whoami', '--json'];
  await assert.rejects(rex(dial, [], 'studio', args), /No tailnet peer/);
  assert.equal(await rex(dial, [peer], 'https://studio.slicc.test', args), 0);
  assert.equal(requests, 1);
  peer.dnsName = 'wrong.slicc.test.';
  assert.equal(await rex(dial, [peer], 'wrong', args), 4);
  assert.equal(requests, 1, 'no bytes sent with a mismatched TLS certificate');
  console.log('ok: Rex private socket, argument forwarding, TLS identity and exit code');
} finally {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
}
