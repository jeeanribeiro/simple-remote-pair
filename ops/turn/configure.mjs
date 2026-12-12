import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';

const runtime = new URL('./runtime/', import.meta.url);
const config = new URL('turnserver.conf', runtime);

// Keep relay allocations away from special-use networks and the local host.
const denied = [
  ['0.0.0.0', '0.255.255.255'],
  ['10.0.0.0', '10.255.255.255'],
  ['100.64.0.0', '100.127.255.255'],
  ['127.0.0.0', '127.255.255.255'],
  ['169.254.0.0', '169.254.255.255'],
  ['172.16.0.0', '172.31.255.255'],
  ['192.0.0.0', '192.0.2.255'],
  ['192.168.0.0', '192.168.255.255'],
  ['198.18.0.0', '198.19.255.255'],
  ['198.51.100.0', '198.51.100.255'],
  ['203.0.113.0', '203.0.113.255'],
  ['224.0.0.0', '255.255.255.255'],
];

function addressNumber(ip) {
  return ip.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}

function publicAddress(address) {
  if (!isIPv4(address)) return false;
  const value = addressNumber(address);
  return !denied.some(
    ([first, last]) => value >= addressNumber(first) && value <= addressNumber(last),
  );
}

function hostname(value) {
  if (typeof value !== 'string' || value.length > 253) return false;
  if (isIPv4(value)) return publicAddress(value);
  return (
    value.includes('.') &&
    value.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) &&
    /[a-z]/i.test(value.split('.').at(-1))
  );
}

async function initialize(host, external, bind = external) {
  if (!hostname(host) || !publicAddress(external) || !isIPv4(bind) || bind === '0.0.0.0') {
    throw new Error(
      'Use a DNS hostname or public IPv4 address, a public IPv4 address, and an optional interface IPv4 address.',
    );
  }
  const secret = randomBytes(32).toString('hex');
  const lines = [
    `realm=${host}`,
    `listening-ip=${bind}`,
    `relay-ip=${bind}`,
    `external-ip=${external}/${bind}`,
    'listening-port=3478',
    'min-port=49160',
    'max-port=49223',
    'use-auth-secret',
    `static-auth-secret=${secret}`,
    'no-cli',
    'no-stun',
    'no-tls',
    'no-dtls',
    'no-tcp-relay',
    'no-multicast-peers',
    'user-quota=8',
    'total-quota=24',
    'max-bps=2000000',
    'bps-capacity=16000000',
    ...denied.map(([first, last]) => `denied-peer-ip=${first}-${last}`),
  ];
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await writeFile(config, `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  console.log('Created a private Coturn configuration in ops/turn/runtime/turnserver.conf.');
}

async function issue(minutes = '120') {
  const duration = Number(minutes);
  if (!Number.isInteger(duration) || duration < 5 || duration > 120) {
    throw new Error('Choose a lifetime from 5 to 120 minutes.');
  }
  const settings = await readFile(config, 'utf8');
  const host = /^realm=([^\r\n]+)$/m.exec(settings)?.[1];
  const secret = /^static-auth-secret=([a-f0-9]{64})$/m.exec(settings)?.[1];
  if (!host || !hostname(host) || !secret)
    throw new Error('The generated TURN configuration is invalid.');
  const expires = Math.floor(Date.now() / 1000) + duration * 60;
  const username = `${expires}:${randomBytes(12).toString('hex')}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  console.log(
    JSON.stringify(
      {
        urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`],
        username,
        credential,
      },
      null,
      2,
    ),
  );
}

try {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'init' && (args.length === 2 || args.length === 3)) await initialize(...args);
  else if (action === 'credentials' && args.length <= 1) await issue(...args);
  else
    throw new Error(
      'Usage: configure.mjs init <host> <public-ipv4> [interface-ipv4] | credentials [minutes]',
    );
} catch (error) {
  if (error.code === 'EEXIST') console.error('An existing TURN configuration was kept.');
  else if (error.code === 'ENOENT') console.error('Run init to create a TURN configuration first.');
  else console.error(error.message);
  process.exitCode = 1;
}
