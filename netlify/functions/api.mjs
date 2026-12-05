// WishClaim API — Netlify Function (v2 format).
// Storage: Netlify Blobs, store "wishclaim", one JSON doc per list id:
//   { id, title, ownerName, manageToken, items: [{ id, name, note, link, claimedBy }] }
//
// Secrecy rules enforced here:
//   - GET responses NEVER include manageToken or claimedBy (only a `claimed` boolean).
//   - The claimer's identity is never exposed to anyone.
//   - Only the holder of manageToken can add items.
//
// Test seam: the blob-store factory is indirected through `storeFactory`;
// tests call __setStoreFactory() to inject an in-memory store, and the pure
// state-transition helpers (applyClaim / applyUnclaim / publicView) are exported.

let storeFactory = async (name) => {
  const { getStore } = await import("@netlify/blobs");
  return getStore(name);
};

export function __setStoreFactory(fn) {
  storeFactory = fn;
}

const STORE_NAME = "wishclaim";
const MAX_ITEMS = 50;
const LIMITS = { title: 80, ownerName: 40, itemName: 80, note: 200, link: 500, token: 80 };

// ---------- helpers ----------

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomListId() {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const buf = new Uint8Array(10);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => alphabet[b % 36]).join("");
}

// Extract the /api/... path regardless of whether the request reached the
// function via the /api/* redirect (/.netlify/functions/api/...) or directly.
function apiPath(pathname) {
  const i = pathname.indexOf("/api");
  return i >= 0 ? pathname.slice(i) : pathname;
}

function cleanStr(v, max) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length === 0 || s.length > max) return null;
  return s;
}

function cleanOptStr(v, max) {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > max ? null : s;
}

function cleanLink(v) {
  const s = cleanOptStr(v, LIMITS.link);
  if (s === null) return null;
  if (s && !/^https?:\/\//i.test(s)) return null;
  return s;
}

function cleanItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = cleanStr(raw.name, LIMITS.itemName);
  const note = cleanOptStr(raw.note, LIMITS.note);
  const link = cleanLink(raw.link);
  if (name === null || note === null || link === null) return null;
  return { name, note, link };
}

function validToken(v) {
  return typeof v === "string" && v.length >= 8 && v.length <= LIMITS.token;
}

async function readJson(req) {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

// ---------- pure logic (unit-testable) ----------

// The ONLY shape ever sent to clients: no manageToken, no claimedBy.
export function publicView(doc) {
  return {
    id: doc.id,
    title: doc.title,
    ownerName: doc.ownerName,
    items: doc.items.map((it) => ({
      id: it.id,
      name: it.name,
      note: it.note,
      link: it.link,
      claimed: Boolean(it.claimedBy),
    })),
  };
}

export function applyClaim(doc, itemId, claimToken) {
  const item = doc.items.find((i) => i.id === itemId);
  if (!item) return { status: 404, error: "Item not found" };
  if (item.claimedBy && item.claimedBy !== claimToken) {
    return { status: 409, error: "This item is already claimed" };
  }
  item.claimedBy = claimToken;
  return { status: 200, item };
}

export function applyUnclaim(doc, itemId, claimToken) {
  const item = doc.items.find((i) => i.id === itemId);
  if (!item) return { status: 404, error: "Item not found" };
  if (!item.claimedBy) return { status: 409, error: "This item is not claimed" };
  if (item.claimedBy !== claimToken) {
    return { status: 403, error: "You can only unclaim your own claims" };
  }
  item.claimedBy = null;
  return { status: 200, item };
}

// ---------- handlers ----------

async function createList(store, body) {
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body" }, 400);
  const title = cleanStr(body.title, LIMITS.title);
  const ownerName = cleanStr(body.ownerName, LIMITS.ownerName);
  if (title === null) return json({ error: "Title is required (max 80 chars)" }, 400);
  if (ownerName === null) return json({ error: "Your name is required (max 40 chars)" }, 400);
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return json({ error: "Add at least one wish item" }, 400);
  }
  if (body.items.length > MAX_ITEMS) {
    return json({ error: `A list can hold at most ${MAX_ITEMS} items` }, 400);
  }
  const items = [];
  for (const raw of body.items) {
    const it = cleanItem(raw);
    if (it === null) return json({ error: "Every item needs a name (max 80 chars); notes max 200 chars; links must start with http(s)://" }, 400);
    items.push({ id: randomHex(6), ...it, claimedBy: null });
  }

  // Allocate a fresh id (retry on the unlikely collision).
  let id = randomListId();
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.get(id, { type: "json" });
    if (!existing) break;
    id = randomListId();
  }

  const doc = { id, title, ownerName, manageToken: randomHex(24), items };
  await store.setJSON(id, doc);
  return json({ id, manageToken: doc.manageToken });
}

async function getList(store, id) {
  const doc = await store.get(id, { type: "json" });
  if (!doc) return json({ error: "List not found" }, 404);
  return json(publicView(doc));
}

async function claim(store, id, body, isClaim) {
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body" }, 400);
  if (!validToken(body.claimToken)) return json({ error: "Missing claim token" }, 400);
  if (typeof body.itemId !== "string" || body.itemId.length === 0) {
    return json({ error: "Missing itemId" }, 400);
  }
  const doc = await store.get(id, { type: "json" });
  if (!doc) return json({ error: "List not found" }, 404);
  const result = isClaim
    ? applyClaim(doc, body.itemId, body.claimToken)
    : applyUnclaim(doc, body.itemId, body.claimToken);
  if (result.error) return json({ error: result.error }, result.status);
  await store.setJSON(id, doc);
  return json(publicView(doc));
}

async function addItem(store, id, body) {
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body" }, 400);
  const doc = await store.get(id, { type: "json" });
  if (!doc) return json({ error: "List not found" }, 404);
  if (body.manageToken !== doc.manageToken) {
    return json({ error: "Only the list owner can add items" }, 403);
  }
  if (doc.items.length >= MAX_ITEMS) {
    return json({ error: `A list can hold at most ${MAX_ITEMS} items` }, 400);
  }
  const it = cleanItem(body);
  if (it === null) return json({ error: "Item needs a name (max 80 chars); notes max 200 chars; links must start with http(s)://" }, 400);
  doc.items.push({ id: randomHex(6), ...it, claimedBy: null });
  await store.setJSON(id, doc);
  return json(publicView(doc));
}

export function makeHandler() {
  return async (req) => {
    try {
      const url = new URL(req.url);
      const segments = apiPath(url.pathname).split("/").filter(Boolean); // ["api","lists",...]
      const store = await storeFactory(STORE_NAME);

      if (segments[0] !== "api" || segments[1] !== "lists") {
        return json({ error: "Not found" }, 404);
      }

      // /api/lists
      if (segments.length === 2) {
        if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
        return createList(store, await readJson(req));
      }

      const id = segments[2];

      // /api/lists/<id>
      if (segments.length === 3) {
        if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
        return getList(store, id);
      }

      // /api/lists/<id>/<action>
      if (segments.length === 4 && req.method === "POST") {
        const body = await readJson(req);
        if (segments[3] === "claim") return claim(store, id, body, true);
        if (segments[3] === "unclaim") return claim(store, id, body, false);
        if (segments[3] === "items") return addItem(store, id, body);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      console.error("wishclaim api error:", err);
      return json({ error: "Server error" }, 500);
    }
  };
}

export default makeHandler();
