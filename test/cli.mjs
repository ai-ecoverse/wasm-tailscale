import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BunWebSocket } from '../package/bin/node.mjs';
import { startTailnet, tailnetAvailable } from './tailnet.mjs';

if (!process.env.HEADSCALE) {
  console.error('skip: set HEADSCALE to run the CLI login test');
  process.exit(0);
}

const dir = await mkdtemp(join(tmpdir(), 'wasm-cli-'));
const state = join(dir, 'state');
const cli = fileURLToPath(new URL('../package/bin/wasm-tailscale.mjs', import.meta.url));
const execute = promisify(execFile);
const run = (...args) => execute(process.execPath, [cli, '--state-dir', state, ...args], { timeout: 30000 });
const tailnet = await startTailnet({ controlOnly: !tailnetAvailable });
try {
  if (process.versions.bun) {
    // /health rejects upgrades. Only an explicit cancellation during the
    // handshake should suppress the error that would deadlock Go on logout.
    for (const cancel of [true, false]) {
      const ws = new BunWebSocket(tailnet.controlURL.replace(/^http/, 'ws') + '/health');
      let failed = false;
      ws.addEventListener('error', () => { failed = true; });
      const closed = once(ws, 'close', { signal: AbortSignal.timeout(5000) });
      if (cancel) ws.close();
      await closed;
      assert.equal(failed, !cancel);
    }
  }

  await assert.rejects(run('login', '--control-url', 'http://example.org'), /HTTPS control URL/);
  await assert.rejects(run('nc', 'peer', '65536'), /TCP port/);
  await assert.rejects(run('status'), /Sign in with wasm-tailscale login first/);
  const login = run('login', '--control-url', tailnet.controlURL, '--hostname', 'laptop');
  const link = new Promise((resolve, reject) => {
    let output = '';
    login.child.stderr.on('data', (data) => {
      output += data;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/register\/([^\s]+)\n/);
      if (match) resolve(match[1]);
    });
    login.then(() => reject(new Error('Expected an interactive sign-in URL')), reject);
  });
  const authID = await link;
  await assert.rejects(run('status'), /Another command is using/);
  await tailnet.approve(authID);
  const { stdout } = await login;
  assert.match(stdout, /^Signed in as laptop\.slicc\.test/);
  assert.ok(!stdout.includes(authID));

  const status = JSON.parse((await run('status')).stdout);
  assert.equal(status.state, 'Running');
  assert.equal(status.shieldsUp, true);
  assert.ok(stdout.includes(status.self.addresses[0]), 'the next process uses the same address');
  const file = join(state, 'node.sqlite');
  assert.equal((await stat(state)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await chmod(state, 0o755);
  await assert.rejects(run('status'), /private state directory/);
  await chmod(state, 0o700);
  await chmod(file, 0o644);
  await assert.rejects(run('status'), /private state file/);
  await chmod(file, 0o600);
  await assert.rejects(run('login', '--control-url', 'https://other.invalid'), /separate --state-dir/);

  if (tailnet.peer) {
    await run('up', '--exit-node=exit');
    try {
      assert.equal(JSON.parse((await run('status')).stdout).exitNode?.name, 'exit');
      await run('set', '--exit-node=');
    } finally {
      await run('down');
    }
    const [host, port] = tailnet.peer.echo.split(':');
    const echo = run('nc', host, port);
    echo.child.stdin.end('hello');
    assert.equal((await echo).stdout, 'got hello then EOF');
  }
  await run('logout');
  await assert.rejects(run('status'), /Sign in with wasm-tailscale login first/);

  const keyed = run('login', '--auth-key-stdin');
  keyed.child.stdin.end(tailnet.key);
  const result = await keyed;
  assert.ok(!result.stdout.includes(tailnet.key) && !result.stderr.includes(tailnet.key));
  const contents = await readFile(file);
  assert.ok(!contents.includes(tailnet.key));
  assert.ok(!contents.includes(Buffer.from(tailnet.key).toString('hex')));
  await run('logout');
  console.log('ok: CLI sign-in link, profile lock, rejoin, permissions, logout and auth key');
} finally {
  await tailnet.close();
  await rm(dir, { recursive: true, force: true });
}
