// Test helpers: a stream of server-sent events as Workers AI sends a streamed chat
// completion, split into reads at awkward places.
export function events(...chunks) {
  const text = chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\r\n\r\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const cuts = [0, 3, 17, Math.floor(bytes.length / 2), bytes.length].filter((cut, i, all) => cut <= bytes.length && all.indexOf(cut) === i);
  return new ReadableStream({
    start(controller) {
      for (let i = 1; i < cuts.length; i++) controller.enqueue(bytes.slice(cuts[i - 1], cuts[i]));
      controller.close();
    },
  });
}
export const delta = (content, finish_reason = null) => ({ choices: [{ delta: { content }, finish_reason }] });
