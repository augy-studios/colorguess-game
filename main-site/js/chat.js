// The chat button and panel for network games. Everything shown is set with
// textContent, never innerHTML. multiplayer.js owns the connection: it calls
// receive() with what the host relayed and is called back through send(),
// roster() and kick(). Nothing here touches the network or storage, apart from
// the device-wide on/off switch in chat-core.js.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { hydrateIcons } from "./ui.js";

let hooks = null;
let button = null;
let badge = null;
let panel = null;
let log = null;
let input = null;
let counter = null;
let people = null;
let notice = null;
let toggleLink = null;
let active = false;
let open = false;
let unread = 0;
let stuck = true; // the list follows new messages until the player scrolls up
let messages = [];
let muted = new Set();

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function iconButton(className, label, name) {
  const b = el("button", className);
  b.type = "button";
  b.setAttribute("aria-label", label);
  const s = el("span");
  s.dataset.icon = name;
  b.append(s);
  return b;
}

function build() {
  button = iconButton("chat-btn glass hidden", "Open chat", "chat");
  badge = el("span", "chat-badge hidden");
  badge.setAttribute("aria-hidden", "true");
  button.append(badge);
  button.addEventListener("click", () => setOpen(!open));

  panel = el("section", "chat-panel glass hidden");
  panel.setAttribute("aria-label", "Chat");

  const head = el("div", "chat-head");
  head.append(el("strong", "", "Chat"));
  const close = iconButton("icon-btn small", "Close chat", "close");
  close.addEventListener("click", () => setOpen(false));
  head.append(close);

  people = el("div", "chat-people");

  log = el("ol", "chat-log");
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  log.setAttribute("aria-label", "Messages");
  log.addEventListener("scroll", () => {
    stuck = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  });

  notice = el("p", "chat-notice");
  notice.setAttribute("role", "status");

  const quick = el("div", "chat-quick");
  for (const text of QUICK_CHAT) {
    const chip = el("button", "chip chip-btn", text);
    chip.type = "button";
    chip.addEventListener("click", () => submit(text));
    quick.append(chip);
  }

  const form = el("form", "chat-form");
  form.autocomplete = "off";
  input = el("input", "field");
  input.type = "text";
  input.maxLength = CHAT_MAX;
  input.placeholder = "Say something";
  input.enterKeyHint = "send";
  input.setAttribute("aria-label", "Message");
  counter = el("span", "chat-counter");
  counter.setAttribute("aria-hidden", "true");
  const send = el("button", "btn btn-primary", "Send");
  send.type = "submit";
  form.append(input, send);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (submit(input.value)) input.value = "";
    updateCounter();
  });
  input.addEventListener("input", updateCounter);
  // Typing here is never a game shortcut.
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") setOpen(false);
  });

  toggleLink = el("button", "chat-off-link", "Turn chat off");
  toggleLink.type = "button";
  toggleLink.addEventListener("click", () => {
    setChatEnabled(false);
    setOpen(false);
    sync();
    syncSettings();
  });

  panel.append(head, people, log, notice, quick, form, counter, toggleLink);
  document.body.append(button, panel);
  hydrateIcons(document.body);
}

function updateCounter() {
  const left = CHAT_MAX - [...input.value].length;
  counter.textContent = left <= 30 ? `${left} left` : "";
}

function say(text) {
  notice.textContent = text;
  clearTimeout(say.timer);
  if (text) say.timer = setTimeout(() => (notice.textContent = ""), 3000);
}

// Returns whether it was sent, so the field is only cleared when it was.
function submit(raw) {
  if (!chatEnabled() || !active) return false;
  const text = cleanChat(raw);
  if (text === null) return false;
  hooks.send(text);
  return true;
}

function setOpen(next) {
  open = Boolean(next) && active;
  panel.classList.toggle("hidden", !open);
  button.setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    renderBadge();
    renderPeople();
    stuck = true;
    scrollDown();
    input.focus({ preventScroll: true });
  }
}

function renderBadge() {
  badge.textContent = unread > 99 ? "99+" : String(unread);
  badge.classList.toggle("hidden", unread === 0);
  button.setAttribute("aria-label", unread ? `Open chat, ${unread} unread` : "Open chat");
}

function scrollDown() {
  if (stuck) log.scrollTop = log.scrollHeight;
}

function addLine(line) {
  messages.push(line);
  if (messages.length > CHAT_KEEP) messages.shift();
  if (!log) return;
  const li = el("li", line.system ? "chat-line system" : line.me ? "chat-line me" : "chat-line");
  if (line.system) li.textContent = line.text;
  else {
    li.append(el("span", "chat-name", `${line.name}: `), el("span", "chat-text", line.text));
  }
  log.append(li);
  while (log.children.length > CHAT_KEEP) log.firstElementChild.remove();
  scrollDown();
}

function renderPeople() {
  if (!people) return;
  people.replaceChildren();
  for (const p of hooks.roster()) {
    if (p.me) continue;
    const row = el("span", "chat-person");
    row.append(el("span", "chat-person-name", p.name));
    const mute = el("button", "chat-mini", muted.has(p.n) ? "Unmute" : "Mute");
    mute.type = "button";
    mute.setAttribute("aria-label", `${muted.has(p.n) ? "Unmute" : "Mute"} ${p.name}`);
    mute.addEventListener("click", () => {
      if (muted.has(p.n)) muted.delete(p.n);
      else muted.add(p.n);
      renderPeople();
    });
    row.append(mute);
    if (hooks.canKick() && p.n > 0) {
      const kick = el("button", "chat-mini danger", "Remove");
      kick.type = "button";
      kick.setAttribute("aria-label", `Remove ${p.name}`);
      kick.addEventListener("click", () => hooks.kick(p.n, p.name));
      row.append(kick);
    }
    people.append(row);
  }
}

// The chat button follows whether there is a live session and the device
// setting.
function sync() {
  if (!button) return;
  const show = active && chatEnabled();
  button.classList.toggle("hidden", !show);
  if (!show && open) setOpen(false);
  toggleLink.classList.toggle("hidden", !chatEnabled());
}

/* ---- called by multiplayer.js ---- */

export function setActive(on) {
  if (!button || active === Boolean(on)) return;
  active = Boolean(on);
  sync();
}

// A message the host relayed, already cleaned there. Dropped when chat is off
// here or the sender is muted on this device.
export function receive({ n, name, text, me }) {
  if (!button || !chatEnabled()) return;
  if (!me && muted.has(n)) return;
  const clean = cleanChat(text);
  if (clean === null) return;
  addLine({ n, name, text: clean, me: Boolean(me) });
  if (!open && !me) {
    unread++;
    renderBadge();
  }
}

export function system(text) {
  if (!button || !chatEnabled()) return;
  addLine({ system: true, text });
}

export function slowDown() {
  if (button) say("Slow down a little.");
}

export function refreshPeople() {
  if (open) renderPeople();
}

// The session ended: nothing is kept.
export function reset() {
  if (!button) return;
  messages = [];
  muted = new Set();
  unread = 0;
  stuck = true;
  log.replaceChildren();
  notice.textContent = "";
  input.value = "";
  updateCounter();
  renderBadge();
  active = false;
  setOpen(false);
  sync();
}

function syncSettings() {
  const row = document.getElementById("chatSetting");
  if (!row) return;
  const on = chatEnabled();
  row.setAttribute("aria-checked", String(on));
  row.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

// hooks: send(text), roster() -> [{ n, name, me }], canKick(), kick(n, name)
export function initChat(h) {
  hooks = h;
  build();
  const row = document.getElementById("chatSetting");
  row?.addEventListener("click", () => {
    setChatEnabled(!chatEnabled());
    syncSettings();
    sync();
  });
  document.getElementById("settingsBtn")?.addEventListener("click", syncSettings);
  syncSettings();
  sync();
}
