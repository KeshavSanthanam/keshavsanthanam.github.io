{
const $ = id => document.getElementById(id);
const inClaude = !!self.claude?.use;            // running as a Claude artifact: no key needed
const LS = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
             set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { note("This browser is not saving data. Keep the page open."); } } };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- state ---------- */
// deal: {id,name,type,listing,goal,brief,call:{lines:[{w,t}],got:{id:fact},start,recap},updated}
const blankCall = () => ({ lines: [], got: {}, start: 0, recap: "" });
const blankDeal = () => ({ id: uid(), name: "", type: "seller1", listing: "", goal: "", brief: "", call: blankCall(), updated: 0 });
let deals = LS.get("eta.deals", []), cfg = LS.get("eta.cfg", { me: "", style: "", updated: 0 }), ui = LS.get("eta.ui", {});
if (!deals.length) deals = [blankDeal()];
let deal = deals.find(d => d.id === ui.deal) || deals[0];
const kind = () => PLAYBOOK.types[deal.type] || PLAYBOOK.types.other;

function note(t) { $("msgt").textContent = t || ""; $("msg").hidden = !t; }
$("msgx").onclick = () => note("");

/* ---------- storage: this browser, plus the viewer's private cloud rows inside Claude ---------- */
let cloud = null, pushing = {}, syncedIds = new Set(LS.get("eta.synced", []));
function save(d = deal) { d.updated = Date.now(); LS.set("eta.deals", deals); push(d.id, d); }
function saveCfg() { cfg.updated = Date.now(); LS.set("eta.cfg", cfg); push("_cfg", { me: cfg.me, style: cfg.style, updated: cfg.updated }); }
function push(id, val) {                          // debounced, one write at a time per row
  if (!cloud) return;
  const p = pushing[id] ??= {};
  p.val = val; clearTimeout(p.t);
  p.t = setTimeout(async function run() {
    if (p.busy) { p.t = setTimeout(run, 800); return; }
    p.busy = true;
    try { await cloud.doc(id).set(JSON.parse(JSON.stringify(p.val))); syncedIds.add(id); LS.set("eta.synced", [...syncedIds]); }
    catch (e) { console.warn("sync", e); } finally { p.busy = false; }
  }, 1500);
}
async function connectCloud() {
  if (!inClaude) return;
  try {
    const [db, user] = await Promise.all([claude.use("db"), claude.use("user")]);
    const me = user && await user.id(); if (!db || !me) return;
    const col = db.collection("data/users/" + me);
    const snap = await col.get();
    cloud = { doc: id => col.doc(id) };
    if (snap.metadata?.fromCache) return;
    const remote = new Map(snap.docs.map(s => [s.id, JSON.parse(JSON.stringify(s.data()))]));
    const rc = remote.get("_cfg"); remote.delete("_cfg");
    if (rc && rc.updated > cfg.updated) { cfg = { ...cfg, ...rc }; LS.set("eta.cfg", cfg); } else if (cfg.updated && cfg.updated !== rc?.updated) push("_cfg", { me: cfg.me, style: cfg.style, updated: cfg.updated });
    const out = [];
    for (const d of deals) {
      const r = remote.get(d.id); remote.delete(d.id);
      if (r && r.updated > d.updated) out.push(r);
      else if (!r && syncedIds.has(d.id) && !(d === deal && ui.view === "live")) continue;   // deleted on another device
      else { out.push(d); if (d.updated && d.updated !== r?.updated) push(d.id, d); }
    }
    out.push(...remote.values());
    const real = out.filter(d => d.updated || d.id === deal.id);
    deals = real.length ? real : [blankDeal()];
    deal = deals.find(d => d.id === deal.id && d.updated) || [...deals].sort((a, b) => b.updated - a.updated)[0];
    LS.set("eta.deals", deals); fill();
  } catch (e) { console.warn("cloud", e); }
}

/* ---------- Claude ---------- */
let sample = null, sampleReady = inClaude ? claude.use("sample").then(s => sample = s, () => null) : null, sdk = null;
// parts: {system, context, ask}; stable text first so the API can cache it
async function ask({ system, context, ask, long }, onText, signal) {
  if (inClaude) {
    await sampleReady;
    if (!sample) throw { code: "not_granted" };
    const r = await sample(`${system}\n\n${context}\n\n${ask}`, { onText: ({ text }) => onText(text), signal, cache: false });
    if (r.truncated && long) note("The answer was cut short. Try again if something is missing.");
    return r.text;
  }
  if (!cfg.key) { show("setup"); $("keybox").open = true; $("key").focus(); throw { code: "no_key" }; }
  const { default: Anthropic } = await (sdk ??= import("./vendor/anthropic.js").catch(e => { sdk = null; throw e; }));
  const client = new Anthropic({ apiKey: cfg.key, dangerouslyAllowBrowser: true, maxRetries: 1 });
  const stream = client.beta.messages.stream({
    model: cfg.model || "claude-opus-5-6",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
    output_config: { effort: long ? "medium" : "low" },
    system: [{ type: "text", text: system }, { type: "text", text: context, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: ask }]
  }, { signal });
  let full = "";
  stream.on("text", d => onText(full += d));
  const msg = await stream.finalMessage();
  if (msg.stop_reason === "refusal") throw { code: "refusal" };
  return msg.content.filter(b => b.type === "text").map(b => b.text).join("");
}
function explain(e) {
  if (e?.name === "AbortError" || e?.name === "APIUserAbortError" || e?.code === "aborted" || e?.code === "no_key" && !note("Add your Anthropic API key to get suggestions.")) return "";
  const s = e?.status;
  if (e?.code === "not_granted") return "Claude isn't available here. Allow it when asked, or reload and try again.";
  if (e?.code === "rate_limited" || s === 429) return "Usage limit reached. Automatic suggestions are off; the checklist still works.";
  if (e?.code === "refusal") return "Claude declined that one. Keep going and ask again.";
  if (s === 401 || s === 403) return "The API key was not accepted. Check it under Setup.";
  if (s === 400) return "The request was rejected: " + (e.message || "").slice(0, 160);
  return "No answer from Claude. Check your connection; the transcript is safe.";
}
const system = mode => PLAYBOOK.common + "\n\n" + mode;
const context = () => `<call_type>${kind().name}. ${kind().goal}</call_type>
<buyer_profile>\n${cfg.me || "Not given. Do not invent a background."}\n</buyer_profile>
<coaching_preferences>\n${cfg.style || "None."}\n</coaching_preferences>
<goal_for_this_call>\n${deal.goal || "Not given."}\n</goal_for_this_call>
<listing>\n${deal.listing || "Not given. The industry is unknown."}\n</listing>
<checklist>\n${kind().list.map(([id, l, q]) => `${id}: ${l} (e.g. "${q}")`).join("\n")}\n</checklist>`;
const script = (lines = deal.call.lines) => lines.map(l => (l.w ? l.w + ": " : "") + l.t).join("\n");
const factText = () => kind().list.filter(([id]) => deal.call.got[id]).map(([id, l]) => `${id} (${l}): ${deal.call.got[id]}`).join("\n");

/* ---------- live suggestions ---------- */
let ctl = null, dirty = false, timer = 0, firstWait = 0, seen = 0, current = null, backoff = 0;
function parse(text) {
  const r = { got: [] };
  for (const raw of text.split("\n")) {
    const m = raw.replace(/[*#]/g, "").trim().match(/^(SAY|HOLD|OR|ASK|WATCH|GOT):\s*(.*)$/);
    if (!m || !m[2]) continue;
    if (m[1] === "GOT") r.got.push(m[2]); else r[m[1].toLowerCase()] = m[2];
  }
  return r;
}
function paint(r, status) {
  $("card").className = r.hold && !r.say ? "hold" : "";
  $("tag").textContent = status || (r.say ? "Say" : "Listen for");
  $("say").textContent = r.say || r.hold || "";
  for (const [id, pre] of [["or", "Or: "], ["ask", "Then ask: "], ["watch", ""]]) { $(id).textContent = r[id] ? pre + r[id] : ""; $(id).hidden = !r[id]; }
}
function schedule() {
  if (!$("auto").checked) return;
  firstWait ||= Date.now();
  clearTimeout(timer);
  timer = setTimeout(() => suggest(false), Date.now() - firstWait > 12000 ? 0 : 900);
}
async function suggest(manual) {
  clearTimeout(timer); firstWait = 0;
  const words = script().split(/\s+/).filter(Boolean).length;
  if (!manual) {
    if (Date.now() < backoff || words - seen < 4) return;
    if (ctl) { dirty = true; return; }
  } else ctl?.abort();
  seen = words; dirty = false;
  const mine = ctl = new AbortController(), target = deal, typeAtStart = deal.type;
  $("tag").textContent = "Thinking";
  const text = script(), recent = text.length > 24000 ? "[earlier part left out; its facts are listed above]\n" + text.slice(-24000) : text;
  let parsed = null;
  try {
    const answer = await ask({ system: system(PLAYBOOK.live), context: context(), ask:
      `Already captured:\n${factText() || "Nothing yet."}\n\n<transcript>\n${recent || "The call has not started."}\n</transcript>\n\n` +
      (manual ? "The buyer pressed the button for help right now: give a SAY line, not HOLD." : text ? "Coach the buyer's next turn." : "Give the opening line.") +
      (current?.say ? `\nYour previous suggestion was: "${current.say}". Do not repeat it unless it is still unsaid and still the best move.` : "") },
      t => { if (ctl !== mine) return; const p = parse(t); if (p.say || p.hold) { if (!parsed && current) remember(current); parsed = p; paint(p); } }, mine.signal);
    if (ctl !== mine || deal !== target) return;
    parsed = parse(answer);
    if (!parsed.say && !parsed.hold) parsed.say = answer.trim().slice(0, 400);
    current = parsed; paint(parsed);
    if (deal.type === typeAtStart) for (const g of parsed.got) {
      const [id, ...f] = g.split("|"), key = id.trim();
      if (f.length && kind().list.some(x => x[0] === key)) deal.call.got[key] = f.join("|").trim();
    }
    save(); drawList(); note("");
  } catch (e) {
    if (ctl !== mine) return;
    const m = explain(e); if (m) note(m);
    if (e?.code === "rate_limited" || e?.status === 429) $("auto").checked = false; else backoff = Date.now() + 6000;
    paint(current || {}, current ? "" : "Ready");
  } finally { if (ctl === mine) { ctl = null; if (dirty) schedule(); } }
}
function remember(r) {
  if (!r.say) return;
  const p = document.createElement("p"); p.textContent = r.say; $("old").prepend(p); $("oldbox").hidden = false;
  while ($("old").children.length > 12) $("old").lastChild.remove();
}

/* ---------- transcript ---------- */
function addLine(t, w = "") {
  t = t.trim(); if (!t) return;
  deal.call.start ||= Date.now();
  deal.call.lines.push({ t, w }); save(); drawLine(deal.call.lines.length - 1); schedule();
}
function drawLine(i) {
  const l = deal.call.lines[i], p = document.createElement("p"), b = document.createElement("b"), s = document.createElement("span");
  b.textContent = l.w; s.textContent = l.t; p.append(b, s);
  p.onclick = () => { l.w = { "": "Them", Them: "Me", Me: "" }[l.w]; b.textContent = l.w; save(); };
  $("log").append(p);
  while ($("log").children.length > 8) $("log").firstChild.remove();
}
function drawLog() { $("log").replaceChildren(); const n = deal.call.lines.length; for (let i = Math.max(0, n - 8); i < n; i++) drawLine(i); }
function drawList() {
  const { list } = kind(), got = deal.call.got;
  $("lh").textContent = `Find out (${list.filter(([id]) => got[id]).length} of ${list.length})`;
  $("list").replaceChildren(...[...list].sort((a, b) => !!got[a[0]] - !!got[b[0]]).map(([id, label, q]) => {
    const li = document.createElement("li"), b = document.createElement("button"), d = document.createElement("div"), s = document.createElement("strong"), x = document.createElement("span");
    li.className = got[id] ? "on" : ""; b.textContent = got[id] ? "✓" : ""; b.setAttribute("aria-label", (got[id] ? "Mark not covered: " : "Mark covered: ") + label);
    b.onclick = () => { if (got[id]) delete got[id]; else got[id] = "Covered"; save(); drawList(); };
    s.textContent = label; x.textContent = got[id] || q; d.append(s, x); li.append(b, d); return li;
  }));
}

/* ---------- listening ---------- */
const SR = self.SpeechRecognition || self.webkitSpeechRecognition, android = /Android/i.test(navigator.userAgent);
let rec = null, listening = false, fails = 0, wake = null;
function listen() {
  if (!listening) return;
  const r = rec = new SR(); let pending = "", heard = false;
  // Android Chrome repeats phrases in continuous mode, so there we take one phrase per session and restart.
  r.continuous = !android; r.interimResults = true; r.lang = navigator.language || "en-US";
  r.onresult = e => {
    if (rec !== r) return;
    heard = true; fails = 0; let interim = "";
    if (android) { pending = [...e.results].at(-1)[0].transcript; interim = pending; }
    else { for (let i = e.resultIndex; i < e.results.length; i++) { const t = e.results[i][0].transcript; if (e.results[i].isFinal) addLine(t); else interim += t; } pending = interim; }
    $("interim").textContent = interim;
    if (interim && timer) { clearTimeout(timer); if (firstWait) timer = setTimeout(() => suggest(false), Date.now() - firstWait > 12000 ? 0 : 1200); }
  };
  r.onerror = e => {
    if (rec !== r) return;
    if (e.error === "not-allowed" || e.error === "service-not-allowed") { stop(); note(inClaude ? "The microphone is blocked. Open this page in Chrome (not the Claude app), press Listen again and allow it. You can also type what was said." : "The microphone is blocked. Allow it in the browser's site settings, or type what was said."); }
    else if (e.error === "audio-capture") { stop(); note("No microphone found, or another app such as a phone call is using it. Take the call on another device, on speaker."); }
    else if (e.error === "network" && ++fails > 4) { stop(); note("Speech recognition can't reach its service. Check your connection and press Listen again."); }
  };
  r.onend = () => {
    if (rec !== r) return;
    if (pending) addLine(pending);              // also rescues words cut off mid-phrase
    $("interim").textContent = ""; rec = null;
    if (listening) setTimeout(listen, heard ? 60 : 300 + fails * 700);
  };
  try { r.start(); } catch (e) { rec = null; setTimeout(listen, 800); }
}
function start() {
  if (!SR) return note("This browser can't transcribe speech. Use Chrome, or type what was said.");
  note(""); listening = true; fails = 0; deal.call.start ||= Date.now(); save();
  $("mic").textContent = "Listening"; $("mic").className = "btn on"; $("mic").setAttribute("aria-pressed", "true");
  listen(); awake();
}
function stop() {
  listening = false; $("mic").textContent = "Listen"; $("mic").className = "btn"; $("mic").setAttribute("aria-pressed", "false");
  try { rec?.stop(); } catch {} wake?.release?.().catch(() => {}); wake = null;
}
async function awake() { try { wake = await navigator.wakeLock?.request("screen"); } catch {} }
document.addEventListener("visibilitychange", () => { if (!document.hidden && listening) { awake(); if (!rec) listen(); } });
$("mic").onclick = () => listening ? stop() : start();
$("help").onclick = () => suggest(true);
$("end").onclick = () => { stop(); clearTimeout(timer); setTimeout(() => show("recap"), 350); };
$("tf").onsubmit = e => { e.preventDefault(); const t = $("typed").value; $("typed").value = ""; addLine(t); };
setInterval(() => {
  const s = deal.call.start && listening ? Math.floor((Date.now() - deal.call.start) / 1000) : 0;
  $("clock").textContent = (deal.name || "Untitled deal") + (s ? ` · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "");
}, 1000);

/* ---------- written output ---------- */
function write(el, text) {                       // headings are lines like "Red flags:"
  el.hidden = !text; el.replaceChildren();
  for (const line of (text || "").split("\n")) {
    const m = line.match(/^([A-Z][\w' -]{3,28}):\s*(.*)$/);
    if (m) { const b = document.createElement("b"); b.textContent = m[1]; el.append(b, m[2] ? m[2] + "\n" : ""); } else el.append(line + "\n");
  }
}
async function longform(btn, el, mode, body, done) {
  const label = btn.textContent, target = deal; btn.disabled = true; btn.textContent = "Writing"; note("");
  try {
    const t = await ask({ system: system(mode), context: context(), ask: body, long: true }, x => deal === target && write(el, x));
    done(target, t); save(target); if (deal === target) write(el, t);
  } catch (e) { const m = explain(e); if (m) note(m); }
  finally { btn.disabled = false; btn.textContent = label; }
}
$("prep").onclick = () => longform($("prep"), $("brief"), PLAYBOOK.prep, "Write the brief.", (d, t) => d.brief = t);
$("mk").onclick = () => {
  if (!deal.call.lines.length) return note("There is no transcript for this call yet.");
  longform($("mk"), $("sum"), PLAYBOOK.recap, `Captured during the call:\n${factText() || "Nothing."}\n\n<transcript>\n${script()}\n</transcript>\n\nWrite the recap.`, (d, t) => d.call.recap = t);
};
$("copy").onclick = async () => {
  const t = [deal.name, deal.call.recap, "Facts\n" + factText(), "Transcript\n" + script()].filter(Boolean).join("\n\n");
  try { await navigator.clipboard.writeText(t); $("copy").textContent = "Copied"; setTimeout(() => $("copy").textContent = "Copy all", 1500); } catch { note("Copying was blocked. Select the text instead."); }
};
// Second tap confirms anything that deletes data.
function twice(b, label, fn) { let armed = 0; b.onclick = () => { if (armed) { clearTimeout(armed); armed = 0; b.textContent = label; fn(); } else { b.textContent = "Tap again to confirm"; armed = setTimeout(() => { armed = 0; b.textContent = label; }, 3000); } }; }
function resetLive() { ctl?.abort(); ctl = null; clearTimeout(timer); firstWait = 0; dirty = false; seen = 0; current = null; $("old").replaceChildren(); $("oldbox").hidden = true; }
twice($("clear"), "Clear this call", () => { stop(); resetLive(); deal.call = blankCall(); save(); fill(); });
twice($("del"), "Delete", () => {
  stop(); resetLive(); const id = deal.id; deals = deals.filter(d => d !== deal); if (!deals.length) deals = [blankDeal()];
  deal = deals[0]; LS.set("eta.deals", deals); clearTimeout(pushing[id]?.t); cloud?.doc(id).delete().catch(() => note("Deleted here, but not yet on your other devices.")); fill();
});

/* ---------- setup ---------- */
$("type").replaceChildren(...Object.entries(PLAYBOOK.types).map(([k, t]) => new Option(t.name, k)));
function drawDeals() { $("deals").replaceChildren(...deals.map(d => new Option(d.name || "Untitled deal", d.id))); $("deals").value = deal.id; }
function fill() {
  drawDeals(); for (const k of ["name", "type", "listing", "goal"]) $(k).value = deal[k];
  $("me").value = cfg.me; $("style").value = cfg.style; $("key").value = cfg.key || ""; $("model").value = cfg.model || "claude-opus-5-6";
  write($("brief"), deal.brief); drawLog(); drawList(); drawRecap(); idle();
  ui.deal = deal.id; LS.set("eta.ui", ui);
}
function idle() { if (!current) paint({ say: kind().list[0][2] }, "Start with"); }
function drawRecap() {
  $("rt").textContent = deal.name || "Recap"; $("rh").textContent = deal.call.lines.length ? `${kind().name}, ${deal.call.lines.length} lines transcribed.` : "Nothing transcribed yet. Start from Live call.";
  write($("sum"), deal.call.recap); $("facts").textContent = kind().list.filter(([id]) => deal.call.got[id]).map(([id, l]) => `${l}: ${deal.call.got[id]}`).join("\n") || "None yet."; $("full").textContent = script() || "Empty.";
}
for (const k of ["name", "listing", "goal"]) $(k).oninput = () => { deal[k] = $(k).value; save(); if (k === "name") drawDeals(); };
$("type").onchange = () => { deal.type = $("type").value; save(); drawList(); idle(); };
for (const k of ["me", "style"]) $(k).oninput = () => { cfg[k] = $(k).value; saveCfg(); };
$("key").onchange = () => { cfg.key = $("key").value.trim(); saveCfg(); note(""); };
$("model").onchange = () => { cfg.model = $("model").value; saveCfg(); };
$("deals").onchange = () => { stop(); resetLive(); deal = deals.find(d => d.id === $("deals").value); fill(); };
$("new").onclick = () => { stop(); resetLive(); deal = blankDeal(); deals.unshift(deal); fill(); $("name").focus(); };
$("go").onclick = () => show("live");
$("example").onclick = () => {
  if (deal.listing) { resetLive(); deal = blankDeal(); deals.unshift(deal); }
  Object.assign(deal, { name: "Example: pool service (fictional)", type: "seller1", goal: "Earn a site visit and find out how much runs through the owner.",
    listing: "Residential pool cleaning and repair company, 19 years in business. Asking $1,350,000. Revenue $1,620,000. Cash flow (SDE) $465,000. 410 weekly service accounts, month to month, plus repairs and equipment installs. 9 employees. Owner handles estimates and larger repairs; spouse does the books. 7 vehicles included. Inventory $40,000 not included in the price. Leased 2,400 sq ft shop, 2 years remaining. Reason for selling: retirement. Owner will train for 30 days." });
  save(); fill();
};
async function pdfText(file) {
  if (!self.pdfjsLib) await new Promise((ok, no) => { const s = document.createElement("script"); s.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"; s.onload = ok; s.onerror = no; document.head.append(s); });
  pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise, out = [];
  for (let i = 1; i <= pdf.numPages; i++) { $("fhint").textContent = `Reading page ${i} of ${pdf.numPages}`; out.push((await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str + (x.hasEOL ? "\n" : "")).join(" ")); }
  return out.join("\n");
}
$("file").onchange = async () => {
  const f = $("file").files[0], target = deal; if (!f) return;
  try {
    const t = (/\.pdf$/i.test(f.name) ? await pdfText(f) : await f.text()).trim();
    if (t.length < 40) throw 0;
    target.listing = (target.listing ? target.listing + "\n\n" : "") + t; save(target); if (deal === target) $("listing").value = target.listing;
    $("fhint").textContent = `Added ${f.name}, ${t.length.toLocaleString()} characters.`;
  } catch { $("fhint").textContent = `No text could be read from ${f.name}. A scanned PDF has none: paste the text instead.`; }
  $("file").value = "";
};
function show(v) {
  for (const s of ["setup", "live", "recap"]) { $(s).hidden = s !== v; $("n-" + s).toggleAttribute("aria-current", false); }
  $("n-" + v).setAttribute("aria-current", "page"); ui.view = v; LS.set("eta.ui", ui); if (v === "recap") drawRecap(); document.querySelector("main").scrollTop = 0;
}
document.querySelectorAll("nav button").forEach(b => b.onclick = () => show(b.dataset.v));
addEventListener("offline", () => note("You're offline. Suggestions will resume when the connection returns."));
addEventListener("online", () => note(""));

/* ---------- boot ---------- */
fill(); show(ui.view || "setup");
if (inClaude) connectCloud();
else {
  $("keybox").hidden = false; $("keybox").open = !cfg.key;
  const l = document.createElement("link"); l.rel = "manifest"; l.href = "manifest.webmanifest"; document.head.append(l);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
}
