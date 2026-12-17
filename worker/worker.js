// MCARE 2026: feedback survey and poster judging. Cloudflare Worker + D1
// Bindings: DB (D1 database), ADMIN_TOKEN (secret)
// Survey:   POST /submit          store one response (public)
//           GET  /results         all responses (Authorization: Bearer <ADMIN_TOKEN>)
// Judging:  GET  /judge           judge name, assigned boards, own scores (X-Judge-Code)
//           POST /score           save or update one score (X-Judge-Code)
//           GET  /poster-results  judges and all scores (Authorization: Bearer <ADMIN_TOKEN>)
// Staff:    POST /staff           student staff sign-up; same email updates the record (public)
//           POST /staff-shirt     change only the shirt size of an existing record, by email (public)
//           GET  /staff-list      all staff records (Authorization: Bearer <ADMIN_TOKEN or STAFF_TOKEN>)
//           POST /staff-edit      fix name/nick {email, name, nick} (Authorization: Bearer <ADMIN_TOKEN>)
//           POST /staff-pickup    mark a shirt as handed out ({email, size}) or undo ({email, size: null}) (Authorization: Bearer <ADMIN_TOKEN or STAFF_TOKEN>)
// Roster:   GET  /roster          roster document and all answers (Authorization: Bearer <ADMIN_TOKEN or STAFF_TOKEN>)
//           POST /roster          save the roster document {assign, exclude, published} (same auth)
//           POST /my-roster       a student's own shifts {email, pin} (pin = last 4 digits of the phone in the staff form; public)
//           POST /my-answer       a student's answer for one shift {email, pin, slot, answer: "yes" | "no", note} (public)
//           GET  /board           the published roster with nicknames only, no emails or phone numbers (public)
// Cloakroom: GET  /cloak           items and lost-and-found log; ?photo=<id> returns one badge photo
//                                 (Authorization: Bearer <ADMIN_TOKEN, STAFF_TOKEN or CLOAK_TOKEN>)
//           POST /cloak           {action: in | out | reopen | remove | found | claimed | unclaim, ...} (same auth)
//           Tables cloak and lostfound are created on first use; a slot can hold only one item that is not yet returned.
// Lost:     GET  /lost            public list of unclaimed found items: type and date only
//           Tables roster_doc and roster_ans are created on first use.
// Gifts:    /submit returns a gift code to GIFTS.total respondents drawn at random among the first GIFTS.pool (not linked to the answers, so the survey stays anonymous)
//           POST /claim           mark a gift code as collected (X-Desk-Token: <DESK_TOKEN>)
//           GET  /claim-stats     codes issued and collected (X-Desk-Token)
// Criteria live in data/judging.json; the Worker accepts any criterion id, so criteria can change without editing this file.

const ALLOWED_ORIGINS = [
  "https://soorathep.github.io",
  "http://localhost:8000",
];

// BEGIN QUESTIONS (generated from data/survey.json by tools/build.py; do not edit by hand)
const QUESTIONS = {"inst": {"type": "choice", "options": ["University", "Research institute", "Industry", "Other"], "required": true}, "position": {"type": "choice", "options": ["Principal investigator (professor, PI)", "Full-time researcher (postdoc, research staff)", "Student", "Other"], "required": true}, "region": {"type": "choice", "options": ["Thailand", "South Korea", "Asia (other)", "Europe", "Americas", "Africa", "Oceania"], "required": true}, "times": {"type": "choice", "options": ["Once", "Twice", "Three times or more"], "required": true}, "roles": {"type": "multi", "options": ["Organizing committee", "Symposium organizer", "Oral presenter", "Poster presenter", "Other participant"]}, "fields": {"type": "multi", "options": ["Materials science", "Nanotechnology", "Energy", "Electrochemistry", "Chemical engineering", "Process engineering", "Environmental engineering", "Biotechnology", "Chemistry", "Physics", "Catalysis", "Other"], "max": 2}, "overall": {"type": "rating", "required": true, "na": false}, "location": {"type": "rating"}, "venue": {"type": "rating"}, "nextloc": {"type": "choice", "options": ["Jeju, South Korea", "Busan, South Korea", "Seoul, South Korea", "Bangkok, Thailand", "Shanghai, China", "Hawaii, USA", "Seattle, USA", "Paris, France", "London, UK", "Other"]}, "duration": {"type": "choice", "options": ["Too short (6 days or more)", "Appropriate", "Too long (3 to 4 days)"]}, "fee": {"type": "choice", "options": ["Very reasonable", "Reasonable", "Neutral", "Expensive", "Very expensive"]}, "month": {"type": "choice", "options": ["January to February", "March to April", "May to June", "July to August", "September to October", "November to December"]}, "sessions": {"type": "rating"}, "plenary": {"type": "rating"}, "posters": {"type": "rating"}, "diversity": {"type": "rating"}, "topics": {"type": "text"}, "registration": {"type": "rating"}, "onsite": {"type": "rating"}, "timekeeping": {"type": "rating"}, "information": {"type": "rating"}, "rooms": {"type": "rating"}, "meals": {"type": "rating"}, "banquet": {"type": "rating"}, "best": {"type": "text"}, "worst": {"type": "text"}, "journals": {"type": "rating"}, "jfactor": {"type": "choice", "options": ["Diversity of fields", "Journal metrics (impact factor, JCR)", "History and reputation in the field", "High chance of publication for participants", "Short review process", "Other"]}, "jsuggest": {"type": "text"}, "factors": {"type": "multi", "options": ["Topics", "Location", "Registration fee", "Networking opportunities", "Quality of special issues", "Speakers", "Conference size", "Other"], "max": 2}, "strengths": {"type": "multi", "options": ["Topics", "Location", "Registration fee", "Networking opportunities", "Quality of special issues", "Speakers", "Conference size", "Other"], "max": 2}, "weaknesses": {"type": "multi", "options": ["Topics", "Location", "Registration fee", "Networking opportunities", "Quality of special issues", "Speakers", "Conference size", "Other"], "max": 2}, "nextmcare": {"type": "rating", "required": true, "na": false}, "improve": {"type": "text"}};
const ORGANIZER = {"org_last": {"type": "short"}, "org_first": {"type": "short"}, "org_affil": {"type": "short"}, "org_position": {"type": "short"}, "org_email": {"type": "short"}, "org_topic": {"type": "text"}};
const GIFTS = {"total": 20, "pool": 100};
// END QUESTIONS
const MAX_TEXT = 2000;

// Student staff form (data/staff.json). Slot and role ids are checked by pattern, so the lists can change without editing this file.
const STAFF_TEXT = { name: 1, nick: 0, sid: 0, level: 1, dept: 0, phone: 1, line: 1, email: 1, shirt: 1, lang: 0, diet: 0, note: 0 };
const STAFF_LIST = { meet: 1, event: 1, roles: 0 };
function validateStaff(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return "Invalid body";
  if (a.consent !== true) return "Consent required";
  const c = {};
  for (const [k, req] of Object.entries(STAFF_TEXT)) {
    const v = typeof a[k] === "string" ? a[k].trim().slice(0, k === "note" ? 1000 : 200) : "";
    if (!v) { if (req) return `Missing: ${k}`; continue; }
    c[k] = v;
  }
  c.email = c.email.toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) return "Bad email";
  for (const [k, req] of Object.entries(STAFF_LIST)) {
    const v = a[k] === undefined ? [] : a[k];
    if (!Array.isArray(v) || v.length > 60 || !v.every(x => typeof x === "string" && /^[a-z0-9_]{1,16}$/.test(x))) return `Bad value: ${k}`;
    if (req && !v.length) return `Missing: ${k}`;
    c[k] = [...new Set(v)];
  }
  return c;
}

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   // no 0/O/1/I
function giftCode() {
  const b = new Uint8Array(6); crypto.getRandomValues(b);
  return Array.from(b, x => CODE_CHARS[x % CODE_CHARS.length]).join("");
}

function cors(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Judge-Code, X-Desk-Token",
    "Vary": "Origin",
  };
}
function json(body, status, origin) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
}

function validateOrganizer(o) {
  if (o === undefined) return null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return "Bad organizer";
  const c = {};
  for (const k of Object.keys(o)) {
    if (!(k in ORGANIZER) || typeof o[k] !== "string") return `Bad organizer field: ${k}`;
    const v = o[k].trim().slice(0, ORGANIZER[k].type === "text" ? 1000 : 200);
    if (v) c[k] = v;
  }
  if (!c.org_last || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.org_email || "")) return "Organizer: last name and a valid email are needed";
  return c;
}

function validate(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return "Invalid body";
  for (const k of Object.keys(a)) if (!(k in QUESTIONS) && k !== "organizer") return `Unknown field: ${k}`;
  const clean = {};
  for (const [k, q] of Object.entries(QUESTIONS)) {
    const v = a[k];
    if (v === undefined || v === null || v === "") {
      if (q.required) return `Missing: ${k}`;
      continue;
    }
    if (q.type === "choice") {
      if (!q.options.includes(v)) return `Bad value: ${k}`;
      clean[k] = v;
    } else if (q.type === "rating") {
      if (v === "na" && q.na !== false) { clean[k] = "na"; continue; }
      if (!Number.isInteger(v) || v < 1 || v > 5) return `Bad value: ${k}`;
      clean[k] = v;
    } else if (q.type === "nps") {
      if (!Number.isInteger(v) || v < 0 || v > 10) return `Bad value: ${k}`;
      clean[k] = v;
    } else if (q.type === "multi") {
      if (!Array.isArray(v) || !v.length || v.some(x => !q.options.includes(x)) || new Set(v).size !== v.length || (q.max && v.length > q.max)) return `Bad value: ${k}`;
      clean[k] = v;
    } else if (q.type === "text" || q.type === "short") {
      if (typeof v !== "string") return `Bad value: ${k}`;
      const t = v.trim().slice(0, q.type === "short" ? 200 : MAX_TEXT);
      if (t) clean[k] = t;
    }
  }
  return clean;
}

// Lost and found: public list shows only the item type and the day it was found, never the details staff logged
const LOST_CATS = ["phone", "umbrella", "bag", "wallet", "keys", "keycard", "card", "electronics", "clothing", "bottle", "other"];
let lostReady = false;
async function ensureLost(env) {
  if (lostReady) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS lostfound (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT NOT NULL, place TEXT, by_name TEXT, found_at TEXT NOT NULL, claimed_at TEXT, claimed_by TEXT)").run();
  try { await env.DB.prepare("ALTER TABLE lostfound ADD COLUMN cat TEXT").run(); } catch (e) { /* column already there */ }
  lostReady = true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });

    if (url.pathname === "/submit" && request.method === "POST") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "Origin not allowed" }, 403, origin);
      const len = Number(request.headers.get("Content-Length") || 0);
      if (len > 20000) return json({ ok: false, error: "Too large" }, 413, origin);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
      const clean = validate(body);
      if (typeof clean === "string") return json({ ok: false, error: clean }, 400, origin);
      const org = validateOrganizer(body.organizer);
      if (typeof org === "string") return json({ ok: false, error: org }, 400, origin);
      const now = new Date().toISOString();
      await env.DB.prepare("INSERT INTO responses (created_at, answers) VALUES (?, ?)").bind(now, JSON.stringify(clean)).run();
      if (org) await env.DB.prepare("INSERT INTO organizers (created_at, data) VALUES (?, ?)").bind(now.slice(0, 10), JSON.stringify(org)).run();
      // Gifts: GIFTS.total winners drawn at random among the first GIFTS.pool responses.
      // Each new response wins with probability (gifts left) / (places left), so exactly GIFTS.total of the first GIFTS.pool win.
      let win = !(GIFTS && GIFTS.total);
      if (!win) {
        const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM responses").first()).n;
        const w = (await env.DB.prepare("SELECT COUNT(*) AS w FROM claims").first()).w;
        const left = GIFTS.total - w, places = GIFTS.pool - n + 1;
        win = n <= GIFTS.pool && left > 0 && Math.random() * places < left;
      }
      let code = null;
      for (let i = 0; i < 5 && win && !code; i++) {
        const c = giftCode();
        try { await env.DB.prepare("INSERT INTO claims (code, created_at) VALUES (?, ?)").bind(c, now).run(); code = c; } catch (e) { /* rare collision: try again */ }
      }
      return json({ ok: true, code, win }, 200, origin);
    }

    if (url.pathname === "/results" && request.method === "GET") {
      const auth = request.headers.get("Authorization") || "";
      if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      const { results } = await env.DB.prepare("SELECT id, created_at, answers FROM responses ORDER BY id").all();
      const g = await env.DB.prepare("SELECT COUNT(*) AS issued, COUNT(claimed_at) AS claimed FROM claims").first();
      const o = await env.DB.prepare("SELECT created_at, data FROM organizers ORDER BY id").all();
      return json({ ok: true, gifts: { issued: g.issued, claimed: g.claimed }, organizers: o.results.map(r => ({ date: r.created_at, ...JSON.parse(r.data) })), responses: results.map(r => ({ id: r.id, created_at: r.created_at, ...JSON.parse(r.answers) })) }, 200, origin);
    }

    // ---------- poster judging ----------
    if (url.pathname === "/judge" || url.pathname === "/score") {
      const code = (request.headers.get("X-Judge-Code") || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{6,12}$/.test(code)) return json({ ok: false, error: "Invalid judge code" }, 401, origin);
      const judge = await env.DB.prepare("SELECT code, name, boards FROM judges WHERE code = ?").bind(code).first();
      if (!judge) return json({ ok: false, error: "Invalid judge code" }, 401, origin);
      const boards = JSON.parse(judge.boards);

      if (url.pathname === "/judge" && request.method === "GET") {
        const { results } = await env.DB.prepare("SELECT board, scores, total, comment, updated_at FROM scores WHERE judge_code = ?").bind(code).all();
        return json({ ok: true, name: judge.name, boards, scores: results.map(r => ({ ...r, scores: JSON.parse(r.scores) })) }, 200, origin);
      }
      if (url.pathname === "/score" && request.method === "POST") {
        if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "Origin not allowed" }, 403, origin);
        let b;
        try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
        if (!b || typeof b.board !== "string" || !boards.includes(b.board)) return json({ ok: false, error: "This poster is not assigned to you" }, 403, origin);
        const sc = b.scores;
        if (!sc || typeof sc !== "object" || Array.isArray(sc)) return json({ ok: false, error: "Missing scores" }, 400, origin);
        const keys = Object.keys(sc);
        if (!keys.length || keys.length > 12) return json({ ok: false, error: "Bad criteria" }, 400, origin);
        let total = 0;
        for (const k of keys) {
          if (!/^[a-z_]{1,24}$/.test(k) || !Number.isInteger(sc[k]) || sc[k] < 0 || sc[k] > 100) return json({ ok: false, error: `Bad score: ${k}` }, 400, origin);
          total += sc[k];
        }
        const comment = typeof b.comment === "string" ? b.comment.trim().slice(0, 1000) : "";
        await env.DB.prepare("INSERT INTO scores (judge_code, board, scores, total, comment, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(judge_code, board) DO UPDATE SET scores = excluded.scores, total = excluded.total, comment = excluded.comment, updated_at = excluded.updated_at")
          .bind(code, b.board, JSON.stringify(sc), total, comment, new Date().toISOString()).run();
        return json({ ok: true, total }, 200, origin);
      }
    }

    if (url.pathname === "/poster-results" && request.method === "GET") {
      const auth = request.headers.get("Authorization") || "";
      if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      const j = await env.DB.prepare("SELECT code, name, boards FROM judges ORDER BY name").all();
      const s = await env.DB.prepare("SELECT judge_code, board, scores, total, comment, updated_at FROM scores").all();
      return json({ ok: true,
        judges: j.results.map(r => ({ code: r.code, name: r.name, boards: JSON.parse(r.boards) })),
        scores: s.results.map(r => ({ ...r, scores: JSON.parse(r.scores) })) }, 200, origin);
    }

    // ---------- survey gifts ----------
    if (url.pathname === "/claim" || url.pathname === "/claim-stats") {
      const desk = request.headers.get("X-Desk-Token") || "";
      if (!env.DESK_TOKEN || desk !== env.DESK_TOKEN) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      const stats = async () => {
        const r = await env.DB.prepare("SELECT COUNT(*) AS issued, COUNT(claimed_at) AS claimed FROM claims").first();
        return { issued: r.issued, claimed: r.claimed };
      };
      if (url.pathname === "/claim-stats" && request.method === "GET") return json({ ok: true, ...(await stats()) }, 200, origin);
      if (url.pathname === "/claim" && request.method === "POST") {
        let b;
        try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
        const code = String((b && b.code) || "").trim().toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) return json({ ok: false, error: "Invalid code" }, 400, origin);
        const row = await env.DB.prepare("SELECT code, claimed_at FROM claims WHERE code = ?").bind(code).first();
        if (!row) return json({ ok: false, error: "Unknown code", ...(await stats()) }, 404, origin);
        if (row.claimed_at) return json({ ok: false, already: true, claimed_at: row.claimed_at, ...(await stats()) }, 409, origin);
        const now = new Date().toISOString();
        await env.DB.prepare("UPDATE claims SET claimed_at = ? WHERE code = ? AND claimed_at IS NULL").bind(now, code).run();
        return json({ ok: true, claimed_at: now, ...(await stats()) }, 200, origin);
      }
    }

    // ---------- student staff ----------
    if (url.pathname === "/staff" && request.method === "POST") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "Origin not allowed" }, 403, origin);
      if (Number(request.headers.get("Content-Length") || 0) > 20000) return json({ ok: false, error: "Too large" }, 413, origin);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
      const c = validateStaff(body);
      if (typeof c === "string") return json({ ok: false, error: c }, 400, origin);
      const now = new Date().toISOString();
      const old = await env.DB.prepare("SELECT email, data FROM staff WHERE email = ?").bind(c.email).first();
      if (old) { // keep the shirt hand-out record when a student updates the form
        try { const o = JSON.parse(old.data); if (o.shirt_got) { c.shirt_got = o.shirt_got; c.shirt_at = o.shirt_at; } } catch {}
      }
      await env.DB.prepare("INSERT INTO staff (email, created_at, updated_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data")
        .bind(c.email, now, now, JSON.stringify(c)).run();
      return json({ ok: true, updated: !!old }, 200, origin);
    }
    if (url.pathname === "/staff-shirt" && request.method === "POST") {
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "Origin not allowed" }, 403, origin);
      let b;
      try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
      const email = String((b && b.email) || "").trim().toLowerCase().slice(0, 120);
      const shirt = String((b && b.shirt) || "");
      if (!["XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL"].includes(shirt)) return json({ ok: false, error: "Invalid size" }, 400, origin);
      const row = await env.DB.prepare("SELECT email FROM staff WHERE email = ?").bind(email).first();
      if (!row) return json({ ok: false, error: "Email not found" }, 404, origin);
      await env.DB.prepare("UPDATE staff SET updated_at = ?, data = json_set(data, '$.shirt', ?) WHERE email = ?").bind(new Date().toISOString(), shirt, email).run();
      return json({ ok: true }, 200, origin);
    }
    if (url.pathname === "/staff-pickup" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      const okAdmin = env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
      const okStaff = env.STAFF_TOKEN && auth === `Bearer ${env.STAFF_TOKEN}`;
      if (!okAdmin && !okStaff) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      let b;
      try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
      const email = String((b && b.email) || "").trim().toLowerCase().slice(0, 120);
      const size = b && b.size != null ? String(b.size) : null;
      if (size !== null && !["XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL"].includes(size)) return json({ ok: false, error: "Invalid size" }, 400, origin);
      const row = await env.DB.prepare("SELECT email FROM staff WHERE email = ?").bind(email).first();
      if (!row) return json({ ok: false, error: "Email not found" }, 404, origin);
      const at = size === null ? null : (typeof b.at === "string" && /^\d{4}-\d\d-\d\dT/.test(b.at) ? b.at.slice(0, 30) : new Date().toISOString());
      if (size === null) await env.DB.prepare("UPDATE staff SET data = json_remove(data, '$.shirt_got', '$.shirt_at') WHERE email = ?").bind(email).run();
      else await env.DB.prepare("UPDATE staff SET data = json_set(data, '$.shirt_got', ?, '$.shirt_at', ?) WHERE email = ?").bind(size, at, email).run();
      return json({ ok: true, email, shirt_got: size, shirt_at: at }, 200, origin);
    }
    if (url.pathname === "/lost" && request.method === "GET") {
      // public: open items only, type and date only
      await ensureLost(env);
      const { results } = await env.DB.prepare("SELECT cat, found_at FROM lostfound WHERE claimed_at IS NULL ORDER BY id DESC LIMIT 200").all();
      return json({ ok: true, items: results.map(r => ({ cat: LOST_CATS.includes(r.cat) ? r.cat : "other", found_at: r.found_at })) }, 200, origin);
    }

    if (url.pathname === "/cloak") {
      const auth = request.headers.get("Authorization") || "";
      const okAdmin = env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
      const okStaff = env.STAFF_TOKEN && auth === `Bearer ${env.STAFF_TOKEN}`;
      // CLOAK_TOKEN opens only this endpoint, so cloakroom students never hold a token that reads staff data
      const okCloak = env.CLOAK_TOKEN && auth === `Bearer ${env.CLOAK_TOKEN}`;
      if (!okAdmin && !okStaff && !okCloak) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS cloak_photo (id INTEGER PRIMARY KEY, data TEXT NOT NULL)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS cloak (id INTEGER PRIMARY KEY AUTOINCREMENT, slot TEXT NOT NULL, name TEXT NOT NULL, affil TEXT, kind TEXT, count INTEGER, note TEXT, in_at TEXT NOT NULL, out_at TEXT, out_note TEXT)"),
        env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS cloak_slot_open ON cloak(slot) WHERE out_at IS NULL"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS lostfound (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT NOT NULL, place TEXT, by_name TEXT, found_at TEXT NOT NULL, claimed_at TEXT, claimed_by TEXT)"),
      ]);
      if (request.method === "GET") {
        const pid = Number(url.searchParams.get("photo")) || 0;
        if (pid) {
          const ph = await env.DB.prepare("SELECT data FROM cloak_photo WHERE id = ?").bind(pid).first();
          return json(ph ? { ok: true, id: pid, data: ph.data } : { ok: false, error: "No photo" }, ph ? 200 : 404, origin);
        }
        const { results: items } = await env.DB.prepare("SELECT c.*, CASE WHEN p.id IS NULL THEN 0 ELSE 1 END AS has_photo FROM cloak c LEFT JOIN cloak_photo p ON p.id = c.id ORDER BY c.id DESC LIMIT 3000").all();
        await ensureLost(env);
        const { results: found } = await env.DB.prepare("SELECT * FROM lostfound ORDER BY id DESC LIMIT 500").all();
        return json({ ok: true, items, found }, 200, origin);
      }
      if (request.method !== "POST") return json({ ok: false, error: "Not found" }, 404, origin);
      let b;
      try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
      const txt = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
      const now = new Date().toISOString();
      const id = Number(b && b.id) || 0;
      switch (b && b.action) {
        case "in": {
          const slot = txt(b.slot, 12).toUpperCase(), name = txt(b.name, 120);
          const photo = typeof b.photo === "string" && b.photo.startsWith("data:image/jpeg;base64,") && b.photo.length <= 700000 ? b.photo : "";
          if (!/^[A-Z]{1,2}\d{1,3}$/.test(slot)) return json({ ok: false, error: "Bad card number" }, 400, origin);
          if (!name && !photo) return json({ ok: false, error: "Missing photo or name" }, 400, origin);
          const count = Math.max(1, Math.min(20, Number(b.count) || 1));
          try {
            const r = await env.DB.prepare("INSERT INTO cloak (slot, name, affil, kind, count, note, in_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
              .bind(slot, name, txt(b.affil, 160), txt(b.kind, 30), count, txt(b.note, 300), now).run();
            const newId = r.meta.last_row_id;
            if (photo) await env.DB.prepare("INSERT OR REPLACE INTO cloak_photo (id, data) VALUES (?, ?)").bind(newId, photo).run();
            return json({ ok: true, id: newId, slot, in_at: now, has_photo: photo ? 1 : 0 }, 200, origin);
          } catch (e) {
            if (String(e).includes("UNIQUE")) return json({ ok: false, error: "Slot taken" }, 409, origin);
            throw e;
          }
        }
        case "out":
          await env.DB.prepare("UPDATE cloak SET out_at = ?, out_note = ? WHERE id = ? AND out_at IS NULL").bind(now, txt(b.note, 200), id).run();
          return json({ ok: true, id, out_at: now }, 200, origin);
        case "reopen":
          try { await env.DB.prepare("UPDATE cloak SET out_at = NULL, out_note = NULL WHERE id = ?").bind(id).run(); }
          catch (e) { if (String(e).includes("UNIQUE")) return json({ ok: false, error: "Slot taken" }, 409, origin); throw e; }
          return json({ ok: true, id }, 200, origin);
        case "remove":
          await env.DB.batch([env.DB.prepare("DELETE FROM cloak WHERE id = ?").bind(id), env.DB.prepare("DELETE FROM cloak_photo WHERE id = ?").bind(id)]);
          return json({ ok: true, id }, 200, origin);
        case "found": {
          const what = txt(b.what, 200);
          if (!what) return json({ ok: false, error: "Missing item" }, 400, origin);
          await ensureLost(env);
          const cat = LOST_CATS.includes(b.cat) ? b.cat : "other";
          const r = await env.DB.prepare("INSERT INTO lostfound (what, place, by_name, found_at, cat) VALUES (?, ?, ?, ?, ?)").bind(what, txt(b.place, 120), txt(b.by, 80), now, cat).run();
          return json({ ok: true, id: r.meta.last_row_id }, 200, origin);
        }
        case "claimed":
          await env.DB.prepare("UPDATE lostfound SET claimed_at = ?, claimed_by = ? WHERE id = ?").bind(now, txt(b.who, 120), id).run();
          return json({ ok: true, id }, 200, origin);
        case "unclaim":
          await env.DB.prepare("UPDATE lostfound SET claimed_at = NULL, claimed_by = NULL WHERE id = ?").bind(id).run();
          return json({ ok: true, id }, 200, origin);
        default:
          return json({ ok: false, error: "Unknown action" }, 400, origin);
      }
    }
    if (["/roster", "/my-roster", "/my-answer", "/board"].includes(url.pathname)) {
      await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS roster_doc (id INTEGER PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS roster_ans (email TEXT NOT NULL, slot TEXT NOT NULL, answer TEXT NOT NULL, note TEXT, at TEXT NOT NULL, PRIMARY KEY (email, slot))"),
      ]);
      const doc = async () => { const r = await env.DB.prepare("SELECT data, updated_at, published_at FROM roster_doc WHERE id = 1").first(); return r ? { ...JSON.parse(r.data), updated_at: r.updated_at, published_at: r.published_at } : null; };
      if (url.pathname === "/board" && request.method === "GET") {
        // Public view of the published roster: nicknames and answers only, keyed by a number instead of the email.
        const d = await doc();
        if (!d || !d.published) return json({ ok: true, published: false }, 200, origin);
        const { results: all } = await env.DB.prepare("SELECT email, data FROM staff ORDER BY created_at").all();
        const id = {}, people = [];
        all.forEach((r, i) => { let x = {}; try { x = JSON.parse(r.data); } catch {} id[r.email] = i; people.push(x.nick || String(x.name || "").split(" ")[0] || "?"); });
        const assign = {};
        for (const [slot, st] of Object.entries(d.assign || {})) {
          assign[slot] = {};
          for (const [k, l] of Object.entries(st || {})) assign[slot][k] = (Array.isArray(l) ? l : []).filter(e => e in id).map(e => id[e]);
        }
        const { results: ans } = await env.DB.prepare("SELECT email, slot, answer FROM roster_ans").all();
        const answers = ans.filter(a => a.email in id).map(a => ({ p: id[a.email], slot: a.slot, answer: a.answer }));
        return json({ ok: true, published: true, people, assign, answers, updated_at: d.published_at || d.updated_at }, 200, origin);
      }
      if (url.pathname === "/roster") {
        const auth = request.headers.get("Authorization") || "";
        const okAdmin = env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
        const okStaff = env.STAFF_TOKEN && auth === `Bearer ${env.STAFF_TOKEN}`;
        if (!okAdmin && !okStaff) return json({ ok: false, error: "Unauthorized" }, 401, origin);
        if (request.method === "GET") {
          const { results } = await env.DB.prepare("SELECT email, slot, answer, note, at FROM roster_ans").all();
          return json({ ok: true, doc: await doc(), answers: results }, 200, origin);
        }
        if (request.method === "POST") {
          if (Number(request.headers.get("Content-Length") || 0) > 300000) return json({ ok: false, error: "Too large" }, 413, origin);
          let b;
          try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
          if (!b || typeof b.assign !== "object" || Array.isArray(b.assign)) return json({ ok: false, error: "Missing assign" }, 400, origin);
          const now = new Date().toISOString();
          const data = JSON.stringify({ assign: b.assign, exclude: Array.isArray(b.exclude) ? b.exclude : [], published: !!b.published });
          await env.DB.prepare("INSERT INTO roster_doc (id, data, updated_at, published_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, published_at = COALESCE(excluded.published_at, roster_doc.published_at)")
            .bind(data, now, b.published ? now : null).run();
          return json({ ok: true, updated_at: now }, 200, origin);
        }
      }
      if (request.method !== "POST") return json({ ok: false, error: "Not found" }, 404, origin);
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "Origin not allowed" }, 403, origin);
      let b;
      try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, origin); }
      const email = String((b && b.email) || "").trim().toLowerCase().slice(0, 120);
      const pin = String((b && b.pin) || "").replace(/\D/g, "");
      const me = await env.DB.prepare("SELECT data FROM staff WHERE email = ?").bind(email).first();
      const meData = me ? JSON.parse(me.data) : null;
      const digits = meData ? String(meData.phone || "").replace(/\D/g, "") : "";
      if (!meData || pin.length !== 4 || digits.slice(-4) !== pin) return json({ ok: false, error: "Email or digits do not match" }, 401, origin);
      if (url.pathname === "/my-answer") {
        const slot = String(b.slot || "");
        const answer = String(b.answer || "");
        if (!/^d\d\d_(am|pm|ev)$/.test(slot) || !["yes", "no"].includes(answer)) return json({ ok: false, error: "Invalid answer" }, 400, origin);
        const note = typeof b.note === "string" ? b.note.trim().slice(0, 300) : null;
        const at = new Date().toISOString();
        await env.DB.prepare("INSERT INTO roster_ans (email, slot, answer, note, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(email, slot) DO UPDATE SET answer = excluded.answer, note = excluded.note, at = excluded.at")
          .bind(email, slot, answer, note, at).run();
        return json({ ok: true, slot, answer, at }, 200, origin);
      }
      const d = await doc();
      const name = meData.nick || meData.name;
      if (!d || !d.published) return json({ ok: true, published: false, name }, 200, origin);
      const { results: all } = await env.DB.prepare("SELECT email, data FROM staff").all();
      const who = {};
      for (const r of all) { try { const x = JSON.parse(r.data); who[r.email] = x.nick ? `${x.nick} (${x.name})` : x.name; } catch {} }
      const shifts = [];
      for (const [slot, st] of Object.entries(d.assign || {})) {
        for (const [station, list] of Object.entries(st || {})) {
          if (Array.isArray(list) && list.includes(email)) shifts.push({ slot, station, partners: list.filter(e => e !== email).map(e => who[e] || "") });
        }
      }
      const { results: ans } = await env.DB.prepare("SELECT slot, answer, note, at FROM roster_ans WHERE email = ?").bind(email).all();
      return json({ ok: true, published: true, name, shifts, answers: ans, updated_at: d.published_at || d.updated_at }, 200, origin);
    }
    if (url.pathname === "/staff-edit" && request.method === "POST") {
      // ADMIN_TOKEN only: fix a student's name or nickname
      const auth = request.headers.get("Authorization") || "";
      if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Bad JSON" }, 400, origin); }
      const email = String(b.email || "").trim().toLowerCase();
      const name = String(b.name || "").trim().slice(0, 120);
      const nick = String(b.nick || "").trim().slice(0, 60);
      if (!email || !name) return json({ ok: false, error: "Name is required" }, 400, origin);
      const row = await env.DB.prepare("SELECT data FROM staff WHERE lower(email) = ?").bind(email).first();
      if (!row) return json({ ok: false, error: "Not found" }, 404, origin);
      const d = JSON.parse(row.data); d.name = name; d.nick = nick;
      await env.DB.prepare("UPDATE staff SET data = ?, updated_at = ? WHERE lower(email) = ?").bind(JSON.stringify(d), new Date().toISOString(), email).run();
      return json({ ok: true, staff: d }, 200, origin);
    }
    if (url.pathname === "/staff-list" && request.method === "GET") {
      // ADMIN_TOKEN, or STAFF_TOKEN for team members who should see only the staff list
      const auth = request.headers.get("Authorization") || "";
      const okAdmin = env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
      const okStaff = env.STAFF_TOKEN && auth === `Bearer ${env.STAFF_TOKEN}`;
      if (!okAdmin && !okStaff) return json({ ok: false, error: "Unauthorized" }, 401, origin);
      const { results } = await env.DB.prepare("SELECT email, created_at, updated_at, data FROM staff ORDER BY created_at").all();
      return json({ ok: true, staff: results.map(r => ({ ...JSON.parse(r.data), created_at: r.created_at, updated_at: r.updated_at })) }, 200, origin);
    }

    return json({ ok: false, error: "Not found" }, 404, origin);
  },
};
