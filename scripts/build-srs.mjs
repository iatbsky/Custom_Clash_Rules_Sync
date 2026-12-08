import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [upstreamDir, outputDir, executable = 'sing-box'] = process.argv.slice(2);
if (!upstreamDir || !outputDir) throw new Error('Usage: node scripts/build-srs.mjs <upstream checkout> <output dir> [sing-box executable]');

const upstream = resolve(upstreamDir);
const output = resolve(outputDir);
const cfg = new URL('../cfg/', import.meta.url);
const iniFiles = [cfg, new URL('fb/', cfg)].flatMap(dir =>
  readdirSync(dir).filter(file => file.endsWith('.ini')).map(file => new URL(file, dir)));
const providers = new Set();
for (const ini of iniFiles) {
  for (const line of readFileSync(ini, 'utf8').split(/\r?\n/)) {
    const ref = line.match(/^ruleset=[^,]+,(?:clash-domain:|clash-classic:)?(https:\/\/[^,\s]+)/);
    if (!ref) continue;
    const file = ref[1].match(/^https:\/\/(?:raw\.githubusercontent\.com\/Aethersailor\/Custom_OpenClash_Rules\/main|cdn\.jsdelivr\.net\/gh\/Aethersailor\/Custom_OpenClash_Rules@main)\/rule\/([\w-]+)\.(mrs|yaml)$/);
    if (!file) throw new Error('Unknown rule provider: ' + ref[1]);
    providers.add(file[1]);
  }
}
if (!providers.size) throw new Error('No upstream providers found');

const fields = {
  DOMAIN: 'domain', 'DOMAIN-SUFFIX': 'domain_suffix', 'DOMAIN-KEYWORD': 'domain_keyword',
  'IP-CIDR': 'ip_cidr', 'IP-CIDR6': 'ip_cidr', 'SRC-IP-CIDR': 'source_ip_cidr',
  'DST-PORT': 'port', 'SRC-PORT': 'source_port',
};
function convert(text, file) {
  const values = new Map();
  let header = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!header && line === 'payload:') { header = true; continue; }
    // Upstream generated YAML uses a flat sequence of plain or single-quoted strings.
    const item = header && raw.match(/^\s+-\s+(?:'([^']+)'|([^\s'"\[\]{}#]+))\s*(?:\s+#.*)?$/);
    if (!item) throw new Error(file + ': unexpected YAML: ' + line);
    const entry = item[1] ?? item[2];
    let [type, value, option, ...extra] = entry.split(',');
    if (file.endsWith('_Domain')) {
      if (value !== undefined) throw new Error(file + ': invalid domain ' + entry);
      [type, value] = entry.startsWith('+.') ? ['DOMAIN-SUFFIX', entry.slice(2)] : ['DOMAIN', entry];
    }
    let key = fields[type];
    if (!key || !value || extra.length || (option && !(key.endsWith('ip_cidr') && option === 'no-resolve'))) {
      throw new Error(file + ': unsupported rule ' + entry);
    }
    if (key.endsWith('ip_cidr')) {
      const [ip, prefix, ...rest] = value.split('/');
      const family = isIP(ip);
      if (!family || rest.length || !/^\d+$/.test(prefix ?? '') || Number(prefix) > (family === 4 ? 32 : 128)) {
        throw new Error(file + ': invalid CIDR ' + value);
      }
    } else if (key.endsWith('port')) {
      const ports = value.split('-').map(port => /^\d+$/.test(port) ? Number(port) : NaN);
      if (ports.length > 2 || ports.some(port => !(port >= 1 && port <= 65535)) || (ports.length === 2 && ports[0] > ports[1])) {
        throw new Error(file + ': invalid port ' + value);
      }
      if (ports.length === 2) { key += '_range'; value = ports.join(':'); } else { value = ports[0]; }
    } else if (!/^[\p{L}\p{N}_.-]+$/u.test(value)) {
      throw new Error(file + ': invalid or unsupported domain ' + value);
    }
    if (!values.has(key)) values.set(key, new Set());
    values.get(key).add(value);
  }
  if (!values.size) throw new Error(file + ': empty provider');
  // Clash provider entries are alternatives, not conditions that must all match.
  return { version: 3, rules: [...values].map(([key, items]) => ({ [key]: [...items] })) };
}

mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), 'srs-src-'));
try {
  const names = [...providers].sort();
  const config = {
    outbounds: [{ type: 'direct', tag: 'direct' }],
    route: {
      rule_set: names.map(tag => ({ tag, type: 'local', format: 'binary', path: './' + tag + '.srs' })),
      rules: names.map(tag => ({ rule_set: [tag], action: 'route', outbound: 'direct' })),
      final: 'direct',
    },
  };
  for (const name of names) {
    const source = convert(readFileSync(join(upstream, 'rule', name + '.yaml'), 'utf8'), name);
    const json = join(temp, name + '.json');
    writeFileSync(json, JSON.stringify(source));
    execFileSync(executable, ['rule-set', 'compile', '--output', join(output, name + '.srs'), json], { stdio: 'inherit' });
    console.log(name + ': ' + source.rules.flatMap(Object.values).flat().length + ' entries');
  }
  const checkConfig = join(temp, 'check.json');
  writeFileSync(checkConfig, JSON.stringify(config));
  execFileSync(executable, ['check', '-c', checkConfig], { cwd: output, stdio: 'inherit' });
  copyFileSync(join(upstream, 'LICENCE'), join(output, 'LICENCE'));
  writeFileSync(join(output, 'README.md'), [
    '# sing-box SRS', '',
    'These providers are converted from YAML maintained by [Aethersailor/Custom_OpenClash_Rules](https://github.com/Aethersailor/Custom_OpenClash_Rules/tree/main/rule), under [CC BY-SA 4.0](./LICENCE).',
    'The conversion does not include Clash GEOSITE/GEOIP categories or proxy group policies.', '',
    ...names.map(name => '- [' + name + '.srs](./' + name + '.srs)'), '',
  ].join('\n'));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
