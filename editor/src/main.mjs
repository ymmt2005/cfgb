import "./base.css";
import "./style.css";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { ACTIONS, FIND_KEYS, LINK_KEYS, runAction, titled } from "./commands.mjs";
import { findBar, sourceFinder } from "./find.mjs";
import { resizeImage } from "./images.mjs";
import { fieldChanges, now, offset, readFields, readSettings, setField, splitTime } from "./frontmatter.mjs";
import { openMilkdown } from "./milkdown.mjs";
import { renderBody, frameDocument, commitCache } from "./preview.mjs";
import { editorPreviewName, previewChannel, previewWindowName } from "./preview-channel.mjs";
import { bodyDiff, DIFF_CSS, reviewedBlock } from "./bodydiff.mjs";
import { sourceDiff } from "./sourcediff.mjs";
import { contentFile } from "./content.mjs";
import {
  applyFix, LEAD_EXAMPLES, LEAD_LENGTH, locateFinding, styleSample, TRANSLATION_SAMPLES, translationOutput, translationText,
} from "./ai.mjs";
import { joinArticle, lineEndingsNote, splitArticle } from "./source.mjs";
import { addTopic, articleTopics, EDIT_TOPICS_YAML, readTopics, setArticleTopics } from "./topics.mjs";
import { assetPath, relativeSource, resolveSource } from "../../renderer/src/markdown/paths.mjs";
import { postUrl } from "../../renderer/src/markdown/site-index.mjs";
import { markdownSyntax, walk } from "../../renderer/src/markdown/syntax.mjs";

const $ = (id) => document.getElementById(id);
let session, groups, group, locale, editing, code, initial, originalBody, originalSource, newTranslationTemplate, sourceMode = false;
// The Markdown check's findings that the author has not fixed or ignored yet,
// each with where its text is in the body the check saw; the file and that
// body; and how many the check found.
let findings = [], findingsFile, checkedBody, found = 0;
let busy = false;
// The topics file at the loaded head: "absent", "editable", or "unavailable"
// when it exists but the editor cannot change it (a symlink).
let topicsState = "absent";
// New topics by ID, with their names per language. The topics file gains the
// ones a page uses when that page is saved.
const newTopics = new Map();
const originals = new Map();
const revisions = new Map();
const isLocal = () => session?.mode === "local";
const changes = new Map();
const assets = new Map();

// With GitHub sign-in: when the person's token expires, by this page's
// clock, or null; and, after a refresh that kept the old token, when to try
// again.
let tokenDeadline = null;
let refreshAgainAt = 0;
let refreshing;
const REFRESH_EARLY = 60 * 60 * 1000;
const noteExpiry = (seconds) => { tokenDeadline = seconds == null ? null : Date.now() + seconds * 1000; };

// Refresh the GitHub token: true when the editor then has a working one. One
// refresh runs at a time across the editor's tabs, as GitHub's refresh tokens
// work once.
function refreshToken() {
  const refresh = async () => {
    const response = await fetch("/api/auth/refresh", { method: "POST" });
    if (!response.ok) return false;
    noteExpiry((await response.json()).expiresIn);
    // GitHub could not refresh it, so the old token is kept for now.
    if (tokenDeadline !== null && tokenDeadline - Date.now() < REFRESH_EARLY) refreshAgainAt = Date.now() + 60 * 1000;
    return true;
  };
  refreshing ??= (navigator.locks ? navigator.locks.request("cfgb-github-refresh", refresh) : refresh())
    .catch(() => false)
    .finally(() => { refreshing = undefined; });
  return refreshing;
}

// The backend's successful reply to a request, or its error thrown with the
// reply's status. signIn marks an error that asks the person to sign in to
// GitHub. A token that has less than an hour left is refreshed first; one
// that ran out, or that another tab refreshed, is refreshed and the request
// tried once more.
async function request(path, body, retry = true) {
  if (tokenDeadline !== null && tokenDeadline - Date.now() < REFRESH_EARLY && Date.now() >= refreshAgainAt)
    await refreshToken();
  const response = await fetch("/api/" + path, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : {});
  if (response.ok) return response;
  const reply = await response.json();
  if (reply.signIn === true && retry && await refreshToken()) return request(path, body, false);
  const error = new Error(reply.error);
  error.status = response.status;
  error.signIn = reply.signIn === true;
  throw error;
}
const api = async (path, body) => (await request(path, body)).json();

// GitHub sign-in, returning to back, a path of the editor.
const signInURL = (back) => "/api/auth/login?" + new URLSearchParams({ return: back });

// Signing in here would leave the page and its edits; the status bar links to
// a sign-in in another tab, which ends on a page that says so.
function showSignIn() {
  const note = document.createElement("span");
  note.append("Your GitHub sign-in has ended. Your edits are kept here. ", Object.assign(document.createElement("a"), {
    href: signInURL("/api/auth/done"), target: "_blank", rel: "noopener",
    textContent: "Sign in to GitHub in a new tab, then try again.",
  }));
  $("status").replaceChildren(note);
}

// Report a failure in the status bar.
const report = (error) => error.signIn ? showSignIn() : status(error.message);

function status(message) { $("status").textContent = message; }

// The page address names the draft branch, so reloading resumes it. Without
// one, the editor starts from the publication branch.
const draftParam = () => new URLSearchParams(location.search).get("draft");
const draftSearch = (name) => name ? "?" + new URLSearchParams({ draft: name }) : "";
const sessionPath = () => "session" + draftSearch(draftParam());

// Load the selected draft. A merged draft's branch can be deleted; then start
// a new draft from the publication branch instead.
async function loadSession() {
  const load = async () => {
    const loaded = await api(sessionPath());
    noteExpiry(loaded.expiresIn);
    return loaded;
  };
  try { return { session: await load(), gone: false }; }
  catch (error) {
    if (error.status !== 404 || draftParam() === null) throw error;
    window.history.replaceState(null, "", location.pathname);
    return { session: await load(), gone: true };
  }
}

function showDraft() {
  const fresh = `New draft from ${session.base}`;
  $("branch").textContent = session.branch ?? fresh;
  // With GitHub sign-in, the person's account commits and opens pull requests.
  $("github-user").hidden = !session.user;
  if (session.user) $("github-user").textContent = "@" + session.user;
  $("pull").disabled = !session.branch;
  // A new draft has no pull request yet; never link a previous draft's.
  if (!session.branch) $("pr-link").hidden = true;
  if (isLocal()) return;
  $("drafts").replaceChildren(new Option(fresh, ""),
    ...session.drafts.map((name) => new Option(name, name)));
  $("drafts").value = session.branch ?? "";
  $("draft-picker").hidden = false;
}

// Run one action at a time. One that takes longer than a moment shows a
// spinner beside its message in the status bar, and on the control that
// started it.
async function run(action, { message = "Working…", control } = {}) {
  if (busy) return;
  busy = true;
  // The page's text and settings stay unchanged while an action runs.
  const tools = [$("writing-tools"), $("inspector")];
  const focused = document.activeElement;
  for (const element of tools) element.inert = true;
  const indicator = setTimeout(() => {
    status(message);
    $("status").dataset.busy = "";
    if (control) control.dataset.busy = "";
  }, 200);
  try { await action(); }
  catch (error) {
    if (error.status === 409) {
      $("diff-dialog").close();
      $("reload").hidden = false;
    }
    report(error);
  }
  finally {
    clearTimeout(indicator);
    // A message the action left, or an error, stays.
    if ("busy" in $("status").dataset && $("status").textContent === message) status("");
    delete $("status").dataset.busy;
    if (control) delete control.dataset.busy;
    busy = false;
    // The preview waited for the action; send the page as the action left it.
    schedulePreview(0);
    for (const element of tools) element.inert = false;
    if (tools.some((element) => element.contains(focused)) && document.activeElement === document.body) focused.focus();
  }
}

function groupPath(path) { return path.slice(0, path.lastIndexOf("/")); }
const localeOf = (path) => path.split("/").at(-1).slice(0, -3);
const file = (lang = locale) => `${group}/${lang}.md`;
const isArticle = () => groups.get(group).kind === "article";
const language = (lang) => session.index.locales[lang].label;
const topicsPath = () => session.index.topicsFile;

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

// The open file's text as edited, or undefined while no editor shows it.
function editedText() {
  if (!initial || !(editing || code)) return undefined;
  const serialized = editing?.markdown();
  const leading = initial.body.match(/^(?:[ \t]*\r?\n)+/)?.[0] ?? "";
  const body = serialized === originalBody ? initial.body
    : leading + (serialized?.replace(/^(?:[ \t]*\r?\n)+/, "") ?? "");

  const source = code?.state.sliceDoc();
  return code ? (source === originalSource.normalized ? originalSource.text : source) : joinArticle({
    ...initial,
    yaml: $("yaml").value === (initial.yaml ?? "").replace(/\r\n/g, "\n")
      ? initial.yaml : $("yaml").value.replaceAll("\n", initial.opening?.endsWith("\r\n") ? "\r\n" : "\n"),
    body,
  });
}

function capture() {
  const text = editedText();
  if (text === undefined) return;
  const path = file();
  if (text === originals.get(path) || text === newTranslationTemplate) changes.delete(path);
  else changes.set(path, { path, content: text, encoding: "utf-8" });
}

async function dispose() {
  // Changes to the page while the editors close, which the preview and the
  // word count observe, find no editor.
  const [closing, closingCode] = [editing, code];
  editing = code = undefined;
  if (closing) await closing.close();
  closingCode?.destroy();
  $("milkdown").replaceChildren();
  $("source").replaceChildren();
}

function codeMirror(text) {
  const separator = text.match(/\r?\n/)?.[0] ?? "\n";
  return new EditorView({
    parent: $("source"),
    state: EditorState.create({
      doc: text,
      extensions: [
        markdown(), history(), keymap.of([{ key: FIND_KEYS, run: (view) => openFind(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)) },
          ...defaultKeymap, ...historyKeymap]),
        EditorState.lineSeparator.of(separator),
      ],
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
  $("lead-suggestion").hidden = true;
  locale = lang;
  if (file() !== findingsFile) showFindings(undefined);
  initial = splitArticle(opened, isArticle());
  if (initial.incomplete) sourceMode = true;
  $("writing-tools").hidden = false;
  $("page-title").hidden = true;
  $("metadata").hidden = sourceMode || !initial.opening;
  $("yaml").value = initial.yaml ?? "";
  $("source-toggle").setAttribute("aria-pressed", String(sourceMode));
  $("milkdown").hidden = sourceMode;
  $("source").hidden = !sourceMode;
  for (const button of document.querySelectorAll("[data-format], #block-type, #link")) button.disabled = sourceMode;
  $("table-tools").hidden = true;
  if (sourceMode) {
    code = codeMirror(opened);
    originalSource = { text: opened, normalized: code.state.sliceDoc() };
  }
  else {
    try {
      editing = await openMilkdown($("milkdown"), initial.body, assetURL, session.index.linkcards, {
        pages: linkPages, onFormat: showFormat, image: imageHooks,
      });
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
  $("languages").replaceChildren(...Object.keys(session.index.locales).map((lang) => {
    const button = document.createElement("button");
    button.textContent = language(lang) + (kind.locales.has(lang) ? "" : " +");
    if (locale === lang) button.setAttribute("aria-current", "true");
    button.onclick = () => run(() => open(lang), { message: `Opening ${language(lang)}…`, control: button });
    return button;
  }));
  drawAids();
  drawPages();
  drawFields();
  await drawTopics();
  find.refresh();
  countBody();
  schedulePreview(0);
}

// The writing aids of Workers AI for the open page: the Markdown check, and
// translation into a new, empty translation of an article from each language
// it has.
function drawAids() {
  $("check").hidden = !session.ai;
  const kind = groups.get(group);
  const sources = !session.ai || !isArticle() || kind.locales.has(locale) || changes.has(file()) ? []
    : Object.keys(session.index.locales).filter((lang) => lang !== locale && (kind.locales.has(lang) || changes.has(file(lang))));
  $("translate").hidden = !sources.length;
  $("translate").replaceChildren(...sources.map((from) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Translate from ${language(from)}`;
    button.onclick = () => run(() => translate(from), { message: `Translating from ${language(from)}…`, control: button });
    return button;
  }));
}

// The settings form and the title above the body show the front matter YAML,
// and each edit rewrites only its field there.
const hasSettings = () => !sourceMode && Boolean(initial?.opening) && isArticle();
const TEXT_FIELDS = { title: "title-field", lead: "lead-field", slug: "slug", ogImage: "og-image" };
// The title is a heading edited in place; the other text fields are inputs.
const inPlace = (element) => element.hasAttribute("contenteditable");
const textOf = (element) => inPlace(element) ? element.textContent : element.value;
function setText(element, text) {
  if (inPlace(element)) element.textContent = text;
  else element.value = text;
}
function enable(element, enabled) {
  if (!inPlace(element)) element.disabled = !enabled;
  else {
    element.contentEditable = enabled ? "plaintext-only" : "false";
    element.setAttribute("aria-disabled", String(!enabled));
  }
}
const TIME_FIELDS = { publishedAt: "published", updatedAt: "updated" };

function drawFields({ keep } = {}) {
  const shown = hasSettings();
  $("heading").hidden = $("fields").hidden = !shown;
  $("settings-note").textContent = !group ? "Select a page to see its settings."
    : !isArticle() ? "This page has no settings."
      : sourceMode ? "The settings are in the front matter at the top of the Markdown source."
        : !initial?.opening ? "This article has no front matter." : "";
  if (!shown) return;
  const fields = readFields($("yaml").value);
  const set = (id, value) => { if ($(id) !== keep) setText($(id), value ?? ""); };
  const unreadable = [];
  for (const [key, id] of Object.entries(TEXT_FIELDS)) {
    const value = fields?.[key];
    enable($(id), value !== null && value !== undefined);
    if (fields && value === null) unreadable.push(key);
    set(id, value);
  }
  for (const [key, id] of Object.entries(TIME_FIELDS)) {
    const value = fields ? fields[key] : null;
    const parts = value === null ? null : value ? splitTime(value) : { local: "", offset: "" };
    for (const part of [id, id + "-offset", id + "-now"]) $(part).disabled = !parts;
    if (key === "updatedAt") $("updated-clear").disabled = !parts;
    if (fields && !parts) unreadable.push(key);
    set(id, parts?.local);
    set(id + "-offset", parts?.offset);
  }
  const aliases = fields?.aliases;
  $("alias-new").disabled = $("alias-add").disabled = !aliases;
  if (fields && !aliases) unreadable.push("aliases");
  $("alias-list").replaceChildren(...(aliases ?? []).map((alias) => {
    const item = document.createElement("li");
    item.append(alias);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${alias}`);
    remove.onclick = () => changeField("aliases", aliases.filter((other) => other !== alias));
    item.append(remove);
    return item;
  }));
  $("lead-suggest").hidden = !session.ai;
  // A suggestion can replace only a lead the form can show.
  $("lead-suggest").disabled = $("lead-use").disabled = $("lead-field").disabled;
  $("fields-note").textContent = !fields ? "The editor cannot read the front matter; edit it as YAML."
    : unreadable.length ? `Edit ${unreadable.join(", ")} in the front matter YAML.` : "";
  $("heading-note").textContent = fields?.title === null ? "Edit the title in the front matter YAML." : "";
  $("slug-prefix").textContent = `/${locale}/posts/`;
  const slug = fields?.slug;
  $("address").textContent = slug ? postUrl(locale, slug) : session.index.entries[file()]?.url ?? "";
  countLead();
}

// The length of a text in the open language: characters for Japanese and
// Chinese, words otherwise.
function textLength(text) {
  const characters = /^(?:ja|zh)\b/.test(locale);
  const trimmed = text.trim();
  const count = characters ? [...trimmed.replace(/\s+/g, "")].length : trimmed ? trimmed.split(/\s+/).length : 0;
  return { count, unit: characters ? "characters" : "words" };
}

// The lead's length, with the length docs/writing.md suggests for Japanese
// and English under "The lead".
function countLead() {
  const { count, unit } = textLength($("lead-field").value);
  const length = Object.hasOwn(LEAD_LENGTH, locale) ? LEAD_LENGTH[locale] : undefined;
  const advice = length && `about ${length.from}–${length.to} reads well`;
  $("lead-count").textContent = `${count} ${unit}${advice ? ` · ${advice}` : ""}`;
}

// A file's text as edited, or as the loaded head has it. The text is not kept
// as the file's base, which load() reads when the author opens it.
const currentText = async (path) => changes.get(path)?.content ?? originals.get(path) ?? (await readFile(path, session.head)).text;

// The settings and body of up to count of the last other articles in lang
// that pass keep, as examples of the author's style. The page list shows the
// same order.
async function otherArticles(lang, count, keep) {
  const others = session.files
    .filter(({ path, kind }) => kind === "article" && localeOf(path) === lang && groupPath(path) !== group)
    .map(({ path }) => path).sort().reverse();
  // Some articles do not count, so read a few more than needed. An article
  // that cannot be read, such as one removed from the checkout, is only one
  // example fewer.
  const texts = await Promise.all(others.slice(0, count * 3).map((path) => currentText(path).catch(() => undefined)));
  return texts.flatMap((text) => {
    if (text === undefined) return [];
    const { yaml, body } = splitArticle(text, true);
    const article = { fields: readSettings(yaml ?? ""), body };
    return keep(article) ? [article] : [];
  }).slice(0, count);
}

// The leads of the newest other articles in this language, up to
// LEAD_EXAMPLES, which show the model how the author writes leads.
async function exampleLeads() {
  const articles = await otherArticles(locale, LEAD_EXAMPLES, ({ fields }) => fields.lead.trim());
  return articles.map(({ fields }) => fields.lead.trim());
}

// Asks Workers AI for a lead for the open article, and shows it to use or
// dismiss.
async function suggestLead() {
  capture();
  const { body } = splitArticle(editedText(), true);
  const { title } = readSettings($("yaml").value);
  const { lead } = await api("lead", { language: locale, title, article: body, examples: await exampleLeads() });
  $("lead-suggestion-text").textContent = lead;
  $("lead-suggestion").hidden = false;
}
for (const id of ["lead-suggest", "lead-retry"]) {
  $(id).onclick = () => run(suggestLead, { message: "Suggesting a lead…", control: $(id) })
    .then(() => { if (!$("lead-suggestion").hidden) $("lead-use").focus(); });
}
// Asks Workers AI for the Markdown mistakes of the open page.
async function checkMarkdown() {
  capture();
  const { body } = splitArticle(editedText(), isArticle());
  const result = await api("check", { language: locale, markdown: body });
  showFindings(result.findings.flatMap((finding) => {
    const place = locateFinding(body, finding.original, finding.line);
    return place ? [{ ...finding, ...place }] : [];
  }), body);
}
$("check").onclick = () => run(checkMarkdown, { message: "Checking the Markdown…", control: $("check") })
  .then(() => { if (!$("findings").hidden) $("findings-title").focus(); });

// Shows the check's findings in body, the open file's, or hides them.
function showFindings(list, body) {
  findings = list ?? [];
  found = findings.length;
  findingsFile = list ? file() : undefined;
  checkedBody = body;
  $("findings").hidden = !list;
  drawFindings();
}
function drawFindings() {
  $("findings-note").textContent = !findingsFile ? ""
    : findings.length ? "Fix changes the page as shown. Review the changes before saving."
      : found ? "Nothing is left to fix." : "No Markdown mistakes found.";
  $("finding-list").replaceChildren(...findings.map((finding) => {
    const item = document.createElement("li");
    item.className = "finding";
    const problem = document.createElement("p");
    problem.textContent = `Line ${finding.line}: ${finding.problem}`;
    const change = (tag, text) => {
      const pre = document.createElement("pre");
      const mark = document.createElement(tag);
      mark.textContent = text;
      pre.append(mark);
      return pre;
    };
    const actions = document.createElement("div");
    actions.className = "actions";
    const fix = document.createElement("button");
    fix.type = "button";
    fix.className = "primary";
    fix.textContent = "Fix";
    fix.onclick = () => run(() => fixFinding(finding), { message: "Fixing…", control: fix });
    const ignore = document.createElement("button");
    ignore.type = "button";
    ignore.textContent = "Ignore";
    ignore.onclick = () => {
      findings = findings.filter((other) => other !== finding);
      drawFindings();
      $("findings-title").focus();
    };
    actions.append(fix, ignore);
    item.append(problem, change("del", finding.original), change("ins", finding.replacement), actions);
    return item;
  }));
}

// Replaces a finding's text where the check found it, and moves the later
// findings with it. The findings are only for the body the check saw: after
// any other change to it, they are dropped.
async function fixFinding(finding) {
  capture();
  const parts = splitArticle(editedText(), isArticle());
  if (parts.body !== checkedBody) {
    showFindings(undefined);
    throw new Error("The page changed after the check. Check the Markdown again.");
  }
  const { at, length } = finding;
  const { text: body, shift } = applyFix(parts.body, finding);
  // A finding whose text overlaps the fixed text cannot apply any more.
  findings = findings.filter((other) => other !== finding && (other.at + other.length <= at || other.at >= at + length))
    .map((other) => other.at > at ? { ...other, at: other.at + shift.at, line: other.line + shift.line } : other);
  checkedBody = body;
  changes.set(file(), { path: file(), content: joinArticle({ ...parts, body }), encoding: "utf-8" });
  await open(locale, { remember: false });
  drawFindings();
  status(`Fixed line ${finding.line}.`);
}

// Fills the open, still empty new translation with the article translated
// from another language by Workers AI.
async function translate(from) {
  capture();
  if (changes.has(file())) throw new Error("This translation already has text. Translate only into an empty translation.");
  const source = splitArticle(await currentText(file(from)), true);
  // The original's settings as cfgb build reads them, such as slug: 2024.
  const fields = readSettings(source.yaml ?? "");
  const samples = (await otherArticles(locale, TRANSLATION_SAMPLES, ({ body }) => body.trim()))
    .map(({ fields: { lead }, body }) => styleSample(lead, body));
  const response = await request("translate", { from, to: locale, title: fields.title, lead: fields.lead, article: source.body, samples });
  let answer = "", characters = 0;
  for await (const text of translationText(response.body)) {
    answer += text;
    characters += [...text].length;
    status(`Translating from ${language(from)}… ${characters} characters`);
  }
  const { title, lead, body } = translationOutput(answer);
  // The translation is published when it is saved; the other fields are
  // the source's, except its old URLs.
  let yaml = setField("", "title", title);
  if (fields.slug) yaml = setField(yaml, "slug", fields.slug);
  yaml = setField(yaml, "publishedAt", now());
  if (fields.topics.length) yaml = setField(yaml, "topics", fields.topics);
  if (lead) yaml = setField(yaml, "lead", lead);
  if (fields.ogImage) yaml = setField(yaml, "ogImage", fields.ogImage);
  changes.set(file(), { path: file(), content: `---\n${yaml}---\n${body}`, encoding: "utf-8" });
  await open(locale, { remember: false });
  status(`Translated from ${language(from)}. Read it through before you save.`);
}

$("lead-use").onclick = () => {
  changeField("lead", $("lead-suggestion-text").textContent);
  $("lead-suggestion").hidden = true;
  $("lead-field").focus();
};
$("lead-dismiss").onclick = () => {
  $("lead-suggestion").hidden = true;
  $("lead-field").focus();
};

function changeField(key, value, { keep } = {}) {
  try {
    $("yaml").value = setField($("yaml").value, key, value);
  } catch (error) {
    $("fields-note").textContent = error.message;
    return;
  }
  capture();
  drawFields({ keep });
}

function changeTime(key) {
  const id = TIME_FIELDS[key];
  // A picker in the middle of an edit, such as one digit of a two-digit day,
  // has no value yet; wait for a whole time rather than removing the entry.
  if ($(id).validity.badInput) return;
  const local = $(id).value;
  if (!local) return changeField(key, "");
  // A picker without seconds still writes them, as the writing guide does.
  const time = local.length === 16 ? local + ":00" : local;
  // Without an offset, use the browser's on that date.
  const zone = $(id + "-offset").value.trim() || offset(new Date(time));
  // The pickers can show only an offset such as +09:00 or Z.
  if (!splitTime(time + zone)) {
    $("fields-note").textContent = "Write the time zone offset as +09:00 or Z.";
    return;
  }
  changeField(key, time + zone);
}

// The topics file text at the loaded head, or null if the editor cannot
// change it.
const topicsBase = async () => topicsState === "unavailable" ? null : load(topicsPath(), topicsState === "editable");

// The topics file with the given new topics added, skipping any it lists.
function withNewTopics(text, ids) {
  return ids.reduce((result, id) => readTopics(result)?.has(id) ? result : addTopic(result, id, newTopics.get(id)), text);
}

// The topic picker edits only the topics entry of the front matter.
async function drawTopics() {
  const bar = $("topics");
  bar.hidden = sourceMode || !initial?.opening || !isArticle() || !topicsPath();
  if (bar.hidden) return;
  // A topics file the editor cannot load leaves the picker read-only, not
  // the article unopened.
  let names = null;
  let failure = "";
  let signIn = false;
  try {
    const base = await topicsBase();
    names = base === null ? null : readTopics(base);
  } catch (error) {
    failure = ` (${error.message})`;
    signIn = error.signIn;
    if (signIn) showSignIn();
  }
  for (const [id, value] of names ? newTopics : []) if (!names.has(id)) names.set(id, value);
  const ids = articleTopics($("yaml").value);
  $("topic-add").disabled = $("topic-pick").disabled = ids === null || names === null;
  $("topic-new").disabled = ids === null || names === null;
  $("topic-note").textContent = signIn ? "Sign in to GitHub to change the topics."
    : names === null ? `The editor cannot change the topics file${failure}; edit it in the repository.`
    : ids === null ? EDIT_TOPICS_YAML : "";
  const label = (id) => names?.get(id)?.[locale] || id;
  $("topic-list").replaceChildren(...(ids ?? []).map((id) => {
    const item = document.createElement("li");
    const listed = names === null || names.has(id);
    if (!listed) item.classList.add("unlisted");
    item.append(listed ? label(id) : `${id} (not in the topics file)`);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${label(id)}`);
    remove.onclick = () => run(() => changeTopics(ids.filter((other) => other !== id)));
    item.append(remove);
    return item;
  }));
  const choices = [...(names?.keys() ?? [])].filter((id) => !ids?.includes(id))
    .sort((a, b) => label(a).localeCompare(label(b)));
  $("topic-add").replaceChildren(new Option("Choose…", ""),
    ...choices.map((id) => new Option(label(id) === id ? id : `${label(id)} (${id})`, id)));
}

async function changeTopics(ids) {
  $("yaml").value = setArticleTopics($("yaml").value, ids);
  capture();
  await drawTopics();
}

// The repository path of the file in the open page's assets/ directory that
// a src names, or undefined for any other src.
function assetFile(url) {
  if (!url.startsWith("./assets/")) return;
  try { return resolveSource(file(), "assets/" + assetPath(url, file())); }
  catch { return; }
}

function assetURL(url) {
  const path = assetFile(url);
  if (!path) return url;
  return assets.get(path)?.url ?? "/api/asset?" + new URLSearchParams({ path, ...(session.head ? { head: session.head } : {}) });
}

// The preview window of this tab. The editor renders the open page, in the
// language edited or the one the window asks for, and sends it whenever the
// text changes; a window that opens later, or outlives a reload, asks for it.
let previewName = editorPreviewName();
let previews;
let previewLanguage = "";
let previewOpen = false;
let previewTimer;
let previewSequence = 0;
let previewSent;

// Files of other languages the preview reads. Unlike load(), these leave the
// editor's own files alone while an action replaces them.
const previewReads = commitCache();
function previewRead(path) {
  return previewReads(path, session.head, () => readFile(path, session.head).then(({ text }) => text));
}

function schedulePreview(delay = 400) {
  if (!previewOpen) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => refreshPreview(), delay);
}

function refreshPreview() {
  sendPreview().catch(report);
}

async function sendPreview() {
  // An action such as opening a page is changing the editor; run() sends the
  // preview when it is done.
  if (busy) return;
  const sequence = ++previewSequence;
  if (!group) {
    previewSent = undefined;
    previews.postMessage({ type: "preview", sequence, page: "", languages: [], notes: [], diagnostics: [], html: "" });
    return;
  }
  // The preview only reads: it must not record edits or files that a running
  // action, such as reloading changed files, is replacing.
  const languages = [...groups.get(group).locales];
  const lang = languages.includes(previewLanguage) ? previewLanguage : locale;
  const path = file(lang);
  const text = lang === locale ? editedText() : changes.get(path)?.content ?? originals.get(path) ?? await previewRead(path);
  if (text === undefined) return;
  const key = { path, text, locale, head: session.head };
  if (previewSent && Object.entries(key).every(([name, value]) => previewSent[name] === value)) return;
  const { body } = splitArticle(text, isArticle());
  const notes = [];
  if (!Object.hasOwn(session.index.entries, path)) notes.push("This page has no URL in the loaded commit. Links to it resolve after it is saved, with a slug for an article, and changed files are reloaded.");
  if (__CFGB_PIPELINE_VERSION__ !== session.index.cfgbVersion) notes.push("Editor and build use different CFGB versions.");
  const { html, diagnostics } = await renderBody(body, {
    index: session.index, source: path, head: session.head, draftAssets: assets,
  });
  // A later edit started its own rendering; that one is sent instead.
  if (sequence !== previewSequence) return;
  previewSent = key;
  previews.postMessage({
    type: "preview", sequence, page: pageLabel(group).name, label: language(lang), editing: language(locale),
    languages: languages.map((lang) => [lang, language(lang)]), notes, diagnostics, html,
  });
}

function connectPreviews() {
  previews?.close();
  previews = previewChannel(previewName);
  previews.onmessage = ({ data }) => {
    if (data.type === "bye") previewOpen = false;
    // A duplicate of this tab loaded with its name; it takes another. This
    // tab's window says hello again and is sent this page.
    if (data.type === "editor") previews.postMessage({ type: "taken" });
    if (data.type === "taken") {
      previewOpen = false;
      previewName = editorPreviewName({ renew: true });
      connectPreviews();
    }
    if (data.type !== "hello") return;
    previewOpen = true;
    previewLanguage = data.language;
    // A window that says hello has not seen the page yet.
    previewSent = undefined;
    refreshPreview();
  };
  previews.postMessage({ type: "editor" });
}
connectPreviews();
addEventListener("pagehide", () => previews.postMessage({ type: "closed" }));
// The preview is a window of its own beside the editor, not another tab.
$("open-preview").onclick = () =>
  window.open(`/preview#${previewName}`, previewWindowName(previewName), "popup,width=1024,height=800");
// Any change to the text shown in the editor updates the preview.
const textChanges = new MutationObserver(() => {
  schedulePreview();
  countBody();
  find.update();
});
for (const id of ["milkdown", "source"]) textChanges.observe($(id), { childList: true, subtree: true, characterData: true });

// Pages by section: articles by year, then the home page, About and the side
// column, each with the languages it is written in.
function pageLabel(path) {
  const root = session.index.contentRoot;
  const relative = root && root !== "." ? path.slice(root.length + 1) : path;
  // An article's directory is posts/<year>/<name>.
  const [, year, directory] = relative.split("/");
  if (groups.get(path).kind === "article") return { section: year, name: directory, relative };
  const name = { home: "Home", aside: "Side column", "pages/about": "About" }[relative];
  return { section: "Site pages", name: name ?? relative, relative };
}

// The years whose articles the page list shows: the current year until the
// author opens or closes others.
const openYears = new Set([String(new Date().getFullYear())]);

// The languages a page is written in, in the checkout or in this draft.
const languagesOf = (path) => Object.keys(session.index.locales)
  .filter((lang) => groups.get(path).locales.has(lang) || changes.has(`${path}/${lang}.md`));

function drawPages() {
  const filter = $("filter").value.toLowerCase();
  const sections = new Map();
  const pages = [...groups.keys()].map((path) => ({ path, ...pageLabel(path) }))
    .filter(({ name, relative }) => `${relative}\n${name}`.toLowerCase().includes(filter))
    // Articles newest first, by year and then by name, which starts with the
    // date; site pages last, by name.
    .sort((a, b) => {
      const site = (a.section === "Site pages") - (b.section === "Site pages");
      if (site || a.section !== b.section) return site || b.section.localeCompare(a.section);
      return a.section === "Site pages" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
    });
  for (const page of pages) {
    if (!sections.has(page.section)) sections.set(page.section, []);
    sections.get(page.section).push(page);
  }
  $("pages").replaceChildren(...[...sections].flatMap(([section, items]) => {
    const site = section === "Site pages";
    const buttons = items.map(({ path, name, relative }) => {
      const button = document.createElement("button");
      button.title = relative;
      const languages = document.createElement("span");
      languages.className = "languages";
      languages.textContent = languagesOf(path).join(" · ");
      // Under its year's heading, an article's name goes without the year.
      button.append(!site && name.startsWith(section + "-") ? name.slice(section.length + 1) : name, languages);
      if (path === group) button.setAttribute("aria-current", "true");
      button.onclick = () => run(async () => {
        capture();
        status("");
        initial = undefined;
        group = path;
        const written = languagesOf(path);
        await open(written.includes(locale) ? locale : written[0]);
      }, { message: `Opening ${name}…`, control: button });
      return button;
    });
    if (site) {
      const heading = document.createElement("h2");
      heading.textContent = section;
      return [heading, ...buttons];
    }
    // A year folds. While filtering, every year with a match is open, and
    // opening or closing one is not remembered. The author's choice is noted
    // on the click that makes it, from the mouse or the keyboard: the toggle
    // event comes later, after the list may have been drawn again.
    const year = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = section;
    year.append(summary, ...buttons);
    year.open = Boolean(filter) || openYears.has(section);
    summary.onclick = () => {
      if (filter) return;
      if (year.open) openYears.delete(section);
      else openYears.add(section);
    };
    return [year];
  }));
}

// A new article: a folder under posts/<year>/ named after the date, in UTC,
// and its subject, and one language file with its slug and publication time.
const today = () => new Date().toISOString().slice(0, 10);
const articleFolder = () => {
  const root = session.index.contentRoot;
  return `${root && root !== "." ? root + "/" : ""}posts/${today().slice(0, 4)}/${$("article-folder").value.trim()}`;
};
function showArticlePath() {
  const path = `${articleFolder()}/${$("article-language").value}.md`;
  $("article-path").textContent = `Creates ${path}`;
}
$("new-article").onclick = () => {
  $("article-folder").value = today() + "-";
  $("article-error").textContent = "";
  $("article-language").replaceChildren(...Object.keys(session.index.locales).map((lang) => new Option(language(lang), lang)));
  if (locale) $("article-language").value = locale;
  showArticlePath();
  $("article-dialog").showModal();
};
$("article-folder").oninput = $("article-language").onchange = showArticlePath;
$("article-cancel").onclick = () => $("article-dialog").close();
$("article-form").onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    try { await newArticle(); }
    catch (error) {
      $("article-error").textContent = error.message;
      throw error;
    }
  }, { message: "Creating the article…" })
    // The writing tools take focus again once the action is over.
    .then(() => { if (!$("article-dialog").open) $("title-field").focus(); });
};
async function newArticle() {
  const folder = articleFolder();
  const name = folder.split("/").at(-1);
  const lang = $("article-language").value;
  const path = `${folder}/${lang}.md`;
  if (contentFile(path, session.index)?.group !== folder.split("/").slice(-2).join("/"))
    throw new Error(`${$("article-folder").value.trim() || "An empty name"} cannot be an article folder.`);
  if (groups.has(folder)) throw new Error(`${folder} already exists.`);
  let yaml = setField("", "slug", name.replace(/^\d{4}-\d{2}-\d{2}-/, "") || name);
  yaml = setField(yaml, "publishedAt", now());
  capture();
  groups.set(folder, { kind: "article", locales: new Set() });
  changes.set(path, { path, content: `---\n${yaml}---\n`, encoding: "utf-8" });
  openYears.add(folder.split("/").at(-2));
  $("filter").value = "";
  $("article-dialog").close();
  status("");
  initial = undefined;
  group = folder;
  await open(lang, { remember: false });
  status(`Created ${name}. Give it a title and a lead.`);
}

// The images added in this session that a page still refers to. Only an
// edited page of an image's own directory can refer to a new image, so an
// image deleted from its page again is neither reviewed nor saved; undoing
// the deletion brings it back. A page refers to a new image by the UUID that
// starts its file name, which no encoding or escaping of the rest changes.
function usedAssets() {
  const texts = [...changes.values()].filter(({ encoding }) => encoding === "utf-8");
  return [...assets.values()].filter(({ path }) => {
    const id = path.split("/").at(-1).slice(0, 36);
    return texts.some(({ path: page, content }) => groupPath(page) === groupPath(groupPath(path)) && content.includes(id));
  });
}

// A new image file in the page's assets/ directory, named so that it
// differs from every other, and the src that refers to it from the page.
async function addAsset(image, name, page = group) {
  const path = `${page}/assets/${crypto.randomUUID()}-${name}`;
  const fileName = path.split("/").at(-1);
  assets.set(path, { url: URL.createObjectURL(image), mime: image.type, path, encoding: "base64", content: new Uint8Array(await image.arrayBuffer()).toBase64() });
  return `./assets/${encodeURIComponent(fileName)}`;
}

// The name of an image file without the UUID that addAsset gives it.
const assetName = (path) => path.split("/").at(-1).replace(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}-/, "");

// The image in a file the author chose, or the error that it is none.
function chosenImage(file) {
  if (!file.type.startsWith("image/")) throw new Error("Select an image.");
  return { image: file, name: file.name || "image.png" };
}

// The last line of the Markdown source's block at a position, such as a
// whole list or fenced code block, after which an image goes; the blank line
// there; or the page's last line when the position is in the front matter.
function sourceBlockEnd(doc, pos) {
  const line = doc.lineAt(pos);
  let first = 1;
  if (isArticle() && doc.line(1).text === "---") {
    let closing = 2;
    while (closing <= doc.lines && doc.line(closing).text !== "---") closing++;
    if (line.number <= closing || closing >= doc.lines) return doc.line(doc.lines);
    first = closing + 1;
  }
  const number = line.number - first + 1;
  const block = markdownSyntax().parse(doc.sliceString(doc.line(first).from)).children
    .find(({ position }) => position.start.line <= number && number <= position.end.line);
  return block ? doc.line(block.position.end.line + first - 1) : line;
}

// Add an image where the cursor is, or where it was dropped: in the rich-text
// editor, a document position; in the Markdown source, an offset.
async function addImage(file, at) {
  const { image, name } = chosenImage(file);
  const page = group;
  const src = await addAsset(image, name, page);
  if (group !== page) throw new Error(`Another page opened before ${name} was added.`);
  if (editing) editing.insertImage(src, at);
  else if (code) {
    const line = sourceBlockEnd(code.state.doc, at ?? code.state.selection.main.head);
    const markdown = `![](<${src}>)`;
    const br = code.state.lineBreak;
    // Blank lines part the image from the blocks around it.
    const { doc } = code.state;
    const next = line.number < doc.lines ? doc.line(line.number + 1) : undefined;
    const change = line.text.trim()
      ? { from: line.to, insert: br + br + markdown + (!next || next.text.trim() ? br : "") }
      : { from: line.from, insert: br + markdown + br };
    code.dispatch({ changes: change, selection: { anchor: change.from + change.insert.length } });
    code.focus();
  }
  status(`Added ${name} to this draft.`);
}

// The image file a page's src names, as its bytes and type. The page's
// draft images are read from their content, as the editor's content
// security policy does not let it fetch their blob: URLs.
async function imageFile(src) {
  const path = assetFile(src);
  if (!path) throw new Error("Only images in the page's assets/ directory can be changed here.");
  const draft = assets.get(path);
  if (draft) return { path, blob: new Blob([Uint8Array.fromBase64(draft.content)], { type: draft.mime }) };
  const response = await fetch(assetURL(src));
  if (!response.ok) throw new Error(`The editor could not read ${path}.`);
  return { path, blob: await response.blob() };
}

// What the image panel does with the files of images. A resized image is a
// new file for this image, leaving the original to the other pages and
// languages that use it; an original added in this draft and used nowhere
// else is then not saved.
const imageHooks = {
  addImage: () => $("image").click(),
  // The new file goes to the page of the image, though another page opened
  // meanwhile.
  async resize(src, width) {
    if (!Number.isInteger(width) || width < 1) throw new Error("Enter the width in pixels.");
    const page = group;
    const { path, blob } = await imageFile(src);
    const resized = await resizeImage(blob, width);
    const name = assetName(path);
    return { src: await addAsset(resized, name, page), message: `Resized ${name} to ${width} pixels wide.` };
  },
  replace() {
    const page = group;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    const { promise, resolve } = Promise.withResolvers();
    input.onchange = () => {
      const [file] = input.files;
      resolve(file && (async () => {
        const { image, name } = chosenImage(file);
        return { src: await addAsset(image, name, page), message: `Replaced the image with ${name}.` };
      })());
    };
    input.oncancel = () => resolve(undefined);
    input.click();
    return promise;
  },
  report: (message) => status(message),
};

// Addresses of the site's other articles, relative to the open page, to
// suggest for links. A relative Markdown link reaches only an article.
function linkPages() {
  // The characters that end or escape the path of a link's URL.
  const escape = (link) => link.replace(/[%#?]/g, encodeURIComponent);
  return Object.entries(session.index.entries).filter(([path, { url, kind }]) => url && !kind && path !== file()).map(([path, { url }]) => {
    return { value: escape(relativeSource(file(), path)), label: url };
  }).sort((a, b) => a.value.localeCompare(b.value));
}

// The toolbar shows the formatting at the selection.
function showFormat(state) {
  for (const name of ["bold", "italic", "strike", "code"])
    document.querySelector(`[data-format="${name}"]`).setAttribute("aria-pressed", String(state.marks[name]));
  $("link").setAttribute("aria-pressed", String(state.marks.link));
  for (const [name, on] of [["list", state.list === "bullet"], ["ordered", state.list === "ordered"], ["task", state.list === "task"], ["quote", state.quote]])
    document.querySelector(`[data-format="${name}"]`).setAttribute("aria-pressed", String(on));
  $("block-type").value = state.block;
  $("table-tools").hidden = !state.table;
}

// The length of the page's text: characters for Japanese and Chinese, words
// otherwise, as the lead counts it.
function countBody() {
  const text = editing ? editing.text() : code ? markdownText(splitArticle(code.state.sliceDoc(), isArticle()).body) : "";
  const { count, unit } = textLength(text);
  $("body-count").textContent = `${count.toLocaleString("en")} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

// The text of Markdown as the rich-text editor shows it, without its markup:
// each block on a line of its own, the text of a paragraph joined, and a
// space for an image or a break.
const INLINE_PARENTS = new Set(["emphasis", "strong", "delete", "link", "linkReference"]);
function markdownText(markdown) {
  const parts = [];
  walk(markdownSyntax().parse(markdown), (node) => {
    if (node.type === "text" || node.type === "inlineCode") parts.push(node.value);
    else if (node.type === "code") parts.push("\n", node.value, "\n");
    else if (!node.children) parts.push(" ");
    else if (!INLINE_PARENTS.has(node.type)) parts.push("\n");
  });
  return parts.join("");
}

const find = findBar({
  bar: $("find-bar"), find: $("find-text"), replace: $("replace-text"), count: $("find-count"), caseSensitive: $("find-case"),
  previous: $("find-previous"), next: $("find-next"), replaceOne: $("replace-one"), replaceAll: $("replace-all"), close: $("find-close"),
}, () => editing ? editing.finder() : code ? sourceFinder(code) : undefined);
function openFind(selected = "") {
  find.open(selected);
  return true;
}

$("filter").oninput = drawPages;
$("yaml").addEventListener("input", () => {
  drawFields();
  drawTopics().catch(report);
});
$("fields").onsubmit = (event) => event.preventDefault();
// A field emptied while typing keeps its entry, so retyping a value keeps the
// entry's place and comment. Leaving a field that was typed in and is empty
// removes the entry; change would not fire when the field ends as it began.
for (const [key, id] of Object.entries(TEXT_FIELDS)) {
  let typed = false;
  $(id).addEventListener("input", () => {
    typed = true;
    const text = textOf($(id));
    // An emptied title holds no stray line break, so its placeholder shows.
    if (!text && inPlace($(id))) $(id).replaceChildren();
    if (text) changeField(key, text, { keep: $(id) });
    else countLead();
  });
  $(id).addEventListener("blur", () => {
    if (typed && !textOf($(id))) changeField(key, "");
    typed = false;
  });
}
// The title and the lead are one paragraph each. Enter still confirms text
// being composed with an input method.
for (const id of ["title-field", "lead-field"]) {
  $(id).addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.isComposing) event.preventDefault(); });
}
for (const [key, id] of Object.entries(TIME_FIELDS)) {
  $(id).onchange = $(id + "-offset").onchange = () => changeTime(key);
  $(id + "-now").onclick = () => changeField(key, now());
}
$("updated-clear").onclick = () => changeField("updatedAt", "");
function addAlias() {
  const alias = $("alias-new").value.trim();
  const aliases = readFields($("yaml").value)?.aliases;
  if (!alias || !aliases) return;
  if (!aliases.includes(alias)) changeField("aliases", [...aliases, alias]);
  $("alias-new").value = "";
}
$("alias-add").onclick = addAlias;
$("alias-new").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  addAlias();
});
// Arrow keys move between the tabs of a tab list.
for (const list of document.querySelectorAll("[role=tablist]")) {
  list.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const tabs = [...list.querySelectorAll("[role=tab]")];
    const next = tabs[(tabs.indexOf(document.activeElement) + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    next.focus();
    next.click();
  });
}
// Add on an explicit action: arrow keys on a closed select fire change.
$("topic-pick").onclick = () => run(async () => {
  const id = $("topic-add").value;
  if (!id) return;
  const ids = articleTopics($("yaml").value);
  if (!ids.includes(id)) await changeTopics([...ids, id]);
});
$("topic-new").onclick = () => {
  $("topic-id").value = $("topic-error").textContent = "";
  $("topic-names").replaceChildren(...Object.keys(session.index.locales).flatMap((lang) => {
    const label = document.createElement("label");
    label.textContent = language(lang);
    label.htmlFor = "topic-name-" + lang;
    const input = document.createElement("input");
    input.id = "topic-name-" + lang;
    input.dataset.locale = lang;
    return [label, input];
  }));
  $("topic-dialog").showModal();
};
$("topic-cancel").onclick = () => $("topic-dialog").close();
$("topic-form").onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    try { await addNewTopic(); }
    catch (error) {
      // Report problems inside the dialog, which covers the status line.
      $("topic-error").textContent = error.message;
      throw error;
    }
  });
};
async function addNewTopic() {
  const id = $("topic-id").value.trim();
  if (!id) throw new Error("Enter a topic ID.");
  const names = Object.fromEntries([...$("topic-names").querySelectorAll("input")]
    .map((input) => [input.dataset.locale, input.value.trim()]));
  const ids = articleTopics($("yaml").value);
  if (ids === null) throw new Error(EDIT_TOPICS_YAML);
  const base = await topicsBase();
  if (base === null) throw new Error("The editor cannot change the topics file.");
  if (newTopics.has(id)) throw new Error(`Topic ${id} already exists.`);
  // Check that the file can take this topic along with the other new ones.
  addTopic(withNewTopics(base, [...newTopics.keys()]), id, names);
  newTopics.set(id, names);
  if (!ids.includes(id)) $("yaml").value = setArticleTopics($("yaml").value, [...ids, id]);
  capture();
  $("topic-dialog").close();
  await drawTopics();
  status(`Added topic ${id} to this draft.`);
}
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
}, { message: "Adding the image…" });
// A pasted or dropped image file goes into the page, where it was dropped.
for (const id of ["milkdown", "source"]) {
  for (const [type, data] of [["paste", "clipboardData"], ["drop", "dataTransfer"]]) {
    $(id).addEventListener(type, (event) => {
      const image = [...event[data].files].find((file) => file.type.startsWith("image/"));
      if (!image) return;
      event.preventDefault();
      const coordinates = { x: event.clientX, y: event.clientY };
      const at = type !== "drop" ? undefined : editing ? editing.posAt(coordinates.x, coordinates.y) : code?.posAtCoords(coordinates) ?? undefined;
      void run(() => addImage(image, at), { message: "Adding the image…" });
    }, true);
  }
}
// Each button shows its shortcut, and leaves the focus in the text.
for (const button of document.querySelectorAll("[data-format]")) {
  const { label, keys } = ACTIONS[button.dataset.format];
  button.type = "button";
  button.title = titled(label, keys);
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = () => { if (editing) runAction(editing.editor, button.dataset.format); };
}
$("block-type").onchange = () => {
  if (editing && $("block-type").value) runAction(editing.editor, $("block-type").value);
};
$("link").title = titled("Link", LINK_KEYS);
$("link").onmousedown = (event) => event.preventDefault();
$("link").onclick = () => editing?.editLink();
$("find").title = titled("Find and replace", FIND_KEYS);
$("find").onclick = () => openFind(editing?.selectedText() ?? "");
$("milkdown").addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "f" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  event.preventDefault();
  openFind(editing?.selectedText() ?? "");
});

// The topics file change for the page under review: the new topics any of
// its languages use, edited or not, added to the current topics file.
async function topicsChange(pageChanges) {
  if (!newTopics.size || groups.get(group)?.kind !== "article") return [];
  const paths = new Set([...groups.get(group).locales].map((lang) => file(lang)));
  for (const { path } of pageChanges) paths.add(path);
  const texts = await Promise.all([...paths].map(async (path) => changes.get(path)?.content ?? await load(path, true)));
  const used = new Set(texts.flatMap((text) => articleTopics(splitArticle(text, true).yaml ?? "") ?? []));
  const ids = [...newTopics.keys()].filter((id) => used.has(id));
  if (!ids.length) return [];
  const base = await topicsBase();
  if (base === null) throw new Error("The editor cannot change the topics file.");
  const content = withNewTopics(base, ids);
  reviewedTopics = ids;
  return content === base ? [] : [{ path: topicsPath(), content, encoding: "utf-8" }];
}

let reviewed = [];
let reviewedTopics = [];
$("review").onclick = () => run(async () => {
  capture();
  reviewedTopics = [];
  const pageChanges = [...changes.values()].filter(({ path }) => groupPath(path) === group);
  reviewed = [
    ...pageChanges,
    ...await topicsChange(pageChanges),
    ...usedAssets().filter(({ path }) => groupPath(groupPath(path)) === group)
      .map(({ path, encoding, content }) => ({ path, encoding, content })),
  ];
  if (!reviewed.length) return status("There are no changes on this page.");
  await drawReview();
  $("diff-dialog").showModal();
}, { message: "Preparing the review…", control: $("review") });

let reviewViews = [];
function closeReviewViews() {
  for (const view of reviewViews) view.destroy();
  reviewViews = [];
}

// Each changed file: the rendered page with its changes marked and its
// front matter changes, or the highlighted source diff.
async function drawReview() {
  closeReviewViews();
  const sections = [];
  for (const { path, encoding, content } of reviewed) {
    const section = document.createElement("section");
    section.className = "change";
    const heading = document.createElement("h3");
    const name = document.createElement("code");
    name.textContent = path;
    const markdownFile = isLanguageFile(path);
    heading.append(markdownFile ? language(localeOf(path)) : encoding === "base64" ? "New image" : "Topics", name);
    section.append(heading);
    if (encoding === "base64") {
      const figure = document.createElement("div");
      figure.className = "image";
      const image = document.createElement("img");
      image.src = assets.get(path).url;
      image.alt = path.split("/").at(-1);
      figure.append(image);
      section.append(figure);
      sections.push(section);
      continue;
    }
    const before = originals.get(path) ?? "";
    // The source diff compares lines, so it cannot show their endings.
    const endingsNote = lineEndingsNote(before, content);
    if (endingsNote) section.append(note(endingsNote));
    const source = document.createElement("div");
    source.className = markdownFile ? "source" : "source always";
    // A last resort: a page the rendered view cannot show still has its
    // source diff, so the review always opens and can be saved.
    if (markdownFile) {
      try {
        section.append(await renderedChange(path, before, content));
      } catch (error) {
        section.append(note(`The rendered view could not show this file (${error.message}); see the source diff.`, "note rendered"));
      }
    }
    section.append(source);
    reviewViews.push(sourceDiff(source, path, before, content));
    sections.push(section);
  }
  $("diff").replaceChildren(...sections);
  const languages = reviewed.filter(({ path }) => isLanguageFile(path)).length;
  const images = reviewed.filter(({ encoding }) => encoding === "base64").length;
  $("review-summary").textContent = [
    languages && `${languages} ${languages === 1 ? "language" : "languages"}`,
    images && `${images} ${images === 1 ? "image" : "images"}`,
    reviewed.length - languages - images && "the topics file",
  ].filter(Boolean).join(", ");
}

// A paragraph noting something about a change.
function note(text, className = "note") {
  const paragraph = document.createElement("p");
  paragraph.className = className;
  paragraph.textContent = text;
  return paragraph;
}

// A language file of a page, rather than the topics file or an image.
const isLanguageFile = (path) => path.endsWith(".md") && path !== topicsPath();

async function renderedChange(path, before, after) {
  // Every reviewed language file belongs to the open page.
  const article = isArticle();
  const old = splitArticle(before, article);
  const edited = splitArticle(after, article);
  const rendered = document.createElement("div");
  rendered.className = "rendered";
  const fields = article && (old.opening || edited.opening) ? fieldChanges(old.yaml, edited.yaml) : [];
  const fieldsNote = fields === null ? "The front matter is not YAML the editor can read; see the source diff."
    : !fields.length && (old.yaml ?? "") !== (edited.yaml ?? "") ? "The front matter changed in its formatting or comments; see the source diff."
    : "";
  if (fieldsNote) rendered.append(note(fieldsNote));
  if (fields?.length) {
    const table = document.createElement("table");
    table.className = "fields-diff";
    table.setAttribute("aria-label", "Changed settings");
    const head = table.createTHead().insertRow();
    for (const label of ["Setting", "Before", "After"]) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      head.append(cell);
    }
    const body = table.createTBody();
    for (const { key, before: was, after: is } of fields) {
      const row = body.insertRow();
      const name = document.createElement("th");
      name.scope = "row";
      name.textContent = key;
      row.append(name);
      for (const [className, value] of [["before", was], ["after", is]]) {
        const cell = row.insertCell();
        cell.className = value === undefined ? "unset" : className;
        cell.textContent = value ?? "(not set)";
      }
    }
    rendered.append(table);
  }
  const options = { index: session.index, source: path, head: session.head, draftAssets: assets, embedImages: true };
  const [{ html: oldHTML, diagnostics: oldDiagnostics }, { html: newHTML, diagnostics: newDiagnostics }] = await Promise.all([
    before ? renderBody(old.body, { ...options, diagramPrefix: "review-old-diagram" }) : { html: "", diagnostics: [] },
    renderBody(edited.body, { ...options, diagramPrefix: "review-new-diagram" }),
  ]);
  // The renderer's diagnostics, such as an image it could not load, explain
  // differences that are not edits.
  const diagnostics = [...new Set([...oldDiagnostics, ...newDiagnostics])];
  if (diagnostics.length) rendered.append(note(diagnostics.join(" · ")));
  const html = bodyDiff(oldHTML, newHTML, reviewedBlock);
  const frame = document.createElement("iframe");
  frame.title = `Rendered changes in ${path}`;
  frame.sandbox = "";
  frame.srcdoc = frameDocument(html, DIFF_CSS);
  rendered.append(frame);
  return rendered;
}

function selectReview(view) {
  $("diff").dataset.view = view;
  $("rendered-tab").setAttribute("aria-selected", String(view === "rendered"));
  $("source-tab").setAttribute("aria-selected", String(view === "source"));
  for (const editor of reviewViews) editor.requestMeasure();
}
$("rendered-tab").onclick = () => selectReview("rendered");
$("source-tab").onclick = () => selectReview("source");
$("diff-dialog").addEventListener("close", closeReviewViews);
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
        if (path === topicsPath()) {
          topicsState = "editable";
          for (const id of reviewedTopics) newTopics.delete(id);
        } else groups.get(groupPath(path)).locales.add(localeOf(path));
        changes.delete(path);
      } else {
        URL.revokeObjectURL(assets.get(path).url);
        assets.delete(path);
      }
    }
    $("diff-dialog").close();
    // A local checkout's text stays the same, but saved images and
    // translations change the page; run() sends the preview again.
    previewSent = undefined;
    status(local ? "Saved to the local checkout." : `Committed to ${session.branch}.`);
    if (locale) await open(locale, { remember: false });
  }, { message: isLocal() ? "Saving…" : "Committing…", control: $("save") });
};
$("pull").onclick = () => run(async () => {
  const { url } = await api("pull-request", { draft: session.branch, title: $("message").value });
  if (!url.startsWith("https://github.com/")) throw new Error("Unexpected pull request URL.");
  $("pr-link").href = url;
  $("pr-link").hidden = false;
  status("Draft pull request ready.");
}, { message: "Opening the draft pull request…", control: $("pull") });
// Whether a new topic still waits to be saved: an article in the editor uses
// it, and the loaded topics file does not list it yet.
function unsavedTopics() {
  if (!newTopics.size) return false;
  const listed = readTopics(originals.get(topicsPath()) ?? "") ?? new Map();
  const texts = new Map(originals);
  for (const { path, content } of changes.values()) texts.set(path, content);
  texts.delete(topicsPath());
  return [...texts.values()].some((text) =>
    (articleTopics(splitArticle(text, true).yaml ?? "") ?? []).some((id) => newTopics.has(id) && !listed.has(id)));
}

window.addEventListener("beforeunload", (event) => {
  capture();
  // A new image that a page uses comes with that page's change.
  if (changes.size || unsavedTopics()) event.preventDefault();
});

function loadGroups() {
  const previous = groups;
  groups = new Map();
  const topics = session.files.find(({ kind }) => kind === "topics");
  topicsState = !topics ? "absent" : topics.editable === false ? "unavailable" : "editable";
  for (const { path, kind } of session.files) {
    if (kind === "topics") continue;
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
    $("page-title").hidden = false;
    schedulePreview(0);
    drawPages();
    drawFields();
  }
  status(isLocal()
    ? "Reloaded files from disk. Review the diff before saving your edits."
    : gone
      ? "That draft branch no longer exists. Your edits start a new draft; review the diff before committing."
      : "Updated the draft base. Review the diff before committing your edits.");
}, { message: "Reloading…", control: $("reload") });

void run(async () => {
  let loaded;
  try { loaded = await loadSession(); }
  catch (error) {
    // Nothing is edited yet: sign in to GitHub and come back here.
    if (!error.signIn) throw error;
    location.assign(signInURL(location.pathname + location.search));
    return;
  }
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
  $("new-article").disabled = false;
  drawPages();
  status(gone ? "That draft branch no longer exists. Select a page to start a new draft." : "Select a page to edit.");
}, { message: "Loading pages…" });
