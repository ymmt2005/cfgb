import assert from "node:assert/strict";
import { test } from "node:test";
import { LEAD_EXAMPLES, leadInput, leadOutput, leadProblem, leadReply, MODEL, workersAI } from "../src/ai.mjs";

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
