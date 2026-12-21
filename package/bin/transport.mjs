import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, isIPv6 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { pathToFileURL } from 'node:url';

const bundledRex = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';
const address = (host, port) => isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;

// Let Node drive one read and one write at a time, including when TLS wraps
// the stream. EOF on stdin must still allow a reply from the peer.
export function stream(conn, allowHalfOpen = false) {
  return new Duplex({
    allowHalfOpen,
    read() {
      conn.read().then((chunk) => this.push(chunk), (err) => this.destroy(err));
    },
    write(chunk, _, done) {
      conn.write(chunk).then(() => done(), done);
    },
    final(done) {
      if (!this.readableEnded) conn.closeWrite();
      done();
    },
    destroy(err, done) {
      conn.close();
      done(err);
    },
  });
}

export async function nc(ipn, host, port) {
  const socket = stream(await ipn.dial('tcp', address(host, port)));
  process.stdin.pipe(socket).pipe(process.stdout, { end: false });
  await once(socket, 'end');
}

// Rex speaks HTTP and WebSocket on a Unix socket. Wrap those bytes in TLS
// to the actual tailnet peer, keeping Rex's existing owner check on the server.
async function bridge(local, ipn, peer) {
  local.on('error', () => local.destroy());
  const conn = await ipn.dial('tcp', address(peer.addresses[0], 443));
  if (local.destroyed) return conn.close();
  const remote = tlsConnect({
    socket: stream(conn),
    servername: peer.dnsName.replace(/\.$/, ''),
    rejectUnauthorized: true,
  });
  local.on('close', () => remote.destroy());
  remote.on('error', (err) => {
    // The WASM reader closes TCP at EOF. A final TLS close_notify write
    // can then fail after the peer's complete reply has been received.
    if (local.destroyed || remote.readableEnded) return;
    console.error(`Rex TLS: ${err.message}`);
    local.destroy();
  });
  local.pipe(remote).pipe(local);
}

async function runRex(binary, args) {
  const child = spawn(binary, args, { stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  return code ?? 1;
}

export async function rex(ipn, peers, host, args) {
  if (host.startsWith('https://')) {
    const url = new URL(host);
    if (url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      throw new Error('Expected the HTTPS address from rex server tailscale pair');
    host = url.hostname;
  }
  const name = host.toLowerCase().replace(/\.$/, '');
  const peer = peers.find((p) => {
    const dns = p.dnsName.toLowerCase().replace(/\.$/, '');
    return dns && (name === dns || name === dns.split('.')[0]);
  });
  if (!peer) throw new Error(`No tailnet peer named ${host}. Check wasm-tailscale status.`);
  const dir = mkdtempSync(join(tmpdir(), 'wasm-rex-'));
  const path = join(dir, 'rex.sock');
  const server = createServer((local) => {
    bridge(local, ipn, peer).catch((err) => {
      console.error(`Rex connection: ${err.message}`);
      local.destroy();
    });
  });
  try {
    if (Buffer.byteLength(path) > 103) throw new Error('Set TMPDIR to a shorter path for the Rex socket');
    server.listen(path);
    await once(server, 'listening');
    const endpoint = `unix://${pathToFileURL(path).pathname}`;
    const argv = ['--autostart=false', '-S', endpoint, ...(args.length ? args : ['whoami'])];
    try {
      return await runRex(process.env.REX_BIN || 'rex', argv);
    } catch (error) {
      if (error.code !== 'ENOENT' || process.env.REX_BIN) throw error;
      if (process.platform === 'darwin' && existsSync(bundledRex)) return await runRex(bundledRex, argv);
      throw new Error('Install the Rex CLI or set REX_BIN to its executable path');
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
