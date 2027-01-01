# Setup and troubleshooting

The user sets everything up in their MCP client's configuration. Show them the steps below; don't ask them to paste credentials into the chat.

## Add the server to a client

Requirements: Node.js 24 or newer, and a WordPress site whose REST API is reachable.

Claude Desktop, one-click: download [`wp-headless-mcp.mcpb`](https://github.com/aj-ua/wp-headless-mcp/releases/latest/download/wp-headless-mcp.mcpb), open it with Claude Desktop, and fill in the form. It includes everything, so Node.js isn't needed. One install connects to one site.

Claude Code plugin (the server and this skill together; the user runs these in Claude Code and fills in the form):

```
/plugin marketplace add aj-ua/wp-headless-mcp
/plugin install wp-headless-mcp@goodforge
```

To change its settings: `/plugin configure wp-headless-mcp@goodforge`, then `/reload-plugins`. One install connects to one site.

Claude Code, server only:

```
claude mcp add wp-headless-mcp -e WP_URL=https://<your-site> -- npx -y wp-headless-mcp
```

Add `-e MCP_PROFILE=editor -e WP_USER=<user> -e WP_APP_PASSWORD=<application password>` for the editing tools.

Cursor, Claude Desktop with several sites, and other clients that use an `mcpServers` JSON config (in Claude Desktop on macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "wordpress": {
      "command": "npx",
      "args": ["-y", "wp-headless-mcp"],
      "env": {
        "WP_URL": "https://<your-site>",
        "MCP_PROFILE": "editor",
        "WP_USER": "<user>",
        "WP_APP_PASSWORD": "<application password>"
      }
    }
  }
}
```

Restart the client after changing its configuration.

## Settings

| Variable          | Default  | Purpose                                                                                   |
| ----------------- | -------- | ----------------------------------------------------------------------------------------- |
| `WP_URL`          | required | Site base URL, without a trailing slash                                                   |
| `FRONTEND_URL`    | —        | Headless sites: address of the frontend that visitors use, when it differs from `WP_URL`  |
| `FRONTEND_PATHS`  | —        | Frontend paths that differ from WordPress, as JSON such as `{"project":"/work/{slug}"}`   |
| `MCP_PROFILE`     | `public` | `public`, `editor`, or `dev`                                                              |
| `WP_USER`         | —        | WordPress user for the Application Password (editor and dev profiles)                     |
| `WP_APP_PASSWORD` | —        | WordPress Application Password (editor and dev profiles)                                  |
| `WP_CACHE_TTL`    | `60`     | Seconds to cache GET requests; `0` turns caching off                                      |
| `ACF_JSON_PATH`   | —        | Path to the theme's `acf-json` folder, for ACF labels, schemas, and TypeScript types      |
| `MCP_CPTS`        | `auto`   | Custom post type tools: `auto`, `none`, or a JSON array of `{postType, singular, plural}` |

In `FRONTEND_PATHS`, `{slug}` is the last part of the WordPress path, `{path}` is all of it, `null` keeps the WordPress address, and `"*"` covers every other type.

The server also has an HTTP mode for PWA backends. See the project README.

## Create an Application Password (editor and dev profiles)

1. In wp-admin, go to Users → Profile (ideally for a dedicated user with the Editor role).
2. Under Application Passwords, enter a name such as "MCP" and click Add Application Password.
3. Copy the password into the client configuration as `WP_APP_PASSWORD`, with the user's login name as `WP_USER`.

WordPress roles still apply: the server can only do what that user is allowed to do. Menus (`get_menu`) need an Administrator.

## What the site needs

1. Custom post types that the agent should see are registered with `show_in_rest => true`.
2. ACF field groups are saved to the theme's `acf-json` folder.
3. ACF field groups that hold public content have "Show in REST API" turned on.
4. Application Passwords are enabled (the WordPress default). Security plugins can turn them off: in Wordfence, turn off "Disable WordPress application passwords" (Wordfence → All Options → Brute Force Protection).

In the dev profile, `check_site_requirements` checks these.

## Common problems

- **Only a `setup_help` tool:** the server started, but a setting is wrong or the site can't be reached. Call `setup_help` for the problem and the fix. After correcting the settings, the user restarts the client.
- **No tools at all:** the server isn't connected, or it failed to start. Check that Node.js 24 or newer is installed.
- **Only read tools, no editing tools:** the profile is `public`. Set `MCP_PROFILE=editor` and add the Application Password.
- **Login fails:** wrong user or password, or Application Passwords are turned off (see "What the site needs").
- **A custom post type is missing:** it isn't registered with `show_in_rest => true`.
- **ACF fields are missing from results:** the field group doesn't have "Show in REST API" turned on.
- **No SEO tools:** the site doesn't run Yoast SEO. The server only shows SEO tools when it detects Yoast.
- **Site-wide settings such as phone or email are missing:** ACF options pages aren't available through the REST API.
