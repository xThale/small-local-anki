// Lightweight browser-model smoke test: node test_app_undo.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, textContent: "", innerHTML: "", disabled: false, hidden: false,
    value: "", options: [], dataset: {}, open: false, srcdoc: "",
    classList: {toggle() {}, add() {}, remove() {}},
    setAttribute() {},
    replaceChildren(...children) { this.options = children; },
    contentWindow: {},
    closest() { return null; },
  });
  return elements.get(id);
}
const modes = ["review", "learn"].map(mode => ({
  dataset: {mode}, classList: {toggle() {}}, disabled: false,
}));
const document = {
  getElementById: element,
  querySelectorAll(selector) {
    return selector === "[data-mode]" ? modes : [...elements.values(), ...modes];
  },
  addEventListener() {},
  body: {classList: {add() {}}},
  createElement() { return {append() {}, className: "", type: "", innerHTML: ""}; },
};

let deck = 1, mode = "review", index = 0, serial = 0;
let serverVersion = 2;
const backendEvents = [];
const cards = [11, 12, 13];
function serverState(eventId = null) {
  const id = cards[index] ?? null;
  return {
    apiVersion: serverVersion, eventId, deck, mode, decks: [{id: 1, name: "Default"}],
    counts: {new: 3, learn: 0, review: 0},
    card: id && {
      id, question: `Q${id}`, answer: `A${id}`,
      questionAudio: [], answerAudio: [], kind: "New",
    },
    canBack: index > 0, canNext: index < cards.length - 1, canRate: !!id && mode === "review",
  };
}
const requests = [];
async function fetch(url, options) {
  const action = url.split("?")[0].split("/").at(-1);
  const data = options ? JSON.parse(options.body) : {};
  requests.push({action, data});
  let value;
  if (action === "sync-status") value = {status: "idle"};
  else if (action === "state") value = serverState();
  else if (action === "undo") {
    const last = backendEvents.pop();
    assert.equal(data.eventId, last.id);
    ({deck, mode, index} = last.before);
    value = serverState();
  } else {
    const before = {deck, mode, index};
    if (action === "setup") {
      deck = Number(data.deck); mode = data.mode; index = 0;
    } else if (action === "next") index = Math.min(cards.length, index + 1);
    else if (action === "back") index = Math.max(0, index - 1);
    else if (action === "rate") index++;
    const id = data.track === false ? null : ++serial;
    if (id) backendEvents.push({id, before});
    value = serverState(id);
  }
  return {ok: true, json: async () => value};
}
const context = vm.createContext({
  document, window: {addEventListener() {}}, location: {protocol: "http:", origin: "http://127.0.0.1:8754"},
  fetch, Option: function (name, value) { this.name = name; this.value = value; },
  speechSynthesis: {cancel() {}}, URLSearchParams, console,
});
vm.runInContext(fs.readFileSync("app.js", "utf8"), context);
const evalJS = code => vm.runInContext(code, context);
const tick = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  await tick(); await tick(); await tick(); // bootstrap state + untracked setup
  await evalJS('run("setup", {deck: 1, mode: "learn"})');
  evalJS('showAnswer()');
  assert.equal(evalJS("revealed"), true);
  await evalJS('markLearning("hard")');
  assert.equal(evalJS("hardCards.has(11)"), true);
  await evalJS("undo()");
  assert.equal(evalJS("hardCards.has(11)"), false);
  assert.equal(evalJS("revealed"), true);
  await evalJS("undo()");
  assert.equal(evalJS("revealed"), false);
  await evalJS('markLearning("hard")');
  await evalJS('markLearning("learned")');
  assert.equal(evalJS("learnedCards.has(11)"), true);
  assert.equal(evalJS("hardCards.has(11)"), false);
  assert.equal(evalJS("state.card.id"), 12);
  await evalJS("undo()");
  assert.equal(evalJS("learnedCards.has(11)"), false);
  assert.equal(evalJS("hardCards.has(11)"), true);
  assert.equal(evalJS("state.card.id"), 11);
  await element("reset-marks").onclick();
  assert.equal(evalJS("hardCards.size"), 0);
  await evalJS("undo()");
  assert.equal(evalJS("hardCards.has(11)"), true);
  await element("hard-filter").onclick();
  assert.equal(evalJS("hardOnly"), true);
  await evalJS("undo()");
  assert.equal(evalJS("hardOnly"), false);
  await evalJS('run("setup", {deck: 1, mode: "review"})');
  await evalJS('run("rate", {rating: 3})');
  assert.equal(evalJS("state.card.id"), 12);
  await evalJS("undo()");
  assert.equal(evalJS("state.card.id"), 11);
  assert.equal(requests.filter(req => req.action === "undo").length, 4);
  assert.equal(element("undo").disabled, false);
  serverVersion = 1;
  await assert.rejects(evalJS('request("state")'), /server is an older version/);
  console.log("UI undo: reveal, Hard, Learned, reset, filter, rating, ordered history OK");
})().catch(error => { console.error(error); process.exitCode = 1; });
