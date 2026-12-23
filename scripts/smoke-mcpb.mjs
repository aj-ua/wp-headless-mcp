/**
 * Starts the built Claude Desktop extension the way the app does, against a small fake WordPress
 * site, and checks that it works. Run it with "npm run test:mcpb", which builds the extension first.
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * The .mcpb file is a zip. It's unpacked outside the project, because inside it Node.js would find
 * packages missing from the bundle in the project's own node_modules.
 */
const bundle = mkdtempSync(join(tmpdir(), 'wp-headless-mcp-smoke-'));
process.on('exit', () => rmSync(bundle, { recursive: true, force: true }));
execFileSync('unzip', ['-q', process.argv[2] ?? join(root, 'build/wp-headless-mcp.mcpb'), '-d', bundle]);

const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const USER = 'smoke-editor';
const PASSWORD = 'smoke-password';
const LOGIN = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
const POST = {
  id: 1,
  type: 'post',
  status: 'publish',
  link: '/smoke/',
  title: { rendered: 'Smoke test' },
  excerpt: { rendered: '' },
};
const ROUTES = {
  '/wp-json/': { namespaces: ['wp/v2'] },
  '/wp-json/wp/v2/types': {
    post: { slug: 'post', name: 'Posts', taxonomies: [], rest_base: 'posts', rest_namespace: 'wp/v2' },
  },
  '/wp-json/wp/v2/taxonomies': {},
  '/wp-json/wp/v2/posts': [POST],
};

const site = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  if (path === '/wp-json/wp/v2/users/me') {
    const capabilities = { edit_posts: true, edit_pages: true, upload_files: true };
    return request.headers.authorization === LOGIN
      ? send(200, { id: 1, name: 'Smoke Editor', roles: ['editor'], capabilities })
      : send(401, { code: 'rest_not_logged_in', message: 'Not logged in.' });
  }
  const body = ROUTES[path] ?? ROUTES[`${path}/`];
  return body ? send(200, body) : send(404, { code: 'rest_no_route', message: 'No route.' });
});

/** Fills in the form like Claude Desktop: defaults first, then what the user typed. */
function fill(value, form) {
  return value
    .replaceAll('${__dirname}', bundle)
    .replace(/\$\{user_config\.(\w+)\}/g, (_match, key) => form[key] ?? manifest.user_config[key].default ?? '');
}

async function check(label, form, test) {
  const { command, args, env } = manifest.server.mcp_config;
  const client = new Client({ name: 'smoke-test', version });
  const transport = new StdioClientTransport({
    // The app brings its own Node.js; here it's the one running this script.
    command: command === 'node' ? process.execPath : command,
    args: args.map((arg) => fill(arg, form)),
    env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, fill(value, form)])),
    cwd: tmpdir(),
    stderr: 'ignore',
  });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    const call = async (name, input = {}) => {
      const result = await client.callTool({ name, arguments: input });
      assert.ok(!result.isError, `${name} failed: ${result.content[0].text}`);
      return result.content[0].text;
    };
    assert.equal(client.getServerVersion().version, version);
    await test(tools, call);
    process.stdout.write(`ok  ${label}\n`);
  } catch (error) {
    process.exitCode = 1;
    process.stdout.write(`FAILED  ${label}: ${error.message}\n`);
  } finally {
    await client.close();
  }
}

setTimeout(() => {
  process.stdout.write('FAILED  timed out after 60 seconds\n');
  process.exit(1);
}, 60_000).unref();

await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const wp_url = `http://127.0.0.1:${site.address().port}`;

assert.equal(manifest.version, version);
await Promise.all([
  check('public, only the site address filled in', { wp_url }, async (tools, call) => {
    assert.ok(!tools.includes('create_draft'));
    assert.match(await call('list_posts', { post_type: 'post' }), /Smoke test/);
  }),
  check('editor', { wp_url, profile: 'Editor', wp_user: USER, wp_app_password: PASSWORD }, async (tools, call) => {
    assert.ok(tools.includes('create_draft'));
    assert.match(await call('list_posts', { post_type: 'post' }), /Smoke test/);
  }),
  check(
    'editor with a wrong password explains the problem',
    { wp_url, profile: 'editor', wp_user: USER, wp_app_password: 'wrong' },
    async (tools, call) => {
      assert.deepEqual(tools, ['setup_help']);
      assert.match(await call('setup_help'), /did not accept the login/);
    },
  ),
]);
site.close();
