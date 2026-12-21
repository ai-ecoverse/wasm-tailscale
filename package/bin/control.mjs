import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { connect as localConnect, createServer } from 'node:net';
import { join } from 'node:path';
import { checkDirectory, connect, openProfile } from './node.mjs';
import { describe, listeners, parseServe, relay } from './serve.mjs';
import { stream } from './transport.mjs';

function endpoint(dir, creating = false) {
  checkDirectory(dir);
  const path = join(dir, 'ipn.sock');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!creating && !stat) return;
  if (Buffer.byteLength(path) > (process.platform === 'darwin' ? 103 : 107))
    throw new Error('Use a shorter --state-dir for the control socket');
  if (stat && (!stat.isSocket() || stat.uid !== process.getuid()))
    throw new Error('Invalid control socket');
  return path;
}

// One JSON line per direction. A successful dial switches the same Unix
// socket to a byte stream. The peer may already have sent its first bytes.
function readLine(socket, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const failed = () => reject(new Error('Control connection closed'));
    const read = (part) => {
      const sep = part.indexOf(10);
      const bytes = sep < 0 ? part : part.subarray(0, sep);
      chunks.push(bytes);
      size += bytes.length;
      if (size > limit) return socket.destroy(new Error('Control message too large'));
      if (sep < 0) return;
      socket.pause();
      socket.off('data', read);
      socket.off('end', failed);
      socket.off('close', failed);
      socket.off('error', reject);
      if (part.length > sep + 1) socket.unshift(part.subarray(sep + 1));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (error) { reject(error); }
    };
    socket.once('error', reject);
    socket.once('end', failed);
    socket.once('close', failed);
    socket.on('data', read);
  });
}

function send(socket, value) {
  socket.write(JSON.stringify(value) + '\n');
}

async function request(path, op, arg, keep = false) {
  const socket = localConnect({ path, allowHalfOpen: true });
  try {
    await once(socket, 'connect');
    socket.setTimeout(155000, () => socket.destroy(new Error('Control request timed out')));
    send(socket, { op, arg });
    const result = await readLine(socket, 64 << 20);
    if (result.error) throw new Error(result.error);
    if (keep) {
      socket.setTimeout(0);
      return { data: result.data, socket };
    }
    socket.destroy();
    return result.data;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function running(dir) {
  try {
    const path = endpoint(dir);
    if (!path) return;
    const call = (op, arg) => request(path, op, arg);
    const status = await call('status');
    return {
      status, call,
      dial: async (address) => (await request(path, 'dial', address, true)).socket,
      async attach(args, bg) {
        const { data, socket } = await request(path, 'serve', args, true);
        console.log(data);
        if (bg) { socket.destroy(); return; }
        const done = once(socket, 'end');
        const stop = () => socket.end();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        socket.resume();
        await done;
        socket.destroy();
      },
    };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') return;
    throw err;
  }
}

export function client(ipn, status) {
  return {
    status,
    dial: async (address) => stream(await ipn.dial('tcp', address)),
    async call(op, arg) {
      switch (op) {
        case 'status': return JSON.parse(ipn.status());
        case 'whois':
        case 'ping':
        case 'full': return JSON.parse(await ipn.cli(op === 'full' ? 'status' : op, arg ?? ''));
        case 'exit': return ipn.setExitNode(arg);
        default: throw new Error('Unknown control operation');
      }
    },
  };
}

export async function runNode(dir, options, args) {
  const profile = openProfile(dir, options);
  const path = endpoint(dir, true);
  // Only the exclusive SQLite owner can remove a stale socket.
  if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  const done = Promise.withResolvers();
  const group = listeners(done.reject);
  const { ipn, status } = await connect({ ...profile, authKey: options.authKey }, options.login ? 'login' : 'serve', group);
  const local = client(ipn, status);
  let attached;
  async function configure(flags, socket) {
    const parsed = parseServe(flags);
    await group.configure(ipn, parsed);
    if (socket && !parsed.bg) {
      attached = socket;
      const detach = () => {
        if (attached !== socket) return;
        attached = undefined;
        group.configure(ipn, null).then(() => socket.end(), done.reject);
      };
      socket.once('end', detach);
      socket.once('close', detach);
      socket.resume();
      if (socket.destroyed || socket.readableEnded) detach();
    }
    return describe(status, group.status());
  }
  if (options.exitNode !== undefined) await local.call('exit', options.exitNode);
  if (args) await configure(args);
  async function handle(socket) {
    socket.setTimeout(10000, () => socket.destroy());
    const { op, arg } = await readLine(socket, 32768);
    socket.setTimeout(0);
    if (op === 'dial') {
      const conn = await ipn.dial('tcp', arg);
      if (socket.destroyed) return conn.close();
      send(socket, {});
      relay(socket, conn);
      return;
    }
    if (op === 'down') {
      server.close();
      try {
        profile.release();
        socket.end('{}\n', done.resolve);
      } catch (error) {
        done.reject(error);
      }
      return;
    }
    if (op === 'serve') {
      const data = await configure(arg, socket);
      send(socket, { data });
      if (attached === socket) return;
    } else if (op === 'reset') {
      await group.configure(ipn, null);
      const old = attached;
      attached = undefined;
      old?.end();
      send(socket, {});
    } else {
      send(socket, { data: op === 'listeners' ? group.status() : await local.call(op, arg) });
    }
    socket.end();
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy());
    handle(socket).catch((err) => {
      if (!socket.destroyed) socket.end(JSON.stringify({ error: err.message }) + '\n');
    });
  });
  const mask = process.umask(0o077);
  try { server.listen(path); } finally { process.umask(mask); }
  await once(server, 'listening');
  chmodSync(path, 0o600);
  server.on('error', done.reject);
  process.once('SIGINT', done.resolve);
  process.once('SIGTERM', done.resolve);
  console.log(describe(status, group.status()));
  try { await done.promise; } finally { if (server.listening) server.close(); }
}

// Keep keys off argv and out of the environment. Forward the sign-in link
// and wait for confirmation that both Tailscale and the socket are ready.
export async function background(dir, options, args) {
  const child = spawn(process.execPath, [process.argv[1], '--state-dir', dir, '_run'], {
    detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ options, args }));
  const interrupt = () => child.kill();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      child.on('error', reject);
      child.stderr.on('data', (data) => process.stderr.write(data));
      child.once('close', () => reject(new Error('Background node failed to start')));
      child.stdout.on('data', (data) => {
        output += data;
        if (/Serving as .*\n/.test(output)) {
          process.stdout.write(output);
          resolve();
        }
      });
    });
    child.unref();
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    child.stderr.destroy();
    child.stdout.destroy();
  }
}
