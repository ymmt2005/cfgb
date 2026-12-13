import "./base.css";
import "./preview-window.css";
import { previewChannel } from "./preview-channel.mjs";

// The preview of the page open in the editor that opened this window. The
// editor renders the page and sends it on the channel named in the address;
// this window shows it and asks for another language when one is chosen.
const $ = (id) => document.getElementById(id);
const channel = previewChannel(location.hash.slice(1));
const frame = $("preview");
let latest = 0;

function hello() {
  channel.postMessage({ type: "hello", language: $("language").value });
}

function applyTheme() {
  const theme = $("theme").value;
  const root = frame.contentDocument?.documentElement;
  if (!root) return;
  if (theme) root.dataset.theme = theme;
  else delete root.dataset.theme;
}

// Replace the page's content in place so that the reader's scroll position
// stays; load the whole document only the first time.
function show({ html, document: page }) {
  const main = frame.contentDocument?.querySelector("main.prose");
  if (main) main.innerHTML = html;
  else frame.srcdoc = page;
}

frame.addEventListener("load", applyTheme);

channel.onmessage = ({ data }) => {
  if (data.type === "editor") return hello();
  if (data.type === "closed") {
    $("state").textContent = "The editor was closed or reloaded. This preview updates when it opens the page again.";
    return;
  }
  if (data.type !== "preview" || data.sequence < latest) return;
  latest = data.sequence;
  document.title = data.page ? `Preview · ${data.page}` : "Preview · CFGB Editor";
  $("preview-title").textContent = data.page ? `${data.page} · ${data.label}` : "Preview";
  $("state").textContent = data.page ? "" : "Select a page in the editor.";
  const chosen = $("language").value;
  $("language").replaceChildren(new Option(data.page ? `As edited (${data.editing})` : "As edited", ""),
    ...data.languages.map(([lang, label]) => new Option(label, lang)));
  $("language").value = data.languages.some(([lang]) => lang === chosen) ? chosen : "";
  $("approximation").textContent = data.notes.length ? "Approximate preview. " + data.notes.join(" ") : "";
  $("diagnostics").textContent = data.diagnostics.join(" · ");
  show(data);
};

$("language").onchange = () => channel.postMessage({ type: "language", language: $("language").value });

for (const button of document.querySelectorAll("[data-width]")) {
  button.onclick = () => {
    for (const other of document.querySelectorAll("[data-width]")) other.setAttribute("aria-pressed", String(other === button));
    frame.style.width = button.dataset.width ? `${button.dataset.width}px` : "";
    frame.style.flex = button.dataset.width ? "none" : "";
  };
}

$("theme").value = localStorage.getItem("cfgb-preview-theme") ?? "";
$("theme").onchange = () => {
  localStorage.setItem("cfgb-preview-theme", $("theme").value);
  applyTheme();
};

addEventListener("pagehide", () => channel.postMessage({ type: "bye" }));
hello();
