import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { localFiles } from "../local/files.mjs";
import { readText, servedKind } from "../src/content.mjs";

test("local saves preserve external edits and keep writes inside the content checkout", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-local-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const root = "blog";
  const parent = root + "/posts/2026/assets";
  const article = parent + "/ja.md";
  const translation = parent + "/en.md";
  const newAsset = parent + "/assets/図.svg";
  const original = "---\r\ntitle: 日本語\r\n---\r\n\r\n本文\r\n";
  await mkdir(path.join(repo, parent), { recursive: true });
  await writeFile(path.join(repo, article), original);
  const files = await localFiles(repo, { contentRoot: root, locales: { ja: {}, en: {} } });
  assert.deepEqual(await files.list(), [{ path: article, kind: "article" }]);
  const loaded = await files.read(article);
  assert.equal(loaded.bytes.toString(), original);
  const changes = [
    { path: translation, content: "\uFEFFTranslation", encoding: "utf-8", revision: null },
    { path: newAsset, content: Buffer.from("<svg/>").toString("base64"), encoding: "base64", revision: null },
    { path: article, content: "Edited article", encoding: "utf-8", revision: loaded.revision },
  ];
  await writeFile(path.join(repo, article), "External edit");
  await assert.rejects(files.save(changes), { status: 409 });
  assert.equal(await readFile(path.join(repo, article), "utf-8"), "External edit");
  await assert.rejects(readFile(path.join(repo, translation)), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(repo, newAsset)), { code: "ENOENT" });
  changes[2].revision = (await files.read(article)).revision;
  const saved = await files.save(changes);
  assert.equal((await files.read(article)).revision, saved[article]);
  assert.equal(await readFile(path.join(repo, article), "utf-8"), "Edited article");
  assert.equal(readText(await readFile(path.join(repo, translation))), "\uFEFFTranslation");
  assert.equal(await readFile(path.join(repo, newAsset), "utf-8"), "<svg/>");
  assert.deepEqual((await files.list()).map(({ path }) => path).sort(), [translation, article]);

  const outsideScope = root + "/topics.yaml";
  await writeFile(path.join(repo, outsideScope), "keep");
  const linked = parent + "/assets/linked.svg";
  await symlink(path.join(repo, outsideScope), path.join(repo, linked));
  await assert.rejects(files.read(linked), { status: 400 });
  await assert.rejects(files.save([{ path: linked, content: "", encoding: "base64", revision: null }]), { status: 400 });
  assert.equal(await readFile(path.join(repo, outsideScope), "utf-8"), "keep");
});

test("local link cards may be at the repository root", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-local-cards-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "card.json"), '{"url":"https://example.org/"}');
  await writeFile(path.join(repo, "src/other.json"), "{}");
  const files = await localFiles(repo, { contentRoot: "src", linkcardsDir: ".", locales: { ja: {} } });
  assert.deepEqual(await files.linkcards(), ["card.json"]);
  assert.deepEqual(await files.texts(["card.json"]), ['{"url":"https://example.org/"}']);
});

test("the local editor reads the site image outside the content root and never saves it", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-local-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const index = { contentRoot: "blog", image: "brand/mark.svg", locales: { ja: {} } };
  await mkdir(path.join(repo, "blog"), { recursive: true });
  await mkdir(path.join(repo, "brand"));
  await writeFile(path.join(repo, "brand/mark.svg"), "<svg/>");
  const files = await localFiles(repo, index);
  assert.equal((await files.read("brand/mark.svg")).bytes.toString(), "<svg/>");
  await assert.rejects(files.save([{ path: "brand/mark.svg", content: "AA==", encoding: "base64", revision: null }]), { status: 400 });
  assert.equal(await readFile(path.join(repo, "brand/mark.svg"), "utf-8"), "<svg/>");
  await assert.rejects(files.read("brand/other.svg"), { status: 404 });
});

test("the site image is served as an asset; other paths as the content gives them", () => {
  const index = { contentRoot: "blog", topicsFile: "data/topics.yaml", image: "brand/mark.svg", locales: { ja: {} } };
  assert.equal(servedKind("brand/mark.svg", index), "asset");
  assert.equal(servedKind("data/topics.yaml", index), "topics");
  assert.equal(servedKind("blog/posts/2026/a/assets/x.png", index), "asset");
  assert.equal(servedKind("brand/other.svg", index), null);
  // A path outside the repository is never served, even as the site image.
  assert.equal(servedKind("../mark.svg", { ...index, image: "../mark.svg" }), null);
});
