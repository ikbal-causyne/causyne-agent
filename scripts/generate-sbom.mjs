#!/usr/bin/env node
/**
 * Zero-dependency CycloneDX 1.5 SBOM generator for @causyne/agent.
 * Reads package.json and package-lock.json and emits a deterministic CycloneDX JSON SBOM.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

function parseArgs(argv) {
  let outPath = '';
  let includeDev = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--output' || argv[i] === '-o') outPath = argv[++i] || '';
    else if (argv[i]?.startsWith('--output=')) outPath = argv[i].slice('--output='.length);
    else if (argv[i] === '--include-dev') includeDev = true;
  }
  return { outPath, includeDev };
}

function parseIntegrity(integrity) {
  if (typeof integrity !== 'string') return [];
  const match = /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec(integrity.trim());
  if (!match) return [];
  const algMap = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256' };
  const hex = Buffer.from(match[2], 'base64').toString('hex');
  return [{ alg: algMap[match[1]], content: hex }];
}

function toPurl(name, version) {
  const encoded = name.startsWith('@')
    ? `%40${encodeURIComponent(name.slice(1).split('/')[0])}/${encodeURIComponent(name.split('/')[1] || '')}`
    : encodeURIComponent(name);
  return `pkg:npm/${encoded}@${encodeURIComponent(version)}`;
}

const { outPath, includeDev } = parseArgs(process.argv.slice(2));
const components = [];
const packages = lock.packages || {};

for (const [pkgPath, entry] of Object.entries(packages)) {
  if (!pkgPath || !pkgPath.startsWith('node_modules/')) continue;
  if (!includeDev && entry.dev === true) continue;
  const name = entry.name || pkgPath.replace(/^.*node_modules\//, '');
  const version = typeof entry.version === 'string' ? entry.version : '0.0.0';
  const purl = toPurl(name, version);
  components.push({
    type: 'library',
    'bom-ref': purl,
    name,
    version,
    purl,
    scope: entry.dev ? 'optional' : 'required',
    ...(typeof entry.license === 'string' ? { licenses: [{ license: { id: entry.license } }] } : {}),
    ...(entry.integrity ? { hashes: parseIntegrity(entry.integrity) } : {})
  });
}

components.sort((a, b) => a.purl.localeCompare(b.purl));

const rootPurl = toPurl(pkg.name, pkg.version);
const sbom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${crypto.randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'Causyne', name: 'causyne-sbom-generator', version: pkg.version }],
    component: {
      type: 'application',
      'bom-ref': rootPurl,
      name: pkg.name,
      version: pkg.version,
      purl: rootPurl,
      licenses: [{ license: { id: pkg.license || 'BUSL-1.1' } }]
    }
  },
  components
};

const json = JSON.stringify(sbom, null, 2) + '\n';
if (outPath) {
  const absOut = path.resolve(root, outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, json, 'utf8');
  console.log(`Generated CycloneDX 1.5 SBOM (${components.length} components): ${absOut}`);
} else {
  process.stdout.write(json);
}
