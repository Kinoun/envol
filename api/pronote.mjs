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

// Pronote 2026 ends its start-up script with "Start ({...});} catch", where Pawnote 1.6.2 expects
// "Start ({...})} catch": without that ";" Pawnote can read the session again. Same request as Pawnote's own fetcher.
const fetcher = async req => {
  const r = await fetch(req.url.href, { redirect: req.redirect ?? "follow", headers: req.headers ?? {}, method: req.method ?? "GET", body: req.content });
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

const num = v => (v && v.kind === 0 && Number.isFinite(v.points) ? v.points : null); // GradeKind 0 = vraie note
const iso = d => (d instanceof Date ? d.toISOString() : null);
const safe = async p => { try { return await p; } catch { return null; } };

async function collect(session) {
  const res = session.userResource;
  const tabs = res.tabs;
  const out = {
    student: { name: res.name, className: res.className || "", establishment: res.establishmentName || "" },
    lessons: [], assignments: [], periods: [], absences: 0, delays: 0, holidays: []
  };
  out.holidays = (session.instance.holidays || []).map(h => ({ name: h.name, start: iso(h.startDate), end: iso(h.endDate) }));

  const now = new Date();
  const monday = new Date(now); monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const in3w = new Date(monday); in3w.setDate(in3w.getDate() + 21);

  if (tabs.has(pronote.TabLocation.Timetable)) {
    const tt = await safe(pronote.timetableFromIntervals(session, monday, in3w));
    if (tt) {
      pronote.parseTimetable(session, tt, { withCanceledClasses: true, withPlannedClasses: true, withSuperposedCanceledClasses: false });
      out.lessons = tt.classes.filter(c => c.is === "lesson").map(c => ({
        start: iso(c.startDate), end: iso(c.endDate), subject: c.subject?.name || c.status || "Cours",
        color: c.backgroundColor || null, teachers: c.teacherNames || [], rooms: c.classrooms || [],
        canceled: !!c.canceled, test: !!c.test, status: c.status || ""
      }));
    }
  }

  if (tabs.has(pronote.TabLocation.Assignments)) {
    const from = new Date(now); from.setHours(0, 0, 0, 0);
    const list = await safe(pronote.assignmentsFromIntervals(session, from, in3w));
    out.assignments = (list || []).map(a => ({
      id: a.id, subject: a.subject?.name || "", color: a.backgroundColor || null,
      text: String(a.description || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim(),
      due: iso(a.deadline), done: !!a.done, minutes: a.length || null
    }));
  }

  const gradesTab = tabs.get(pronote.TabLocation.Grades);
  if (gradesTab) {
    for (const period of gradesTab.periods) {
      const ov = await safe(pronote.gradesOverview(session, period));
      if (!ov) continue;
      out.periods.push({
        name: period.name, start: iso(period.startDate), end: iso(period.endDate),
        isDefault: gradesTab.defaultPeriod?.id === period.id,
        overall: num(ov.overallAverage), classOverall: num(ov.classAverage),
        subjects: ov.subjectsAverages.map(s => ({ name: s.subject.name, color: s.backgroundColor || null, student: num(s.student), classAvg: num(s.class_average), outOf: num(s.outOf) ?? 20 })),
        grades: ov.grades.filter(g => num(g.value) !== null).map(g => ({
          subject: g.subject.name, title: g.comment || "Évaluation", value: num(g.value), outOf: num(g.outOf) ?? 20,
          coef: g.coefficient ?? 1, date: iso(g.date), classAvg: num(g.average), isBonus: !!g.isBonus, isOptional: !!g.isOptional
        }))
      });
    }
  }

  const nbTab = tabs.get(pronote.TabLocation.Notebook);
  if (nbTab?.defaultPeriod) {
    const nb = await safe(pronote.notebook(session, nbTab.defaultPeriod));
    if (nb) { out.absences = nb.absences.length; out.delays = nb.delays.length; }
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "Méthode non autorisée." });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const { action, url, username, password, token, deviceUUID, qr, pin } = body || {};

  // QR code login: works for every school, including those that only allow login through an ENT.
  if (action === "qr") {
    const okQr = qr && typeof qr === "object" && typeof qr.url === "string" && typeof qr.jeton === "string" && typeof qr.login === "string";
    if (!okQr || !pronoteBase(qr.url)) return json(res, 400, { error: "Ce QR code n'est pas un QR code Pronote." });
    if (!/^\d{4}$/.test(String(pin || ""))) return json(res, 400, { error: "Le code doit faire 4 chiffres." });
    if (!/^[\w-]{8,64}$/.test(String(deviceUUID || ""))) return json(res, 400, { error: "Identifiant d'appareil manquant." });
    try {
      const session = pronote.createSessionHandle(fetcher);
      const refresh = await pronote.loginQrCode(session, { deviceUUID, pin: String(pin), qr: { url: qr.url, jeton: qr.jeton, login: qr.login } });
      const data = await collect(session);
      return json(res, 200, { refresh: { url: refresh.url, username: refresh.username, token: refresh.token, navigatorIdentifier: refresh.navigatorIdentifier }, data, syncedAt: new Date().toISOString() });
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
    if (action === "login") {
      if (!password || typeof password !== "string") return json(res, 400, { error: "Mot de passe manquant." });
      refresh = await pronote.loginCredentials(session, { url: base, kind: pronote.AccountKind.STUDENT, username, password, deviceUUID });
    } else if (action === "sync") {
      if (!token || typeof token !== "string") return json(res, 400, { error: "Jeton manquant." });
      refresh = await pronote.loginToken(session, { url: base, kind: pronote.AccountKind.STUDENT, username, token, deviceUUID });
    } else {
      return json(res, 400, { error: "Action inconnue." });
    }
    const data = await collect(session);
    return json(res, 200, {
      refresh: { url: refresh.url, username: refresh.username, token: refresh.token, navigatorIdentifier: refresh.navigatorIdentifier },
      data, syncedAt: new Date().toISOString()
    });
  } catch (e) {
    const { status, message, code } = explain(e);
    console.error("pronote", action, code); // never logs credentials or tokens
    if (action === "login" && code === "PageUnavailableError")
      return json(res, 403, { error: "La connexion directe avec identifiant et mot de passe n'a pas marché : ton établissement passe peut-être par un ENT. Essaie plutôt avec le QR code Pronote.", code: "DirectLoginDisabled" });
    return json(res, status, { error: message, code });
  }
}
