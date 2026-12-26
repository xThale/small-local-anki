const $ = id => document.getElementById(id);
let state, revealed = false, playing = [];
const labels = ["Again", "Hard", "Good", "Easy"];
const cardFrame = $("card");
let syncing = false;
let busy = false;
let showingOverview = true;
const collapsedDecks = new Set();
const initializedDecks = new Set();
// Learning marks live only in this page; never send them to Anki's scheduler.
const hardCards = new Set(), learnedCards = new Set();
const learningExcluded = () => [...learnedCards];
let hardOnly = false;
// This page's ordered action log. Review ratings also have a matching server
// event backed by Anki's native undo stack.
const events = [];
const capture = () => ({
  hard: [...hardCards], learned: [...learnedCards], hardOnly, revealed
});
function restore(snapshot) {
  hardCards.clear(); learnedCards.clear();
  snapshot.hard.forEach(id => hardCards.add(id));
  snapshot.learned.forEach(id => learnedCards.add(id));
  hardOnly = snapshot.hardOnly;
  revealed = snapshot.revealed;
}
function pushEvent(label, snapshot, eventId = null) {
  events.push({label, snapshot, eventId});
  renderUndo();
}
function renderUndo() {
  const last = events.at(-1);
  $("undo").disabled = syncing || busy || !last;
  $("undo").title = last ? `Undo ${last.label}` : "Nothing to undo";
}

async function request(path, data) {
  if (path === "state") {
    const params = new URLSearchParams({excluded: learningExcluded().join(",")});
    if (hardOnly) {
      params.set("hardOnly", "1");
      params.set("hard", [...hardCards].join(","));
    }
    path += "?" + params;
  }
  const res = await fetch("/api/" + path, data ? {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)
  } : undefined);
  const json = await res.json().catch(() => {
    throw Error(`Request failed (${res.status}).`);
  });
  if (!res.ok) throw Error(json.error || "Request failed");
  if ((path === "state" || path.startsWith("state?") ||
       ["setup", "next", "back", "rate", "note-action", "undo"].includes(path)) &&
      json.apiVersion !== 2) {
    throw Error("The Python server is an older version. Stop it, run python server.py again, then refresh this page to enable Undo.");
  }
  return json;
}

async function run(path, data, {label = path, before = capture()} = {}) {
  if (syncing || busy) return false;
  busy = true;
  renderUndo();
  try {
    $("message").textContent = "";
    state = await request(path, path === "state" ? undefined :
      {...data, excluded: learningExcluded(), hardOnly, hard: [...hardCards]});
    if (path === "note-action") {
      for (const id of state.affectedCardIds) {
        hardCards.delete(id);
        learnedCards.delete(id);
      }
    }
    revealed = false;
    if (state.eventId) pushEvent(label, before, state.eventId);
    render();
    return true;
  } catch (error) {
    restore(before);
    if (state) render();
    $("message").textContent = error.message;
    return false;
  } finally {
    busy = false;
    renderUndo();
  }
}

async function undo() {
  if (syncing || busy || !events.length) return;
  const last = events.at(-1);
  busy = true;
  renderUndo();
  try {
    if (last.eventId) {
      state = await request("undo", {
        eventId: last.eventId, excluded: last.snapshot.learned,
        hardOnly: last.snapshot.hardOnly, hard: last.snapshot.hard
      });
    }
    restore(last.snapshot);
    events.pop();
    $("message").textContent = "";
    render();
  } catch (error) {
    $("message").textContent = error.message;
  } finally {
    busy = false;
    renderUndo();
  }
}

async function sync(resume = false) {
  if (syncing || busy) return;
  syncing = true;
  events.length = 0;
  renderUndo();
  document.querySelectorAll("button, select").forEach(control => control.disabled = true);
  $("sync").textContent = "Syncing…";
  $("message").classList.remove("success");
  $("message").textContent = "Saving reviews and syncing with AnkiWeb…";
  try {
    let job = resume ? await request("sync-status") : await request("sync", {});
    while (job.status === "running") {
      $("message").textContent = job.message;
      await new Promise(resolve => setTimeout(resolve, 900));
      job = await request("sync-status");
    }
    if (job.status === "error") throw Error(job.message);
    if (job.status !== "done") throw Error("No sync is running.");
    const updated = await request("state");
    state = updated;
    revealed = false;
    render();
    const missing = [...(updated.card?.questionAudio || []), ...(updated.card?.answerAudio || [])]
      .filter(item => item.file && !item.available);
    if (missing.length) {
      $("message").textContent = `${job.message} ${missing[0].file} is still missing locally.`;
    } else {
      $("message").textContent = job.message;
      $("message").classList.add("success");
    }
  } catch (error) {
    $("message").textContent = error.message;
    if (/username configured|password in this user's keyring|not configured|no password in keyring/i.test(error.message)) openLogin();
    try { state = await request("state"); revealed = false; render(); } catch {}
  } finally {
    syncing = false;
    document.querySelectorAll("button, select").forEach(control => control.disabled = false);
    if (state) {
      $("back").disabled = !state.canBack;
      $("next").disabled = !state.canNext;
      $("reset-marks").disabled = !hardCards.size && !learnedCards.size;
      $("hard-filter").disabled = false;
      $("card-menu").disabled = !state.card;
    }
    renderUndo();
    $("sync").textContent = "Sync";
  }
}

async function openLogin() {
  try {
    const auth = await request("auth");
    $("email").value = auth.username;
    $("login-error").textContent = "";
    $("login-dialog").showModal();
  } catch (error) {
    $("message").textContent = error.message;
  }
}

$("account").onclick = openLogin;
$("cancel-login").onclick = () => $("login-dialog").close();
$("login-form").onsubmit = async event => {
  event.preventDefault();
  const button = $("submit-login");
  button.disabled = true;
  $("login-error").textContent = "";
  try {
    await request("login", {username: $("email").value, password: $("password").value});
    $("password").value = "";
    $("login-dialog").close();
    $("message").textContent = "Signed in. Click Sync to download media and upload reviews.";
    $("message").classList.add("success");
  } catch (error) {
    $("login-error").textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

function stopAudio() {
  speechSynthesis.cancel();
  for (const audio of playing) { audio.pause(); audio.currentTime = 0; }
  playing = [];
}

async function playAudio(files = revealed ? state.card.answerAudio : state.card.questionAudio) {
  stopAudio();
  for (const item of files) {
    try {
      if (item.file) {
        if (!item.available) {
          $("message").textContent = `${item.file} is missing locally. Click Sync to download media.`;
          continue;
        }
        const audio = new Audio("/media/" + encodeURIComponent(item.file));
        playing.push(audio);
        await new Promise((resolve, reject) => {
          audio.onended = resolve;
          audio.onerror = reject;
          audio.play().catch(reject);
        });
      } else {
        await new Promise(resolve => {
          const voice = new SpeechSynthesisUtterance(item.text);
          voice.lang = item.lang;
          voice.rate = item.speed || 1;
          voice.onend = resolve;
          voice.onerror = resolve;
          speechSynthesis.speak(voice);
        });
      }
    } catch { $("message").textContent = `Could not play ${item.file || "speech audio"}.`; }
  }
}

window.addEventListener("message", event => {
  if (event.source !== cardFrame.contentWindow || event.data?.type !== "anki-audio" || !state?.card) return;
  const {side, index} = event.data;
  if (!["q", "a"].includes(side) || !Number.isSafeInteger(index)) return;
  const item = (side === "q" ? state.card.questionAudio : state.card.answerAudio)[index];
  if (item) playAudio([item]);
});

function speakerIcons(html) {
  return html.replace(/\[anki:play:([qa]):(\d+)\]/g, (_, side, index) =>
    `<button class="audio-icon" type="button" data-side="${side}" data-index="${index}" aria-label="Play audio" title="Play audio"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15 9a5 5 0 0 1 0 6M18 6a9 9 0 0 1 0 12"/></svg></button>`);
}

function showAnswer() {
  if (syncing || busy || !state?.card || revealed) return;
  pushEvent("reveal answer", capture());
  revealed = true;
  renderCard();
}

async function markLearning(kind) {
  if (syncing || busy || state?.mode !== "learn" || !state.card || !revealed) return;
  const id = state.card.id;
  const before = capture();
  if (kind === "hard") {
    if (hardCards.has(id) && !learnedCards.has(id)) return;
    hardCards.add(id);
    learnedCards.delete(id);
    pushEvent("mark Hard", before);
    renderMarks();
  } else {
    learnedCards.add(id);
    hardCards.delete(id);
    await run("next", {}, {label: "mark Learned", before});
  }
}

function renderMarks() {
  $("study").classList.toggle("hard", state?.mode === "learn" && hardCards.has(state?.card?.id));
  $("reset-marks").disabled = !hardCards.size && !learnedCards.size;
  $("learning-filter").hidden = state?.mode !== "learn";
  $("hard-filter").classList.toggle("selected", hardOnly);
  $("hard-filter").setAttribute("aria-pressed", String(hardOnly));
}

function renderCard() {
  stopAudio();
  renderMarks();
  const card = state.card;
  if (!card) {
    cardFrame.srcdoc = `<body style="font:16px system-ui;color:#91a097;display:grid;place-items:center;height:90vh">${state.mode === "learn" && hardOnly ? "No hard cards marked yet." : "Nothing due here right now."}</body>`;
    $("actions").replaceChildren();
    return;
  }
  const html = speakerIcons(revealed ? card.answer : card.question);
  cardFrame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><base href="${location.origin}/media/"><style>html{min-height:100%}body{margin:0;padding:38px 24px;min-height:230px;box-sizing:border-box;overflow-wrap:anywhere}img,video{max-width:100%;height:auto}.audio-icon{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;border:0;border-radius:50%;width:32px;height:32px;padding:0;background:#e8f2ed;color:#286c59;cursor:pointer}.audio-icon:hover{background:#d4e9dc}.audio-icon:focus-visible{outline:2px solid #286c59;outline-offset:2px}</style></head><body class="card">${html}<script>document.addEventListener('click',event=>{const button=event.target.closest('.audio-icon');if(button)parent.postMessage({type:'anki-audio',side:button.dataset.side,index:Number(button.dataset.index)},'*')})<\/script></body></html>`;
  const files = revealed ? card.answerAudio : card.questionAudio;
  if (files.length) playAudio();
  if (state.mode === "learn") {
    $("actions").innerHTML = revealed
      ? '<div class="learning-actions"><button id="mark-hard" type="button">Hard <small>1</small></button><button id="mark-learned" type="button">Learned <small>2</small></button><button id="advance" class="primary" type="button">Next <span>Space</span></button></div>'
      : '<button id="reveal" class="primary" type="button">Show answer <span>Space</span></button>';
    if (revealed) {
      $("mark-hard").onclick = () => markLearning("hard");
      $("mark-learned").onclick = () => markLearning("learned");
      $("advance").onclick = () => run("next", {}, {label: "next card"});
    } else $("reveal").onclick = showAnswer;
  } else if (!revealed) {
    $("actions").innerHTML = '<button id="reveal" class="primary" type="button">Show answer <span>Space</span></button>';
    $("reveal").onclick = showAnswer;
  } else if (state.canRate) {
    const group = document.createElement("div");
    group.className = "ratings";
    labels.forEach((label, index) => {
      const button = document.createElement("button");
      button.type = "button";
      const name = document.createElement("span");
      name.textContent = label;
      const shortcut = document.createElement("small");
      shortcut.textContent = String(index + 1);
      button.append(name, shortcut);
      const interval = state.ratingIntervals?.[index];
      if (interval) {
        const time = document.createElement("span");
        time.className = "rating-interval";
        time.textContent = interval;
        button.append(time);
        button.setAttribute("aria-label", `${label}, ${interval}, shortcut ${index + 1}`);
      }
      button.onclick = () => run("rate", {rating: index + 1}, {label: `rate ${label}`});
      group.append(button);
    });
    $("actions").replaceChildren(group);
  } else {
    $("actions").textContent = "Previously viewed · use Next to continue";
  }
}

function render() {
  const deck = $("deck");
  if (deck.options.length !== state.decks.length) {
    deck.replaceChildren(...state.decks.map(item => new Option(item.name, item.id)));
  }
  deck.value = state.deck;
  document.querySelectorAll("[data-mode]").forEach(button => button.classList.toggle("selected", button.dataset.mode === state.mode));
  for (const key of ["new", "learn", "review"]) $(key).textContent = state.counts[key];
  $("back").disabled = !state.canBack;
  $("next").disabled = !state.canNext;
  $("card-menu").disabled = syncing || busy || !state.card;
  renderDeckTree();
  if (!showingOverview) renderCard();
  renderUndo();
}

function showOverview() {
  if (busy || syncing) return;
  showingOverview = true;
  stopAudio();
  if (cardDialog.open) cardDialog.close();
  $("deck-overview").hidden = false;
  document.querySelector(".shell").classList.add("overview");
  $("home").focus();
}

function showStudy() {
  showingOverview = false;
  $("deck-overview").hidden = true;
  document.querySelector(".shell").classList.remove("overview");
  renderCard();
}

function renderDeckTree() {
  const tree = $("deck-tree");
  const root = {children: new Map()};
  function countsFor(node) {
    const values = node.deck?.counts || {new: 0, learn: 0, review: 0};
    const container = document.createElement("span");
    container.className = "deck-counts";
    for (const [key, className, label] of [
      ["new", "count-new", "new today"], ["learn", "count-learn", "learning"],
      ["review", "count-due", "due"]
    ]) {
      const count = document.createElement("span");
      count.className = className;
      count.textContent = values[key];
      count.title = `${values[key]} ${label}`;
      container.append(count);
    }
    return container;
  }
  for (const deck of state.decks) {
    let node = root;
    for (const part of deck.name.split("::")) {
      if (!node.children.has(part)) node.children.set(part, {name: part, children: new Map()});
      node = node.children.get(part);
    }
    node.deck = deck;
  }
  let branchIndex = 0;
  function makeList(parent, prefix = "") {
    const list = document.createElement("ul");
    for (const node of [...parent.children.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const item = document.createElement("li");
      const path = prefix ? `${prefix}::${node.name}` : node.name;
      const row = document.createElement("div");
      row.className = "deck-row";
       if (node.children.size) {
         if (!initializedDecks.has(path)) {
           initializedDecks.add(path);
           if (node.children.size > 3) collapsedDecks.add(path);
         }
         const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "deck-toggle";
        const children = makeList(node, path);
        children.id = `deck-children-${++branchIndex}`;
        toggle.setAttribute("aria-controls", children.id);
        const update = () => {
          const expanded = !collapsedDecks.has(path);
          toggle.setAttribute("aria-expanded", String(expanded));
          toggle.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} ${path}`);
          toggle.textContent = expanded ? "▾" : "▸";
          children.hidden = !expanded;
        };
        toggle.onclick = () => {
          if (collapsedDecks.has(path)) collapsedDecks.delete(path);
          else collapsedDecks.add(path);
          update();
        };
        update();
        row.append(toggle);
        item.append(row, children);
      } else {
        const spacer = document.createElement("span");
        spacer.className = "deck-toggle-spacer";
        spacer.setAttribute("aria-hidden", "true");
        row.append(spacer);
        item.append(row);
      }
      if (node.deck) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "deck-item";
        const name = document.createElement("span");
        name.className = "deck-name";
        name.textContent = node.name;
        button.append(name, countsFor(node));
        button.onclick = async () => {
          if (busy || syncing) return;
          if (await run("setup", {deck: node.deck.id, mode: state.mode}, {label: "open deck"})) showStudy();
        };
        row.append(button);
      } else {
        const label = document.createElement("span");
        label.className = "deck-group";
        label.textContent = node.name;
        row.append(label);
      }
      list.append(item);
    }
    return list;
  }
  tree.replaceChildren(makeList(root));
}

$("home").onclick = showOverview;
$("deck").onchange = () => run("setup", {deck: $("deck").value, mode: state.mode}, {label: "change deck"});
document.querySelectorAll("[data-mode]").forEach(button => button.onclick = () => {
  if (button.dataset.mode !== state.mode) run("setup", {deck: state.deck, mode: button.dataset.mode}, {label: "change mode"});
});
$("back").onclick = () => run("back", {}, {label: "previous card"});
$("next").onclick = () => run("next", {}, {label: "next card"});
$("undo").onclick = undo;
$("sync").onclick = () => sync();
const cardDialog = $("card-dialog");
function closeCardDialog() {
  cardDialog.close();
}
$("card-menu").onclick = () => {
  if (busy || syncing || !state?.card) return;
  $("note-options").hidden = false;
  $("delete-confirmation").hidden = true;
  cardDialog.showModal();
};
cardDialog.addEventListener("click", event => {
  // Clicks on the native dialog backdrop target the dialog itself.
  if (event.target !== cardDialog) return;
  const bounds = cardDialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom) closeCardDialog();
});
async function actOnNote(action) {
  if (syncing || busy || !state?.card) return;
  const cardId = state.card.id;
  closeCardDialog();
  await run("note-action", {action, cardId}, {label: `${action} note`});
}
document.querySelectorAll("[data-note-action]").forEach(button => {
  button.onclick = () => actOnNote(button.dataset.noteAction);
});
$("delete-note").onclick = () => {
  $("note-options").hidden = true;
  $("delete-confirmation").hidden = false;
  $("cancel-delete").focus();
};
$("cancel-delete").onclick = () => {
  $("delete-confirmation").hidden = true;
  $("note-options").hidden = false;
  $("delete-note").focus();
};
$("confirm-delete").onclick = () => actOnNote("delete");
$("hard-filter").onclick = async () => {
  if (busy || syncing) return;
  const before = capture();
  hardOnly = !hardOnly;
  await run("setup", {deck: state.deck, mode: "learn"}, {label: "toggle Hard filter", before});
};
$("reset-marks").onclick = async () => {
  if (busy || syncing || (!hardCards.size && !learnedCards.size)) return;
  const before = capture();
  hardCards.clear();
  learnedCards.clear();
  hardOnly = false;
  await run("setup", {deck: state.deck, mode: state.mode}, {label: "reset learning marks", before});
};
document.addEventListener("keydown", event => {
  if (syncing || busy || showingOverview || $("login-dialog").open || cardDialog.open) return;
  if (event.target.closest("select, input, textarea") || event.altKey) return;
  if (event.code === "KeyZ" && !event.repeat &&
      ((event.ctrlKey || event.metaKey) || !event.target.closest("button"))) {
    event.preventDefault();
    undo();
    return;
  }
  if (event.ctrlKey || event.metaKey) return;
  if (event.code === "KeyA" || event.key === "ArrowLeft") {
    if (state?.canBack && !event.repeat) { event.preventDefault(); run("back", {}, {label: "previous card"}); }
    return;
  }
  if (event.code === "KeyD" || event.key === "ArrowRight") {
    if (state?.canNext && !event.repeat) { event.preventDefault(); run("next", {}, {label: "next card"}); }
    return;
  }
  if (event.target.closest("button")) return;
  if (event.code === "Space") {
    event.preventDefault();
    if (state?.mode === "learn" && revealed) run("next", {}, {label: "next card"});
    else showAnswer();
  }
  if (state?.mode === "learn" && revealed && ["1", "2"].includes(event.key) && !event.repeat) {
    markLearning(event.key === "1" ? "hard" : "learned");
  } else if (revealed && state?.canRate && /^[1-4]$/.test(event.key)) {
    run("rate", {rating: Number(event.key)}, {label: `rate ${labels[Number(event.key) - 1]}`});
  }
});
if (location.protocol === "file:") {
  document.body.classList.add("file-mode");
  $("message").textContent = "Start with python server.py, then open http://127.0.0.1:8754 — the collection cannot be read from a file:// page.";
} else {
  request("sync-status").then(job => {
    if (job.status === "running") return sync(true);
    return run("state");
  }).catch(error => { $("message").textContent = error.message; });
}
