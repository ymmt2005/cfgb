import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { contentPath, readText, servedKind, validPath, writeText } from "../src/content.mjs";
import { linkcardFile, linkcardPrefix } from "../src/site-index.mjs";

export class LocalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const revision = (bytes) => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

async function inspect(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function localFiles(directory, index) {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Choose a content checkout directory.");
  const contentRoot = index.contentRoot === "." ? "" : index.contentRoot;
  if (typeof contentRoot !== "string" || (contentRoot && !validPath(contentRoot))) {
    throw new Error("The site settings must specify a repository-relative content root.");
  }

  async function entry(relative, { directory = false, createParents = false } = {}) {
    const parts = relative ? relative.split("/") : [];
    let file = root;
    for (const [i, name] of parts.entries()) {
      const parent = directory || i < parts.length - 1;
      file = path.join(file, name);
      let info = await inspect(file);
      if (!info && parent && createParents) {
        try {
          await mkdir(file);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
        info = await inspect(file);
      }
      if (!info) return { file, info: null };
      if (parent ? !info.isDirectory() : !info.isFile())
        throw new LocalError(400, "Select a regular file within the checkout. Symlinks are unavailable in the local editor.");
      if (!parent) return { file, info };
    }
    return { file, info: await lstat(file) };
  }

  async function read(relative) {
    if (!servedKind(relative, index)) throw new LocalError(404, "File not found.");
    const { file, info } = await entry(relative);
    if (!info) return { bytes: null, revision: null };
    const bytes = await readFile(file);
    return { bytes, revision: revision(bytes) };
  }

  async function list() {
    const content = await entry(contentRoot, { directory: true });
    if (!content.info) throw new LocalError(404, "The checkout is missing the content root from the site settings.");
    const files = [];
    async function scan(relative, depth) {
      const dir = await entry(relative, { directory: true });
      if (!dir.info) return;
      for (const item of await readdir(dir.file, { withFileTypes: true })) {
        const name = relative ? relative + "/" + item.name : item.name;
        if (item.isDirectory() && depth > 0) {
          await scan(name, depth - 1);
        } else if (item.isFile()) {
          const kind = contentPath(name, index);
          if (kind === "article" || kind === "prose") files.push({ path: name, kind });
        }
      }
    }
    const prefix = contentRoot ? contentRoot + "/" : "";
    for (const [section, depth] of [["posts", 2], ["home", 0], ["pages/about", 0], ["aside", 0]]) {
      await scan(prefix + section, depth);
    }
    if (contentPath(index.topicsFile, index) === "topics") {
      // A symlinked topics file is listed as not editable, as articles behind
      // symlinks are skipped, instead of failing the whole list.
      try {
        if ((await entry(index.topicsFile)).info) files.push({ path: index.topicsFile, kind: "topics" });
      } catch (error) {
        if (!(error instanceof LocalError)) throw error;
        files.push({ path: index.topicsFile, kind: "topics", editable: false });
      }
    }
    return files;
  }

  // The link-card files, as cfgb build reads them: regular JSON files directly
  // in the link-card directory, which may be missing.
  async function linkcards() {
    const prefix = linkcardPrefix(index);
    if (prefix === undefined) return [];
    let dir;
    try {
      dir = await entry(prefix.slice(0, -1), { directory: true });
    } catch (error) {
      if (error instanceof LocalError) return [];
      throw error;
    }
    if (!dir.info) return [];
    return (await readdir(dir.file, { withFileTypes: true }))
      .filter((item) => item.isFile())
      .map((item) => prefix + item.name)
      .filter((name) => linkcardFile(name, index));
  }

  // The texts of pages and link cards, in order, with undefined for a file
  // that is missing, behind a symlink or not UTF-8.
  async function texts(paths) {
    return Promise.all(paths.map(async (relative) => {
      if (contentPath(relative, index) !== "article" && !linkcardFile(relative, index)) return undefined;
      let found;
      try {
        found = await entry(relative);
      } catch (error) {
        if (error instanceof LocalError) return undefined;
        throw error;
      }
      if (!found.info) return undefined;
      const bytes = await readFile(found.file);
      try {
        return readText(bytes);
      } catch (error) {
        // readText refuses bytes that are not UTF-8.
        if (error instanceof TypeError) return undefined;
        throw error;
      }
    }));
  }

  // Stage the page's writes together and check every original before renaming
  // any staged file. A new file uses a link so a concurrent creation wins.
  async function save(changes) {
    if (!Array.isArray(changes) || changes.length === 0)
      throw new LocalError(400, "Provide files to save.");
    const staged = [];
    const seen = new Set();
    const completed = [];
    const conflict = (file) => new LocalError(409, `${file} changed on disk. Reload changed files and review the new diff.`);
    try {
      const pending = [];
      for (const change of changes) {
        const { path: relative, content, encoding, revision: expected } = change ?? {};
        const kind = contentPath(relative, index);
        if (!kind || seen.has(relative) || typeof content !== "string" ||
            encoding !== (kind === "asset" ? "base64" : "utf-8") ||
            !(expected === null || (typeof expected === "string" && /^[a-f0-9]{64}$/.test(expected))))
          throw new LocalError(400, "A change has an invalid path, revision, or encoding.");
        seen.add(relative);
        if ((await read(relative)).revision !== expected) throw conflict(relative);
        const bytes = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(writeText(content), "utf8");
        pending.push({ relative, expected, bytes });
      }
      for (const change of pending) {
        const { file, info } = await entry(change.relative, { createParents: true });
        const directory = await mkdtemp(path.join(path.dirname(file), ".cfgb-edit-"));
        const temporary = path.join(directory, "content");
        staged.push({ ...change, directory, temporary });
        await writeFile(temporary, change.bytes, { mode: info ? info.mode & 0o777 : 0o644 });
      }
      for (const change of staged) {
        if ((await read(change.relative)).revision !== change.expected) throw conflict(change.relative);
      }
      for (const change of staged) {
        const { file } = await entry(change.relative);
        if ((await read(change.relative)).revision !== change.expected) throw conflict(change.relative);
        if (change.expected === null) await link(change.temporary, file);
        else await rename(change.temporary, file);
        completed.push(change.relative);
      }
      return Object.fromEntries(staged.map(({ relative, bytes }) => [relative, revision(bytes)]));
    } catch (error) {
      if (completed.length) {
        throw new LocalError(409, `Save stopped after writing ${completed.join(", ")}. Reload changed files and review what is left.`);
      }
      if (error.code === "EEXIST") throw new LocalError(409, "A file was created on disk. Reload changed files and review the new diff.");
      throw error;
    } finally {
      await Promise.all(staged.map(({ directory }) => rm(directory, { recursive: true, force: true })));
    }
  }

  // Serialize saves within this server. External edits still use revisions.
  let lastSave = Promise.resolve();
  return {
    list,
    read,
    linkcards,
    texts,
    save(changes) {
      const result = lastSave.then(() => save(changes));
      lastSave = result.catch(() => {});
      return result;
    },
  };
}
