import http from "node:http";
import crypto from "node:crypto";

const PORT = Number.parseInt(process.env.PORT || "8080", 10);
const API_KEY = process.env.DELUXE_KEY || "dlx_7Qm2vX9pK4tR8wZ1nB6s";
const MAX_BODY_BYTES = 64 * 1024;

const GLOBALS_TTL_MS = Number.parseInt(process.env.GLOBALS_TTL_MS || "15000", 10);
const PARTY_MEMBER_TTL_MS = Number.parseInt(process.env.PARTY_MEMBER_TTL_MS || "15000", 10);
const PARTY_MARK_TTL_MS = Number.parseInt(process.env.PARTY_MARK_TTL_MS || "12000", 10);
const PARTY_MAX_MEMBERS = Number.parseInt(process.env.PARTY_MAX_MEMBERS || "16", 10);
const PARTY_MAX_MARKS = 24;
const PARTY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** @type {Map<string, { nick: string, session: string, host: string, ip: string, audience: string, friends: Set<string>, selections: Record<string, number>, updatedAt: number }>} */
const globalSessions = new Map();

/** @type {Map<string, { code: string, owner: string, locked: boolean, members: Map<string, any>, marks: Array<any>, createdAt: number, updatedAt: number }>} */
const parties = new Map();

function normalizeNick(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizeStr(value, maxLen = 128) {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim().slice(0, maxLen);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("INVALID_JSON"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", reject);
  });
}

function cleanupExpired(now = Date.now()) {
  for (const [nickKey, entry] of globalSessions.entries()) {
    if (now - entry.updatedAt > GLOBALS_TTL_MS) {
      globalSessions.delete(nickKey);
    }
  }

  for (const [code, party] of parties.entries()) {
    for (const [memberKey, member] of party.members.entries()) {
      if (now - member.updatedAt > PARTY_MEMBER_TTL_MS) {
        party.members.delete(memberKey);
      }
    }

    party.marks = party.marks.filter((mark) => now - mark.createdAt <= PARTY_MARK_TTL_MS);

    if (party.members.size === 0) {
      parties.delete(code);
      continue;
    }

    const ownerKey = normalizeNick(party.owner);
    if (!party.members.has(ownerKey)) {
      const nextMember = party.members.values().next().value;
      if (nextMember) {
        party.owner = nextMember.nick;
      }
    }
  }
}

function sanitizeSelections(raw) {
  const result = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return result;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key === "string" && Number.isInteger(value)) {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

function areOnSameServer(a, b) {
  if (!a.host || !b.host) {
    return true;
  }
  if (a.host === b.host) {
    return true;
  }
  return Boolean(a.ip && b.ip && a.ip === b.ip);
}

function handleGlobalsSync(body) {
  const now = Date.now();
  cleanupExpired(now);

  const action = normalizeStr(body.action, 32).toLowerCase();
  const nickKey = normalizeNick(body.nick);
  const session = normalizeStr(body.session, 128);

  if (!nickKey || !session) {
    return { status: 400, payload: { ok: false, error: "bad_request" } };
  }

  if (action === "leave") {
    const existing = globalSessions.get(nickKey);
    if (existing && existing.session === session) {
      globalSessions.delete(nickKey);
    }
    return { status: 200, payload: { ok: true, players: {} } };
  }

  if (action !== "beat") {
    return { status: 400, payload: { ok: false, error: "unknown_action" } };
  }

  const friendSet = new Set();
  if (Array.isArray(body.friends)) {
    for (const friend of body.friends.slice(0, 300)) {
      const normalized = normalizeNick(friend);
      if (normalized) {
        friendSet.add(normalized);
      }
    }
  }

  const record = {
    nick: nickKey,
    session,
    host: normalizeStr(body.host, 128).toLowerCase(),
    ip: normalizeStr(body.ip, 128),
    audience: body.audience === "all" ? "all" : "friends",
    friends: friendSet,
    selections: sanitizeSelections(body.selections),
    updatedAt: now
  };
  globalSessions.set(nickKey, record);

  const playersOut = {};
  const nearbyList = Array.isArray(body.nearby) ? body.nearby.slice(0, 350) : [];
  for (const rawTarget of nearbyList) {
    const targetKey = normalizeNick(rawTarget);
    if (!targetKey || targetKey === nickKey) {
      continue;
    }
    const target = globalSessions.get(targetKey);
    if (!target) {
      continue;
    }
    if (!areOnSameServer(record, target)) {
      continue;
    }
    if (record.audience === "friends" && !record.friends.has(targetKey)) {
      continue;
    }
    if (target.audience === "friends" && !target.friends.has(nickKey)) {
      continue;
    }
    playersOut[targetKey] = target.selections;
  }

  return { status: 200, payload: { ok: true, players: playersOut } };
}

function generatePartyCode() {
  for (let attempt = 0; attempt < 24; attempt++) {
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += PARTY_CODE_ALPHABET[crypto.randomInt(0, PARTY_CODE_ALPHABET.length)];
    }
    if (!parties.has(code)) {
      return code;
    }
  }
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

function removeMemberFromAllParties(nickKey, session) {
  for (const [code, party] of parties.entries()) {
    const existing = party.members.get(nickKey);
    if (!existing) {
      continue;
    }
    if (session && existing.session !== session) {
      continue;
    }
    party.members.delete(nickKey);
    if (party.members.size === 0) {
      parties.delete(code);
    } else if (normalizeNick(party.owner) === nickKey) {
      const nextMember = party.members.values().next().value;
      if (nextMember) {
        party.owner = nextMember.nick;
      }
    }
  }
}

function serializeParty(party) {
  const members = Array.from(party.members.values()).map((member) => ({
    nick: member.nick,
    host: member.host,
    dim: member.dim,
    x: member.x,
    y: member.y,
    z: member.z,
    hp: member.hp
  }));

  const marks = party.marks.map((mark) => ({
    id: mark.id,
    by: mark.by,
    type: mark.type,
    target: mark.target,
    host: mark.host,
    dim: mark.dim,
    x: mark.x,
    y: mark.y,
    z: mark.z
  }));

  return {
    ok: true,
    code: party.code,
    owner: party.owner,
    locked: party.locked,
    members,
    marks
  };
}

function finiteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function handlePartyAction(body) {
  const now = Date.now();
  cleanupExpired(now);

  const action = normalizeStr(body.action, 32).toLowerCase();
  const nick = normalizeStr(body.nick, 32);
  const nickKey = normalizeNick(nick);
  const session = normalizeStr(body.session, 128);
  const host = normalizeStr(body.host, 128).toLowerCase();
  const dim = normalizeStr(body.dim, 64).toLowerCase();

  if (!nickKey || !session) {
    return { status: 400, payload: { ok: false, error: "bad_request" } };
  }

  if (action === "create") {
    removeMemberFromAllParties(nickKey, session);
    const code = generatePartyCode();
    const party = {
      code,
      owner: nick,
      locked: false,
      members: new Map(),
      marks: [],
      createdAt: now,
      updatedAt: now
    };
    party.members.set(nickKey, {
      nick,
      session,
      host,
      dim,
      x: 0,
      y: 0,
      z: 0,
      hp: 20,
      updatedAt: now
    });
    parties.set(code, party);
    return { status: 200, payload: serializeParty(party) };
  }

  const code = normalizeStr(body.code, 16).toUpperCase();
  if (!code) {
    return { status: 200, payload: { ok: false, error: "not_found" } };
  }

  const party = parties.get(code);
  if (!party) {
    return { status: 200, payload: { ok: false, error: "not_found" } };
  }

  if (action === "join") {
    const alreadyMember = party.members.has(nickKey);
    if (party.locked && !alreadyMember && normalizeNick(party.owner) !== nickKey) {
      return { status: 200, payload: { ok: false, error: "locked" } };
    }
    if (!alreadyMember && party.members.size >= PARTY_MAX_MEMBERS) {
      return { status: 200, payload: { ok: false, error: "full" } };
    }
    removeMemberFromAllParties(nickKey, session);
    party.members.set(nickKey, {
      nick,
      session,
      host,
      dim,
      x: 0,
      y: 0,
      z: 0,
      hp: 20,
      updatedAt: now
    });
    party.updatedAt = now;
    return { status: 200, payload: serializeParty(party) };
  }

  const member = party.members.get(nickKey);
  if (!member) {
    return { status: 200, payload: { ok: false, error: "not_member" } };
  }

  if (action === "leave") {
    if (member.session === session) {
      party.members.delete(nickKey);
      if (party.members.size === 0) {
        parties.delete(code);
      } else if (normalizeNick(party.owner) === nickKey) {
        const nextMember = party.members.values().next().value;
        if (nextMember) {
          party.owner = nextMember.nick;
        }
      }
    }
    return { status: 200, payload: { ok: true } };
  }

  if (action === "beat") {
    member.session = session;
    member.nick = nick;
    member.host = host;
    member.dim = dim;
    member.x = finiteNumber(body.x, member.x);
    member.y = finiteNumber(body.y, member.y);
    member.z = finiteNumber(body.z, member.z);
    member.hp = finiteNumber(body.hp, member.hp);
    member.updatedAt = now;
    party.updatedAt = now;
    return { status: 200, payload: serializeParty(party) };
  }

  if (action === "mark") {
    member.updatedAt = now;
    const markType = body.type === "player" ? "player" : "point";
    party.marks.push({
      id: crypto.randomUUID(),
      by: nick,
      type: markType,
      target: normalizeStr(body.target, 32),
      host,
      dim,
      x: finiteNumber(body.x, 0),
      y: finiteNumber(body.y, 0),
      z: finiteNumber(body.z, 0),
      createdAt: now
    });
    if (party.marks.length > PARTY_MAX_MARKS) {
      party.marks.splice(0, party.marks.length - PARTY_MAX_MARKS);
    }
    party.updatedAt = now;
    return { status: 200, payload: serializeParty(party) };
  }

  if (action === "lock") {
    if (normalizeNick(party.owner) !== nickKey) {
      return { status: 200, payload: { ok: false, error: "not_owner" } };
    }
    party.locked = Boolean(body.locked);
    party.updatedAt = now;
    return { status: 200, payload: serializeParty(party) };
  }

  if (action === "kick") {
    if (normalizeNick(party.owner) !== nickKey) {
      return { status: 200, payload: { ok: false, error: "not_owner" } };
    }
    const targetKey = normalizeNick(body.target);
    if (!targetKey || targetKey === nickKey || !party.members.has(targetKey)) {
      return { status: 200, payload: { ok: false, error: "not_member" } };
    }
    party.members.delete(targetKey);
    party.updatedAt = now;
    return { status: 200, payload: serializeParty(party) };
  }

  return { status: 400, payload: { ok: false, error: "unknown_action" } };
}

export function createAppServer() {
  const cleanupTimer = setInterval(() => cleanupExpired(), 10000);
  cleanupTimer.unref();

  return http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (urlPath === "/" || urlPath === "/health")) {
      cleanupExpired();
      sendJson(res, 200, {
        ok: true,
        service: "monday-party-globals",
        globalsOnline: globalSessions.size,
        activeParties: parties.size
      });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    const headerKey = req.headers["x-deluxe-key"];
    if (headerKey !== API_KEY) {
      sendJson(res, 403, { ok: false, error: "forbidden" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const code = err?.message === "BODY_TOO_LARGE" ? 413 : 400;
      sendJson(res, code, { ok: false, error: "invalid_body" });
      return;
    }

    if (urlPath === "/cosmetics/sync" || urlPath === "/cosmetics/sync.php") {
      const result = handleGlobalsSync(body);
      sendJson(res, result.status, result.payload);
      return;
    }

    if (urlPath === "/party/party" || urlPath === "/party/party.php") {
      const result = handlePartyAction(body);
      sendJson(res, result.status, result.payload);
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  });
}

const isMain = process.argv[1] && process.argv[1].endsWith("server.js");
if (isMain) {
  const server = createAppServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[MondayBackend] Listening on 0.0.0.0:${PORT}`);
  });
}
