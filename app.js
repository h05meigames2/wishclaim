// WishClaim front-end — plain JS, no framework.
// Secrecy model (mirrors the API):
//   - The browser that created a list holds its manageToken in localStorage
//     ("wc.manage.<id>") and is treated as the OWNER: it never sees claim state.
//   - Every other browser is a VISITOR: it sees "Claimed" badges (never names)
//     and can claim/unclaim with its own per-browser claimer token.

const $ = (sel) => document.querySelector(sel);

function randomToken(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function claimerToken() {
  let t = localStorage.getItem("wc.claimer");
  if (!t) {
    t = randomToken();
    localStorage.setItem("wc.claimer", t);
  }
  return t;
}

function manageTokenFor(id) {
  return localStorage.getItem("wc.manage." + id);
}

function myClaims(id) {
  try {
    return JSON.parse(localStorage.getItem("wc.myclaims." + id) || "[]");
  } catch {
    return [];
  }
}

function setMyClaims(id, arr) {
  localStorage.setItem("wc.myclaims." + id, JSON.stringify(arr));
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- create view ----------

function addItemRow() {
  const rows = $("#itemsRows");
  const row = document.createElement("div");
  row.className = "item-row";

  const name = document.createElement("input");
  name.type = "text";
  name.className = "r-name";
  name.maxLength = 80;
  name.placeholder = "Item name — e.g. A really warm scarf";
  name.required = true;

  const note = document.createElement("input");
  note.type = "text";
  note.className = "r-note";
  note.maxLength = 200;
  note.placeholder = "Note (optional) — size, colour, hints…";

  const link = document.createElement("input");
  link.type = "url";
  link.className = "r-link";
  link.maxLength = 500;
  link.placeholder = "Link (optional) — https://…";

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn-remove r-remove";
  remove.textContent = "✕";
  remove.title = "Remove this item";
  remove.addEventListener("click", () => {
    if (rows.children.length > 1) row.remove();
  });

  row.append(name, remove, note, link);
  rows.appendChild(row);
  return row;
}

function collectItems() {
  const items = [];
  for (const row of document.querySelectorAll(".item-row")) {
    const name = row.querySelector(".r-name").value.trim();
    if (!name) continue;
    items.push({
      name,
      note: row.querySelector(".r-note").value.trim(),
      link: row.querySelector(".r-link").value.trim(),
    });
  }
  return items;
}

async function onCreateSubmit(ev) {
  ev.preventDefault();
  const err = $("#createError");
  err.textContent = "";
  const items = collectItems();
  if (items.length === 0) {
    err.textContent = "Add at least one wish item.";
    return;
  }
  const btn = ev.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const data = await api("/api/lists", {
      method: "POST",
      body: JSON.stringify({
        title: $("#fTitle").value.trim(),
        ownerName: $("#fOwner").value.trim(),
        items,
      }),
    });
    localStorage.setItem("wc.manage." + data.id, data.manageToken);
    window.location.search = "?l=" + encodeURIComponent(data.id);
  } catch (e) {
    err.textContent = e.message;
    btn.disabled = false;
  }
}

// ---------- list view ----------

let currentList = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderList(doc) {
  currentList = doc;
  const id = doc.id;
  const isOwner = Boolean(manageTokenFor(id));
  const mine = myClaims(id);

  $("#listTitle").textContent = doc.title;
  $("#listOwner").textContent = doc.ownerName;
  $("#shareLink").value = `${window.location.origin}${window.location.pathname}?l=${encodeURIComponent(id)}`;
  $("#ownerHint").hidden = !isOwner;
  $("#visitorHint").hidden = isOwner;
  $("#addItemForm").hidden = !isOwner;

  // Reconcile my local claim record: drop entries the server says are unclaimed.
  const claimedIds = new Set(doc.items.filter((i) => i.claimed).map((i) => i.id));
  const reconciled = mine.filter((itemId) => claimedIds.has(itemId));
  if (reconciled.length !== mine.length) setMyClaims(id, reconciled);

  const list = $("#itemsList");
  list.textContent = "";

  for (const item of doc.items) {
    const li = el("li", "item");
    li.appendChild(el("div", "gift", "🎁"));

    const body = el("div", "body");
    body.appendChild(el("div", "name", item.name));
    if (item.note) body.appendChild(el("div", "note", item.note));
    if (item.link) {
      const a = el("a", "link", "See it here ↗");
      a.href = item.link;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      body.appendChild(a);
    }
    li.appendChild(body);

    const actions = el("div", "actions");
    if (!isOwner) {
      const claimedByMe = reconciled.includes(item.id);
      if (item.claimed) {
        actions.appendChild(el("span", "badge" + (claimedByMe ? " mine" : ""), claimedByMe ? "Claimed by you" : "Claimed"));
        if (claimedByMe) {
          const btn = el("button", "btn btn-ghost btn-small", "Unclaim");
          btn.addEventListener("click", () => mutate(id, "unclaim", item.id, btn));
          actions.appendChild(btn);
        }
      } else {
        const btn = el("button", "btn btn-primary btn-small", "Claim");
        btn.addEventListener("click", () => mutate(id, "claim", item.id, btn));
        actions.appendChild(btn);
      }
    }
    li.appendChild(actions);
    list.appendChild(li);
  }
}

async function mutate(listId, action, itemId, btn) {
  const err = $("#listError");
  err.textContent = "";
  btn.disabled = true;
  try {
    const doc = await api(`/api/lists/${encodeURIComponent(listId)}/${action}`, {
      method: "POST",
      body: JSON.stringify({ itemId, claimToken: claimerToken() }),
    });
    const mine = myClaims(listId);
    if (action === "claim" && !mine.includes(itemId)) mine.push(itemId);
    if (action === "unclaim") {
      const i = mine.indexOf(itemId);
      if (i >= 0) mine.splice(i, 1);
    }
    setMyClaims(listId, mine);
    renderList(doc);
  } catch (e) {
    err.textContent = e.message;
    btn.disabled = false;
    // Someone else may have claimed it first — refresh to show the truth.
    loadList(listId).catch(() => {});
  }
}

async function loadList(id) {
  const doc = await api(`/api/lists/${encodeURIComponent(id)}`);
  $("#listView").hidden = false;
  renderList(doc);
}

async function onAddItemSubmit(ev) {
  ev.preventDefault();
  const err = $("#addError");
  err.textContent = "";
  const id = currentList.id;
  const btn = ev.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const doc = await api(`/api/lists/${encodeURIComponent(id)}/items`, {
      method: "POST",
      body: JSON.stringify({
        manageToken: manageTokenFor(id),
        name: $("#aName").value.trim(),
        note: $("#aNote").value.trim(),
        link: $("#aLink").value.trim(),
      }),
    });
    ev.target.reset();
    renderList(doc);
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- boot ----------

function init() {
  const params = new URLSearchParams(window.location.search);
  const listId = params.get("l");

  $("#addRowBtn").addEventListener("click", addItemRow);
  $("#createForm").addEventListener("submit", onCreateSubmit);
  $("#addItemForm").addEventListener("submit", onAddItemSubmit);
  $("#copyBtn").addEventListener("click", async () => {
    const input = $("#shareLink");
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
      $("#copyBtn").textContent = "Copied!";
      setTimeout(() => ($("#copyBtn").textContent = "Copy"), 1600);
    } catch {
      document.execCommand("copy");
    }
  });

  if (listId) {
    loadList(listId).catch(() => {
      $("#notFoundView").hidden = false;
    });
  } else {
    $("#createView").hidden = false;
    addItemRow();
    addItemRow();
  }
}

init();
