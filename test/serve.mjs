import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseServe } from '../package/bin/serve.mjs';
import { startTailnet } from './tailnet.mjs';

for (const args of [
  [], ['--socks5', '0'], ['--socks5', '1080', '--socks5', '1081'],
  ['--forward', '1:65536'], ['--forward', '123:0'], ['--forward', '80:host:90'],
  ['--forward', '80:90', '--forward', '080:91'], ['--socks5', '1080', '--forward', '90:1080'],
]) assert.throws(() => parseServe(args));

if (!process.env.HEADSCALE) {
  console.error('skip: set HEADSCALE for the two-node proxy tests');
  process.exit(0);
}

const host = '127.0.0.1';
const dir = await mkdtemp(join(tmpdir(), 'wasm-serve-'));
const cli = fileURLToPath(new URL('../package/bin/wasm-tailscale.mjs', import.meta.url));
const args = (name, ...rest) => [cli, '--state-dir', join(dir, name), ...rest];
const run = (...argv) => promisify(execFile)(process.execPath, args(...argv), { timeout: 30000 });
const tailnet = await startTailnet({ controlOnly: true });
const children = new Set();

async function serve(name, ...flags) {
  const child = spawn(process.execPath, args(name, 'serve', ...flags), { timeout: 120000 });
  children.add(child);
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (b) => { stderr += b; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (b) => {
      stdout += b;
      if (stdout.includes('Serving as ')) resolve();
    });
    child.on('error', reject);
    child.once('close', (code) => {
      children.delete(child);
      reject(new Error(`serve exited with ${code}: ${stderr}`));
    });
  });
  return child;
}

async function stop(child) {
  const done = once(child, 'close');
  child.kill('SIGTERM');
  assert.equal((await done)[0], 0);
}

async function freePort() {
  const server = createServer().listen(0, host);
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

async function exchange(port, ...chunks) {
  const socket = connect({ host, port });
  socket.setTimeout(15000, () => socket.destroy(new Error('SOCKS timeout')));
  const result = [];
  socket.on('data', (b) => result.push(b));
  const done = once(socket, 'end');
  for (const chunk of chunks) {
    socket.write(chunk);
    if (chunks.length > 1) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  socket.end();
  await done;
  return Buffer.concat(result);
}

const hello = Buffer.from([5, 1, 0]);
const request = (addr, port) => Buffer.from([5, 1, 0, ...addr, port >> 8, port & 255]);
const name = (dns) => [3, dns.length, ...Buffer.from(dns)];
function ipv6Address(ip) {
  const [left, right] = ip.split('::').map((part) => part ? part.split(':') : []);
  const words = right ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return [4, ...Buffer.from(words.map((word) => word.padStart(4, '0')).join(''), 'hex')];
}

const web = createHttpServer((req, res) => res.end(`received ${req.url}`));
const service = createServer({ allowHalfOpen: true }, (socket) => {
  const buffers = [];
  socket.on('data', (chunk) => buffers.push(chunk));
  socket.on('end', () => socket.end(Buffer.concat([Buffer.from('reply:'), ...buffers])));
  socket.on('error', () => socket.destroy());
});
try {
  web.listen(0, host);
  await once(web, 'listening');
  service.listen(0, host);
  await once(service, 'listening');
  const local = service.address().port;
  for (const node of ['server', 'client']) {
    const login = run(node, 'login', '--hostname', node, '--control-url', tailnet.controlURL, '--auth-key-stdin');
    login.child.stdin.end(tailnet.key);
    await login;
  }
  const status = JSON.parse((await run('server', 'status')).stdout);
  const [v4, v6] = status.self.addresses;
  const server = await serve('server',
    '--forward', `8080:${local}`, '--forward', `8081:${local}`,
    '--forward', `8083:${web.address().port}`, '--socks5', String(await freePort()));
  const proxy = await freePort();
  const client = await serve('client', '--socks5', String(proxy));

  assert.deepEqual(await exchange(proxy, Buffer.from([5, 1, 2])), Buffer.from([5, 255]));
  for (const [command, type, error] of [[2, 1, 7], [3, 1, 7], [1, 7, 8]]) {
    const res = await exchange(proxy, Buffer.from([...hello, 5, command, 0, type]));
    assert.equal(res[3], error);
  }
  const refused = await exchange(proxy, Buffer.concat([hello, request(name('server'), 8082)]));
  assert.equal(refused[2], 5);
  assert.notEqual(refused[3], 0, 'unmapped port must be refused');

  const ipv4 = [1, ...v4.split('.').map(Number)];
  const ipv6 = ipv6Address(v6);
  async function check(addr, port, payload, fragment) {
    const header = request(addr, port);
    const res = fragment
      ? await exchange(proxy, hello.subarray(0, 1), hello.subarray(1), header.subarray(0, 3), header.subarray(3), payload)
      : await exchange(proxy, Buffer.concat([hello, header, payload]));
    assert.deepEqual([...res.subarray(0, 5)], [5, 0, 5, 0, 0]);
    assert.ok([1, 4].includes(res[5]));
    assert.ok(res.subarray(res[5] === 1 ? 12 : 24).equals(Buffer.concat([Buffer.from('reply:'), payload])), 'reply after EOF');
  }
  await Promise.all([
    check(name('server'), 8080, randomBytes(1024 * 1024), false),
    check(ipv4, 8081, Buffer.from('fragmented'), true),
    check(ipv6, 8080, Buffer.from('v6'), false),
  ]);
  const curl = await promisify(execFile)('curl', [
    '-q', '--fail', '--silent', '--show-error', '--max-time', '15', '--noproxy', '',
    '--proxy', `socks5h://${host}:${proxy}`, 'http://server:8083/check',
  ]);
  assert.equal(curl.stdout, 'received /check');
  await stop(client);
  const direct = run('client', 'nc', v4, '8080');
  direct.child.stdin.end('direct');
  assert.equal((await direct).stdout, 'reply:direct');
  await stop(server);
  assert.equal(JSON.parse((await run('server', 'status')).stdout).shieldsUp, true);
  console.log('ok: two WASM nodes, curl SOCKS5, MagicDNS, IPv4/IPv6, concurrent TCP forwards, half-close, refused port and shields restored');
} finally {
  for (const child of children) child.kill();
  service.close();
  web.close();
  await tailnet.close();
  await rm(dir, { recursive: true, force: true });
}
