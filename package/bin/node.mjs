import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function checkDirectory(dir) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error(`Use a private state directory owned by you (mode 0700): ${dir}`);
}

// A profile is a device identity. Two simultaneous control clients with the
// same keys would fight over which one receives the device's packets.
export function openProfile(dir, { hostname, controlURL, login }) {
  const file = join(dir, 'node.sqlite');
  if (!login && !existsSync(file)) throw new Error('Sign in with wasm-tailscale login first');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDirectory(dir);

  const mask = process.umask(0o077);
  let db;
  try {
    db = new DatabaseSync(file);
    process.once('exit', () => { if (db.isOpen) db.close(); });
  } finally {
    process.umask(mask);
  }
  const info = lstatSync(file);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error(`Expected a private state file (mode 0600): ${file}`);
  try {
    db.exec(`PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA secure_delete=ON;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS state (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      COMMIT;`);
  } catch (error) {
    if (error.errcode === 5) throw new Error(`Another command is using ${dir}`);
    throw error;
  }
  const get = db.prepare('SELECT value FROM state WHERE id = ?');
  const put = db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)');
  const del = db.prepare('DELETE FROM state WHERE id = ?');
  const config = JSON.parse(get.get('config')?.value ?? '{}');
  if (controlURL && config.controlURL !== undefined && controlURL !== config.controlURL)
    throw new Error('Use a separate --state-dir for each control server');
  config.controlURL = controlURL ?? config.controlURL ?? ''; // Empty selects the upstream default.
  config.hostname = hostname ?? config.hostname ?? 'wasm-cli';
  if (login) put.run('config', JSON.stringify(config));
  return {
    ...config,
    release() {
      // Bun can defer SQLite finalization while prepared statements exist.
      db.exec('PRAGMA locking_mode=NORMAL; SELECT 1 FROM state LIMIT 1;');
      db.close();
    },
    ephemeral: false,
    stateStorage: {
      getState: (id) => get.get('ipn:' + id)?.value ?? '',
      setState(id, value) {
        try {
          if (value) put.run('ipn:' + id, value);
          else del.run('ipn:' + id);
        } catch (error) {
          // The API can survive failed writes, but the CLI must not report a saved login.
          queueMicrotask(() => { throw error; });
          throw error;
        }
      },
    },
  };
}

// Bun reports an error before close when logout cancels a pending DERP
// handshake. coder/websocket's Go error callback tries to close again and
// blocks the JS thread waiting for that same close event. Keep the close
// event and forward errors from all connections we didn't cancel.
export class BunWebSocket extends WebSocket {
  #canceled = false;

  constructor(...args) {
    super(...args);
    this.addEventListener('error', (event) => {
      if (this.#canceled) event.stopImmediatePropagation();
    });
  }

  close(...args) {
    if (this.readyState === WebSocket.CONNECTING) this.#canceled = true;
    super.close(...args);
  }
}

async function loadWasm(controlURL) {
  if (process.versions.bun) globalThis.WebSocket = BunWebSocket;
  await import('../dist/wasm_exec.js');
  // wasm_exec normally sends Go logs (including sign-in URLs) to stdout.
  // Keep stdout byte-clean for nc and show the URL only on explicit login.
  globalThis.fs.writeSync = (_, data) => data.length;
  const go = new globalThis.Go();
  go.env.TS_WASM_CLI = '1';
  if (controlURL.startsWith('http://127.0.0.1:')) go.env.TS_DEBUG_USE_DERP_HTTP = '1';
  const wasm = readFileSync(new URL('../dist/main.wasm', import.meta.url));
  const { instance } = await WebAssembly.instantiate(wasm, go.importObject);
  // Go's net/http disables fetch when argv0 starts with "node". It checks
  // once at package init. Restore the real process before calling newIPN.
  const real = globalThis.process;
  try {
    globalThis.process = Object.create(real, { argv0: { value: 'browser' } });
    void go.run(instance).then(() => { throw new Error('Tailscale WASM exited'); });
  } finally {
    globalThis.process = real;
  }
  if (typeof globalThis.newIPN !== 'function') throw new Error('Tailscale WASM did not start');
}

export async function connect(profile, command, service) {
  await loadWasm(profile.controlURL);
  const ipn = globalThis.newIPN({ ...profile, onTCP: service?.onTCP });
  if (ipn instanceof Error) throw ipn;
  const { promise, resolve, reject } = Promise.withResolvers();
  let running = false;
  const fail = (error) => running && service ? service.fail(error) : reject(error);
  let loggingIn = false;
  let loggingOut = false;
  const timeout = setTimeout(
    () => reject(new Error('Timed out waiting for Tailscale')),
    command === 'login' ? 300_000 : 60_000
  );
  ipn.run({
    notifyState(state) {
      if (state === 'NeedsLogin') {
        if (command === 'logout') return resolve();
        if (command !== 'login') return fail(new Error('Sign in with wasm-tailscale login first'));
        if (!loggingIn) {
          loggingIn = true;
          ipn.login();
        }
      } else if (state === 'NeedsMachineAuth') {
        console.error('Waiting for device approval by a tailnet administrator.');
      } else if (state === 'Running') {
        if (command === 'logout') {
          if (!loggingOut) ipn.logout();
          loggingOut = true;
        } else {
          running = true;
          resolve();
        }
      }
    },
    notifyBrowseToURL(url) {
      if (command !== 'login' || !url) return;
      if (profile.authKey) return reject(new Error('Auth key did not complete login'));
      console.error(`Open this link to sign in:\n${url}`);
    },
    notifyNetMap() {},
    notifyPanicRecover(error) {
      fail(new Error(error));
    },
  });
  await promise.finally(() => clearTimeout(timeout));
  if (typeof ipn.cli !== 'function') throw new Error('Rebuild the WASM module for CLI support');
  const status = ipn.status();
  if (status instanceof Error) throw status;
  return { ipn, status: JSON.parse(status) };
}
