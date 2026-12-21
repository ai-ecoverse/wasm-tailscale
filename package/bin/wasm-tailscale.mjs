#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { background, client, running, runNode } from './control.mjs';
import { parseServe } from './serve.mjs';
import { connect, openProfile } from './node.mjs';
import { nc, rex } from './transport.mjs';

const help = `Usage: wasm-tailscale [--state-dir DIR] COMMAND

  login [--hostname NAME] [--login-server URL] [--auth-key-stdin | --auth-key=file:PATH]
  up [login flags] [--exit-node HOST]   Sign in and run a background node
  down                                 Stop the node and keep its identity
  set --exit-node HOST                 Change the running node (empty to clear)
  status [--json]                      Compact status or full Tailscale JSON
  ip [-1|-4|-6] [HOST]                 Print tailnet addresses
  whoami [--json]                      Show this device and its owner
  whois [--json] IP[:PORT]             Look up a tailnet identity
  ping [--c COUNT] HOST                Send TSMP probes to a peer
  nc HOST PORT                         Connect stdin and stdout to a TCP port
  ssh [USER@]HOST [COMMAND...]         Run system SSH through nc
  rex HOST [ARGS...]                   Run Rex against the peer's HTTPS service
  serve [--bg] [--exit-node HOST] [--socks5 PORT] [--forward REMOTE:LOCAL]...
        [--tcp PORT tcp://localhost:PORT | --https PORT http://localhost:PORT]
  serve status [--json] | serve reset  Inspect or remove the running listeners
  logout                               Stop and sign out
  version [--json]                     Show the CLI and Tailscale versions

Use Node.js 24+ on macOS or Linux, or Bun (tested on macOS with 1.4.3).
Login prints a browser sign-in link. --control-url is an alias for --login-server.
Commands reuse a running node or connect for their own lifetime.
Default state directory: ~/.local/state/wasm-tailscale`;

function loginOptions(args, up) {
  const { values: flags } = parseArgs({ args, options: {
    hostname: { type: 'string' },
    'control-url': { type: 'string' },
    'login-server': { type: 'string' },
    'auth-key': { type: 'string' },
    'auth-key-stdin': { type: 'boolean' },
    ...(up ? { 'exit-node': { type: 'string' } } : {}),
  } });
  if (flags['control-url'] !== undefined && flags['login-server'] !== undefined)
    throw new Error('Choose --login-server or --control-url');
  let controlURL = flags['login-server'] ?? flags['control-url'];
  if (controlURL !== undefined) {
    const url = new URL(controlURL);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
      throw new Error('Use an HTTPS control URL or a local http://127.0.0.1 test server');
    if (url.username || url.password || url.search || url.hash)
      throw new Error('Use a control URL without credentials, query or fragment');
    controlURL = url.href.replace(/\/$/, '');
  }
  let authKey;
  const key = flags['auth-key'];
  if (key !== undefined || flags['auth-key-stdin']) {
    if (key !== undefined && (!key.startsWith('file:') || key.length === 5 || flags['auth-key-stdin']))
      throw new Error('Use --auth-key=file:PATH or --auth-key-stdin');
    if (!key && process.stdin.isTTY) throw new Error('Redirect a file or pipe an auth key to stdin');
    authKey = readFileSync(key ? key.slice(5) : 0, 'utf8').trim();
    if (!authKey) throw new Error('Expected an auth key');
  }
  return { login: true, hostname: flags.hostname, exitNode: flags['exit-node'], controlURL, authKey };
}

function findNode(status, host) {
  if (!host) return status.self;
  const name = host.toLowerCase().replace(/\.$/, '');
  const matches = [status.self, ...status.peers].filter((peer) => {
    const dns = peer.dnsName.toLowerCase().replace(/\.$/, '');
    return dns === name || dns.split('.')[0] === name || peer.addresses.includes(name);
  });
  if (matches.length !== 1) throw new Error('Expected one tailnet node matching ' + host);
  return matches[0];
}

function json(data) {
  console.log(JSON.stringify(data, null, 2));
}

async function ssh(dir, target, args) {
  if (!/^(?:[\w.-]+@)?[a-zA-Z0-9:][a-zA-Z0-9.:-]*$/.test(target ?? '') || target.startsWith('-'))
    throw new Error('Expected ssh [user@]host [command...]');
  // OpenSSH runs ProxyCommand via a shell. Keep paths and host data in
  // quoted variables, never interpolated into shell source or SSH tokens.
  const env = {
    ...process.env, WASM_RUNTIME: process.execPath, WASM_CLI: resolve(process.argv[1]),
    WASM_PROFILE: dir, WASM_HOST: target.split('@').at(-1),
  };
  const proxy = 'ProxyCommand="$WASM_RUNTIME" "$WASM_CLI" --state-dir "$WASM_PROFILE" nc "$WASM_HOST" %p';
  const child = spawn('ssh', ['-o', proxy, '--', target, ...args], { env, stdio: 'inherit' });
  return (await once(child, 'exit'))[0] ?? 1;
}

async function main() {
  const argv = process.argv.slice(2);
  let dir = join(homedir(), '.local/state/wasm-tailscale');
  if (argv[0] === '--state-dir') {
    argv.shift();
    dir = argv.shift();
  } else if (argv[0]?.startsWith('--state-dir=')) {
    dir = argv.shift().slice('--state-dir='.length);
  }
  if (!dir) throw new Error('Expected --state-dir DIR');
  dir = resolve(dir);
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') return console.log(help);
  if (command === '_run') {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    return runNode(dir, input.options, input.args);
  }
  const [host, port] = args;
  if (command === 'ssh') return ssh(dir, host, args.slice(1));
  if (command === 'version' || command === '--version') {
    const { values } = parseArgs({ args, options: { json: { type: 'boolean' } } });
    const info = JSON.parse(readFileSync(new URL('../dist/build-info.json', import.meta.url)));
    if (values.json) return json(info);
    return console.log(`wasm-tailscale ${info.version} (Tailscale ${info.tailscale.tag}, ${info.go})`);
  }
  if (command === 'login' || command === 'up') {
    const options = loginOptions(args, command === 'up');
    const active = await running(dir);
    if (active) {
      if (command === 'login' || options.hostname || options.authKey || options.controlURL)
        throw new Error('Run down before changing the login');
      if (options.exitNode !== undefined) await active.call('exit', options.exitNode);
      return;
    }
    if (command === 'up') return background(dir, options);
    const profile = openProfile(dir, options);
    const { status } = await connect({ ...profile, authKey: options.authKey }, command);
    return console.log(`Signed in as ${status.self.dnsName || status.self.name} (${status.self.addresses.join(', ')})`);
  }
  if (command === 'serve') {
    if (host === 'status' || host === 'reset') {
      if (host === 'reset' && args.length === 1) return (await running(dir))?.call('reset');
      if (host !== 'status' || args.length > 2 || (port && port !== '--json')) throw new Error(help);
      const active = await running(dir);
      return json(active ? await active.call('listeners') : {});
    }
    const { bg } = parseServe(args);
    const active = await running(dir);
    if (active) return active.attach(args, bg);
    return bg ? background(dir, {}, args) : runNode(dir, {}, args);
  }
  if (command === 'down' || command === 'logout') {
    if (args.length) throw new Error(help);
    await (await running(dir))?.call('down');
    if (command === 'down') return;
    await connect(openProfile(dir, {}), command);
    return console.log('Signed out');
  }
  if (command === 'set') {
    const { values } = parseArgs({ args, options: { 'exit-node': { type: 'string' } } });
    const active = await running(dir);
    if (!active || values['exit-node'] === undefined) throw new Error('Run up first, then set --exit-node HOST');
    return active.call('exit', values['exit-node']);
  }

  let flags, target;
  if (command === 'nc') {
    if (!host || args.length !== 2 || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
      throw new Error('Expected nc HOST PORT with a TCP port from 1 to 65535');
  } else if (command === 'rex') {
    if (!host) throw new Error('Expected rex HOST [ARGS...]');
  } else {
    const format = { json: { type: 'boolean' } };
    const options = {
      status: format, whoami: format, whois: format,
      ip: Object.fromEntries(['1', '4', '6'].map((short) => [short, { type: 'boolean', short }])),
      ping: { tsmp: { type: 'boolean' }, c: { type: 'string', short: 'c', default: '1' } },
    };
    if (!Object.hasOwn(options, command)) throw new Error(help);
    const { values, positionals } = parseArgs({ args, options: options[command], allowPositionals: true });
    flags = values;
    [target] = positionals;
    if (positionals.length > 1 || (['ping', 'whois'].includes(command) && !target)
      || (['status', 'whoami'].includes(command) && positionals.length)) throw new Error(help);
    if (command === 'ip' && Object.keys(flags).length > 1) throw new Error('Choose one of -1, -4 or -6');
    if (command === 'ping' && (!/^\d+$/.test(flags.c) || +flags.c < 1 || +flags.c > 100))
      throw new Error('Expected a ping count from 1 to 100');
  }

  let node = await running(dir);
  if (!node) {
    const { ipn, status } = await connect(openProfile(dir, {}), command);
    node = client(ipn, status);
  }
  const { status, dial, call } = node;
  if (command === 'nc') return nc(dial, host, port);
  if (command === 'rex') return rex(dial, status.peers, host, args.slice(1));
  if (command === 'status') return json(flags.json ? await call('full') : status);
  if (command === 'ip') {
    let addresses = findNode(status, target).addresses;
    if (flags['1']) addresses = addresses.slice(0, 1);
    if (flags['4'] || flags['6']) addresses = addresses.filter(ip => isIP(ip) === (flags['4'] ? 4 : 6));
    if (!addresses.length) throw new Error('No matching tailnet address');
    return console.log(addresses.join('\n'));
  }
  if (command === 'whoami' || command === 'whois') {
    const info = await call('whois', target ?? status.self.addresses[0]);
    if (flags.json) return json(info);
    return console.log(`${info.Node.Name}  ${info.UserProfile.LoginName || info.Node.Tags?.join(', ') || 'unknown'}`);
  }
  const ip = findNode(status, target).addresses[0];
  for (let i = 0; i < +flags.c; i++) {
    const ping = await call('ping', ip);
    console.log(`pong from ${target} (${ip}) via TSMP in ${Math.round(ping.LatencySeconds * 1000)}ms`);
  }
}

// Go stays alive indefinitely, so drain output before ending the process.
try {
  const code = await main();
  process.stdout.write('', () => process.exit(code ?? 0));
} catch (error) {
  process.stderr.write(`wasm-tailscale: ${error.message}\n`, () => process.exit(1));
}
