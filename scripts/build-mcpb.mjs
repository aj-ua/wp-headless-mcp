/**
 * Builds build/wp-headless-mcp.mcpb, the one-click extension for Claude Desktop.
 * Run it with "npm run build:mcpb", which compiles dist/ first.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** Official packaging tool. Pinned, and run through npx so it isn't a dependency of the project. */
const PACKER = '@anthropic-ai/mcpb@2.1.2';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'build');
const stage = join(output, 'mcpb');
const bundle = join(output, 'wp-headless-mcp.mcpb');

const run = (command, args, cwd) => {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
};
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** Deletes files the server never loads: type declarations, source maps, and command links. */
function prune(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === '.bin') {
      rmSync(path, { recursive: true });
    } else if (entry.isDirectory()) {
      prune(path);
    } else if (/\.(map|[cm]?ts)$/.test(entry.name)) {
      rmSync(path);
    }
  }
}

rmSync(output, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const name of ['dist', 'package.json', 'package-lock.json', 'LICENSE', 'README.md']) {
  cpSync(join(root, name), join(stage, name), { recursive: true });
}
cpSync(join(root, 'mcpb/icon.png'), join(stage, 'icon.png'));
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
prune(stage);

// The version has one source: package.json.
const manifest = {
  ...readJson(join(root, 'mcpb/manifest.json')),
  version: readJson(join(root, 'package.json')).version,
};
writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

run('npx', ['-y', PACKER, 'validate', join(stage, 'manifest.json')], root);
run('npx', ['-y', PACKER, 'pack', stage, bundle], root);
process.stdout.write(
  `\n${bundle}: ${(statSync(bundle).size / 1024 / 1024).toFixed(1)} MB, version ${manifest.version}\n`,
);
