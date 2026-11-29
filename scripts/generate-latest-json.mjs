#!/usr/bin/env node
/**
 * Generates Tauri v2 `latest.json` updater manifest and `SHA256SUMS-<version>.txt`
 * covering BOTH signed Windows x64/ARM64 NSIS installers and portable ZIP archives.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = 'true';
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const dir = path.resolve(args.dir || '.');
const version = (args.version || '').replace(/^v/i, '').trim();
const tag = (args.tag || (version ? `v${version}` : '')).trim();
const repo = (args.repo || 'shu-huangjunjie/prism-studio').trim();
const notes =
  args.notes ||
  `PrismStudio ${tag} — Windows x64 & ARM64 安装版与便携版（均支持应用内检测并一键更新）`;

if (!version) {
  console.error('Missing required --version argument (e.g. --version 1.0.1)');
  process.exit(1);
}

const targets = [
  {
    arch: 'x64',
    platformKey: 'windows-x86_64',
    installerName: `PrismStudio-${version}-Windows-x64-setup.exe`,
    portableZipName: `PrismStudio-${version}-Windows-x64-portable.zip`,
  },
  {
    arch: 'arm64',
    platformKey: 'windows-aarch64',
    installerName: `PrismStudio-${version}-Windows-arm64-setup.exe`,
    portableZipName: `PrismStudio-${version}-Windows-arm64-portable.zip`,
  },
];

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

const platforms = {};
const checksumLines = [];

for (const t of targets) {
  const installerPath = path.join(dir, t.installerName);
  const sigPath = `${installerPath}.sig`;
  const portableZipPath = path.join(dir, t.portableZipName);

  if (fs.existsSync(installerPath)) {
    checksumLines.push(`${sha256File(installerPath)}  ${t.installerName}`);

    if (fs.existsSync(sigPath)) {
      const signature = fs.readFileSync(sigPath, 'utf8').trim();
      if (!signature) {
        throw new Error(`Signature file is empty: ${sigPath}`);
      }
      platforms[t.platformKey] = {
        signature,
        url: `https://github.com/${repo}/releases/download/${tag}/${t.installerName}`,
      };
    }
  }

  if (fs.existsSync(portableZipPath)) {
    checksumLines.push(`${sha256File(portableZipPath)}  ${t.portableZipName}`);
  }
}

if (checksumLines.length > 0) {
  const checksumPath = path.join(dir, `SHA256SUMS-${version}.txt`);
  fs.writeFileSync(checksumPath, `${checksumLines.join('\n')}\n`, 'utf8');
  console.log(`Wrote ${checksumPath} (${checksumLines.length} entries)`);
}

const platformKeys = Object.keys(platforms);
if (platformKeys.length === 0) {
  console.error(
    `No signed installer artifacts (.exe + .exe.sig) found in ${dir} for version ${version}`
  );
  process.exit(1);
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
};

const latestPath = path.join(dir, 'latest.json');
fs.writeFileSync(latestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(
  `Wrote ${latestPath} with platforms: ${platformKeys.join(', ')}`
);
