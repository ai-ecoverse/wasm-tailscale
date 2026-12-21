#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parseServe, serve } from './serve.mjs';
import { connect, openProfile } from './node.mjs';

const help = `Usage: wasm-tailscale [--state-dir DIR] COMMAND

  login [--hostname NAME] [--control-url URL] [--auth-key-stdin]
  status                        Show this node and its peers as JSON
  logout                        Sign this node out
  nc HOST PORT                  Connect stdin and stdout to a tailnet TCP port
  serve [--socks5 PORT] [--forward TAILNET_PORT:LOCAL_PORT]...
                                Run a loopback proxy and/or inbound TCP forwards
  rex HOST [ARGS...]            Run rex against the peer's HTTPS service

Use Node.js 24+ on macOS or Linux, or Bun (tested on macOS with 1.4.3).
Login prints a browser sign-in link.
Each command starts its own userspace node. Run one command at a time per
state directory (default ~/.local/state/wasm-tailscale).`;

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
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(help);
    return 0;
  }
  const [host, port] = args;
  const options = { login: command === 'login' };
  let authKey;
  let service;
  if (command === 'login') {
    const { values } = parseArgs({
      args,
      options: {
        'control-url': { type: 'string' },
        hostname: { type: 'string' },
        'auth-key-stdin': { type: 'boolean' },
      },
    });
    options.hostname = values.hostname;
    if (values['control-url'] !== undefined) {
      const url = new URL(values['control-url']);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
        throw new Error('Use an HTTPS control URL or a local http://127.0.0.1 test server');
      if (url.username || url.password || url.search || url.hash)
        throw new Error('Use a control URL without credentials, query or fragment');
      options.controlURL = url.href.replace(/\/$/, '');
    }
    if (values['auth-key-stdin']) {
      if (process.stdin.isTTY) throw new Error('Redirect a file or pipe an auth key to stdin');
      authKey = readFileSync(0, 'utf8').trim();
      if (!authKey) throw new Error('Expected an auth key on stdin');
    }
  } else if (command === 'serve') {
    service = parseServe(args);
  } else if (command === 'nc') {
    if (!host || args.length !== 2 || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
      throw new Error('Expected nc HOST PORT with a TCP port from 1 to 65535');
  } else if (command === 'rex') {
    if (!host) throw new Error('Expected rex HOST [ARGS...]');
  } else if (!['status', 'logout'].includes(command) || args.length) {
    throw new Error(help);
  }
  const profile = openProfile(dir, options);
  if (service) {
    await serve(profile, service);
    return 0;
  }
  profile.authKey = authKey;
  const { ipn, status } = await connect(profile, command);
  if (command === 'login') {
    console.log(`Signed in as ${status.self.dnsName || status.self.name} (${status.self.addresses.join(', ')})`);
  } else if (command === 'logout') {
    console.log('Signed out');
  } else if (command === 'status') {
    console.log(JSON.stringify(status, null, 2));
  } else {
    const { nc, rex } = await import('./transport.mjs');
    if (command === 'nc') await nc(ipn, host, port);
    else return rex(ipn, status.peers, host, args.slice(1));
  }
  return 0;
}

// Go stays alive indefinitely, so drain output before ending the process.
try {
  const code = await main();
  process.stdout.write('', () => process.exit(code));
} catch (error) {
  process.stderr.write(`wasm-tailscale: ${error.message}\n`, () => process.exit(1));
}
