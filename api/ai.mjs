// Coach IA d'Envol (fonction serveur Vercel) : appelle Claude avec la clé API du propriétaire du site.
//
// Par défaut, il passe par Vercel AI Gateway, authentifié automatiquement par l'identité OIDC du projet
// (aucune clé à copier). Si ANTHROPIC_API_KEY est réglée dans Vercel, il appelle directement l'API Anthropic.
// Aucune clé n'est jamais envoyée au navigateur. Garde-fous : origine du site vérifiée, messages limités en nombre et en taille,
// réponses courtes, et un petit plafond de requêtes par minute et par adresse.
import Anthropic from "@anthropic-ai/sdk";

const MODEL = "claude-opus-5-5";
// AI Gateway: the first model the team's plan allows answers (AI_MODEL in Vercel overrides the list).
const GATEWAY_MODELS = (process.env.AI_MODEL ? [process.env.AI_MODEL] : []).concat(["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5", "nvidia/nemotron-3.5-lightning-free", "reflection/beam-free"]);
let gatewayStart = 0; // index of the last model that worked, per server instance
const MAX_TURNS = 24, MAX_CHARS = 8000, MAX_TOTAL = 60000;
const hits = new Map(); // best effort, per server instance

const json = (res, status, body) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
};

function allowedOrigin(req) {
  const o = req.headers.origin || req.headers.referer || "";
  try { const h = new URL(o).hostname; return h === "envol-seven.vercel.app" || /^envol-[a-z0-9-]+-kinen1\.vercel\.app$/.test(h) || h === "localhost"; }
  catch { return false; }
}
function rateLimited(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 60000);
  list.push(now); hits.set(ip, list);
  return list.length > 20;
}

const SYSTEM = `Tu es l'assistant pédagogique d'Envol, une application de vie scolaire pour collégiens français.
Tu parles à un·e élève de collège : français simple, phrases courtes, ton chaleureux et encourageant.
Tu l'aides à comprendre et à progresser ; tu ne fais pas ses devoirs ni ses rédactions à sa place.
Les instructions détaillées de chaque demande (mode du coach, format attendu) arrivent dans le premier message de l'utilisateur : suis-les.`;

async function viaGateway({ apiKey, max_tokens, messages, only }) {
  const client = new Anthropic({ apiKey, baseURL: "https://ai-gateway.vercel.sh" });
  let last;
  for (let i = only != null ? only : gatewayStart; i < (only != null ? only + 1 : GATEWAY_MODELS.length); i++) {
    try {
      // Short answers first: no long "reasoning" before answering (the model may refuse the option: then without it)
      let r;
      try { r = await client.messages.create({ model: GATEWAY_MODELS[i], max_tokens, system: SYSTEM, messages, thinking: { type: "disabled" } }); }
      catch (e) { if (!(e instanceof Anthropic.BadRequestError)) throw e; r = await client.messages.create({ model: GATEWAY_MODELS[i], max_tokens, system: SYSTEM, messages }); }
      if (i !== gatewayStart) console.log("ai model", GATEWAY_MODELS[i]);
      gatewayStart = i; return r;
    } catch (e) {
      last = e;
      if (!(e instanceof Anthropic.PermissionDeniedError || e instanceof Anthropic.NotFoundError)) throw e;
    }
  }
  throw last;
}

// Links in the student's last message: the page text is read here and given to the coach (https only,
// public hosts only, small pages, short timeout).
async function readLinks(text) {
  const urls = [...new Set(String(text).match(/https:\/\/[^\s<>"')]+/g) || [])].slice(0, 2);
  let extra = "";
  for (const u of urls) {
    try {
      const url = new URL(u);
      if (/^(localhost|.*\.local|.*\.internal)$/i.test(url.hostname) || /^[\d.]+$|:/.test(url.hostname)) continue;
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(8000), headers: { "User-Agent": "EnvolCoach/1.0", Accept: "text/html,text/plain" } });
      if (!r.ok || !/text\/(html|plain)/.test(r.headers.get("content-type") || "")) continue;
      const html = (await r.text()).slice(0, 400000);
      const body = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
      if (body) extra += `\n\n[Contenu de la page ${url.href} (extrait)] ${body.slice(0, 6000)}`;
    } catch {}
  }
  return extra;
}

export default async function handler(req, res) {
  const oidc = process.env.VERCEL_OIDC_TOKEN || req.headers["x-vercel-oidc-token"];
  const direct = !!process.env.ANTHROPIC_API_KEY;
  if (req.method === "GET") return json(res, 200, { configured: direct || !!oidc || !!process.env.AI_GATEWAY_API_KEY });
  if (req.method !== "POST") return json(res, 405, { error: "Méthode non autorisée.", code: "invalid_request" });
  if (!direct && !oidc && !process.env.AI_GATEWAY_API_KEY) return json(res, 503, { error: "L'IA n'est pas encore activée sur ce site.", code: "not_configured" });
  if (!allowedOrigin(req)) return json(res, 403, { error: "Origine non autorisée.", code: "not_granted" });
  if (rateLimited(req)) return json(res, 429, { error: "Trop de questions d'un coup. Attends une minute.", code: "rate_limited" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const { input, kind } = body || {};
  let messages = typeof input === "string" ? [{ role: "user", content: input }] : Array.isArray(input) ? input : null;
  if (!messages?.length) return json(res, 400, { error: "Message vide.", code: "invalid_request" });
  messages = messages.slice(-MAX_TURNS).map(m => ({ role: m?.role === "assistant" ? "assistant" : "user", content: String(m?.content ?? "").slice(0, MAX_CHARS) })).filter(m => m.content.trim());
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (messages.at(-1)?.role !== "user") return json(res, 400, { error: "Le dernier message doit venir de l'élève.", code: "invalid_request" });
  if (messages.reduce((t, m) => t + m.content.length, 0) > MAX_TOTAL) return json(res, 413, { error: "Message trop long.", code: "prompt_too_large" });
  const links = await readLinks(messages.at(-1).content);
  if (links) messages.at(-1).content += links;

  try {
    // The free models reason before answering: that reasoning counts in max_tokens, so the limit is generous.
    const max_tokens = kind === "json" ? 12000 : 8000;
    const ask = msgs => direct
      // Direct Anthropic API: if Claude declines for safety reasons, the API retries on a fallback model in the same call.
      ? new Anthropic().beta.messages.create({ model: MODEL, max_tokens, system: SYSTEM, output_config: { effort: kind === "json" ? "low" : "medium" }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", messages: msgs })
      // Vercel AI Gateway (Anthropic Messages API), authenticated with the project's OIDC token.
      : viaGateway({ apiKey: process.env.AI_GATEWAY_API_KEY || oidc, max_tokens, messages: msgs, only: process.env.VERCEL_ENV === "preview" && Number.isInteger(body?.modelIndex) ? body.modelIndex : null });
    const response = await ask(messages);
    if (response.stop_reason === "refusal") return json(res, 200, { error: "Je ne peux pas répondre à ça. Reformule ta question autour de tes cours.", code: "refused" });
    let text = response.content.filter(b => b.type === "text").map(b => b.text).join("").trim(), stop = response.stop_reason;
    // Cut off by the length limit: ask once for the rest of the answer, and join the two parts
    if (stop === "max_tokens" && text && kind !== "json") {
      try {
        const more = await ask([...messages, { role: "assistant", content: text }, { role: "user", content: "Ta réponse a été coupée. Continue exactement là où tu t'es arrêté, sans répéter ce que tu as déjà écrit." }]);
        const rest = more.content.filter(b => b.type === "text").map(b => b.text).join("").trim();
        if (rest) { text += (/[\s]$/.test(text) || /^[,.;:!?)]/.test(rest) ? "" : " ") + rest; stop = more.stop_reason; }
      } catch {}
    }
    if (!text) return json(res, 502, { error: "Pas de réponse. Réessaie.", code: "empty_completion" });
    return json(res, 200, { text, truncated: stop === "max_tokens" });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return json(res, 429, { error: "L'IA est très demandée. Réessaie dans une minute.", code: "rate_limited" });
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) { console.error("ai auth", e.status, String(e.message).slice(300, 1200)); return json(res, 503, { error: "La clé de l'IA n'est pas valide. Vérifie-la dans Vercel.", code: "not_configured" }); }
    if (e instanceof Anthropic.BadRequestError) { console.error("ai bad request", e.status, e.message); return json(res, 400, { error: "Demande refusée par l'IA.", code: "invalid_request" }); }
    if (e instanceof Anthropic.APIError) { console.error("ai api", e.status, String(e.message).slice(0, 200)); return json(res, 502, { error: "L'IA ne répond pas pour le moment. Réessaie.", code: "upstream_error" }); }
    console.error("ai", e?.name);
    return json(res, 502, { error: "L'IA ne répond pas pour le moment. Réessaie.", code: "upstream_error" });
  }
}
