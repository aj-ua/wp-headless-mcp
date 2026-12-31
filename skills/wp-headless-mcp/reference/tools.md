# Tools, resources, and prompts

Which tools appear depends on the profile (`public`, `editor`, or `dev`) and on the site: custom post type tools are generated per type, SEO tools only appear when the site runs Yoast SEO, and shop tools only when it runs WooCommerce. If a setting is wrong or the login fails, `setup_help` is the only tool.

## Tools

All profiles:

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

`editor` profile:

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

`dev` profile:

| Tool                      | What it does                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `describe_content_model`  | Post types, REST routes, taxonomy fields, and ACF groups per type                  |
| `get_acf_schema`          | Full ACF field definitions                                                         |
| `sample_payload`          | Raw REST JSON for a content route                                                  |
| `generate_ts_types`       | TypeScript interfaces for a post type, in `standard` or `light` ACF format         |
| `check_site_requirements` | Checks the site requirements in [setup.md](setup.md)                               |
| `site_health`             | WordPress version, namespaces, plugins, HTTPS, timezone, and CORS for a PWA origin |

## Resources

| URI                     | Content                                                                  |
| ----------------------- | ------------------------------------------------------------------------ |
| `wp://site/info`        | Site, organization, post types, taxonomies, and detected features (JSON) |
| `wp://post/{type}/{id}` | One item as Markdown, including ACF fields                               |
| `wp://page/{slug}`      | One page as Markdown, including ACF fields                               |

Listings show the 20 newest items per content type and up to 50 pages. Content the site refuses to list is left out, and the reason goes to the server log.

## Prompts

| Prompt                    | Profile          | What it does                                              |
| ------------------------- | ---------------- | --------------------------------------------------------- |
| `answer_visitor_question` | All              | Answers from site content only, with links                |
| `seo_review`              | All (Yoast only) | Reviews one item and proposes fixes                       |
| `write_blog_draft`        | `editor`         | Writes a post in the site's style and saves it as a draft |
| `weekly_content_report`   | `editor`         | Recent changes, drafts waiting for review, and top issues |
