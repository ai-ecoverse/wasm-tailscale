import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createTLSServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseServe } from '../package/bin/serve.mjs';
import { startTailnet } from './tailnet.mjs';

const cli = fileURLToPath(new URL('../package/bin/wasm-tailscale.mjs', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'wasm-ctl-'));
const args = (name, ...rest) => [cli, '--state-dir', join(dir, name), ...rest];
const run = (...argv) => promisify(execFile)(process.execPath, args(...argv), { timeout: 24000 });
const output = async (...argv) => (await run(...argv)).stdout.trim();
const json = async (...argv) => JSON.parse(await output(...argv));
const host = '127.0.0.1';
let sshBanner = '';
const ssh = createServer(socket => {
  socket.once('data', data => {
    sshBanner = data.toString();
    socket.end('SSH-1.0-test-only\r\n');
  });
  socket.on('error', () => socket.destroy());
});
const local = createServer({ allowHalfOpen: true }, (socket) => {
  socket.on('error', () => socket.destroy());
  socket.write('hello ');
  socket.on('data', b => socket.write(b));
  socket.on('end', () => socket.end(' done'));
});

for (const flags of [
  ['--tcp', '80', 'tcp://other:8080'], ['--https', '443', 'http://localhost:3000/path'],
  ['--tcp', '80', '--https', '443', '80'], ['--https', '443', '--forward', '443:80', '80'],
  ['--tcp', '0', '3000'], ['--tcp', '80', '80', '80'],
]) assert.throws(() => parseServe(flags));
assert.equal(parseServe(['--https=443', 'http://localhost:3000']).forwards.get(443), 3000);
assert.equal(parseServe(['3000']).https, 443);
if (!process.env.HEADSCALE) {
  console.error('skip: set HEADSCALE for the control socket tests');
  await rm(dir, { recursive: true, force: true });
  process.exit(0);
}
let rex;
const tailnet = await startTailnet({ controlOnly: true });
try {
  assert.ok((await json('a', 'version', '--json')).tailscale.tag);
  await assert.rejects(run('a', 'login', '--auth-key=invalid'), /file:PATH/);
  const key = join(dir, 'key');
  await writeFile(key, tailnet.key, { mode: 0o600 });
  const auth = ['--login-server=' + tailnet.controlURL, '--auth-key=file:' + key];
  await run('a', 'up', '--hostname=anna', ...auth);
  const socketStat = await lstat(join(dir, 'a', 'ipn.sock'));
  assert.ok(socketStat.isSocket());
  assert.equal(socketStat.mode & 0o777, 0o600);
  const v4 = await output('a', 'ip', '-4');
  assert.match(v4, /^100\./);
  assert.ok((await output('a', 'ip', '-6')).includes(':'));
  assert.equal(await output('a', 'ip', '-1'), v4);
  assert.equal((await json('a', 'status', '--json')).BackendState, 'Running');
  assert.equal((await json('a', 'whoami', '--json')).Node.Name, 'anna.slicc.test.');
  assert.equal((await json('a', 'status')).shieldsUp, true);
  await run('a', 'up');
  await assert.rejects(run('a', 'login'), /Run down/);
  await assert.rejects(run('a', 'set', '--exit-node=unavailable'), /no exit node/);
  await run('a', 'set', '--exit-node=');
  await assert.rejects(run('a', 'serve', '--bg', '--https=443', '3000'), /HTTPS certificates/);
  assert.equal((await json('a', 'status')).shieldsUp, true);
  local.listen(0, host);
  await once(local, 'listening');
  const port = local.address().port;
  ssh.listen(0, host);
  await once(ssh, 'listening');
  const cert = join(dir, 'cert.pem');
  await promisify(execFile)('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-keyout', 'key.pem', '-out', cert, '-subj', '/CN=anna.slicc.test',
    '-addext', 'subjectAltName=DNS:anna.slicc.test'], { cwd: dir });
  rex = createTLSServer({ cert: await readFile(cert), key: await readFile(join(dir, 'key.pem')) }, (socket) => {
    socket.once('data', data => socket.end('reply:' + data));
    socket.on('error', () => socket.destroy());
  });
  rex.listen(0, host);
  await once(rex, 'listening');
  const forward = ['--forward', '8022:' + ssh.address().port, '--forward', '443:' + rex.address().port,
    '--tcp=8080', 'tcp://localhost:' + port];
  await run('a', 'serve', '--bg', ...forward);
  await assert.rejects(run('a', 'serve', '--bg', ...forward), /Already serving/);
  assert.equal((await json('a', 'serve', 'status', '--json')).forwards[8080], port);
  assert.equal((await json('a', 'status')).shieldsUp, false);
  await run('b', 'login', '--hostname=bob', ...auth);
  await run('b', 'serve', '--bg', '--forward', '9090:' + port);
  assert.equal(await output('b', 'ip', '-4', 'anna'), v4);
  const identity = await json('b', 'whois', '--json', v4 + ':8080');
  assert.equal(identity.Node.Name, 'anna.slicc.test.');
  assert.ok(identity.UserProfile);
  assert.match(await output('b', 'ping', '--c=1', 'anna'), /pong from anna/);
  const request = async (data) => {
    const child = run('b', 'nc', 'anna', '8080');
    child.child.stdin.end(data);
    assert.equal((await child).stdout, 'hello ' + data + ' done');
  };
  await Promise.all([request('one'), request('two'), run('b', 'status')]);
  const rexBin = join(dir, 'rex');
  await writeFile(rexBin, `#!/usr/bin/env ${process.versions.bun ? 'bun' : 'node'}
const socket = require('node:net').connect(decodeURIComponent(new URL(process.argv[4]).pathname));
socket.write(process.argv[5]);
socket.pipe(process.stdout);
`, { mode: 0o700 });
  const bridged = await promisify(execFile)(process.execPath, args('b', 'rex', 'anna', 'whoami'), {
    timeout: 10000, env: { ...process.env, REX_BIN: rexBin, NODE_EXTRA_CA_CERTS: cert },
  });
  assert.equal(bridged.stdout, 'reply:whoami', bridged.stderr);
  // Use real OpenSSH with no user config or keys. Our stub remote speaks
  // only an obsolete banner and disconnects before authentication.
  const wrapper = join(dir, 'ssh');
  await writeFile(wrapper, '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null -o BatchMode=yes -o IdentityAgent=none -p 8022 "$@"\n', { mode: 0o700 });
  const result = await promisify(execFile)(process.execPath, args('b', 'ssh', 'someone@anna', 'true'), {
    timeout: 10000, env: { ...process.env, PATH: dir + ':' + process.env.PATH },
  }).then(() => null, error => error);
  assert.match(sshBanner, /^SSH-2.0-OpenSSH/, result?.stderr);
  assert.equal(result.code, 255);
  await run('a', 'serve', 'reset');
  assert.equal((await json('a', 'status')).shieldsUp, true);
  assert.deepEqual(await json('a', 'serve', 'status'), {});
  const fg = spawn(process.execPath, args('a', 'serve', ...forward), { timeout: 20000 });
  const finished = once(fg, 'close');
  await once(fg.stdout, 'data');
  await request('transient');
  fg.kill('SIGTERM');
  assert.equal((await finished)[0], 0);
  assert.equal((await json('a', 'status')).shieldsUp, true);
  await run('b', 'logout');
  await assert.rejects(run('b', 'status'), /Sign in/);
  await run('a', 'down');
  await assert.rejects(lstat(join(dir, 'a', 'ipn.sock')), { code: 'ENOENT' });
  assert.equal(await output('a', 'ip', '-4'), v4);
  console.log('ok: background lifecycle, profile reuse, status, ip, whois, ping, exit flags, TCP, Rex TLS, OpenSSH, HTTPS refusal and concurrent nc');
} finally {
  await Promise.all(['a', 'b'].map(name => run(name, 'down').catch(() => {})));
  local.close();
  ssh.close();
  rex?.close();
  await tailnet.close();
  await rm(dir, { recursive: true, force: true });
}
