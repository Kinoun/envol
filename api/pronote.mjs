// Passerelle Pronote d'Envol (fonction serveur Vercel).
//
// Elle se connecte à l'instance Pronote de l'élève avec Pawnote LTS (@blockshub/pawnote-lts, la version maintenue de Pawnote utilisée par Papillon),
// récupère ses données et les renvoie au navigateur dans un format simple.
//
// Sécurité :
// - le mot de passe n'est utilisé qu'une fois, pour la première connexion, et n'est jamais stocké ni journalisé ;
// - Pronote renvoie alors un jeton de reconnexion lié à l'appareil ; c'est lui que le navigateur garde
//   et renvoie ensuite (action "sync"), et il change à chaque connexion ;
// - cette fonction ne garde rien entre deux appels.
import * as pronote from "@blockshub/pawnote-lts";

// Pronote sends Paris local times: read them as Paris time, not as the server's UTC.
process.env.TZ = "Europe/Paris";

// Pronote 2026 ends its start-up script with "Start ({...});} catch", where Pawnote 1.6.2 expects
// "Start ({...})} catch": without that ";" Pawnote can read the session again. Same request as Pawnote's own fetcher.
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 PRONOTE Mobile APP Version/2.0.11";
const fetcher = async req => {
  // PRONOTE checks that every request comes from its mobile app (same User-Agent as Papillon).
  const headers = { ...(req.headers instanceof Headers ? Object.fromEntries(req.headers) : req.headers || {}), "User-Agent": MOBILE_UA };
  const method = req.method ?? "GET";
  const r = await fetch(req.url.href, { redirect: req.redirect ?? "follow", headers, method, body: method !== "GET" ? req.content : undefined, signal: AbortSignal.timeout(25000) });
  let content = await r.text();
  if (content.includes("Start")) content = content.replace(/(Start\s*\([^)]*\))\s*;\s*\}\s*catch/g, "$1}catch");
  return { status: r.status, content, headers: r.headers };
};

const json = (res, status, body) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
};

// Only https Pronote instances; strips the page part ("eleve.html", query…) to get the base URL.
function pronoteBase(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(u.hostname)) return null;
  return pronote.cleanURL(u.origin + u.pathname.replace(/\/[^/]*\.html.*$/, "/"));
}

const ERRORS = [
  ["BadCredentialsError", 401, "Identifiant ou mot de passe incorrect."],
  ["AccountDisabledError", 403, "Ce compte Pronote est désactivé."],
  ["AccessDeniedError", 403, "Pronote refuse l'accès à ce compte."],
  ["SuspendedIPError", 429, "Pronote a bloqué temporairement les connexions. Réessaie plus tard."],
  ["RateLimitedError", 429, "Trop de tentatives. Attends quelques minutes."],
  ["SecurityError", 409, "Ton établissement demande une double authentification (code PIN ou appareil). Ce n'est pas encore géré par Envol."],
  ["PageUnavailableError", 502, "La page Pronote est introuvable. Vérifie l'adresse Pronote de ton établissement."],
  ["BusyPageError", 503, "Pronote est occupé. Réessaie dans un instant."],
  ["SessionExpiredError", 401, "La session Pronote a expiré. Reconnecte-toi."],
  ["UnreachableError", 502, "Le serveur Pronote ne répond pas."]
];
function explain(e) {
  for (const [name, status, message] of ERRORS) if (e?.name === name || e?.constructor?.name === name) return { status, message, code: name };
  return { status: 500, message: "La connexion à Pronote a échoué. Vérifie l'adresse et réessaie.", code: "Unknown" };
}

// "Absent, counts 0" and "not handed in, counts 0" grades: worth 0 in the average
const ZERO_KINDS = [pronote.GradeKind.AbsentZero, pronote.GradeKind.UnreturnedZero];
const num = v => (v && v.kind === 0 && Number.isFinite(v.points) ? v.points : null); // GradeKind 0 = vraie note
const iso = d => (d instanceof Date && !isNaN(d) ? d.toISOString() : null);
const pause = ms => new Promise(r => setTimeout(r, ms));
const text = html => String(html || "")
  .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

// Every request goes through here: one at a time, with a short pause, and a failure in one
// section never stops the others (it is reported in `errors` instead).
async function step(out, label, fn) {
  try { const v = await fn(); await pause(150); return v; }
  catch (e) { out.errors.push(`${label}: ${e?.name || "Error"}`); await pause(300); return null; }
}

// Account kinds Envol supports: student (collège, lycée, BTS/prépa), parent, teacher.
const KINDS = { student: pronote.AccountKind.STUDENT, parent: pronote.AccountKind.PARENT, teacher: pronote.AccountKind.TEACHER };
const kindName = k => Object.keys(KINDS).find(n => KINDS[n] === k) || "student";

async function collect(session, child = 0) {
  // Parents: one "resource" per child; the chosen child's data is collected
  const resources = session.user?.resources || [];
  if (resources.length > 1 && Number.isInteger(child) && resources[child]) session.userResource = resources[child];
  const res = session.userResource;
  const tabs = res.tabs;
  const auth = session.user?.authorizations || {};
  const out = {
    student: { name: res.name, className: res.className || "", establishment: res.establishmentName || "" },
    lessons: [], assignments: [], periods: [], discussions: [], news: [], menu: null,
    absences: 0, delays: 0, punishments: 0, holidays: [], weeks: [], errors: [],
    account: { kind: kindName(session.information?.accountKind), user: session.user?.name || res.name, children: resources.map(r => ({ name: r.name, className: r.className || "" })), child: Math.max(0, resources.indexOf(res)) }
  };
  out.debug = { tabs: [...tabs.keys()], firstMonday: iso(session.instance.firstMonday), firstDate: iso(session.instance.firstDate), lastDate: iso(session.instance.lastDate), weeksTried: [], canReadDiscussions: auth.canReadDiscussions };
  out.holidays = (session.instance.holidays || []).map(h => ({ name: h.name, start: iso(h.startDate), end: iso(h.endDate) }));

  const now = new Date();
  const monday = new Date(now); monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

  const timetable = async () => {
  // Timetable: week by week (last week to 3 weeks ahead), every kind of slot, canceled ones included.
  {
    const seen = new Set();
    for (let w = -1; w <= 3; w++) {
      const weekStart = addDays(monday, 7 * w);
      const wn = pronote.translateToWeekNumber(weekStart, session.instance.firstMonday);
      out.debug.weeksTried.push(wn);
      if (wn < 1 || wn > 62) continue;
      const tt = await step(out, `edt semaine ${wn}`, () => pronote.timetableFromWeek(session, wn));
      if (!tt) continue;
      try { pronote.parseTimetable(session, tt, { withCanceledClasses: true, withPlannedClasses: true, withSuperposedCanceledClasses: true }); }
      catch (e) { out.errors.push(`edt semaine ${wn} (lecture): ${e?.name || "Error"}`); continue; }
      out.weeks.push(iso(weekStart));
      for (const c of tt.classes) {
        const key = `${c.id}|${iso(c.startDate)}`;
        if (seen.has(key)) continue; seen.add(key);
        const base = { start: iso(c.startDate), end: iso(c.endDate), color: c.backgroundColor || null, notes: c.notes || "" };
        if (c.is === "lesson") out.lessons.push({ ...base, kind: "lesson", subject: c.subject?.name || c.status || "Cours", teachers: c.teacherNames || [], rooms: c.classrooms || [], groups: c.groupNames || [], canceled: !!c.canceled, exempted: !!c.exempted, test: !!c.test, status: c.status || "" });
        else if (c.is === "activity") out.lessons.push({ ...base, kind: "activity", subject: c.title || "Activité", teachers: c.attendants || [], rooms: c.resourceValue ? [c.resourceValue] : [], canceled: false, test: false, status: "" });
        else if (c.is === "detention") out.lessons.push({ ...base, kind: "detention", subject: c.title || "Retenue", teachers: c.teacherNames || [], rooms: c.classrooms || [], canceled: false, test: false, status: "Retenue" });
      }
    }
    out.lessons.sort((a, b) => (a.start < b.start ? -1 : 1));
  }

  };
  // Parents: Pronote may refuse the timetable (and then closes the session), so it comes last for them
  if (out.account.kind !== "parent") await timetable();
  // Homework: from last week to 4 weeks ahead.
  {
    const list = await step(out, "devoirs", () => pronote.assignmentsFromIntervals(session, addDays(monday, -7), addDays(monday, 35)));
    out.assignments = (list || []).map(a => ({
      id: a.id, subject: a.subject?.name || "", color: a.backgroundColor || null,
      text: text(a.description), due: iso(a.deadline), done: !!a.done, minutes: a.length || null
    }));
  }

  // Grades: every period, with Pronote's own averages.
  const gradesTab = tabs.get(pronote.TabLocation.Grades);
  if (gradesTab) {
    for (const period of gradesTab.periods) {
      const ov = await step(out, `notes ${period.name}`, () => pronote.gradesOverview(session, period));
      if (!ov) continue;
      out.periods.push({
        id: period.id, name: period.name, start: iso(period.startDate), end: iso(period.endDate),
        isDefault: gradesTab.defaultPeriod?.id === period.id,
        overall: num(ov.overallAverage), classOverall: num(ov.classAverage),
        subjects: ov.subjectsAverages.map(s => ({ id: s.subject.id, name: s.subject.name, color: s.backgroundColor || null, student: num(s.student), classAvg: num(s.class_average), max: num(s.max), min: num(s.min), outOf: num(s.outOf) ?? 20 })),
        grades: ov.grades.map(g => ({ g, v: num(g.value) ?? (ZERO_KINDS.includes(g.value?.kind) ? 0 : null) })).filter(x => x.v !== null).map(({ g, v }) => ({
          subject: g.subject.name, subjectId: g.subject.id, title: g.comment || "Évaluation", value: v, outOf: num(g.outOf) ?? 20, zero: v === 0 && num(g.value) === null,
          coef: g.coefficient ?? 1, date: iso(g.date), classAvg: num(g.average), max: num(g.max), min: num(g.min),
          isBonus: !!g.isBonus, isOptional: !!g.isOptional
        }))
      });
    }
  }

  // School life: absences, delays, punishments.
  const nbTab = tabs.get(pronote.TabLocation.Notebook);
  if (nbTab?.defaultPeriod) {
    const nb = await step(out, "vie scolaire", () => pronote.notebook(session, nbTab.defaultPeriod));
    if (nb) { out.absences = nb.absences.length; out.delays = nb.delays.length; out.punishments = nb.punishments.length; }
  }

  // Messages: the 25 most recent discussions, read without marking them as read.
  if (auth.canReadDiscussions !== false) {
    const d = await step(out, "messagerie", () => pronote.discussions(session));
    const items = (d?.items || []).slice().sort((a, b) => b.date - a.date).slice(0, 25);
    let i = 0;
    for (const disc of items) {
      const m = await step(out, "message", () => pronote.discussionMessages(session, disc, false));
      out.discussions.push({
        id: `d${i++}`, ref: disc.participantsMessageID, subject: disc.subject || "(sans objet)", creator: disc.creator || disc.recipientName || "",
        date: iso(disc.date), unread: disc.numberOfMessagesUnread || 0, closed: !!disc.closed,
        messages: (m?.sents || []).map(x => ({ author: x.author?.name || null, date: iso(x.creationDate), content: text(x.content).slice(0, 6000), files: (x.files || []).map(f => f.name).filter(Boolean) }))
          .sort((a, b) => (a.date < b.date ? -1 : 1))
      });
    }
  }

  // People the student can write to (teachers), for new messages
  if (out.account.kind !== "teacher") {
    const list = await step(out, "destinataires", () => pronote.newDiscussionRecipients(session, pronote.EntityKind.Teacher));
    out.recipients = (list || []).map(r => ({ id: r.id, name: r.name, subjects: (r.subjects || []).map(x => x.name).filter(Boolean), principal: !!r.isPrincipal }));
  }

  // News and canteen menu.
  {
    const n = await step(out, "actualités", () => pronote.news(session));
    out.news = (n?.items || []).filter(x => x.is === "information").slice(0, 15).map(x => ({ title: x.title || "Information", author: x.author || "", date: iso(x.startDate), content: text(x.content).slice(0, 3000) }));
  }
  {
    const day = session.instance.nextBusinessDay || now;
    const wm = await step(out, "cantine", () => pronote.menus(session, day));
    const menu = wm?.days?.find(x => x.lunch) || null;
    if (menu) {
      const names = a => (a || []).map(f => f.name).filter(Boolean).join(", ");
      out.menu = { date: iso(menu.date), entry: names(menu.lunch.entry), main: names(menu.lunch.main), side: names(menu.lunch.side), cheese: names(menu.lunch.fromage), dessert: names(menu.lunch.dessert) };
    }
  }
  if (out.account.kind === "parent") await timetable();
  return out;
}

// Pronote hands out a new reconnection token at every login and the old one stops working. The new token is
// sent to the browser first, on its own line, before the slow data collection: if the page is closed or
// reloaded during the collection, the student keeps a valid token and never has to scan a QR code again.
async function streamResult(res, refresh, session, child, work) {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.write(JSON.stringify({ refresh: { url: refresh.url, username: refresh.username, token: refresh.token, navigatorIdentifier: refresh.navigatorIdentifier, kind: kindName(refresh.kind ?? session.information?.accountKind) } }) + "\n");
  try {
    if (work) { await work(); return res.end(JSON.stringify({ ok: true }) + "\n"); }
    const data = await collect(session, child);
    res.end(JSON.stringify({ data, syncedAt: new Date().toISOString() }) + "\n");
  } catch (e) {
    const { message, code } = explain(e);
    console.error("pronote collect", code, String(e?.message || "").slice(0, 160));
    res.end(JSON.stringify({ error: message, code }) + "\n");
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "Méthode non autorisée." });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const { action, url, username, password, token, deviceUUID, qr, pin, navigatorIdentifier, kind, child } = body || {};
  const accountKind = KINDS[kind] ?? KINDS.student;

  // QR code login: works for every school, including those that only allow login through an ENT.
  if (action === "qr") {
    const okQr = qr && typeof qr === "object" && typeof qr.url === "string" && typeof qr.jeton === "string" && typeof qr.login === "string";
    if (!okQr || !pronoteBase(qr.url)) return json(res, 400, { error: "Ce QR code n'est pas un QR code Pronote." });
    if (!/^\d{4}$/.test(String(pin || ""))) return json(res, 400, { error: "Le code doit faire 4 chiffres." });
    if (!/^[\w-]{8,64}$/.test(String(deviceUUID || ""))) return json(res, 400, { error: "Identifiant d'appareil manquant." });
    try {
      const session = pronote.createSessionHandle(fetcher);
      const refresh = await pronote.loginQrCode(session, { deviceUUID, pin: String(pin), qr: { url: qr.url, jeton: qr.jeton, login: qr.login } });
      return await streamResult(res, refresh, session, child);
    } catch (e) {
      const { status, code } = explain(e);
      console.error("pronote", action, code);
      const message = code === "BadCredentialsError" ? "Code à 4 chiffres incorrect, ou QR code expiré. Génère un nouveau QR code et réessaie." : explain(e).message;
      return json(res, status, { error: message, code });
    }
  }

  const base = pronoteBase(url);
  if (!base) return json(res, 400, { error: "Adresse Pronote invalide. Elle commence par https:// et finit souvent par /pronote/." });

  try {
    if (action === "instance") {
      const info = await pronote.instance(base, fetcher);
      return json(res, 200, { url: base, name: info.name, version: info.version, usesENT: !!info.casURL });
    }
    if (!/^[\w-]{8,64}$/.test(String(deviceUUID || ""))) return json(res, 400, { error: "Identifiant d'appareil manquant." });
    if (!username || typeof username !== "string") return json(res, 400, { error: "Identifiant manquant." });

    const session = pronote.createSessionHandle(fetcher);
    let refresh;
    if (action === "login" || (action === "send" && password && !token)) {
      if (!password || typeof password !== "string") return json(res, 400, { error: "Mot de passe manquant." });
      refresh = await pronote.loginCredentials(session, { url: base, kind: accountKind, username, password, deviceUUID });
    } else if (action === "sync" || action === "send") {
      if (!token || typeof token !== "string") return json(res, 400, { error: "Jeton manquant." });
      refresh = await pronote.loginToken(session, { url: base, kind: accountKind, username, token, deviceUUID, ...(typeof navigatorIdentifier === "string" && navigatorIdentifier ? { navigatorIdentifier } : {}) });
    } else {
      return json(res, 400, { error: "Action inconnue." });
    }
    if (action === "send") {
      // Send a message: a reply in an existing discussion (ref), or a new discussion to teachers (to + subject)
      // PRONOTE ids change at every login: people are matched by name, discussions by subject and date
      const { ref, refSubject, refDate, to, toNames, subject, content } = body;
      const msg = String(content || "").trim().slice(0, 5000);
      if (!msg) return json(res, 400, { error: "Message vide." });
      return await streamResult(res, refresh, session, child, async () => {
        if (ref) {
          const d = await pronote.discussions(session);
          const items = d?.items || [];
          const disc = items.find(x => x.participantsMessageID === ref) || items.find(x => (x.subject || "(sans objet)") === refSubject && iso(x.date) === refDate) || items.find(x => (x.subject || "(sans objet)") === refSubject);
          if (!disc) throw Object.assign(new Error("discussion"), { name: "DiscussionNotFound" });
          await pronote.discussionSendMessage(session, disc, msg);
        } else {
          const ids = Array.isArray(to) ? to.map(String) : [], names = Array.isArray(toNames) ? toNames.map(String) : [];
          const list = await pronote.newDiscussionRecipients(session, pronote.EntityKind.Teacher);
          const rec = list.filter(r => ids.includes(r.id) || names.includes(r.name));
          if (!rec.length) throw Object.assign(new Error("recipients"), { name: "NoRecipient" });
          await pronote.newDiscussion(session, String(subject || "").trim().slice(0, 120) || "(sans objet)", msg, rec);
        }
      });
    }
    return await streamResult(res, refresh, session, child);
  } catch (e) {
    const { status, message, code } = explain(e);
    console.error("pronote", action, code, String(e?.message || "").slice(0, 160)); // never logs credentials or tokens
    if (action === "login" && code === "PageUnavailableError")
      return json(res, 403, { error: "La connexion directe avec identifiant et mot de passe n'a pas marché : ton établissement passe peut-être par un ENT. Essaie plutôt avec le QR code Pronote.", code: "DirectLoginDisabled" });
    return json(res, status, { error: message, code });
  }
}
