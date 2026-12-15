const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function fromB64url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))));
}
async function issueToken(payload, env) {
  if (!env.AUTH_SECRET || String(env.AUTH_SECRET).length < 32) throw new Error("AUTH_SECRET must be configured as a 32-character Cloudflare secret.");
  const body = b64url(new TextEncoder().encode(JSON.stringify({ ...payload, exp: Date.now() + 12 * 60 * 60 * 1000 })));
  return body + "." + await sign(body, env.AUTH_SECRET);
}
async function readToken(token, env) {
  if (!token || !env.AUTH_SECRET || String(env.AUTH_SECRET).length < 32) return null;
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = await sign(body, env.AUTH_SECRET);
  if (signature.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < signature.length; i++) diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
}
function bearer(request) {
  return (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
}
function roomStub(env, id) {
  return env.ROOMS.get(env.ROOMS.idFromName(id));
}
function cleanRoomId(value) {
  return /^[A-Z0-9]{6}$/.test(value || "");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": url.origin,
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type,authorization",
      }});
    }

    try {
      if (url.pathname === "/api/health") {
        return json({ ok: true, service: "Classroom", runtime: "Cloudflare Workers", realtime: "Durable Objects + WebSocket", media: "WebRTC" });
      }

      if (url.pathname === "/api/teacher/login" && request.method === "POST") {
        if (!env.HOST_ACCESS_CODE || !env.AUTH_SECRET || String(env.AUTH_SECRET).length < 32) {
          return json({ ok: false, error: "پیکربندی امنیتی سرور کامل نیست؛ HOST_ACCESS_CODE و AUTH_SECRET را در Cloudflare تنظیم کنید." }, 503);
        }
        const body = await request.json();
        const supplied = String(body.code || "");
        const a = new TextEncoder().encode(supplied);
        const b = new TextEncoder().encode(env.HOST_ACCESS_CODE);
        let diff = a.length ^ b.length;
        for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] || 0) ^ (b[i] || 0);
        if (diff) return json({ ok: false, error: "رمز معلم نادرست است." }, 401);
        return json({ ok: true, token: await issueToken({ role: "teacher" }, env) });
      }

      if (url.pathname === "/api/rooms" && request.method === "POST") {
        const auth = await readToken(bearer(request), env);
        if (auth?.role !== "teacher") return json({ ok: false, error: "ابتدا ورود معلم لازم است." }, 401);
        const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let id = "";
        for (let i = 0; i < 6; i++) id += alphabet[crypto.getRandomValues(new Uint8Array(1))[0] % alphabet.length];
        const stub = roomStub(env, id);
        const init = await stub.fetch("https://room.internal/init", { method: "POST", body: JSON.stringify({ id }) });
        if (!init.ok) return json({ ok: false, error: "ساخت اتاق انجام نشد." }, 500);
        const sessionToken = await issueToken({ role: "teacher", roomId: id, memberId: "teacher", name: "معلم" }, env);
        await stub.fetch("https://room.internal/join", { method: "POST", body: JSON.stringify({ id: "teacher", name: "معلم", role: "teacher" }) });
        return json({ ok: true, roomId: id, joinToken: sessionToken, joinUrl: url.origin + "/?room=" + id });
      }

      const match = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|state|ws|chat|exam|exam\/start|exam\/submit))?$/);
      if (!match || !cleanRoomId(match[1])) return json({ ok: false, error: "مسیر پیدا نشد." }, 404);
      const roomId = match[1];
      const action = match[2] || "state";
      const stub = roomStub(env, roomId);

      if (action === "join" && request.method === "POST") {
        const body = await request.json();
        const teacherAuth = await readToken(bearer(request), env);
        const role = teacherAuth?.role === "teacher" ? "teacher" : "student";
        const memberId = role === "teacher" ? "teacher" : crypto.randomUUID();
        const name = role === "teacher" ? "معلم" : String(body.name || "").trim().slice(0, 40);
        if (!name) return json({ ok: false, error: "نام خود را وارد کنید." }, 400);
        const joined = await stub.fetch("https://room.internal/join", { method: "POST", body: JSON.stringify({ id: memberId, name, role }) });
        if (!joined.ok) return json({ ok: false, error: "اتاق وجود ندارد یا بسته شده است." }, 404);
        const token = await issueToken({ role, roomId, memberId, name }, env);
        return json({ ok: true, token, role, memberId, roomId, name });
      }

      const auth = await readToken(action === "ws" ? url.searchParams.get("token") : bearer(request), env);
      if (!auth || auth.roomId !== roomId) return json({ ok: false, error: "نشست معتبر نیست؛ دوباره وارد اتاق شوید." }, 401);
      if (action === "ws") {
        const headers = new Headers(request.headers);
        headers.set("x-room-role", auth.role);
        headers.set("x-member-id", auth.memberId);
        headers.set("x-member-name", auth.name || "");
        // WebSocket upgrades are GET requests and must not be constructed with a body.
        const wsRequest = new Request("https://room.internal/ws" + url.search, {
          method: "GET",
          headers,
        });
        return stub.fetch(wsRequest);
      }
      const headers = new Headers({ "content-type": "application/json", "x-room-role": auth.role, "x-member-id": auth.memberId, "x-member-name": auth.name || "" });
      const body = request.method === "GET" ? undefined : await request.text();
      const internal = new Request("https://room.internal/" + action, { method: request.method, headers, body });
      return stub.fetch(internal);
    } catch (error) {
      return json({ ok: false, error: "خطای داخلی سرور", detail: String(error?.message || error) }, 500);
    }
  }
};

export class ClassroomRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sockets = new Set();
  }
  async getData() {
    return await this.state.storage.get("room") || null;
  }
  async save(data) {
    await this.state.storage.put("room", data);
  }
  broadcast(message) {
    const payload = JSON.stringify(message);
    for (const socket of this.state.getWebSockets()) {
      try { socket.send(payload); } catch {}
    }
  }
  async fetch(request) {
    const url = new URL(request.url);
    const role = request.headers.get("x-room-role") || "";
    const memberId = request.headers.get("x-member-id") || "";
    const memberName = request.headers.get("x-member-name") || "";

    if (url.pathname === "/init" && request.method === "POST") {
      const current = await this.getData();
      if (current) return new Response("exists", { status: 409 });
      const { id } = await request.json();
      await this.save({ id, createdAt: Date.now(), members: [], messages: [], micInvites: {}, micPermissions: {}, exam: null, submissions: {}, status: "live" });
      return new Response("ok");
    }

    let room = await this.getData();
    if (!room) return new Response("room not found", { status: 404 });

    if (url.pathname === "/join" && request.method === "POST") {
      const data = await request.json();
      const existing = room.members.find(m => m.id === data.id);
      if (!existing && room.members.length >= 40) return new Response(JSON.stringify({ ok: false, error: "ظرفیت این کلاس تکمیل است (۴۰ نفر)." }), { status: 409, headers: { "content-type": "application/json" } });
      if (existing) {
        existing.name = data.name;
        existing.online = true;
        existing.lastSeen = Date.now();
      } else {
        room.members.push({ id: data.id, name: data.name, role: data.role, online: true, joinedAt: Date.now(), lastSeen: Date.now() });
      }
      await this.save(room);
      this.broadcast({ type: "presence", members: room.members });
      return new Response("ok");
    }

    if (url.pathname === "/state" && request.method === "GET") {
      const safeExam = room.exam ? { ...room.exam, questions: room.exam.questions.map(q => {
        const copy = { ...q };
        if (role !== "teacher") delete copy.correctIndex;
        return copy;
      }) } : null;
      return new Response(JSON.stringify({ ok: true, roomId: room.id, createdAt: room.createdAt, members: room.members, messages: room.messages.slice(-100), exam: safeExam, submissions: role === "teacher" ? room.submissions : undefined, micPermissions: role === "teacher" ? (room.micPermissions || {}) : undefined, status: room.status }), { headers: { "content-type": "application/json" } });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ memberId, memberName, role });
      const currentMember = room.members.find(m => m.id === memberId);
      if (currentMember) { currentMember.online = true; currentMember.lastSeen = Date.now(); }
      await this.save(room);
      this.broadcast({ type: "presence", members: room.members });
      server.send(JSON.stringify({ type: "welcome", roomId: room.id, members: room.members, micAllowed: role === "student" && !!room.micPermissions?.[memberId] }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/chat" && request.method === "POST") {
      const data = await request.json();
      const text = String(data.text || "").trim().slice(0, 1000);
      if (!text) return new Response(JSON.stringify({ ok: false, error: "پیام خالی است." }), { status: 400 });
      const message = { id: crypto.randomUUID(), memberId, name: memberName, text, at: Date.now() };
      room.messages.push(message);
      room.messages = room.messages.slice(-200);
      await this.save(room);
      this.broadcast({ type: "chat", message });
      return new Response(JSON.stringify({ ok: true, message }), { headers: { "content-type": "application/json" } });
    }

    if (url.pathname === "/exam" && request.method === "POST") {
      if (role !== "teacher") return new Response("forbidden", { status: 403 });
      const data = await request.json();
      const questions = Array.isArray(data.questions) ? data.questions.slice(0, 100).map((q, i) => ({
        id: String(i + 1), text: String(q.text || "").slice(0, 1000),
        options: Array.isArray(q.options) ? q.options.slice(0, 6).map(v => String(v).slice(0, 300)) : [],
        correctIndex: Math.max(0, Math.min(5, Number(q.correctIndex) || 0))
      })).filter(q => q.text && q.options.length >= 2) : [];
      if (!questions.length) return new Response(JSON.stringify({ ok: false, error: "حداقل یک سؤال معتبر لازم است." }), { status: 400 });
      room.exam = { title: String(data.title || "آزمون کلاس").slice(0, 100), durationMinutes: Math.max(1, Math.min(180, Number(data.durationMinutes) || 20)), questions, startedAt: null, endsAt: null, status: "draft" };
      room.submissions = {};
      await this.save(room);
      this.broadcast({ type: "exam", exam: { title: room.exam.title, questions: room.exam.questions.map(({ correctIndex, ...q }) => q), durationMinutes: room.exam.durationMinutes, status: "draft" } });
      return new Response(JSON.stringify({ ok: true }));
    }

    if (url.pathname === "/exam/start" && request.method === "POST") {
      if (role !== "teacher") return new Response("forbidden", { status: 403 });
      if (!room.exam) return new Response(JSON.stringify({ ok: false, error: "ابتدا آزمون را بسازید." }), { status: 400 });
      if (!room.exam.startedAt) {
        room.exam.startedAt = Date.now();
        room.exam.endsAt = room.exam.startedAt + room.exam.durationMinutes * 60000;
      }
      room.exam.status = "running";
      await this.save(room);
      await this.state.storage.setAlarm(room.exam.endsAt);
      this.broadcast({ type: "exam-start", startedAt: room.exam.startedAt, endsAt: room.exam.endsAt });
      return new Response(JSON.stringify({ ok: true, endsAt: room.exam.endsAt }), { headers: { "content-type": "application/json" } });
    }

    if (url.pathname === "/exam/submit" && request.method === "POST") {
      if (role !== "student") return new Response("forbidden", { status: 403 });
      if (!room.exam || !room.exam.startedAt || !["running", "ended"].includes(room.exam.status)) return new Response(JSON.stringify({ ok: false, error: "آزمون فعال نیست." }), { status: 400 });
      const data = await request.json();
      const answers = Array.isArray(data.answers) ? data.answers : [];
      const score = room.exam.questions.reduce((sum, q, i) => sum + (Number(answers[i]) === q.correctIndex ? 1 : 0), 0);
      room.submissions[memberId] = { memberId, name: memberName, answers, score, total: room.exam.questions.length, submittedAt: Date.now() };
      if (Object.keys(room.submissions).length >= room.members.filter(m => m.role === "student").length) room.exam.status = "submitted";
      await this.save(room);
      this.broadcast({ type: "exam-submitted", memberId, name: memberName, score, total: room.exam.questions.length });
      return new Response(JSON.stringify({ ok: true, score, total: room.exam.questions.length }), { headers: { "content-type": "application/json" } });
    }

    if (url.pathname === "/leave" && request.method === "POST") {
      const m = room.members.find(x => x.id === memberId);
      if (m) m.online = false;
      await this.save(room);
      this.broadcast({ type: "presence", members: room.members });
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }

    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(socket, message) {
    let data;
    try { data = JSON.parse(message); } catch { return; }
    const attachment = socket.deserializeAttachment() || {};
    const room = await this.getData();
    if (!room) return;
    if (data.type === "heartbeat") {
      const m = room.members.find(x => x.id === attachment.memberId);
      if (m) { m.online = true; m.lastSeen = Date.now(); await this.save(room); }
      socket.send(JSON.stringify({ type: "heartbeat-ack", at: Date.now() }));
      return;
    }
    if (data.type === "mic-invite") {
      if (attachment.role !== "teacher") return;
      const targetId = String(data.to || "");
      const target = room.members.find(m => m.id === targetId && m.role === "student" && m.online);
      if (!target) { socket.send(JSON.stringify({ type: "mic-invite-error", error: "دانش‌آموز در کلاس آنلاین نیست." })); return; }
      room.micInvites ||= {};
      room.micPermissions ||= {};
      room.micInvites[targetId] = { teacherId: attachment.memberId, at: Date.now(), status: "pending" };
      delete room.micPermissions[targetId];
      await this.save(room);
      for (const peer of this.state.getWebSockets()) {
        const a = peer.deserializeAttachment() || {};
        if (a.memberId === targetId) { try { peer.send(JSON.stringify({ type: "mic-invite", teacherName: attachment.memberName || "معلم" })); } catch {} }
      }
      socket.send(JSON.stringify({ type: "mic-invite-sent", to: targetId }));
      return;
    }
    if (data.type === "mic-response") {
      if (attachment.role !== "student") return;
      room.micInvites ||= {};
      room.micPermissions ||= {};
      const invite = room.micInvites[attachment.memberId];
      if (!invite || invite.status !== "pending") return;
      const accepted = data.accepted === true;
      invite.status = accepted ? "accepted" : "rejected";
      if (accepted) room.micPermissions[attachment.memberId] = true;
      else delete room.micPermissions[attachment.memberId];
      await this.save(room);
      for (const peer of this.state.getWebSockets()) {
        const a = peer.deserializeAttachment() || {};
        if (a.role === "teacher") { try { peer.send(JSON.stringify({ type: "mic-response", memberId: attachment.memberId, name: attachment.memberName, accepted })); } catch {} }
      }
      socket.send(JSON.stringify({ type: "mic-permission", allowed: accepted }));
      return;
    }
    if (data.type === "mic-revoke") {
      if (attachment.role !== "teacher") return;
      const targetId = String(data.to || "");
      room.micPermissions ||= {};
      delete room.micPermissions[targetId];
      if (room.micInvites?.[targetId]) room.micInvites[targetId].status = "revoked";
      await this.save(room);
      for (const peer of this.state.getWebSockets()) {
        const a = peer.deserializeAttachment() || {};
        if (a.memberId === targetId) { try { peer.send(JSON.stringify({ type: "mic-revoked" })); } catch {} }
      }
      return;
    }
    if (data.type === "signal") {
      for (const peer of this.state.getWebSockets()) {
        if (peer === socket) continue;
        const target = data.payload?.to;
        const peerAttachment = peer.deserializeAttachment() || {};
        if (target && peerAttachment.memberId !== target) continue;
        try { peer.send(JSON.stringify({ type: "signal", from: attachment.memberId, payload: data.payload })); } catch {}
      }
      return;
    }
    if (data.type === "chat") {
      const text = String(data.text || "").trim().slice(0, 1000);
      if (!text) {
        socket.send(JSON.stringify({ type: "chat-error", error: "پیام خالی است." }));
        return;
      }
      const item = { id: crypto.randomUUID(), memberId: attachment.memberId, name: attachment.memberName, text, at: Date.now() };
      room.messages.push(item);
      room.messages = room.messages.slice(-200);
      await this.save(room);
      this.broadcast({ type: "chat", message: item });
      socket.send(JSON.stringify({ type: "chat-ack", clientMessageId: String(data.clientMessageId || ""), messageId: item.id }));
    }
  }

  async webSocketClose(socket) {
    const attachment = socket.deserializeAttachment() || {};
    const room = await this.getData();
    if (!room) return;
    const stillConnected = this.state.getWebSockets().some(peer => {
      const other = peer.deserializeAttachment() || {};
      return other.memberId === attachment.memberId;
    });
    const m = room.members.find(x => x.id === attachment.memberId);
    if (m && !stillConnected) { m.online = false; m.lastSeen = Date.now(); }
    await this.save(room);
    this.broadcast({ type: "presence", members: room.members });
  }
  async webSocketError(socket) { await this.webSocketClose(socket); }
  async alarm() {
    const room = await this.getData();
    if (!room?.exam || room.exam.status !== "running") return;
    room.exam.status = "ended";
    await this.save(room);
    this.broadcast({ type: "exam-ended", endsAt: room.exam.endsAt });
  }
}
