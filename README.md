<p align="center">
  <img src="https://raw.githubusercontent.com/aj-ua/wp-headless-mcp/HEAD/mcpb/icon.png" alt="" width="96" height="96">
</p>

<h1 align="center">GoodForge Headless MCP for WordPress</h1>

<p align="center">
  Ask AI about your WordPress site, and let it help with the content. Safely.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/wp-headless-mcp"><img src="https://img.shields.io/npm/v/wp-headless-mcp?color=ff7a1a" alt="npm version"></a>
  <a href="https://github.com/aj-ua/wp-headless-mcp/releases/latest"><img src="https://img.shields.io/badge/Claude_Desktop-one--click_install-ff7a1a" alt="One-click install for Claude Desktop"></a>
  <a href="#site-requirements"><img src="https://img.shields.io/badge/WordPress_plugin-not_needed-15171c" alt="No WordPress plugin needed"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/wp-headless-mcp?color=15171c" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://plugins.aj-ua.com/headless-mcp/docs/">Documentation</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-you-can-ask">What you can ask</a> ·
  <a href="#access-profiles">Access profiles</a> ·
  <a href="#tools">Tools</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#setup-and-custom-work">Custom work</a>
</p>

---

`wp-headless-mcp` is an [MCP](https://modelcontextprotocol.io) server that connects a WordPress site to Claude and other AI assistants. It covers pages, posts, custom post types, ACF fields, Yoast SEO data, and the WooCommerce catalog.

- **No plugin to install.** It uses the standard WordPress REST API.
- **Safe by default.** Post and page edits are only ever saved as drafts or pending items. It never publishes or deletes anything.
- **Answers with sources.** Results include page addresses, so the AI can link to where the information came from.
- **Adapts to the site.** It finds your content types by itself, and shows SEO and shop tools only when the site has them.

See the [product page](https://plugins.aj-ua.com/headless-mcp/) for an overview, or the [documentation](https://plugins.aj-ua.com/headless-mcp/docs/) for step-by-step setup and troubleshooting.

## Quick start

### Claude Desktop

One-click install for macOS and Windows, with nothing else to install:

1. Download [**wp-headless-mcp.mcpb**](https://github.com/aj-ua/wp-headless-mcp/releases/latest/download/wp-headless-mcp.mcpb).
2. Open the file with Claude Desktop, or go to Settings → Extensions and drag it in, then click Install.
3. Enter your site address. To edit content too, set the access level to `editor` and add a WordPress username and [Application Password](#application-password).

Then ask: _"What's on my WordPress site?"_

If something in the form is wrong, or the site can't be reached, ask Claude about your site anyway: it will tell you what to fix. If a changed setting has no effect, restart Claude Desktop. To update, download and open the new file. One install connects to one site.

### Claude Code

The plugin adds the server and the [agent skill](#agent-skill-optional) together. It needs Node.js 24 or newer. In Claude Code, run:

```
/plugin marketplace add aj-ua/wp-headless-mcp
/plugin install wp-headless-mcp@goodforge
```

Then enter your site address in the form. To change the settings later, run `/plugin configure wp-headless-mcp@goodforge`, then `/reload-plugins`. One install connects to one site.

To add only the server, or to connect several sites, use this instead of the plugin, with a different name for each site:

```
claude mcp add wp-headless-mcp -e WP_URL=https://example.com -- npx -y wp-headless-mcp
```

Add `-e MCP_PROFILE=editor -e WP_USER=... -e WP_APP_PASSWORD=...` for the editing tools.

### Other clients, or several sites

This needs Node.js 24 or newer. Add one entry per site to the client's MCP configuration. In Claude Desktop on macOS, that's `~/Library/Application Support/Claude/claude_desktop_config.json`.

<details>
<summary><strong>Show the configuration</strong></summary>

```json
{
  "mcpServers": {
    "wordpress": {
      "command": "npx",
      "args": ["-y", "wp-headless-mcp"],
      "env": {
        "WP_URL": "https://example.com",
        "MCP_PROFILE": "editor",
        "WP_USER": "mcp-editor",
        "WP_APP_PASSWORD": "<application password>",
        "ACF_JSON_PATH": "/absolute/path/to/wp-content/themes/your-theme/acf-json"
      }
    }
  }
}
```

</details>

To try it in the browser first, use the MCP Inspector:

```
npx @modelcontextprotocol/inspector -e WP_URL=https://example.com -- npx -y wp-headless-mcp
```

The server is also in the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.aj-ua/wp-headless-mcp`.

### Application Password

The `editor` and `dev` profiles need one. In wp-admin, go to Users → Profile → Application Passwords and create it, ideally for a separate user with the Editor role. It isn't the login password, and you can revoke it at any time.

## What you can ask

**Content and marketing teams**

- "Which projects are missing a featured image or SEO description?"
- "Draft a case study for our latest project in the same style as the others."
- "What changed on the About page since October, and who changed it?"
- "Which pages mention our web design service without linking to it?"

**Developers**

- "What post types and ACF fields does this site have?"
- "Generate TypeScript types for the project post type, including its ACF fields."
- "Does this site meet the requirements for headless use?"
- "Is the frontend showing the latest content from WordPress?"

**Website visitors**, through an assistant in your own app

- "Show me projects you've done for retail companies."
- "Do you have a blue hoodie under $50?"

Building that assistant? The server has an HTTP mode for app backends. See [docs/PWA_BACKEND.md](docs/PWA_BACKEND.md) for setup, security, and runnable Claude API examples.

## Access profiles

The profile decides which tools exist at all, so a public setup can't expose editing tools even by mistake.

| Profile  | For                        | Can do                                                                               |
| -------- | -------------------------- | ------------------------------------------------------------------------------------ |
| `public` | AI assistant in your app   | Read published content. Never signs in, even if credentials are set                  |
| `editor` | Content and marketing team | Read, plus create and update drafts, audits, and menus (menus need an Administrator) |
| `dev`    | Developers                 | Read, plus schemas, type generation, payload samples, and site checks                |

WordPress's own user roles still apply: the AI can only do what the signed-in user is allowed to do.

**What editing means here**

- Published items can't be changed, only copied into a draft for a person to review and publish.
- The one live edit is text on media files (alt text, caption, title), because media has no draft state. Existing text is kept unless you ask to replace it.
- New text is saved for the editor your site uses: as blocks, or as plain HTML for the Classic Editor. HTML with no matching block goes into a Custom HTML block.
- There are no delete actions.

## Tools

<details>
<summary><strong>Reading: every profile</strong></summary>

| Tool                         | What it does                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `list_post_types`            | Content types with published counts and taxonomies                                                 |
| `search_content`             | Keyword search; `results` from WordPress search plus `acf_matches` from ACF fields                 |
| `list_posts` / `get_post`    | List or read any post type, or read an item by its URL; body as Markdown, ACF fields, image, terms |
| `list_<type>` / `get_<type>` | Generated per custom post type, for example `list_projects` and `get_project`                      |
| `list_terms`                 | Categories, tags, and custom taxonomy terms                                                        |
| `get_acf_fields`             | One item's ACF values with labels, types, and field groups                                         |
| `get_company_info`           | Site, organization, social profiles, and home page text                                            |
| `get_seo_meta`               | Yoast SEO data and issues for one item or URL (Yoast only)                                         |
| `find_seo_issues`            | Site-wide SEO scan with counts per issue (Yoast only)                                              |
| `list_products`              | Shop products by keyword, category, attribute, price, sale, or stock (WooCommerce only)            |
| `get_product`                | One product with price, stock, attributes, and variations (WooCommerce only)                       |

</details>

<details>
<summary><strong>Editing and audits: <code>editor</code></strong></summary>

| Tool                | What it does                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `create_draft`      | New draft, optionally copied from an existing item (`copy_from`)                                                                     |
| `update_post`       | Change a draft or pending item; can submit it for review                                                                             |
| `get_stored_html`   | The body, excerpt, or an ACF text field as stored, with HTML and block markers                                                       |
| `edit_draft_text`   | Replace exact text in a draft and leave the rest untouched                                                                           |
| `update_acf_fields` | Set ACF values on a draft or pending item, checked against its field groups                                                          |
| `list_drafts`       | Drafts and pending items with edit links                                                                                             |
| `compare_draft`     | What a draft changes compared with its original, including ACF fields                                                                |
| `list_revisions`    | Who saved an item and when, and whether its title, body, or excerpt changed                                                          |
| `compare_revision`  | Text changes between a revision and the current item or another revision                                                             |
| `find_media`        | Search the media library for files to reuse, or images without alt text                                                              |
| `upload_media`      | Add an image or PDF from a public URL, with alt text                                                                                 |
| `update_media`      | Set alt text, caption, or title on an existing file; live immediately                                                                |
| `content_audit`     | Missing images, alt text, descriptions, excerpts, and stale content                                                                  |
| `check_links`       | Broken, redirected, and missing internal links, and items nothing links to                                                           |
| `suggest_links`     | Items that mention each other without a link, in both directions                                                                     |
| `check_frontend`    | Headless sites: frontend pages that are missing or outdated, canonical and noindex problems, and links to WordPress (editor and dev) |
| `get_menu`          | Navigation menus as a tree (Administrators only)                                                                                     |

</details>

<details>
<summary><strong>Developer tools: <code>dev</code></strong></summary>

| Tool                      | What it does                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `describe_content_model`  | Post types, REST routes, taxonomy fields, and ACF groups per type                  |
| `get_acf_schema`          | Full ACF field definitions                                                         |
| `sample_payload`          | Raw REST JSON for a content route                                                  |
| `generate_ts_types`       | TypeScript interfaces for a post type, in `standard` or `light` ACF format         |
| `check_site_requirements` | Checks the [site requirements](#site-requirements)                                 |
| `site_health`             | WordPress version, namespaces, plugins, HTTPS, timezone, and CORS for a PWA origin |

</details>

<details>
<summary><strong>Resources and prompts</strong></summary>

**Resources**

| URI                     | Content                                                                  |
| ----------------------- | ------------------------------------------------------------------------ |
| `wp://site/info`        | Site, organization, post types, taxonomies, and detected features (JSON) |
| `wp://post/{type}/{id}` | One item as Markdown, including ACF fields                               |
| `wp://page/{slug}`      | One page as Markdown, including ACF fields                               |

Listings show the 20 newest items per content type and up to 50 pages. Content the site refuses to list is left out, and the reason goes to the server log.

**Prompts**

| Prompt                    | Profile          | What it does                                              |
| ------------------------- | ---------------- | --------------------------------------------------------- |
| `answer_visitor_question` | All              | Answers from site content only, with links                |
| `seo_review`              | All (Yoast only) | Reviews one item and proposes fixes                       |
| `write_blog_draft`        | `editor`         | Writes a post in the site's style and saves it as a draft |
| `weekly_content_report`   | `editor`         | Recent changes, drafts waiting for review, and top issues |

</details>

If a setting is wrong or the login fails, the server starts with a single tool, `setup_help`, which explains the problem and how to fix it. In HTTP mode, the server stops with the error instead.

### Agent skill (optional)

[`skills/wp-headless-mcp`](skills/wp-headless-mcp/SKILL.md) is an agent skill that teaches the AI when and how to use the server: getting oriented on a site, editing through draft copies, SEO reviews, content audits, and PWA development. The [Claude Code plugin](#claude-code) already includes it. To install only the skill for all your Claude Code projects:

```
git clone https://github.com/aj-ua/wp-headless-mcp.git
cp -r wp-headless-mcp/skills/wp-headless-mcp ~/.claude/skills/
```

Or copy it into a project's `.claude/skills/` folder. Other agents that support skills (`SKILL.md`) can use the same folder.

## Configuration

All settings are environment variables. In the Claude Desktop extension, the form sets the main ones.

| Variable          | Default  | Purpose                                                                                                                     |
| ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `WP_URL`          | required | Site base URL, for example `https://example.com`                                                                            |
| `FRONTEND_URL`    | —        | Headless sites: address of the frontend that visitors use, when it differs from `WP_URL`                                    |
| `FRONTEND_PATHS`  | —        | Frontend paths that differ from WordPress, as JSON such as `{"project":"/work/{slug}"}`                                     |
| `WP_USER`         | —        | Application Password user (editor and dev profiles)                                                                         |
| `WP_APP_PASSWORD` | —        | Application Password                                                                                                        |
| `MCP_PROFILE`     | `public` | `public`, `editor`, or `dev`                                                                                                |
| `WP_CACHE_TTL`    | `60`     | Seconds to cache GET requests; `0` turns caching off                                                                        |
| `ACF_JSON_PATH`   | —        | Path to the theme's `acf-json` folder, for ACF labels, schemas, and TypeScript types                                        |
| `MCP_CPTS`        | `auto`   | Custom post type tools: `auto`, `none`, or JSON such as `[{"postType":"project","singular":"project","plural":"projects"}]` |

### Headless sites with a separate frontend

Set `FRONTEND_URL` to the address visitors use, and every published item's `url` points there instead of to WordPress. `get_post` and `get_seo_meta` accept frontend addresses too. Drafts, edit and preview links, media files, and links inside body text keep the WordPress address. Your WordPress login is never sent to the frontend.

If the frontend uses other paths than WordPress, set them in `FRONTEND_PATHS` by post type or taxonomy:

```json
{ "project": "/work/{slug}", "product": null, "*": "/{path}" }
```

- `{slug}` is the last part of the WordPress path, and `{path}` is the whole path without slashes at the ends.
- `null` keeps the WordPress address, for example for a shop that stays there.
- `"*"` covers all other types. `"/{path}"` also removes the trailing slash, for frontends that don't use one.

In the `editor` and `dev` profiles, `check_frontend` opens frontend pages as a visitor and compares them with WordPress. It works on the HTML the frontend sends, so pages built in the browser are reported as `unverified`.

<details>
<summary><strong>HTTP mode settings</strong></summary>

| Variable                        | Default     | Purpose                                                                            |
| ------------------------------- | ----------- | ---------------------------------------------------------------------------------- |
| `MCP_TRANSPORT`                 | `stdio`     | `stdio` for local clients, `http` for remote clients                               |
| `MCP_HTTP_TOKEN`                | —           | Bearer token for HTTP mode, at least 32 characters (`openssl rand -hex 32`)        |
| `MCP_HTTP_HOST`                 | `127.0.0.1` | HTTP bind address; use `0.0.0.0` only behind an HTTPS reverse proxy                |
| `MCP_HTTP_PORT`                 | `3333`      | HTTP port                                                                          |
| `MCP_HTTP_SESSIONS`             | `false`     | `true` keeps one session per client; default is stateless                          |
| `MCP_HTTP_SESSION_IDLE_MINUTES` | `30`        | Idle session timeout                                                               |
| `MCP_HTTP_ALLOWED_ORIGINS`      | —           | Comma-separated browser origins allowed by CORS; empty means server-to-server only |

</details>

## Site requirements

The server works with any WordPress site whose REST API is reachable. To get everything out of it:

1. Register custom post types that AI clients should see with `show_in_rest => true`.
2. Save ACF field groups to the theme's `acf-json` folder.
3. Turn on **"Show in REST API"** for ACF field groups that hold public content.
4. Keep Application Passwords enabled (the WordPress default) for the editor and dev profiles. Security plugins such as Wordfence can turn them off.

The `dev` profile's `check_site_requirements` tool checks these for you.

**Known limits**

- **ACF options pages** (site-wide settings such as phone and email) aren't available through the REST API.
- **Revision history** covers title, body, and excerpt, for post types that support revisions. ACF changes aren't in REST revisions, so on pages built with ACF it shows who saved and when, but not what changed.
- **Menus** need a signed-in Administrator.
- **WooCommerce** is read-only and covers the public catalog, never carts, orders, or customers. Exact stock counts appear only when the shop displays them, and prices, stock, and variations can't be edited or copied into drafts.

## Setup and custom work

I build and maintain `wp-headless-mcp`, and I'm available for paid work around it:

- **Setup:** connect the server to your WordPress site, map your post types and ACF fields, and configure access profiles.
- **Custom tools:** add tools, resources, or prompts for your site's content model and workflows.
- **AI features for your PWA:** build an assistant that answers visitors' questions from your own content.
- **Team onboarding:** help your content team use it day to day in Claude Desktop.

Get in touch through [aj-ua.com](https://aj-ua.com/) or [LinkedIn](https://www.linkedin.com/in/andrii-shamardak-65153b106/).

## Development

<details>
<summary><strong>Run from source</strong></summary>

```
git clone https://github.com/aj-ua/wp-headless-mcp.git
cd wp-headless-mcp
npm install
cp .env.example .env
npm run build
```

Edit `.env` and set at least `WP_URL`. `npm start`, `npm run dev`, and `npm run inspect` read it. To connect an MCP client to your local build, use `node /absolute/path/to/wp-headless-mcp/dist/index.js` in place of `npx -y wp-headless-mcp`, and pass the settings as environment variables.

</details>

<details>
<summary><strong>Scripts and tests</strong></summary>

| Command                                  | What it does                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `npm run dev`                            | Run from source with `tsx` (stdio)                                                             |
| `npm run build` / `npm start`            | Compile to `dist/` and run it                                                                  |
| `npm run build:mcpb`                     | Build the Claude Desktop extension into `build/` (downloads Anthropic's packaging tool)        |
| `npm run test:mcpb`                      | Build the extension, then start it against a small fake WordPress site and check that it works |
| `npm run inspect`                        | Open the MCP Inspector against the source                                                      |
| `npm test`                               | Unit tests (vitest), no network needed                                                         |
| `npm run lint` / `npm run format`        | ESLint and Prettier                                                                            |
| `npm run check`                          | Type checks, lint, formatting, and tests. Run it locally before a release                      |
| `npm run example:client -- "<question>"` | Ask Claude a question through the server ([docs/PWA_BACKEND.md](docs/PWA_BACKEND.md))          |

The tests use recorded aj-ua responses in `tests/fixtures/`. Build and type checks use TypeScript 7 (installed as `typescript7`). TypeScript 6.0 is also installed, only for ESLint and the type-generator test, because `typescript-eslint` and TypeScript's JavaScript API don't support TypeScript 7 yet.

</details>

<details>
<summary><strong>Releasing</strong></summary>

1. On a branch from `develop`, set the new version with `npm version <version> --no-git-tag-version`, then in `server.json` (both `version` fields), `.claude-plugin/plugin.json` (`version` and the package version in `args`), and `src/server.ts`.
2. Merge it into `develop`, then open a PR from `develop` into `main` and merge it.
3. On the merge commit on `main`, run `npm ci`, `npm run check`, and `npm run test:mcpb`. GitHub doesn't run them, so don't tag if one fails.
4. Tag that commit as `v<version>` and push the tag.

The tag starts [`release.yml`](.github/workflows/release.yml), which checks the versions, publishes to npm and the MCP Registry, and creates a GitHub Release with the Claude Desktop extension. If one job fails, re-run only the failed jobs, because a published version can't be published again.

</details>

<details>
<summary><strong>Tech stack and roadmap</strong></summary>

- TypeScript on Node.js 26
- [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) and `zod`
- `turndown` for HTML to Markdown, and `@mixmark-io/domino` to read HTML for block conversion
- WordPress REST API (core, ACF, Yoast) and the WooCommerce Store API
- vitest, ESLint (`typescript-eslint`), and Prettier

**Roadmap**

- Remove the TypeScript 6.0.3 copy once `typescript-eslint` supports TypeScript 7.
- Test Claude's MCP connector ([option A](docs/PWA_BACKEND.md)) once the server runs at a public HTTPS address.

</details>

## License

[MIT](LICENSE)
