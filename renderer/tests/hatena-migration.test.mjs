import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown } from "../src/markdown/index.mjs";
import {
  authoredAnchors,
  convertEntry,
  fragmentMap,
  renderedHeadings,
  rewriteEntry,
  sourceHeadings,
} from "../src/migration/hatena.mjs";

const markdown = (body, formatted = "") => convertEntry({ type: "text/x-markdown", body, formatted });
const codes = (findings) => findings.map((f) => `${f.level} ${f.code}`);

test("removes [:contents] paragraphs and keeps other bytes", () => {
  const { markdown: out, findings } = markdown("# a\n\n[:contents]\n\nText  \nwith *emphasis*.\n");
  assert.equal(out, "# a\n\nText  \nwith *emphasis*.\n");
  assert.deepEqual(codes(findings), ["info contents"]);
});

test("converts title links from Hatena's rendering or an explicit title", () => {
  const formatted = '<a href="https://example.com/a">Example [A]</a>';
  assert.equal(
    markdown("See [https://example.com/a:title] and [https://example.com/b:title=B text].\n", formatted).markdown,
    "See [Example \\[A\\]](https://example.com/a) and [B text](https://example.com/b).\n",
  );
});

test("keeps provider iframes, tweet text and turns web cards into links", () => {
  const formatted =
    '<p><iframe id="talk_frame_1" src="//speakerdeck.com/player/abc"></iframe><cite class="hatena-citation"><a href="https://speakerdeck.com/u/deck">speakerdeck.com</a></cite></p>' +
    '<iframe src="https://hatenablog-parts.com/embed?url=https%3A%2F%2Fexample.com%2Fpost" title="A post" class="embed-card"></iframe>' +
    '<blockquote class="twitter-tweet"><p>hello</p>&mdash; u <a href="https://twitter.com/u/status/1?ref_src=x">date</a></blockquote><script async src="https://platform.twitter.com/widgets.js"></script>';
  const { markdown: out, findings } = markdown(
    "[https://speakerdeck.com/u/deck:embed:cite]\n\n[https://example.com/post:embed:cite]\n\n[https://twitter.com/u/status/1:embed]\n\n[https://unknown.example/x:embed]\n",
    formatted,
  );
  assert.equal(
    out,
    '<iframe id="talk_frame_1" src="https://speakerdeck.com/player/abc"></iframe>\n\n' +
      "[A post](https://example.com/post)\n\n" +
      '<blockquote class="twitter-tweet"><p>hello</p>&mdash; u <a href="https://twitter.com/u/status/1?ref_src=x">date</a></blockquote>\n\n' +
      "<https://unknown.example/x>\n",
  );
  assert.deepEqual(codes(findings), ["review iframe", "info embed-link", "info tweet", "info embed-link"]);
});

test("converts footnotes, including code inside them, and bare URLs", () => {
  const { markdown: out } = markdown("A((note with `((x))` code)) and [https://example.com/].\n");
  assert.equal(out, "A[^1] and <https://example.com/>.\n\n[^1]: note with `((x))` code\n");
});

test("converts Fotolife images in Markdown and in Hatena's figure HTML", () => {
  const formatted = '<img src="https://cdn-ak.f.st-hatena.com/images/fotolife/u/user/20200101/20200101123456.png" class="hatena-fotolife">';
  const { markdown: out } = markdown(
    "[f:id:user:20200101123456p:plain]\n\n<figure class=\"figure-image\">[f:id:user:20200101123456p:plain]<figcaption>c</figcaption></figure>\n\n[f:id:user:20200101999999p:plain]\n",
    formatted,
  );
  assert.equal(
    out,
    "![](https://cdn-ak.f.st-hatena.com/images/fotolife/u/user/20200101/20200101123456.png)\n\n" +
      '<figure class="figure-image"><img src="https://cdn-ak.f.st-hatena.com/images/fotolife/u/user/20200101/20200101123456.png" alt=""><figcaption>c</figcaption></figure>\n\n' +
      "[f:id:user:20200101999999p:plain]\n",
  );
});

test("leaves notation in code, links and unknown keywords, and reports the rest", () => {
  const body = "```\n[:contents]\n```\n\n`[https://a.example:title]` [x](https://b.example) [asin:B000:detail]\n";
  const { markdown: out, findings } = markdown(body);
  assert.equal(out, body);
  assert.deepEqual(codes(findings), ["review hatena-notation"]);
});

test("keeps HTML entries and replaces script embeds with links", () => {
  const body =
    '<p>x</p>\n<script src="https://gist.github.com/u/1.js"></script>\n<script async class="speakerdeck-embed" data-id="d1" src="//speakerdeck.com/assets/embed.js"></script>\n<script>alert(1)</script>\n';
  const { markdown: out, findings } = convertEntry({ type: "text/html", body, formatted: "" });
  assert.equal(
    out,
    '<p>x</p>\n<a href="https://gist.github.com/u/1">https://gist.github.com/u/1</a>\n<a href="https://speakerdeck.com/player/d1">https://speakerdeck.com/player/d1</a>\n\n',
  );
  assert.deepEqual(codes(findings), ["review html-source", "info gist", "review speakerdeck-script", "review script"]);
});

test("rewrites link, image and definition destinations in place", () => {
  const source =
    '[a](https://old.example/1 "title") ![i](https://old.example/i.png)\n\n[ref]: https://old.example/2\n\n' +
    "Visit https://old.example/3 or <https://old.example/4>. [keep](https://other.example/)\n\n" +
    '<a href="https://old.example/1">x</a> <img srcset="https://old.example/i.png 2x, https://other.example/j.png 1x">\n\n```\n[a](https://old.example/1)\n```\n';
  const calls = [];
  const out = rewriteEntry(source, {
    type: "text/x-markdown",
    resolve: (url, kind, { absolute }) => {
      calls.push(`${kind} ${url}${absolute ? " absolute" : ""}`);
      if (!url.startsWith("https://old.example/")) return undefined;
      const path = url.slice("https://old.example".length);
      if (kind === "image") return "./assets/i.png";
      return absolute ? `https://new.example${path}` : `/new${path}`;
    },
  });
  assert.equal(
    out,
    '[a](/new/1 "title") ![i](./assets/i.png)\n\n[ref]: /new/2\n\n' +
      "Visit <https://new.example/3> or <https://new.example/4>. [keep](https://other.example/)\n\n" +
      '<a href="/new/1">x</a> <img srcset="./assets/i.png 2x, https://other.example/j.png 1x">\n\n```\n[a](https://old.example/1)\n```\n',
  );
  assert.ok(calls.includes("link https://old.example/3 absolute"));
});

test("rewrites every URL attribute of an HTML entry", () => {
  const out = rewriteEntry('<p><a href="entry/1">x</a><img src="/i.png"></p>', {
    type: "text/html",
    resolve: (url, kind) => `${kind}:${url}`,
  });
  assert.equal(out, '<p><a href="link:entry/1">x</a><img src="image:/i.png"></p>');
});

test("maps old heading ids to the renderer's ids by text, in order", async () => {
  const formatted = '<h3 id="Intro">Intro</h3><h3 id="Intro-1">Intro</h3><h4 id="見出し">見出し &amp; 例</h4><h2 id="gone">Gone</h2>';
  const headings = await renderedHeadings("## Intro\n\n## Intro\n\n### 見出し & 例\n");
  assert.deepEqual(headings.map((h) => h.slug), ["intro", "intro-1", "見出し--例"]);
  assert.deepEqual(fragmentMap(sourceHeadings(formatted), headings), { Intro: "intro", "Intro-1": "intro-1", 見出し: "見出し--例" });
});

test("escapes Markdown and HTML syntax in page titles used as link text", async () => {
  const formatted = '<a href="https://example.com/a">Array&lt;T&gt; and *stars* _u_ `c` a|b &amp;amp;</a>';
  const { markdown: out } = markdown("[https://example.com/a:title]\n", formatted);
  assert.equal(out, "[Array\\<T\\> and \\*stars\\* \\_u\\_ \\`c\\` a\\|b \\&amp;](https://example.com/a)\n");
  const index = { entries: { "a.md": { url: "/a/", media: "/media/a/" } }, routes: [], linkcards: {} };
  const { code } = await renderMarkdown(out, { index, source: "a.md", onDiagnostic: () => {} });
  assert.match(code, />Array&#x3C;T> and \*stars\* _u_ `c` a\|b &#x26;amp;<\/a>/);
});

test("reports HTTP notation options it cannot convert", () => {
  const body = "[https://example.com/a:bookmark] [https://example.com/b:title:bookmark] [https://example.com:8080/c]\n";
  const { markdown: out, findings } = markdown(body);
  assert.equal(out, "[https://example.com/a:bookmark] [https://example.com/b:title:bookmark] <https://example.com:8080/c>\n");
  assert.deepEqual(
    findings.map((f) => f.message),
    ["unconverted Hatena notation [https://example.com/a:bookmark]", "unconverted Hatena notation [https://example.com/b:title:bookmark]"],
  );
});

test("converts notation inside footnotes", () => {
  const formatted = '<a href="https://example.com/a">Example</a>';
  const { markdown: out, findings } = markdown("A((see [https://example.com/a:title] and `[:contents]`)).\n", formatted);
  assert.equal(out, "A[^1].\n\n[^1]: see [Example](https://example.com/a) and `[:contents]`\n");
  assert.deepEqual(codes(findings), ["info title-link", "info footnote"]);
});

test("keeps an embed iframe without a citation and leaves authored iframes alone", () => {
  const formatted =
    '<p><iframe src="https://www.youtube.com/embed/mine"></iframe></p>' +
    '<p><iframe width="560" src="https://www.youtube.com/embed/abc?feature=oembed"></iframe></p>';
  const { markdown: out, findings } = markdown(
    '<iframe src="https://www.youtube.com/embed/mine"></iframe>\n\n[https://www.youtube.com/watch?v=abc:embed]\n\n[https://www.youtube.com/watch?v=zzz:embed]\n',
    formatted,
  );
  assert.equal(
    out,
    '<iframe src="https://www.youtube.com/embed/mine"></iframe>\n\n' +
      '<iframe width="560" src="https://www.youtube.com/embed/abc?feature=oembed"></iframe>\n\n<https://www.youtube.com/watch?v=zzz>\n',
  );
  assert.deepEqual(codes(findings), ["review iframe", "info embed-link"]);
});

test("links a Gist script that selects a file", () => {
  const body = '<script src="https://gist.github.com/u/1.js?file=a&amp;b.go"></script>\n';
  const { markdown: out } = convertEntry({ type: "text/html", body, formatted: "" });
  assert.equal(out, '<a href="https://gist.github.com/u/1">https://gist.github.com/u/1</a>\n');
});

test("reports a definition used by an image reference as an image", () => {
  const calls = [];
  const out = rewriteEntry("![a][img] [b][doc]\n\n[img]: https://old.example/i.png\n[doc]: https://old.example/d\n", {
    type: "text/x-markdown",
    resolve: (url, kind) => {
      calls.push(`${kind} ${url}`);
      return kind === "image" ? "./assets/i.png" : undefined;
    },
  });
  assert.deepEqual(calls, ["image https://old.example/i.png", "link https://old.example/d"]);
  assert.equal(out, "![a][img] [b][doc]\n\n[img]: ./assets/i.png\n[doc]: https://old.example/d\n");
});

test("keeps entries in other syntaxes unchanged", () => {
  const body = ">|go|\n// https://ja.example.invalid/entry/foo\n||<\n[https://example.com/a:title]\n";
  const { markdown: out, findings } = convertEntry({ type: "text/x-hatena-syntax", body, formatted: "" });
  assert.equal(out, body);
  assert.deepEqual(codes(findings), ["review unsupported-syntax"]);
  const calls = [];
  assert.equal(rewriteEntry(body, { type: "text/x-hatena-syntax", resolve: (url) => calls.push(url) }), body);
  assert.deepEqual(calls, []);
});

test("lists ids and anchor names in raw HTML", () => {
  assert.deepEqual(
    authoredAnchors('## Head\n\n<a id="detail"></a> <a name="old">x</a>\n\n<h2 id="raw">R</h2>\n\n`<a id="code">`\n', "text/x-markdown"),
    ["detail", "old", "raw"],
  );
  assert.deepEqual(authoredAnchors('<p id="p"><span name="n">x</span></p>', "text/html"), ["p"]);
  assert.deepEqual(authoredAnchors('<a id="x">', "text/x-hatena-syntax"), []);
});

test("numbers converted footnotes after the entry's own footnotes", async () => {
  const { markdown: out } = markdown("Old[^1] and new((note)).\n\n[^1]: existing\n");
  assert.equal(out, "Old[^1] and new[^2].\n\n[^1]: existing\n\n[^2]: note\n");
  const { code } = await renderMarkdown(out, {
    index: { entries: { "a.md": { url: "/a/", media: "/media/a/" } }, routes: [], linkcards: {} },
    source: "a.md",
    onDiagnostic: () => {},
  });
  assert.match(code, /existing/);
  assert.match(code, /note/);
});

test("keeps notation inside inline code-like and link elements as written", () => {
  const body =
    "<code>[https://example.com/a:title]</code> <a href=\"https://example.com/x\">[https://example.com/b]</a>" +
    " <span>[https://example.com/c]</span> <kbd>((not a note))</kbd>\n";
  assert.equal(
    markdown(body).markdown,
    "<code>[https://example.com/a:title]</code> <a href=\"https://example.com/x\">[https://example.com/b]</a>" +
      " <span><https://example.com/c></span> <kbd>((not a note))</kbd>\n",
  );
});

test("converts Fotolife notation only in the text of raw HTML", () => {
  const formatted = '<img src="https://cdn-ak.f.st-hatena.com/images/fotolife/u/user/20200101/20200101000000.png">';
  const body =
    '<figure title="[f:id:user:20200101000000p:plain]"><!-- [f:id:user:20200101000000p:plain] -->' +
    "<pre>[f:id:user:20200101000000p:plain]</pre><p>[f:id:user:20200101000000p:plain]</p></figure>\n";
  assert.equal(
    markdown(body, formatted).markdown,
    '<figure title="[f:id:user:20200101000000p:plain]"><!-- [f:id:user:20200101000000p:plain] -->' +
      '<pre>[f:id:user:20200101000000p:plain]</pre><p><img src="https://cdn-ak.f.st-hatena.com/images/fotolife/u/user/20200101/20200101000000.png" alt=""></p></figure>\n',
  );
});

test("keeps the text and ID of a heading whose autolink is rewritten", async () => {
  const source = "## See https://old.example/entry/a_b now\n\n## And <https://old.example/entry/a_b>\n";
  const before = await renderedHeadings(source);
  const out = rewriteEntry(source, {
    type: "text/x-markdown",
    resolve: (url) => (url === "https://old.example/entry/a_b" ? "https://new.example/ja/posts/a/" : undefined),
  });
  assert.equal(
    out,
    "## See [https://old.example/entry/a\\_b](https://new.example/ja/posts/a/) now\n\n## And [https://old.example/entry/a\\_b](https://new.example/ja/posts/a/)\n",
  );
  assert.deepEqual(await renderedHeadings(out), before);
  // Outside headings, autolinks stay autolinks.
  assert.equal(
    rewriteEntry("https://old.example/entry/a_b\n", { type: "text/x-markdown", resolve: () => "https://new.example/x" }),
    "<https://new.example/x>\n",
  );
});

test("the rewrite command keeps autolinks for a replacement without an absolute URL", async () => {
  const { execFile } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { promisify } = await import("node:util");
  const dir = await mkdtemp(join(tmpdir(), "hatena-cli-"));
  try {
    const image = "https://img.example/a.png";
    const job = {
      entries: [{
        id: "e",
        type: "text/x-markdown",
        markdown: `[![i](${image})](${image}) <${image}>\n`,
        replacements: { [`image ${image}`]: { url: "./assets/a.png", absolute: "./assets/a.png" }, [`link ${image}`]: { url: "./assets/a.png", absolute: "" } },
      }],
    };
    await writeFile(join(dir, "job.json"), JSON.stringify(job));
    const cli = new URL("../src/migration/hatena-cli.mjs", import.meta.url).pathname;
    await promisify(execFile)(process.execPath, [cli, "rewrite", join(dir, "job.json"), join(dir, "result.json")]);
    const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
    assert.equal(result.entries[0].markdown, `[![i](./assets/a.png)](./assets/a.png) <${image}>\n`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("matches uncited embeds to iframes, not to other mentions of their URL", () => {
  const formatted = '<iframe src="https://speakerdeck.com/player/abc"></iframe>';
  const body = "Slides: [player](https://speakerdeck.com/player/abc)\n\n[https://speakerdeck.com/u/talk:embed]\n";
  assert.equal(
    markdown(body, formatted).markdown,
    'Slides: [player](https://speakerdeck.com/player/abc)\n\n<iframe src="https://speakerdeck.com/player/abc"></iframe>\n',
  );
  // An iframe the author wrote is still not an embed.
  const authored = '<iframe src="https://speakerdeck.com/player/abc"></iframe>\n\n[https://speakerdeck.com/u/talk:embed]\n';
  assert.equal(markdown(authored, formatted).markdown, '<iframe src="https://speakerdeck.com/player/abc"></iframe>\n\n<https://speakerdeck.com/u/talk>\n');
});

test("keeps the Fotolife images of different users with the same timestamp apart", () => {
  const formatted =
    '<img src="https://cdn-ak.f.st-hatena.com/images/fotolife/a/alice/20200101/20200101000000.png">' +
    '<img src="https://cdn-ak.f.st-hatena.com/images/fotolife/b/bob/20200101/20200101000000.jpg">';
  assert.equal(
    markdown("[f:id:alice:20200101000000p:plain] [f:id:Bob:20200101000000j:plain]\n", formatted).markdown,
    "![](https://cdn-ak.f.st-hatena.com/images/fotolife/a/alice/20200101/20200101000000.png) " +
      "![](https://cdn-ak.f.st-hatena.com/images/fotolife/b/bob/20200101/20200101000000.jpg)\n",
  );
});

test("finds the destination after code spans that contain brackets", () => {
  const urls = [];
  const out = rewriteEntry("[a `]` b](https://old.example/x) ![c `]` d](https://old.example/i.png)\n", {
    type: "text/x-markdown",
    resolve: (url, kind) => {
      urls.push(`${kind} ${url}`);
      return url.replace("old.example", "new.example");
    },
  });
  assert.deepEqual(urls, ["link https://old.example/x", "image https://old.example/i.png"]);
  assert.equal(out, "[a `]` b](https://new.example/x) ![c `]` d](https://new.example/i.png)\n");
});
