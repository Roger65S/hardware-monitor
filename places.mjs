// Turns an internet address into the name of who runs it.
// First choice: the published address blocks below. Second: an ordinary reverse
// name lookup through this PC's own DNS server. Addresses go nowhere else.
import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKS = {
  'Claude (Anthropic)': '160.79.104.0/21 2607:6bc0::/48',
  Outlook: '40.92.0.0/15 40.96.0.0/13 40.104.0.0/15 52.96.0.0/14 132.245.0.0/16',
  'Microsoft Teams': '52.112.0.0/14 52.122.0.0/15',
  'OneDrive and SharePoint': '13.107.136.0/22 40.108.128.0/17 52.104.0.0/14 104.146.128.0/17 150.171.40.0/22',
  Microsoft: '13.64.0.0/11 13.96.0.0/13 13.104.0.0/14 20.0.0.0/11 20.33.0.0/16 20.34.0.0/15 20.36.0.0/14 20.40.0.0/13 20.48.0.0/12 20.64.0.0/10 20.150.0.0/15 20.180.0.0/14 20.184.0.0/13 20.192.0.0/10 40.64.0.0/10 51.104.0.0/15 51.140.0.0/14 52.96.0.0/12 52.120.0.0/14 52.136.0.0/13 52.145.0.0/16 52.146.0.0/15 52.148.0.0/14 52.152.0.0/13 52.160.0.0/11 52.224.0.0/11 65.52.0.0/14 104.40.0.0/13 104.208.0.0/13 131.253.33.0/24 150.171.0.0/16 157.55.0.0/16 157.56.0.0/14 168.61.0.0/16 168.62.0.0/15 172.128.0.0/10 172.192.0.0/12 172.208.0.0/13 191.232.0.0/13 204.79.196.0/23 2603:1000::/24 2620:1ec::/36 2a01:111::/32',
  Google: '8.8.4.0/24 8.8.8.0/24 64.233.160.0/19 74.125.0.0/16 108.177.0.0/17 142.250.0.0/15 172.217.0.0/16 172.253.0.0/16 173.194.0.0/16 209.85.128.0/17 216.58.192.0/19 216.239.32.0/19 2607:f8b0::/32 2a00:1450::/32',
  'Google Cloud': '34.64.0.0/10 34.128.0.0/10 35.184.0.0/13 35.192.0.0/12 35.208.0.0/12 35.224.0.0/12 35.240.0.0/13 104.154.0.0/15 104.196.0.0/14 130.211.0.0/16 2600:1900::/28',
  Cloudflare: '1.1.1.0/24 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 104.16.0.0/13 104.24.0.0/14 108.162.192.0/18 131.0.72.0/22 141.101.64.0/18 162.158.0.0/15 172.64.0.0/13 173.245.48.0/20 188.114.96.0/20 190.93.240.0/20 197.234.240.0/22 198.41.128.0/17 2400:cb00::/32 2405:8100::/32 2405:b500::/32 2606:4700::/32 2803:f800::/32 2a06:98c0::/29 2c0f:f248::/32',
  Fastly: '23.235.32.0/20 104.156.80.0/20 140.248.64.0/18 140.248.128.0/17 146.75.0.0/17 151.101.0.0/16 157.52.64.0/18 167.82.0.0/17 172.111.64.0/18 199.27.72.0/21 199.232.0.0/16 2a04:4e40::/32 2a04:4e42::/32',
  Akamai: '2.16.0.0/13 23.0.0.0/12 23.32.0.0/11 23.64.0.0/14 23.72.0.0/13 23.192.0.0/11 95.100.0.0/15 96.6.0.0/15 96.16.0.0/15 104.64.0.0/10 184.24.0.0/13 184.50.0.0/15 184.84.0.0/14 2600:1400::/24',
  GitHub: '140.82.112.0/20 143.55.64.0/20 185.199.108.0/22 192.30.252.0/22 2606:50c0::/32',
  Meta: '31.13.24.0/21 31.13.64.0/18 57.144.0.0/14 129.134.0.0/16 157.240.0.0/16 163.70.128.0/17 179.60.192.0/22 185.60.216.0/22 2a03:2880::/32',
  Apple: '17.0.0.0/8 2620:149::/32',
  Steam: '103.10.124.0/23 146.66.152.0/21 155.133.224.0/19 162.254.192.0/21 185.25.180.0/22 205.196.6.0/24 208.64.200.0/22 208.78.164.0/22',
  RingCentral: '66.81.240.0/20 80.81.128.0/20 103.44.68.0/22 104.245.56.0/21 199.68.212.0/22 199.255.120.0/22',
  Netflix: '23.246.0.0/18 45.57.0.0/17 198.38.96.0/19',
  Zoom: '170.114.0.0/16',
  Dropbox: '162.125.0.0/16',
};
const SUFFIXES = {
  '1e100.net': 'Google', 'googleusercontent.com': 'Google Cloud',
  'amazonaws.com': 'Amazon Web Services', 'awsglobalaccelerator.com': 'Amazon Web Services', 'cloudfront.net': 'Amazon Web Services', 'amazon.com': 'Amazon',
  'akamaitechnologies.com': 'Akamai', 'akamai.net': 'Akamai', 'fbcdn.net': 'Meta', 'facebook.com': 'Meta', 'valve.net': 'Steam', 'steamserver.net': 'Steam',
  'github.com': 'GitHub', 'microsoft.com': 'Microsoft', 'msedge.net': 'Microsoft', 'azure.com': 'Microsoft', 'apple.com': 'Apple', 'nflxvideo.net': 'Netflix', 'cloudflare.com': 'Cloudflare',
};
// Companies that carry traffic for other people's sites and apps.
export const CARRIERS = ['Cloudflare', 'Fastly', 'Akamai', 'Amazon Web Services', 'Google Cloud', 'Microsoft'];

const LOCAL = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '224.0.0.0/4', '100.64.0.0/10', 'fc00::/7', 'fe80::/10', 'ff00::/8'];

function toNumber(ip) {
  if (net.isIPv4(ip)) return [32, ip.split('.').reduce((n, p) => (n << 8n) | BigInt(p), 0n)];
  const [head, tail] = ip.split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a;
  return [128, full.reduce((n, p) => (n << 16n) | BigInt('0x' + p), 0n)];
}
const parse = (block, name) => {
  const [ip, len] = block.split('/');
  const [bits, value] = toNumber(ip);
  const shift = BigInt(bits - Number(len));
  return { bits, shift, prefix: value >> shift, length: Number(len), name };
};
const TABLE = [
  ...LOCAL.map((b) => parse(b, 'Your local network')),
  ...Object.entries(BLOCKS).flatMap(([name, list]) => list.split(' ').map((b) => parse(b, name))),
].sort((a, b) => b.length - a.length); // most exact block first

export function owner(ip) {
  const [bits, value] = toNumber(ip);
  return TABLE.find((b) => b.bits === bits && value >> b.shift === b.prefix)?.name ?? null;
}

function fromHost(host) {
  const known = Object.keys(SUFFIXES).find((s) => host === s || host.endsWith('.' + s));
  if (known) return SUFFIXES[known];
  const parts = host.split('.');
  const two = parts.length > 2 && parts.at(-1).length === 2 && parts.at(-2).length <= 3;
  return parts.slice(two ? -3 : -2).join('.');
}

const known = new Map();
export function place(ip) {
  let entry = known.get(ip);
  if (!entry) {
    if (known.size > 5000) known.clear();
    const name = owner(ip);
    entry = { place: name ?? ip, host: '' };
    known.set(ip, entry);
    if (name !== 'Your local network') {
      dns.reverse(ip).then(([host]) => {
        if (!host) return;
        entry.host = host;
        if (!name) entry.place = fromHost(host);
      }, () => { });
    }
  }
  return entry;
}
