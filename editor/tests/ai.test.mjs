import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aidOf, applyFix, checkInput, checkOutput, checkProblem, checkReply, LEAD_EXAMPLES, leadInput, leadOutput, leadProblem, leadReply,
  locateFinding, MODEL, SAMPLE_LENGTH, streamedText, styleSample, translateInput, translateProblem, translateReply,
  TRANSLATION_SAMPLES, translationOutput, translationText, workersAI,
} from "../src/ai.mjs";
import { delta, events } from "./sse.mjs";

const locales = { ja: { label: "日本語" }, en: { label: "English" }, ko: { label: "한국어" } };
const request = { language: "ja", title: "題", article: "本文。", examples: [] };

test("lead requests name a configured language, the article and a few example leads", () => {
  assert.equal(leadProblem(request, locales), "");
  assert.equal(leadProblem({ ...request, language: "toString" }, locales), "Choose a configured language.");
  assert.equal(leadProblem({ ...request, language: "fr" }, locales), "Choose a configured language.");
  assert.equal(leadProblem({ ...request, article: " \n" }, locales), "Write the article before asking for a lead.");
  assert.equal(leadProblem({ ...request, title: undefined }, locales), "Write the article before asking for a lead.");
  assert.equal(leadProblem({ ...request, examples: Array(LEAD_EXAMPLES + 1).fill("x") }, locales), `Send at most ${LEAD_EXAMPLES} example leads.`);
  assert.equal(leadProblem({ ...request, examples: [1] }, locales), `Send at most ${LEAD_EXAMPLES} example leads.`);
  assert.equal(leadProblem(null, locales), "Choose a configured language.");
});

test("the lead prompt keeps the author's style and shows their other leads", () => {
  const input = leadInput({ ...request, examples: ["一つ目。", "二つ目。"] }, "日本語");
  assert.equal(input.reasoning_effort, "low");
  const [system, user] = input.messages;
  assert.equal(system.role, "system");
  assert.match(system.content, /in 日本語 \(ja\)/);
  assert.match(system.content, /文体/);
  assert.match(system.content, /<lead>一つ目。<\/lead>\n<lead>二つ目。<\/lead>/);
  assert.match(system.content, /Aim for about 160–320 characters, as the examples are\./);
  assert.deepEqual(user, { role: "user", content: "Title: 題\n\n<article>\n本文。\n</article>" });

  const english = leadInput({ ...request, language: "en" }, "English").messages[0].content;
  assert.doesNotMatch(english, /文体|<lead>/);
  assert.match(english, /Aim for about 50–100 words\./);
  // A language without a suggested length follows the examples alone.
  assert.doesNotMatch(leadInput({ ...request, language: "ko" }, "한국어").messages[0].content, /Aim for/);
});

test("the lead is the answer's text, and an empty or cut-off answer is an error", () => {
  const answer = (content, finish_reason = "stop") => ({ choices: [{ message: { content }, finish_reason }] });
  assert.equal(leadOutput(answer("\n\n 読みたくなる一文。 \n")), "読みたくなる一文。");
  assert.throws(() => leadOutput(answer("途中", "length")), /cut off/);
  assert.throws(() => leadOutput(answer("  ")), /no lead/);
  assert.throws(() => leadOutput({}), /no lead/);
});

test("a lead reply carries the lead, or why there is none", async () => {
  const calls = [];
  const ai = (answer) => ({ run: async (model, input) => {
    calls.push({ model, input });
    if (answer instanceof Error) throw answer;
    return { choices: [{ message: { content: answer }, finish_reason: "stop" }] };
  } });
  assert.deepEqual(await leadReply(ai(" 提案。 "), request, locales), { status: 200, body: { lead: "提案。" } });
  assert.equal(calls[0].model, MODEL);
  assert.match(calls[0].input.messages[0].content, /in 日本語 \(ja\)/);
  assert.deepEqual(await leadReply(ai(new Error("3040: Capacity temporarily exceeded")), request, locales),
    { status: 502, body: { error: "Workers AI could not suggest a lead: 3040: Capacity temporarily exceeded" } });
  assert.deepEqual(await leadReply(ai(""), request, locales),
    { status: 502, body: { error: "Workers AI could not suggest a lead: The model returned no lead. Try again." } });
  assert.deepEqual(await leadReply(ai("x"), { ...request, language: "fr" }, locales),
    { status: 400, body: { error: "Choose a configured language." } });
  assert.equal(calls.length, 3);
});

test("the REST API runs the model with the token, and its errors reach the author", async () => {
  const sent = [];
  const reply = (status, body) => async (url, init) => {
    sent.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  const result = { choices: [{ message: { content: "リード。" }, finish_reason: "stop" }] };
  assert.deepEqual(await workersAI("acc/1", "secret", reply(200, { success: true, result })).run(MODEL, leadInput(request, "日本語")), result);
  const [{ url, init }] = sent;
  assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/acc%2F1/ai/run/${MODEL}`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer secret");
  assert.equal(JSON.parse(init.body).reasoning_effort, "low");

  await assert.rejects(workersAI("a", "t", reply(400, { success: false, errors: [{ message: "3046: Request timeout" }] })).run(MODEL, {}),
    { message: "3046: Request timeout" });
  await assert.rejects(workersAI("a", "t", reply(403, { success: false, errors: [] })).run(MODEL, {}),
    { message: "Workers AI answered 403." });
  await assert.rejects(workersAI("a", "t", reply(502, "<html>")).run(MODEL, {}),
    { message: "Workers AI answered 502 with a response that is not JSON." });
});


test("check requests name a configured language and the page", () => {
  assert.equal(checkProblem({ language: "ja", markdown: "# x" }, locales), "");
  assert.equal(checkProblem({ language: "fr", markdown: "# x" }, locales), "Choose a configured language.");
  assert.equal(checkProblem({ language: "ja", markdown: " \n" }, locales), "Write the page before checking it.");
  assert.equal(checkProblem({ language: "ja" }, locales), "Write the page before checking it.");
});

test("the check numbers the page's lines and asks for findings as JSON", () => {
  const input = checkInput({ language: "ja", markdown: "一行目\r\n##二行目\n" }, "日本語");
  const [system, user] = input.messages.map(({ content }) => content);
  assert.match(system, /written in 日本語 \(ja\)/);
  assert.match(system, /_\.\.\._ between letters/);
  assert.match(system, /link card/);
  assert.equal(user, "<page>\n1: 一行目\n2: ##二行目\n3: \n</page>");
  assert.equal(input.response_format.type, "json_schema");
  assert.deepEqual(input.response_format.json_schema.schema.required, ["findings"]);
  assert.equal(input.reasoning_effort, "low");
  assert.equal(input.stream, undefined);
});

test("findings apply only where the page has their text", () => {
  const markdown = "a\n##b\nx\nx\n";
  const answer = (findings, finish_reason = "stop") => ({ choices: [{ message: { content: JSON.stringify({ findings }) }, finish_reason }] });
  const good = { line: 2, problem: "No space.", original: "##b", replacement: "## b" };
  assert.deepEqual(checkOutput(answer([
    good,
    { line: 3, problem: "Missing.", original: "zzz", replacement: "z" },
    { line: 1, problem: "Same.", original: "a", replacement: "a" },
    { line: 9, problem: "Twice elsewhere.", original: "x", replacement: "y" },
    { line: 4, problem: "The second x.", original: "x", replacement: "y", extra: true },
    { line: "2", problem: "Not a number.", original: "##b", replacement: "## b" },
  ]), markdown), [good, { line: 4, problem: "The second x.", original: "x", replacement: "y" }]);
  // An answer already parsed counts as well.
  assert.deepEqual(checkOutput({ choices: [{ message: { content: { findings: [good] } } }] }, markdown), [good]);
  assert.deepEqual(checkOutput(answer([]), "a\r\n##b\r\n"), []);
  assert.deepEqual(checkOutput(answer([good]), "a\r\n##b\r\n"), [good]);
  assert.throws(() => checkOutput(answer([], "length"), markdown), /cut off/);
  assert.throws(() => checkOutput({ choices: [{ message: { content: "{" } }] }, markdown), /not the list of findings/);
  assert.throws(() => checkOutput({ choices: [{ message: { content: "{}" } }] }, markdown), /not the list of findings/);
});

test("a finding's text is found on its line, or where it occurs only once", () => {
  assert.deepEqual(locateFinding("x\ny\nx\n", "x", 3), { at: 4, length: 1, line: 3 });
  assert.deepEqual(locateFinding("x\ny\nx\n", "x", 1), { at: 0, length: 1, line: 1 });
  assert.equal(locateFinding("x\ny\nx\n", "x", 2), undefined);
  // The model's line can be wrong; the place has the text's own line.
  assert.deepEqual(locateFinding("a\ny\n", "y", 7), { at: 2, length: 1, line: 2 });
  assert.equal(locateFinding("a\ny\n", "z", 2), undefined);
  assert.deepEqual(locateFinding("a\r\nb c\r\n", "c", 2), { at: 5, length: 1, line: 2 });
  // Line breaks match CRLF or LF, even in a text that mixes them.
  assert.deepEqual(locateFinding("a\r\nb\nc\r\nd\n", "b\nc\nd", 2), { at: 3, length: 6, line: 2 });
  assert.deepEqual(locateFinding("a.b\na*b\n", "a*b", 2), { at: 4, length: 3, line: 2 });
  // Occurrences can overlap, as two of three equal lines do.
  assert.deepEqual(locateFinding("a\na\na\n", "a\na", 2), { at: 2, length: 3, line: 2 });
  assert.equal(locateFinding("a\na\na\n", "a\na", 9), undefined);
});

test("a fix keeps the page's line breaks and says how far later places move", () => {
  // A correction of one line takes the page's line breaks.
  assert.deepEqual(applyFix("```go\r\nx\r\n", { at: 7, length: 1, replacement: "x\n```" }),
    { text: "```go\r\nx\r\n```\r\n", shift: { at: 5, line: 1 } });
  assert.deepEqual(applyFix("a\nb\n", { at: 2, length: 1, replacement: "b\r\n\r\nc" }),
    { text: "a\nb\n\nc\n", shift: { at: 3, line: 2 } });
  // Text across lines keeps the line breaks it has.
  assert.deepEqual(applyFix("a\r\nb\nc\r\n", { at: 3, length: 3, replacement: "B\nC" }),
    { text: "a\r\nB\nC\r\n", shift: { at: 0, line: 0 } });
  assert.deepEqual(applyFix("x", { at: 0, length: 1, replacement: "x\ny" }), { text: "x\ny", shift: { at: 2, line: 1 } });
});

test("finding a common text on a long page takes one pass", () => {
  const page = "**a** b\n\n".repeat(20000);
  const started = performance.now();
  for (let i = 0; i < 10; i++) assert.equal(locateFinding(page, "**", 2), undefined);
  // Scanning the page again for each occurrence took seconds.
  assert.ok(performance.now() - started < 1000);
});

test("a check reply carries the findings, or why there are none", async () => {
  const markdown = "##見出し\n";
  const finding = { line: 1, problem: "No space.", original: "##見出し", replacement: "## 見出し" };
  const ai = (answer) => ({ run: async (model, input) => {
    assert.equal(model, MODEL);
    assert.match(input.messages[1].content, /1: ##見出し/);
    if (answer instanceof Error) throw answer;
    return { choices: [{ message: { content: JSON.stringify({ findings: answer }) }, finish_reason: "stop" }] };
  } });
  assert.deepEqual(await checkReply(ai([finding]), { language: "ja", markdown }, locales), { status: 200, body: { findings: [finding] } });
  assert.deepEqual(await checkReply(ai(new Error("3040: Capacity temporarily exceeded")), { language: "ja", markdown }, locales),
    { status: 502, body: { error: "Workers AI could not check the Markdown: 3040: Capacity temporarily exceeded" } });
  assert.deepEqual(await checkReply(ai([]), { language: "ja", markdown: "" }, locales),
    { status: 400, body: { error: "Write the page before checking it." } });
});

test("a style sample is the lead and the first paragraphs of prose", () => {
  const prose = "あ".repeat(SAMPLE_LENGTH - 3);
  const body = `\`\`\`go\ncode\n\`\`\`\n\n${prose}\n\n<div>html</div>\n\n![図](./assets/a.png)\n\n| a |\n| - |\n\n    indented\n\n二段落目。\n\n三段落目。\n`;
  // The paragraph that reaches the limit is cut there.
  assert.equal(styleSample(" リード。 ", body), `Lead: リード。\n\n${prose}\n\n二段落`);
  assert.equal(styleSample("", "一つ。\r\n\r\n二つ。"), "一つ。\n\n二つ。");
  // Code with blank lines inside stays out.
  assert.equal(styleSample("", "```go\nfunc a() {}\n\nfunc b() {}\n```\n\nProse.\n"), "Prose.");
  assert.equal(styleSample("", "~~~\na\n\n```\n\nb\n~~~\n\nProse.\n"), "Prose.");
  // A long paragraph is cut at the limit.
  assert.equal(styleSample("", "行。\n".repeat(1000)), "行。\n".repeat(1000).slice(0, SAMPLE_LENGTH));
  assert.equal(styleSample("", "あ".repeat(SAMPLE_LENGTH) + "\n\n次。"), "あ".repeat(SAMPLE_LENGTH));
});

const translation = { from: "ja", to: "en", title: "題", lead: "リード。", article: "本文。\n", samples: [] };

test("translation requests name two configured languages, the article and a few samples", () => {
  assert.equal(translateProblem(translation, locales), "");
  assert.equal(translateProblem({ ...translation, to: "ja" }, locales), "Choose two configured languages.");
  assert.equal(translateProblem({ ...translation, from: "fr" }, locales), "Choose two configured languages.");
  assert.equal(translateProblem({ ...translation, to: "constructor" }, locales), "Choose two configured languages.");
  assert.equal(translateProblem({ ...translation, article: "\n" }, locales), "Translate an article that has text.");
  assert.equal(translateProblem({ ...translation, lead: undefined }, locales), "Translate an article that has text.");
  assert.equal(translateProblem({ ...translation, samples: Array(TRANSLATION_SAMPLES + 1).fill("x") }, locales),
    `Send at most ${TRANSLATION_SAMPLES} samples of the author's style.`);
});

test("the translation prompt keeps the author's style in the target language and streams", () => {
  const input = translateInput({ ...translation, from: "en", to: "ja", samples: ["Lead: 例。\n\n段落。"] }, "English", "日本語");
  const [system, user] = input.messages.map(({ content }) => content);
  assert.match(system, /from English \(en\) to 日本語 \(ja\)/);
  assert.match(system, /文体/);
  assert.match(system, /<sample>\nLead: 例。\n\n段落。\n<\/sample>/);
  assert.match(system, /never _\.\.\._/);
  assert.doesNotMatch(system, /no lead/);
  assert.equal(user, "<title>題</title>\n<lead>リード。</lead>\n<body>\n本文。\n</body>");
  assert.equal(input.stream, true);
  assert.equal(input.reasoning_effort, "low");
  const english = translateInput({ ...translation, lead: "" }, "日本語", "English").messages[0].content;
  assert.match(english, /Keep the author's style: the first person as in the original/);
  assert.match(english, /The article has no lead/);
  assert.doesNotMatch(english, /<sample>/);
});

test("a translation is the title, the lead and the Markdown of the answer", () => {
  assert.deepEqual(translationOutput("<title> Title </title>\n<lead>Lead.</lead>\n<body>\n## A\n\nText.\n</body>\n"),
    { title: "Title", lead: "Lead.", body: "## A\n\nText.\n" });
  assert.deepEqual(translationOutput("<title>T</title><lead></lead><body>x</body>"), { title: "T", lead: "", body: "x\n" });
  assert.throws(() => translationOutput("Here is the translation:\n<title>T</title><lead></lead><body>x</body>"), /not a translation/);
  assert.throws(() => translationOutput("<title>T</title><lead></lead><body>x"), /not a translation/);
  assert.throws(() => translationOutput("<title></title><lead></lead><body>x</body>"), /not a translation/);
});

test("streamed answers arrive as text, and stream errors end them", async () => {
  const read = async (stream) => {
    const pieces = [];
    for await (const piece of streamedText(stream)) pieces.push(piece);
    return pieces;
  };
  assert.deepEqual(await read(events(delta("日本"), { choices: [] }, { choices: [{ delta: { reasoning_content: "hmm" } }] }, delta("語。"), delta("", "stop"), "[DONE]")),
    ["日本", "語。"]);
  await assert.rejects(read(events(delta("a"), delta("b", "length"), "[DONE]")), /cut off/);
  await assert.rejects(read(events(delta("a"), { errors: [{ message: "3046: Request timeout" }] })), /3046: Request timeout/);
});

// A model's stream that sends one piece and then waits, and says when it is
// cancelled.
function waiting() {
  const cancelled = Promise.withResolvers();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta("<title>"))}\n\n`));
    },
    cancel: cancelled.resolve,
  });
  return { stream, cancelled: cancelled.promise };
}

test("a reader that stops early stops the model's stream", async () => {
  const model = waiting();
  for await (const text of streamedText(model.stream)) {
    assert.equal(text, "<title>");
    break;
  }
  await model.cancelled;

  const reply = waiting();
  const { stream } = await translateReply({ run: async () => reply.stream }, translation, locales);
  const logged = [];
  const log = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const reader = stream.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), '{"text":"<title>"}\n');
    await reader.cancel();
    await reply.cancelled;
  } finally {
    console.error = log;
  }
  assert.deepEqual(logged, []);
});

test("the browser reads a translation until its end, or its error", async () => {
  const reply = (...lines) => new Response(lines.map((line) => JSON.stringify(line) + "\n").join("")).body;
  const read = async (stream) => {
    let text = "";
    for await (const piece of translationText(stream)) text += piece;
    return text;
  };
  assert.equal(await read(reply({ text: "日本" }, { text: "語" }, { done: true })), "日本語");
  await assert.rejects(read(reply({ text: "a" }, { error: "Workers AI could not translate the article: 3046" })), /could not translate the article: 3046/);
  await assert.rejects(read(reply({ text: "a" })), /stopped before its end/);
});

test("a translation reply streams the text as lines of JSON", async () => {
  const lines = async ({ stream }) => (await new Response(stream).text()).trim().split("\n").map((line) => JSON.parse(line));
  const ai = (answer) => ({ run: async (model, input) => {
    assert.equal(model, MODEL);
    assert.equal(input.stream, true);
    if (answer instanceof Error) throw answer;
    return answer;
  } });
  const reply = await translateReply(ai(events(delta("<title>T</title>"), delta("<lead>L</lead><body>B</body>", "stop"))), translation, locales);
  assert.equal(reply.status, 200);
  assert.deepEqual(await lines(reply), [{ text: "<title>T</title>" }, { text: "<lead>L</lead><body>B</body>" }, { done: true }]);
  const broken = await translateReply(ai(events(delta("<title>"), { errors: [{ message: "3046: Request timeout" }] })), translation, locales);
  assert.deepEqual(await lines(broken), [{ text: "<title>" }, { error: "Workers AI could not translate the article: 3046: Request timeout" }]);
  assert.deepEqual(await translateReply(ai(new Error("3040: Capacity temporarily exceeded")), translation, locales),
    { status: 502, body: { error: "Workers AI could not translate the article: 3040: Capacity temporarily exceeded" } });
  assert.deepEqual(await translateReply(ai(events()), { ...translation, to: "ja" }, locales),
    { status: 400, body: { error: "Choose two configured languages." } });
});

test("the REST API passes a streamed answer through", async () => {
  const body = events(delta("x"));
  const sent = [];
  const send = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const stop = new AbortController();
  const signals = [];
  const watched = async (url, init) => {
    signals.push(init.signal);
    return send(url, init);
  };
  const stream = await workersAI("a", "t", watched).run(MODEL, { stream: true }, { signal: stop.signal });
  assert.deepEqual(sent, [{ stream: true }]);
  // The request stops with the signal, such as for a browser that went away.
  assert.equal(signals[0], stop.signal);
  let text = "";
  for await (const piece of streamedText(stream)) text += piece;
  assert.equal(text, "x");
  const failing = async () => new Response(JSON.stringify({ success: false, errors: [{ message: "5006: Bad input" }] }), { status: 400 });
  await assert.rejects(workersAI("a", "t", failing).run(MODEL, { stream: true }), /5006: Bad input/);
});

test("only the writing aids' paths under /api/ name an aid", () => {
  assert.equal(aidOf("/api/lead"), "lead");
  assert.equal(aidOf("/api/translate"), "translate");
  assert.equal(aidOf("/apixlead"), undefined);
  assert.equal(aidOf("/x/api/lead"), undefined);
  assert.equal(aidOf("/api/toString"), undefined);
  assert.equal(aidOf("/api/save"), undefined);
});
