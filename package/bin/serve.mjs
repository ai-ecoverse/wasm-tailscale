import { once } from 'node:events';
import { connect as localConnect, createServer, SocketAddress } from 'node:net';
import { parseArgs } from 'node:util';
import { stream } from './transport.mjs';

const loopback = '127.0.0.1';

function port(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
    throw new Error('Expected a TCP port from 1 to 65535');
  return Number(value);
}

export function parseServe(args) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    args,
    options: {
      bg: { type: 'boolean' },
      tcp: { type: 'string' },
      https: { type: 'string' },
      'exit-node': { type: 'string' },
      socks5: { type: 'string', multiple: true },
      forward: { type: 'string', multiple: true },
    },
  });
  if (values.socks5?.length > 1) throw new Error('Specify --socks5 only once');
  const socks5 = values.socks5 && port(values.socks5[0]);
  const forwards = new Map();
  const specs = values.forward ?? [];
  if (values.tcp !== undefined || values.https !== undefined || positionals.length) {
    if (values.tcp !== undefined && values.https !== undefined)
      throw new Error('Choose --tcp or --https');
    if (positionals.length !== 1) throw new Error('Provide exactly one loopback target');
    const target = positionals[0];
    const pattern = values.tcp !== undefined
      ? /^(?:tcp:\/\/(?:127\.0\.0\.1|localhost):)?(\d+)$/
      : /^(?:http:\/\/(?:127\.0\.0\.1|localhost):)?(\d+)\/?$/;
    const match = pattern.exec(target);
    if (!match) throw new Error('Expected a local port or loopback URL');
    if (values.tcp === undefined) values.https ??= '443';
    specs.push(`${values.tcp ?? values.https}:${match[1]}`);
  }
  for (const spec of specs) {
    if (!/^\d+:\d+$/.test(spec)) throw new Error('Expected --forward TAILNET_PORT:LOCAL_PORT');
    const [remote, local] = spec.split(':').map(port);
    if (forwards.has(remote)) throw new Error(`Duplicate tailnet port ${remote}`);
    if (local === socks5) throw new Error('Cannot forward to the SOCKS5 listener');
    forwards.set(remote, local);
  }
  if (!socks5 && !forwards.size) throw new Error('Specify --socks5, --forward, --tcp or an HTTPS target');
  return { socks5, forwards, https: values.https && port(values.https), bg: values.bg, exitNode: values['exit-node'] };
}

// Both ends allow half-close. A FIN in one direction must leave the reply
// path open. Stream piping bounds buffering in each direction.
export function relay(local, conn, pending) {
  const peer = stream(conn, true);
  local.on('error', () => peer.destroy());
  // A normal local close may still have queued writes on the WASM side.
  local.on('close', () => { if (!local.readableEnded) peer.destroy(); });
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

// One group owns the listeners. A reset drops existing connections too,
// including pending SOCKS handshakes and long-running HTTP requests.
export function listeners(fail) {
  let active;
  let changing = false;
  const sockets = new Set();
  function track(socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    return socket;
  }

  return {
    fail,
    onTCP(port, conn) {
      const target = active?.forwards.get(port);
      if (!target || changing) return conn.close();
      relay(track(localConnect({ host: loopback, port: target, allowHalfOpen: true })), conn);
    },
    status() {
      if (!active) return {};
      const { socks5, forwards, https } = active;
      return { socks5, forwards: Object.fromEntries(forwards), https };
    },
    async configure(ipn, options) {
      if (changing) throw new Error('Listener configuration in progress');
      if (active && options) throw new Error('Already serving. Run serve reset before changing listeners.');
      changing = true;
      let server;
      try {
        if (!options) {
          active?.server?.close();
          active = undefined;
          for (const socket of sockets) socket.destroy();
          await ipn.cli('ports', '{}');
          return;
        }
        const { socks5, forwards, https, exitNode } = options;
        if (socks5) {
          server = createServer({ allowHalfOpen: true }, (socket) => {
            if (server !== active?.server) return socket.destroy();
            track(socket).on('error', () => socket.destroy());
            socks(socket, ipn).catch(() => socket.destroy());
          });
          server.listen(socks5, loopback);
          await once(server, 'listening');
          server.on('error', fail);
        }
        if (exitNode !== undefined) await ipn.setExitNode(exitNode);
        await ipn.cli('ports', JSON.stringify({ Ports: [...forwards.keys()], HTTPS: https }));
        if (JSON.parse(ipn.status()).shieldsUp !== !forwards.size)
          throw new Error('Unexpected Tailscale shields setting');
        active = { ...options, server };
      } catch (error) {
        server?.close();
        if (options) await ipn.cli('ports', '{}').catch(fail);
        throw error;
      } finally {
        changing = false;
      }
    },
  };
}

export function describe(status, { socks5, forwards = {}, https }) {
  const name = (status.self.dnsName || status.self.name).replace(/\.$/, '');
  const lines = [];
  if (socks5) lines.push(`SOCKS5 listening on ${loopback}:${socks5}`);
  for (const [port, local] of Object.entries(forwards)) {
    const source = +port === https ? `https://${name}:${port}` : `tailnet TCP ${port}`;
    lines.push(`Forwarding ${source} to ${loopback}:${local}`);
  }
  lines.push(`Serving as ${name} (${status.self.addresses.join(', ')})`);
  return lines.join('\n');
}
