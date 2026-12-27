import { defineConfig } from "vitepress";

const repo = "https://github.com/iamgpavan/vaaradhi";

export default defineConfig({
  title: "Vaaradhi",
  description:
    "A security-first desktop client for PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB, with built-in SSH tunnels.",
  base: "/vaaradhi/",
  lang: "en-GB",
  cleanUrls: true,
  srcExclude: ["public/**"],
  head: [
    ["link", { rel: "icon", type: "image/png", href: "/vaaradhi/logo.png" }],
    // Link previews (Slack, X, LinkedIn, Discord): the same card as the GitHub repo.
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "Vaaradhi" }],
    ["meta", { property: "og:title", content: "Vaaradhi: the database client that keeps production safe" }],
    [
      "meta",
      {
        property: "og:description",
        content: "Open-source desktop client for PostgreSQL, MySQL, SQLite, Redis and MongoDB. Read-only production by default, passwords in your keychain, no telemetry.",
      },
    ],
    ["meta", { property: "og:image", content: "https://iamgpavan.github.io/vaaradhi/social-preview.png" }],
    ["meta", { property: "og:image:width", content: "1280" }],
    ["meta", { property: "og:image:height", content: "640" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ["meta", { name: "twitter:image", content: "https://iamgpavan.github.io/vaaradhi/social-preview.png" }],
  ],
  themeConfig: {
    logo: "/logo.png",
    nav: [
      { text: "Guide", link: "/guide/install" },
      { text: "Security", link: "/security/" },
      { text: "Contributing", link: "/contributing/" },
      { text: "Changelog", link: `${repo}/blob/main/CHANGELOG.md` },
      { text: "Download", link: `${repo}-releases/releases` },
    ],
    sidebar: {
      "/guide/": [
        {
          text: "Get started",
          items: [
            { text: "Install", link: "/guide/install" },
            { text: "Connections", link: "/guide/connections" },
            { text: "Production safety", link: "/guide/production-safety" },
          ],
        },
        {
          text: "Databases",
          items: [
            { text: "PostgreSQL, MySQL, SQLite", link: "/guide/sql" },
            { text: "Redis", link: "/guide/redis" },
            { text: "MongoDB", link: "/guide/mongodb" },
            { text: "Overview tab", link: "/guide/overview" },
          ],
        },
        {
          text: "Reference",
          items: [
            { text: "Keyboard shortcuts", link: "/guide/shortcuts" },
            { text: "Your data and privacy", link: "/guide/privacy" },
            { text: "Troubleshooting", link: "/guide/troubleshooting" },
            { text: "Uninstall", link: "/guide/uninstall" },
          ],
        },
      ],
      "/security/": [
        {
          text: "Security",
          items: [
            { text: "Security model", link: "/security/" },
            { text: "Threat model", link: "/security/threat-model" },
            { text: "Code signing policy", link: "/security/code-signing" },
          ],
        },
      ],
      "/contributing/": [
        {
          text: "Contributing",
          items: [
            { text: "Develop and test", link: "/contributing/" },
            { text: "Architecture", link: "/contributing/architecture" },
            { text: "Adding a database", link: "/contributing/adding-a-database" },
            { text: "Releasing", link: "/contributing/releasing" },
            { text: "Roadmap", link: "/contributing/roadmap" },
          ],
        },
        {
          text: "Decisions",
          items: [{ text: "Decision records", link: "/decisions/" }],
        },
      ],
      "/decisions/": [
        {
          text: "Decision records",
          link: "/decisions/",
          items: [
            { text: "0001 Tauri and Rust", link: "/decisions/0001-tauri-and-rust" },
            { text: "0002 Secrets only in the OS store", link: "/decisions/0002-secrets-in-os-store" },
            { text: "0003 Production is read-only", link: "/decisions/0003-production-read-only" },
            { text: "0004 No telemetry", link: "/decisions/0004-no-telemetry" },
            { text: "0005 Kafka deferred", link: "/decisions/0005-kafka-deferred" },
            { text: "0006 Open source under Apache-2.0", link: "/decisions/0006-open-source-apache-2" },
            { text: "0007 In-app updates", link: "/decisions/0007-update-download" },
          ],
        },
      ],
    },
    socialLinks: [{ icon: "github", link: repo }],
    search: { provider: "local" },
    editLink: { pattern: `${repo}/edit/main/docs/:path`, text: "Edit this page" },
    footer: {
      message: 'Apache License 2.0. See <a href="/vaaradhi/legal">license and trademark</a>.',
      copyright: "© 2026 Pavan Gattupalli",
    },
  },
});
