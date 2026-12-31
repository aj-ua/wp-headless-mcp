---
name: wp-headless-mcp
description: Work with a WordPress site's content through the wp-headless-mcp MCP server. Use when the user asks about what's on their WordPress site, wants to find, review, or draft posts, pages, or custom post types (projects, services, team members), look up WooCommerce products, prices, or stock, check or fix Yoast SEO, audit content quality, inspect ACF fields, or build a headless front end or PWA on top of WordPress (content model, REST payloads, TypeScript types). Post edits are always saved as drafts for a person to review.
license: MIT
---

# WordPress content with wp-headless-mcp

`wp-headless-mcp` is an MCP server that connects an agent to a WordPress site through the standard REST API. It reads pages, posts, custom post types, ACF fields, Yoast SEO data, and WooCommerce products, and in the editor profile it can create and change drafts and set alt text on media files. It never publishes or deletes anything.

## 1. Check that the server is connected

Look for the server's tools, such as `list_post_types` and `search_content`. If they aren't available, the server isn't connected yet. If this skill came with the Claude Code plugin, the user checks its settings with `/plugin configure wp-headless-mcp@goodforge` and then runs `/reload-plugins`. Otherwise, show the user how to add the server and let them run the command themselves:

```
claude mcp add wp-headless-mcp -e WP_URL=https://<your-site> -- npx -y wp-headless-mcp
```

For other clients (Claude Desktop, Cursor, and others), the server runs as `npx -y wp-headless-mcp` with settings passed as environment variables. See [reference/setup.md](reference/setup.md).

Never ask the user to paste a password or Application Password into the chat. Credentials belong in the MCP client's configuration, which the user edits.

## 2. Know which profile is active

The server runs in one of three profiles. The tools you can see tell you which one:

- **public**: read published content only. No editing tools.
- **editor**: adds `create_draft`, `update_post`, `get_stored_html`, `edit_draft_text`, `update_acf_fields`, `list_drafts`, `compare_draft`, `list_revisions`, `compare_revision`, `find_media`, `upload_media`, `update_media`, `content_audit`, `check_links`, `suggest_links`, and `get_menu`.
- **dev**: adds `describe_content_model`, `get_acf_schema`, `sample_payload`, `generate_ts_types`, `check_site_requirements`, and `site_health`.
- **editor** and **dev** also get `check_frontend` when the site has a separate frontend.

If the user asks for something the current profile can't do (for example, editing in the public profile), explain which profile they need and that it requires a WordPress Application Password set in their client configuration.

## 3. Get oriented first

At the start of a task, call `list_post_types` to see what the site contains, and `get_company_info` if you need to know who runs the site. Custom post types get their own tools, such as `list_projects` and `get_project`.

## 4. Common tasks

### Answer questions about the site

1. Use `search_content` for keywords. It returns WordPress search `results` plus `acf_matches` from ACF fields, so check both.
2. Read the best matches in full with `get_post` (or `get_<type>` for a custom post type). When the user gives a link, pass it to `get_post` as `url`.
3. Answer only from what the tools return, and cite each item's URL. If the site doesn't cover the question, say so instead of guessing.

### Answer shop questions (sites with WooCommerce)

1. Use `list_products` with filters (`category`, `attributes`, `min_price`, `max_price`, `on_sale`, `stock_status`) instead of `search_content`, which has no prices.
2. Before saying that a size or color is available, call `get_product` and check that variation's own price and stock.
3. Quote prices exactly as returned, and link to the product. `price: null` means the shop hasn't set a price, not that the product is free.
4. The server can't see carts, orders, or customers, and can't change prices or stock. Product drafts hold text and images only.

### Change content (editor profile)

1. Find the item and read it in full first.
2. Published items can't be changed directly. Use `create_draft` with `copy_from` set to the published item's ID. This copies the body, featured image, terms, and ACF fields into a new draft.
3. To change existing text, in the body or in an ACF text field, copy the exact text from `get_stored_html` and replace it with `edit_draft_text`. The rest of the item stays as it is. Use `update_post` for the title, terms, or a completely new body, because it replaces the whole body and can lose block editor markup. Set other custom fields with `update_acf_fields`. ACF values are checked against the item's field groups, so call `get_acf_fields` first to see the field names and types.
4. For images, look in the media library with `find_media` first and use the file's ID. Use `upload_media` only when nothing there fits.
5. For a draft copy, call `compare_draft` with the draft and original IDs, and summarize what changed. Keep the original's ID from `create_draft`, because WordPress doesn't store it.
6. If the user wants it reviewed, set `status` to `pending` with `update_post`. That submits it for review; it doesn't publish.
7. Finish by sharing the draft's preview and edit links, so a person can review it in wp-admin. Publishing a draft copy creates a second item instead of replacing the original, so the reviewer should apply the listed changes to the original. Never tell the user that content is live.

For a new post, use `create_draft`. Send the body as simple HTML without inline styles: by default it is saved as blocks or as plain HTML, depending on what the site already uses. The result's `body_format` shows the choice, and `body_format` in the call overrides it. If `custom_html_blocks` is in the result, tell the user that those parts can only be edited as HTML. To match the site's tone, read two or three recent posts of the same type first.

### Look at an item's history (editor profile)

1. `list_revisions` shows who saved an item and when, and whether the title, body, or excerpt changed.
2. `compare_revision` shows the changed text. For "what changed since a date", compare the last revision before that date with the current item. For "what did this edit do", set `compare_to` to `previous`.
3. If the result has an `acf_note`, tell the user that ACF changes aren't covered. Never conclude that such an item didn't change.
4. To bring an old version back, use `create_draft` with `copy_from` and `from_revision`. Only the title, body, and excerpt are old; the ACF fields, image, and terms are the current ones.

### Review SEO (sites with Yoast SEO)

- One page: `get_seo_meta` with the item ID or URL. It returns the Yoast data plus detected issues.
- Whole site: `find_seo_issues` for counts per issue type, then `get_seo_meta` on the worst items.
- Propose concrete fixes: the exact new SEO title and meta description, and alt text for images.
- The server can't change Yoast fields, so the user applies the SEO title and meta description in wp-admin. Content fixes (headings, body text, excerpt) can go into a draft copy in the editor profile.

### Audit content quality (editor profile)

`content_audit` finds missing featured images, missing alt text, missing descriptions and excerpts, and stale content. It only checks images used as featured images or in ACF fields; `find_media` with `missing_alt` checks the whole media library. Group the results by severity and suggest which items to fix first.

`check_links` finds internal links that are broken, permanently redirected, or redirected to the home page, which usually means the page was deleted. For each one, suggest the right target page, then fix it in a draft copy or point the user to the edit link. Treat `unlinked` as a hint only: links from theme templates and archives aren't visible to the tool. It doesn't check external links.

`suggest_links` finds items that mention one item without linking to it, and the other way round. Pass other names for the item as `phrases`. Read the `context` first and drop suggestions where the title is just an ordinary word. `plain_text_field` means the field may not be able to hold a link. Add agreed links in a draft copy with `edit_draft_text`.

To fix alt text, propose the wording first, then set it with `update_media` once the user agrees. Base it on what the image shows, not on the file name alone. Media changes are live immediately, and existing text is only replaced with `overwrite`, so ask before using it. Images already inserted in body HTML keep their old alt text.

### Check a headless frontend (editor and dev profiles)

`check_frontend` is available when the site has a separate frontend. Without arguments it compares the most recently changed items with their pages; with `url`, or `post_type` and `id`, it checks one item and shows cache headers.

1. Treat results as findings, not proof. `content_differs` means the page is outdated or the frontend doesn't show that field. Compare `changed_in_wordpress` with the cache headers before you call a page outdated.
2. Ignore `fields_not_shown_anywhere` unless the user expects those fields on the page.
3. If a whole post type is `missing_page`, its path is probably different. Suggest setting `FRONTEND_PATHS`.
4. The server can't clear caches or rebuild the frontend. Tell the user which pages need it.

### Build a headless front end or PWA (dev profile)

1. `describe_content_model` for the overview: post types, REST routes, taxonomies, and ACF groups.
2. `get_acf_schema` for full field definitions.
3. `generate_ts_types` for TypeScript interfaces of a post type, in `standard` or `light` ACF format. `light` matches the default REST response. `standard` matches `?acf_format=standard` and needs `ACF_JSON_PATH` set in the server configuration. Match the format the front end requests.
4. `sample_payload` to see the raw REST JSON for a route.
5. `check_site_requirements` and `site_health` to find setup problems, such as ACF groups hidden from REST or missing CORS headers for the PWA's origin.

## 5. Rules

- Never claim a post change is published. Every post edit is a draft or pending item until a person publishes it. The exception is `update_media`: say plainly that those changes are live.
- Don't try to work around the draft-only rule, for example by asking the user for higher permissions so you can publish.
- Cite source URLs when you answer from site content. Use the item's `url`: on headless sites, links inside body text can point to WordPress instead of the page visitors use.
- Keep tool calls focused. List with filters and small page sizes before reading items in full.
- If a tool returns an error about permissions or a missing plugin, explain it plainly and point to the fix in [reference/setup.md](reference/setup.md).

Full tool, resource, and prompt reference: [reference/tools.md](reference/tools.md).
