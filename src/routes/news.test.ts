import assert from "node:assert/strict";
import { createApp } from "../app.ts";
import {
  extractBlogPostImages,
  parseBlogPostMarkdown,
  resolveBlogLocale,
} from "../news.ts";

Deno.test("resolveBlogLocale maps Ukrainian locales to uk and others to en", () => {
  assert.equal(resolveBlogLocale("uk"), "uk");
  assert.equal(resolveBlogLocale("uk-UA"), "uk");
  assert.equal(resolveBlogLocale("UK_UA"), "uk");
  assert.equal(resolveBlogLocale("en"), "en");
  assert.equal(resolveBlogLocale("zh-CN"), "en");
  assert.equal(resolveBlogLocale(null), "en");
  assert.equal(resolveBlogLocale(undefined), "en");
});

Deno.test("extractBlogPostImages prioritizes cover and extracts up to 4 unique content images", () => {
  const body = `
![Logo](/logo.svg)
![Avatar](https://github.com/ci010.png)
![Theme](/blog/v0-76-0/settings-theme.png)
![Sidebar](/blog/v0-76-0/settings-sidebar.png)
![Duplicate](/blog/v0-76-0/settings-theme.png)
<img src="https://github.com/user-attachments/assets/2e0ea036-9cbb-49ee-a8b2-9ccd8b51ea1f" alt="Asset" />
![MultiDir](/blog/v0-76-0/settings-multi-dir.png)
![Extra](/blog/v0-76-0/extra.png)
`;
  const images = extractBlogPostImages(body, "/blog/v0-76-0/settings-sidebar.png");
  assert.deepEqual(images, [
    "https://xmcl.app/blog/v0-76-0/settings-sidebar.png",
    "https://xmcl.app/blog/v0-76-0/settings-theme.png",
    "https://github.com/user-attachments/assets/2e0ea036-9cbb-49ee-a8b2-9ccd8b51ea1f",
    "https://xmcl.app/blog/v0-76-0/settings-multi-dir.png",
  ]);
});

Deno.test("parseBlogPostMarkdown extracts frontmatter metadata and images", () => {
  const md = `---
date: 2026-12-10
title: "XMCL v0.76.0: Global Theme Customization"
description: "XMCL v0.76.0 brings launcher-wide theme customization."
category: Release
author: BANSAFAn
cover: /blog/v0-76-0/settings-sidebar.png
---

<PostDetail>

Welcome to XMCL v0.76.0!

![Theme](/blog/v0-76-0/settings-theme.png)
`;
  const item = parseBlogPostMarkdown(md, "v0-76-0-release", "en");
  assert.ok(item);
  assert.equal(item.title, "XMCL v0.76.0: Global Theme Customization");
  assert.equal(item.category, "Release");
  assert.equal(item.categoryIcon, "🚀");
  assert.equal(item.date, "2026-12-10");
  assert.equal(item.description, "XMCL v0.76.0 brings launcher-wide theme customization.");
  assert.equal(item.source, "xmcl");
  assert.equal(item.link, "https://xmcl.app/en/blog/posts/v0-76-0-release");
  assert.equal(item.image.url, "https://xmcl.app/blog/v0-76-0/settings-sidebar.png");
  assert.deepEqual(item.images, [
    "https://xmcl.app/blog/v0-76-0/settings-sidebar.png",
    "https://xmcl.app/blog/v0-76-0/settings-theme.png",
  ]);
  assert.equal(item.author, "BANSAFAn");
});

Deno.test("GET /news returns sorted localized blog posts with English fallback", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: Request | URL | string) => {
    const url = new URL(
      input instanceof URL
        ? input
        : typeof input === "string"
        ? input
        : input.url,
    );
    if (url.pathname === "/repos/voxelum/xmcl-page/contents/src/uk/blog/posts") {
      return Promise.resolve(
        Response.json([{ name: "v0-76-0-release.md", type: "file" }]),
      );
    }
    if (url.pathname === "/repos/voxelum/xmcl-page/contents/src/en/blog/posts") {
      return Promise.resolve(
        Response.json([
          { name: "v0-76-0-release.md", type: "file" },
          { name: "english-only.md", type: "file" },
        ]),
      );
    }
    if (url.pathname === "/voxelum/xmcl-page/master/src/uk/blog/posts/v0-76-0-release.md") {
      return Promise.resolve(
        new Response(`---
date: 2026-12-10
title: "XMCL v0.76.0: Українська"
description: "Опис релізу"
category: Release
cover: /blog/v0-76-0/cover.png
---
Body`),
      );
    }
    if (url.pathname === "/voxelum/xmcl-page/master/src/en/blog/posts/english-only.md") {
      return Promise.resolve(
        new Response(`---
date: 2026-11-01
title: "English Fallback Post"
description: "Only in English"
category: Announcement
---
Body`),
      );
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  try {
    const app = createApp();
    const res = await app.request("/news?locale=uk-UA");
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("cache-control"),
      "public, max-age=300, stale-while-revalidate=3600",
    );
    assert.equal(res.headers.get("vary"), "Accept-Language");

    const items = await res.json();
    assert.equal(items.length, 2);
    assert.equal(items[0].title, "XMCL v0.76.0: Українська");
    assert.equal(items[0].link, "https://xmcl.app/uk/blog/posts/v0-76-0-release");
    assert.equal(items[1].title, "English Fallback Post");
    assert.equal(items[1].link, "https://xmcl.app/en/blog/posts/english-only");
  } finally {
    globalThis.fetch = original;
  }
});
