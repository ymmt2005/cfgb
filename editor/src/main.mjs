import "./style.css";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { callCommand } from "@milkdown/kit/utils";
import {
  toggleEmphasisCommand, toggleStrongCommand, wrapInBulletListCommand, wrapInHeadingCommand,
} from "@milkdown/kit/preset/commonmark";
import { createPatch } from "diff";
import { openMilkdown } from "./milkdown.mjs";
import { renderPreview } from "./preview.mjs";
import { joinArticle, splitArticle } from "./source.mjs";
import { assetPath, resolveSource } from "../../renderer/src/markdown/paths.mjs";

const $ = (id) => document.getElementById(id);
let session, groups, group, locale, editing, code, initial, originalBody, originalSource, newTranslationTemplate, sourceMode = false;
let busy = false;
const originals = new Map();
const revisions = new Map();
const isLocal = () => session?.mode === "local";
const changes = new Map();
const assets = new Map();
const formats = {
  heading: [wrapInHeadingCommand.key, 2],
  bold: [toggleStrongCommand.key],
  italic: [toggleEmphasisCommand.key],
  list: [wrapInBulletListCommand.key],
};

async function api(path, body) {
  const response = await fetch("/api/" + path, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : {});
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error);
    error.status = response.status;
    throw error;
  }
  return result;
}

function status(message) { $("status").textContent = message; }

// The page address names the draft branch, so reloading resumes it. Without
// one, the editor starts from the publication branch.
const draftParam = () => new URLSearchParams(location.search).get("draft");
const draftSearch = (name) => name ? "?" + new URLSearchParams({ draft: name }) : "";
const sessionPath = () => "session" + draftSearch(draftParam());

// Load the selected draft. A merged draft's branch can be deleted; then start
// a new draft from the publication branch instead.
async function loadSession() {
  try { return { session: await api(sessionPath()), gone: false }; }
  catch (error) {
    if (error.status !== 404 || draftParam() === null) throw error;
    window.history.replaceState(null, "", location.pathname);
    return { session: await api(sessionPath()), gone: true };
  }
}

function showDraft() {
  const fresh = `New draft from ${session.base}`;
  $("branch").textContent = session.branch ?? fresh;
  $("pull").disabled = !session.branch;
  // A new draft has no pull request yet; never link a previous draft's.
  if (!session.branch) $("pr-link").hidden = true;
  if (isLocal()) return;
  $("drafts").replaceChildren(new Option(fresh, ""),
    ...session.drafts.map((name) => new Option(name, name)));
  $("drafts").value = session.branch ?? "";
  $("draft-picker").hidden = false;
}

async function run(action) {
  if (busy) return;
  busy = true;
  const tools = $("writing-tools");
  const focused = document.activeElement;
  tools.inert = true;
  try { await action(); }
  catch (error) {
    if (error.status === 409) {
      $("diff-dialog").close();
      $("reload").hidden = false;
    }
    status(error.message);
  }
  finally {
    busy = false;
    tools.inert = false;
    if (tools.contains(focused) && document.activeElement === document.body) focused.focus();
  }
}

function groupPath(path) { return path.slice(0, path.lastIndexOf("/")); }
const localeOf = (path) => path.split("/").at(-1).slice(0, -3);
const file = (lang = locale) => `${group}/${lang}.md`;
const isArticle = () => groups.get(group).kind === "article";
const language = (lang) => session.index.locales[lang].label;

function readFile(path, head) {
  return api("file?" + new URLSearchParams({ path, ...(head ? { head } : {}) }));
}

async function load(path, exists) {
  if (!originals.has(path)) {
    const result = exists ? await readFile(path, session.head) : { text: "", revision: null };
    originals.set(path, result.text);
    revisions.set(path, result.revision);
  }
  return changes.get(path)?.content ?? originals.get(path);
}

function capture() {
  if (!initial) return;
  const path = file();
  const serialized = editing?.markdown();
  const leading = initial.body.match(/^(?:[ \t]*\r?\n)+/)?.[0] ?? "";
  const body = serialized === originalBody ? initial.body
    : leading + (serialized?.replace(/^(?:[ \t]*\r?\n)+/, "") ?? "");

  const source = code?.state.sliceDoc();
  const text = code ? (source === originalSource.normalized ? originalSource.text : source) : joinArticle({
    ...initial,
    yaml: $("yaml").value === (initial.yaml ?? "").replace(/\r\n/g, "\n")
      ? initial.yaml : $("yaml").value.replaceAll("\n", initial.opening?.endsWith("\r\n") ? "\r\n" : "\n"),
    body,
  });
  if (text === originals.get(path) || text === newTranslationTemplate) changes.delete(path);
  else changes.set(path, { path, content: text, encoding: "utf-8" });
}

async function dispose() {
  if (editing) await editing.close();
  code?.destroy();
  editing = code = undefined;
  $("milkdown").replaceChildren();
  $("source").replaceChildren();
}

function codeMirror(text) {
  const separator = text.match(/\r?\n/)?.[0] ?? "\n";
  return new EditorView({
    parent: $("source"),
    state: EditorState.create({
      doc: text,
      extensions: [markdown(), history(), keymap.of([...defaultKeymap, ...historyKeymap]), EditorState.lineSeparator.of(separator)],
    }),
  });
}

async function open(lang, { remember = true } = {}) {
  if (remember) capture();
  const kind = groups.get(group);
  const existing = kind.locales.has(lang);
  const text = await load(file(lang), existing);
  newTranslationTemplate = !existing && isArticle() ? "---\n---\n" : undefined;
  const opened = text || newTranslationTemplate || "";
  await dispose();
  locale = lang;
  initial = splitArticle(opened, isArticle());
  if (initial.incomplete) sourceMode = true;
  $("writing-tools").hidden = false;
  $("metadata").hidden = sourceMode || !initial.opening;
  $("yaml").value = initial.yaml ?? "";
  $("source-toggle").setAttribute("aria-pressed", String(sourceMode));
  $("milkdown").hidden = sourceMode;
  $("source").hidden = !sourceMode;
  for (const button of document.querySelectorAll("[data-format]")) button.disabled = sourceMode;
  if (sourceMode) {
    code = codeMirror(opened);
    originalSource = { text: opened, normalized: code.state.sliceDoc() };
  }
  else {
    try {
      editing = await openMilkdown($("milkdown"), initial.body, assetURL, session.index.linkcards);
      originalBody = editing.markdown();
    }
    catch {
      sourceMode = true;
      initial = undefined;
      await open(lang, { remember: false });
      status("This document opened in Markdown source mode.");
      return;
    }
  }
  $("page-title").textContent = group.split("/").at(-1);
  $("languages").replaceChildren(...Object.keys(session.index.locales).map((lang) => {
    const button = document.createElement("button");
    button.textContent = language(lang) + (kind.locales.has(lang) ? "" : " +");
    if (locale === lang) button.setAttribute("aria-current", "true");
    button.onclick = () => run(() => open(lang));
    return button;
  }));
  const comparison = $("compare").value;
  $("compare").replaceChildren(new Option("Off", ""), ...Object.keys(session.index.locales)
    .filter((lang) => lang !== locale)
    .map((lang) => new Option(language(lang), lang)));
  if (comparison !== locale && kind.locales.has(comparison)) $("compare").value = comparison;
  $("refresh").disabled = false;
  drawPages();
  await showPreview();
}

function assetURL(url) {
  if (!url.startsWith("./assets/")) return url;
  let path;
  try { path = resolveSource(file(), "assets/" + assetPath(url, file())); }
  catch { return url; }
  return assets.get(path)?.url ?? "/api/asset?" + new URLSearchParams({ path, ...(session.head ? { head: session.head } : {}) });
}

async function showPreview() {
  capture();
  const comparison = $("compare").value;
  const path = file(comparison || locale);
  const text = await load(path, groups.get(group).locales.has(comparison || locale));
  const { body } = splitArticle(text, isArticle());
  $("preview-title").textContent = comparison ? `Compare · ${language(comparison)}` : `Preview · ${language(locale)}`;
  const notes = [];
  if (!Object.hasOwn(session.index.entries, path)) notes.push("Draft path missing from the last build index.");
  if (__CFGB_PIPELINE_VERSION__ !== session.index.cfgbVersion) notes.push("Editor and build use different CFGB versions.");
  $("approximation").textContent = notes.length ? "Approximate preview. " + notes.join(" ") : "";
  const diagnostics = await renderPreview($("preview"), body, {
    index: session.index, source: path, head: session.head, draftAssets: assets,
  });
  $("diagnostics").textContent = diagnostics.join(" · ");
}

function drawPages() {
  const filter = $("filter").value.toLowerCase();
  $("pages").replaceChildren(...[...groups.keys()].sort().filter((path) => path.toLowerCase().includes(filter)).map((path) => {
    const button = document.createElement("button");
    const root = session.index.contentRoot;
    button.textContent = root && root !== "." ? path.slice(root.length + 1) : path;
    if (path === group) button.setAttribute("aria-current", "true");
    button.onclick = () => run(async () => {
      capture();
      initial = undefined;
      group = path;
      await open(groups.get(path).locales.has(locale) ? locale : groups.get(path).locales.values().next().value);
    });
    return button;
  }));
}

async function addImage(image) {
  if (!image.type.startsWith("image/")) throw new Error("Select an image.");
  const baseName = image.name || "image.png";
  const path = `${group}/assets/${crypto.randomUUID()}-${baseName}`;
  const name = path.split("/").at(-1);
  assets.set(path, { url: URL.createObjectURL(image), mime: image.type, path, encoding: "base64", content: new Uint8Array(await image.arrayBuffer()).toBase64() });
  const markdown = `![](<./assets/${encodeURIComponent(name)}>)`;
  capture();
  const text = changes.get(file())?.content ?? newTranslationTemplate ?? originals.get(file());
  changes.set(file(), { path: file(), content: text + "\n\n" + markdown + "\n", encoding: "utf-8" });
  await open(locale, { remember: false });
  status(`Added ${baseName} to this draft.`);
}

$("filter").oninput = drawPages;
$("refresh").onclick = () => run(showPreview);
$("compare").onchange = () => run(showPreview);
$("source-toggle").onclick = () => run(async () => {
  capture();
  sourceMode = !sourceMode;
  await open(locale, { remember: false });
});
$("add-image").onclick = () => $("image").click();
$("image").onchange = () => run(async () => {
  const [image] = $("image").files;
  if (image) await addImage(image);
  $("image").value = "";
});
$("milkdown").addEventListener("paste", (event) => {
  const image = [...event.clipboardData.files].find((file) => file.type.startsWith("image/"));
  if (!image) return;
  event.preventDefault();
  void run(() => addImage(image));
}, true);
$("milkdown").addEventListener("drop", (event) => {
  const image = [...event.dataTransfer.files].find((file) => file.type.startsWith("image/"));
  if (!image) return;
  event.preventDefault();
  void run(() => addImage(image));
}, true);
for (const button of document.querySelectorAll("[data-format]")) {
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = () => editing?.editor.action(callCommand(...formats[button.dataset.format]));
}

let reviewed = [];
$("review").onclick = () => run(async () => {
  capture();
  reviewed = [
    ...[...changes.values()].filter(({ path }) => groupPath(path) === group),
    ...[...assets.values()].filter(({ path }) => groupPath(groupPath(path)) === group)
      .map(({ path, encoding, content }) => ({ path, encoding, content })),
  ];
  if (!reviewed.length) return status("There are no changes on this page.");
  $("diff").replaceChildren(...reviewed.map(({ path, encoding, content }) => {
    const pre = document.createElement("pre");
    pre.textContent = encoding === "base64" ? `Image: ${path}` : createPatch(path, originals.get(path) ?? "", content);
    return pre;
  }));
  $("diff-dialog").showModal();
});
// Switching drafts loads another branch. The browser asks before leaving
// unsaved edits.
$("drafts").onchange = () => {
  const selected = $("drafts").value;
  // Keep showing the current draft if the author stays to keep edits.
  $("drafts").value = session.branch ?? "";
  location.search = draftSearch(selected);
};
$("cancel").onclick = () => $("diff-dialog").close();
$("save-form").onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    const local = isLocal();
    const request = local
      ? { changes: reviewed.map((change) => ({ ...change, revision: revisions.get(change.path) ?? null })) }
      : { draft: session.branch, head: session.head, changes: reviewed, message: $("message").value };
    const result = await api("save", request);
    session.head = result.head;
    if (!local && !session.branch) {
      session.branch = result.branch;
      session.drafts = [result.branch, ...session.drafts];
      window.history.replaceState(null, "", draftSearch(result.branch));
      showDraft();
    }
    for (const { path, encoding, content } of reviewed) {
      if (encoding === "utf-8") {
        originals.set(path, content);
        if (local) revisions.set(path, result.revisions[path]);
        groups.get(groupPath(path)).locales.add(localeOf(path));
        changes.delete(path);
      } else {
        URL.revokeObjectURL(assets.get(path).url);
        assets.delete(path);
      }
    }
    $("diff-dialog").close();
    status(local ? "Saved to the local checkout." : `Committed to ${session.branch}.`);
    if (locale) await open(locale, { remember: false });
  });
};
$("pull").onclick = () => run(async () => {
  const { url } = await api("pull-request", { draft: session.branch, title: $("message").value });
  if (!url.startsWith("https://github.com/")) throw new Error("Unexpected pull request URL.");
  $("pr-link").href = url;
  $("pr-link").hidden = false;
  status("Draft pull request ready.");
});
window.addEventListener("beforeunload", (event) => {
  capture();
  if (changes.size || assets.size) event.preventDefault();
});

function loadGroups() {
  const previous = groups;
  groups = new Map();
  for (const { path, kind } of session.files) {
    const parent = groupPath(path);
    if (!groups.has(parent)) groups.set(parent, { kind, locales: new Set() });
    groups.get(parent).locales.add(localeOf(path));
  }
  for (const [path] of changes) {
    const parent = groupPath(path);
    if (!groups.has(parent) && previous?.has(parent))
      groups.set(parent, { kind: previous.get(parent).kind, locales: new Set() });
  }
}

$("reload").onclick = () => run(async () => {
  capture();

  const { session: refreshed, gone } = await loadSession();
  const current = new Set(refreshed.files.map(({ path }) => path));
  const replaced = new Map();
  // Fetch new bases before replacing the current session. Keep the author's
  // edited text and show its diff against the newly loaded source.
  for (const path of changes.keys()) {
    const result = current.has(path) ? await readFile(path, refreshed.head) : { text: "", revision: null };
    replaced.set(path, result);
  }
  session = refreshed;
  originals.clear();
  revisions.clear();
  for (const [path, { text, revision }] of replaced) {
    originals.set(path, text);
    revisions.set(path, revision);
  }
  loadGroups();
  $("reload").hidden = true;
  showDraft();
  if (groups.has(group)) await open(locale, { remember: false });
  else {
    await dispose();
    group = locale = initial = undefined;
    $("writing-tools").hidden = true;
    $("refresh").disabled = true;
    $("page-title").textContent = "Select a page";
    $("preview").removeAttribute("srcdoc");
    drawPages();
  }
  status(isLocal()
    ? "Reloaded files from disk. Review the diff before saving your edits."
    : gone
      ? "That draft branch no longer exists. Your edits start a new draft; review the diff before committing."
      : "Updated the draft base. Review the diff before committing your edits.");
});

void run(async () => {
  const loaded = await loadSession();
  session = loaded.session;
  const gone = loaded.gone;
  loadGroups();
  showDraft();
  if (isLocal()) {
    $("pull").hidden = true;
    $("commit-message").hidden = true;
    $("message").required = false;
    $("save").textContent = "Save to checkout";
  }
  $("review").disabled = false;
  drawPages();
  status(gone ? "That draft branch no longer exists. Select a page to start a new draft." : "Select a page to edit.");
});
