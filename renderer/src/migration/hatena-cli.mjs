// Command-line adapter used by `cfgb import hatena plan`:
//
//   node src/migration/hatena-cli.mjs analyze JOB.json RESULT.json
//   node src/migration/hatena-cli.mjs rewrite JOB.json RESULT.json
//
// analyze converts Hatena notation and reports headings and URLs; rewrite maps
// URLs through the plan's URL and asset maps. The Go side owns every decision.
import { readFile, writeFile } from "node:fs/promises";
import {
  authoredAnchors,
  convertEntry,
  fragmentMap,
  renderedHeadings,
  rewriteEntry,
  sourceHeadings,
} from "./hatena.mjs";

const [mode, jobPath, resultPath] = process.argv.slice(2);
const job = JSON.parse(await readFile(jobPath, "utf8"));
const result = mode === "analyze" ? await analyze(job) : mode === "rewrite" ? rewrite(job) : null;
if (!result) throw new Error(`unknown mode ${mode}`);
await writeFile(resultPath, JSON.stringify(result));

async function analyze({ entries }) {
  const out = [];
  for (const entry of entries) {
    const { markdown, findings } = convertEntry(entry);
    const headings = await renderedHeadings(markdown);
    const urls = [];
    rewriteEntry(markdown, {
      type: entry.type,
      resolve: (url, kind) => {
        urls.push({ url, kind });
        return undefined;
      },
    });
    out.push({
      id: entry.id,
      markdown,
      findings,
      headings: headings.map((h) => h.slug),
      anchors: authoredAnchors(markdown, entry.type),
      fragments: fragmentMap(sourceHeadings(entry.formatted), headings),
      urls,
    });
  }
  return { entries: out };
}

// Each entry carries its own resolved replacements: the Go side resolves every
// URL that analyze reported, keyed by kind and original value.
function rewrite({ entries }) {
  return {
    entries: entries.map((entry) => ({
      id: entry.id,
      markdown: rewriteEntry(entry.markdown, {
        type: entry.type,
        resolve: (url, kind, { absolute }) => {
          const target = entry.replacements?.[`${kind} ${url}`];
          if (target === undefined) return undefined;
          // A replacement without an absolute form, such as a local asset,
          // leaves autolinks unchanged.
          return (absolute ? target.absolute : target.url) || undefined;
        },
      }),
    })),
  };
}
