import { once } from 'node:events';
import { connect as localConnect, createServer, SocketAddress } from 'node:net';
import { parseArgs } from 'node:util';
import { connect } from './node.mjs';
import { stream } from './transport.mjs';

const loopback = '127.0.0.1';

function port(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
    throw new Error('Expected a TCP port from 1 to 65535');
  return Number(value);
}

export function parseServe(args) {
  const { values } = parseArgs({
    args,
    options: {
      socks5: { type: 'string', multiple: true },
      forward: { type: 'string', multiple: true },
    },
  });
  if (values.socks5?.length > 1) throw new Error('Specify --socks5 only once');
  const socks5 = values.socks5 && port(values.socks5[0]);
  const forwards = new Map();
  for (const spec of values.forward ?? []) {
    if (!/^\d+:\d+$/.test(spec)) throw new Error('Expected --forward TAILNET_PORT:LOCAL_PORT');
    const [remote, local] = spec.split(':').map(port);
    if (forwards.has(remote)) throw new Error(`Duplicate tailnet port ${remote}`);
    if (local === socks5) throw new Error('Cannot forward to the SOCKS5 listener');
    forwards.set(remote, local);
  }
  if (!socks5 && !forwards.size) throw new Error('Specify --socks5 PORT or --forward TAILNET_PORT:LOCAL_PORT');
  return { socks5, forwards };
}

// Both ends allow half-close. A FIN in one direction must leave the reply
// path open. Stream piping bounds buffering in each direction.
function relay(local, conn, pending) {
  const peer = stream(conn, true);
  local.on('error', () => peer.destroy());
  peer.on('error', () => local.destroy());
  if (pending?.length) peer.write(pending);
  local.pipe(peer).pipe(local);
}

function success(localAddr) {
  const bound = SocketAddress.parse(localAddr);
  const v4 = bound.family === 'ipv4';
  const reply = Buffer.alloc(v4 ? 10 : 22);
  reply[0] = 5;
  reply[3] = v4 ? 1 : 4;
  if (v4) {
    reply.set(bound.address.split('.').map(Number), 4);
  } else {
    const [left, right] = bound.address.split('::').map((part) => part ? part.split(':') : []);
    left.forEach((v, i) => reply.writeUInt16BE(parseInt(v, 16), 4 + 2 * i));
    right?.forEach((v, i) => reply.writeUInt16BE(parseInt(v, 16), 20 - 2 * (right.length - i)));
  }
  reply.writeUInt16BE(bound.port, reply.length - 2);
  return reply;
}

// RFC 1928, no authentication, CONNECT only. Never resolve a name on the
// host. The request and even its first data bytes may arrive in one packet.
async function handshake(socket) {
  const input = socket.iterator({ destroyOnReturn: false });
  let pending = Buffer.alloc(0);
  async function take(n) {
    while (pending.length < n) {
      const { value, done } = await input.next();
      if (done) throw new Error('Incomplete SOCKS5 handshake');
      pending = Buffer.concat([pending, value]);
    }
    const result = pending.subarray(0, n);
    pending = pending.subarray(n);
    return result;
  }
  try {
    const [version, count] = await take(2);
    if (version !== 5 || !(await take(count)).includes(0)) return { greetingFailed: true };
    socket.write(Buffer.from([5, 0]));
    const [ver, cmd, reserved, type] = await take(4);
    if (ver !== 5 || reserved !== 0) return { error: 1 };
    if (cmd !== 1) return { error: 7 };
    let host;
    if (type === 1) {
      host = [...await take(4)].join('.');
    } else if (type === 4) {
      const ip = await take(16);
      host = '[' + Array.from({ length: 8 }, (_, i) => ip.readUInt16BE(i * 2).toString(16)).join(':') + ']';
    } else if (type === 3) {
      const [length] = await take(1);
      host = (await take(length)).toString('latin1');
      if (!/^[a-zA-Z0-9._-]+$/.test(host)) return { error: 8 };
    } else {
      return { error: 8 };
    }
    const port = (await take(2)).readUInt16BE();
    if (!port) return { error: 1 };
    return { address: `${host}:${port}`, pending };
  } finally {
    await input.return();
  }
}

async function socks(socket, ipn) {
  socket.setTimeout(15000, () => socket.destroy());
  const request = await handshake(socket);
  const finish = (bytes) => socket.end(Buffer.from(bytes), () => socket.destroy());
  if (request.greetingFailed) return finish([5, 255]);
  const fail = (code) => finish([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  if (request.error) return fail(request.error);
  socket.setTimeout(0);
  let conn;
  try {
    conn = await ipn.dial('tcp', request.address);
  } catch (error) {
    return fail(({ ENETUNREACH: 3, ENOTFOUND: 4, ECONNREFUSED: 5, ETIMEDOUT: 6 })[error.code] ?? 1);
  }
  if (socket.destroyed) return conn.close();
  try {
    socket.write(success(conn.localAddr));
    relay(socket, conn, request.pending);
  } catch (error) {
    conn.close();
    throw error;
  }
}

export async function serve(profile, { socks5, forwards }) {
  const stopped = Promise.withResolvers();
  let ready = false;
  const onTCP = (port, conn) => {
    const target = forwards.get(port);
    if (!ready || !target) return conn.close();
    relay(localConnect({ host: loopback, port: target, allowHalfOpen: true }), conn);
  };
  const { ipn, status } = await connect(profile, 'serve', { socks5, forwards, onTCP, fail: stopped.reject });
  if (status.shieldsUp !== (forwards.size === 0)) throw new Error('Unexpected Tailscale shields setting. Rebuild the WASM module.');
  let server;
  try {
    if (socks5) {
      server = createServer({ allowHalfOpen: true }, (socket) => {
        socket.on('error', () => socket.destroy());
        socks(socket, ipn).catch(() => socket.destroy());
      });
      server.listen(socks5, loopback);
      await once(server, 'listening');
      server.on('error', stopped.reject);
      console.log(`SOCKS5 listening on ${loopback}:${socks5}`);
    }
    for (const [port, local] of forwards)
      console.log(`Forwarding tailnet TCP ${port} to ${loopback}:${local}`);
    process.once('SIGINT', stopped.resolve);
    process.once('SIGTERM', stopped.resolve);
    ready = true;
    console.log(`Serving as ${status.self.dnsName || status.self.name} (${status.self.addresses.join(', ')})`);
    await stopped.promise;
  } finally {
    ready = false;
    server?.close();
  }
}
