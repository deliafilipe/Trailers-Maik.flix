/* =========================================================
   Maik.Flix — PONTE SEGURA (Cloudflare Worker)

   Para quê: a versão site (GitHub Pages / Media Station X) roda em
   https e o servidor IPTV costuma estar em http e sem CORS, então o
   navegador bloqueia tudo ("Falha de rede"). Esta ponte busca no
   servidor IPTV e devolve em https. As TVs com o app instalado não
   precisam dela.

   Camadas de segurança:
     1. Só quem entrou com a conta Google do Maik.Flix (Supabase) recebe
        um tíquete; o tíquete é assinado (HMAC-SHA256) e vence em 24 h.
     2. Lista de e-mails autorizados (ALLOWED_EMAILS): só quem está nela
        usa a sua ponte e a sua cota do Cloudflare. Vazia = ninguém entra.
     3. Tíquete só é emitido para páginas do Maik.Flix (ALLOWED_ORIGINS).
     4. Endereços de vídeo de dentro das listas HLS são reescritos com
        assinatura própria (não dá para trocar o destino).
     5. Bloqueia rede interna (localhost, 10.x, 192.168.x, ...), e confere
        de novo a cada redirecionamento; só http/https, só GET/HEAD; nada
        de cookies ou cabeçalhos repassados.
     6. Opcional: ALLOWED_HOSTS limita a quais servidores IPTV a ponte vai.
     7. Limite de pedidos por endereço de internet no login da ponte.
     8. Nada é gravado: a ponte não guarda usuário, senha nem endereços.

   Variáveis (Settings → Variables and Secrets):
     TICKET_SECRET   (Secret, obrigatório) texto aleatório longo (40+ caracteres)
     ALLOWED_EMAILS  (obrigatório) e-mails Google autorizados, separados por
                     vírgula. Um * libera qualquer conta (não recomendado).
     ALLOWED_HOSTS   (opcional) hosts do IPTV, separados por vírgula
     ALLOWED_ORIGINS (opcional) padrão: https://deliafilipe.github.io
     SUPABASE_URL / SUPABASE_KEY (opcionais) padrão: o projeto do Maik.Flix

   PONTE DE CASA (quando o provedor IPTV bloqueia datacenters):
     o mesmo código roda no celular (proxy/casa.mjs, Termux), que se
     registra aqui (/registrar, assinado com TICKET_SECRET) e passa a
     receber os pedidos /p e /s. O celular confere tíquete e assinatura
     de novo antes de buscar no IPTV pela internet de casa.
     Precisa de um KV ligado ao Worker com o nome PONTE_KV.

   Também roda no Deno Deploy (as variáveis vêm de Deno.env).
   ========================================================= */

const DEF = {
  SUPABASE_URL: "https://titaxncpdzztpewuoacl.supabase.co",
  SUPABASE_KEY: "sb_publishable_W9sooeSKntQAphJxGBE6Cg_wMrOJ2gz",
  ALLOWED_ORIGINS: "https://deliafilipe.github.io",
};
const TICKET_TTL = 24 * 3600;        // segundos
const SIGNED_TTL = 24 * 3600;        // endereços de dentro das listas HLS
const PLAYLIST_MAX = 2 * 1024 * 1024; // lista HLS maior que isso passa sem reescrever

function cfg(env, k) {
  const v = env && env[k];
  if (v != null && v !== "") return String(v);
  try { if (globalThis.Deno) { const d = Deno.env.get(k); if (d) return d; } } catch (e) {}
  return DEF[k] || "";
}
function list(env, k) {
  return cfg(env, k).split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/* ---------- base64url ---------- */
const enc = new TextEncoder();
const dec = new TextDecoder();
function b64uBytes(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uStr(str) { return b64uBytes(enc.encode(str)); }
function unb64u(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function unb64uStr(s) { return dec.decode(unb64u(s)); }

/* ---------- HMAC ---------- */
const KEYS = new Map();
async function hkey(env) {
  const secret = cfg(env, "TICKET_SECRET");
  if (!secret || secret.length < 24) throw new HttpError(500, "A ponte não está configurada (falta TICKET_SECRET com 24+ caracteres).");
  let k = KEYS.get(secret);
  if (!k) {
    k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    KEYS.set(secret, k);
  }
  return k;
}
async function sign(env, msg) {
  return b64uBytes(new Uint8Array(await crypto.subtle.sign("HMAC", await hkey(env), enc.encode(msg))));
}
async function verify(env, msg, sig) {
  let bytes;
  try { bytes = unb64u(sig); } catch (e) { return false; }
  return crypto.subtle.verify("HMAC", await hkey(env), bytes, enc.encode(msg)); // comparação em tempo constante
}

/* ---------- limite de pedidos (por endereço de internet, em cada servidor do Cloudflare) ---------- */
const HITS = new Map();
function limit(req, what, max) {
  const ip = req.headers.get("CF-Connecting-IP") || "", now = Date.now(), k = what + "|" + ip;
  if (!ip) return;
  if (HITS.size > 5000) HITS.clear();
  let h = HITS.get(k);
  if (!h || now - h.t > 60000) { h = { t: now, n: 0 }; HITS.set(k, h); }
  if (++h.n > max) throw new HttpError(429, "Muitos pedidos seguidos. Espere um minuto e tente de novo.");
}

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

/* ---------- CORS / cabeçalhos ---------- */
function allowedOrigin(env, req) {
  const o = req.headers.get("Origin");
  if (!o) return "";
  return list(env, "ALLOWED_ORIGINS").indexOf(o.toLowerCase()) >= 0 ? o : "";
}
function baseHeaders(env, req, extra) {
  const h = new Headers(extra || {});
  const o = allowedOrigin(env, req);
  if (o) {
    h.set("Access-Control-Allow-Origin", o);
    h.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type");
  }
  h.append("Vary", "Origin");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Content-Security-Policy", "default-src 'none'; sandbox");
  h.set("Cache-Control", "no-store");
  return h;
}
function json(env, req, status, body) {
  return new Response(JSON.stringify(body), { status, headers: baseHeaders(env, req, { "Content-Type": "application/json; charset=utf-8" }) });
}

/* ---------- 1) tíquete ---------- */
async function issueTicket(req, env) {
  if (req.method !== "POST") throw new HttpError(405, "Use POST.");
  if (!allowedOrigin(env, req)) throw new HttpError(403, "Origem não autorizada.");
  limit(req, "ticket", 20);
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("Authorization") || "");
  if (!m) throw new HttpError(401, "Entre com sua conta para usar a ponte.");

  const supa = cfg(env, "SUPABASE_URL").replace(/\/+$/, "");
  const r = await fetch(supa + "/auth/v1/user", {
    headers: { apikey: cfg(env, "SUPABASE_KEY"), Authorization: "Bearer " + m[1] },
  });
  if (r.status === 401 || r.status === 403) throw new HttpError(401, "Sessão expirada. Entre de novo.");
  if (!r.ok) throw new HttpError(502, "Não consegui confirmar sua conta agora.");
  const user = await r.json();
  if (!user || !user.id) throw new HttpError(401, "Conta inválida.");

  // fechada por padrão: sem ALLOWED_EMAILS ninguém entra ("*" libera qualquer conta de propósito)
  const emails = list(env, "ALLOWED_EMAILS");
  const email = String(user.email || "").toLowerCase();
  const meta = user.app_metadata || {}, provs = [].concat(meta.providers || [], meta.provider || []);
  if (!emails.length) throw new HttpError(403, "A ponte ainda não tem ninguém autorizado: preencha ALLOWED_EMAILS no Cloudflare.");
  if (provs.indexOf("google") < 0) throw new HttpError(403, "Entre com a conta Google para usar a ponte.");
  if (emails.indexOf("*") < 0 && (!email || emails.indexOf(email) < 0)) throw new HttpError(403, "Esta conta não tem permissão para usar a ponte.");

  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL;
  const uid = b64uStr(user.id);
  const t = uid + "." + exp + "." + (await sign(env, "t|" + uid + "|" + exp));
  return json(env, req, 200, { t, exp: exp * 1000 });
}
async function checkTicket(env, t) {
  const p = String(t || "").split(".");
  if (p.length !== 3 || !/^\d+$/.test(p[1])) return false;
  if (+p[1] < Date.now() / 1000) return false;
  return verify(env, "t|" + p[0] + "|" + p[1], p[2]);
}

/* ---------- destino ---------- */
function isPrivateHost(h) {
  h = h.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || /\.(localhost|local|internal|lan|home|intranet)$/.test(h)) return true;
  if (h === "metadata.google.internal") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = +v4[1], b = +v4[2];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.indexOf(":") >= 0) return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89a-f]/.test(h) || /^ff/.test(h) || /^::ffff:/.test(h) || /^64:ff9b:/.test(h);
  return false;
}
function isIpHost(h) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.indexOf(":") >= 0 || /^\[/.test(h); }
function parseTarget(raw, env, checkHosts) {
  let u;
  try { u = new URL(raw); } catch (e) { throw new HttpError(400, "Endereço inválido."); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new HttpError(400, "Só http/https.");
  if (u.username || u.password) throw new HttpError(400, "Endereço inválido.");
  if (isPrivateHost(u.hostname)) throw new HttpError(403, "Destino não permitido.");
  if (checkHosts) {
    const hosts = list(env, "ALLOWED_HOSTS");
    if (hosts.length && hosts.indexOf(u.hostname.toLowerCase()) < 0) throw new HttpError(403, "Servidor IPTV não autorizado na ponte (ALLOWED_HOSTS).");
  }
  return u;
}
const PASS = ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"];   // só estes cabeçalhos passam
const ON_CLOUDFLARE = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

/* ---------- 2) buscar no IPTV ---------- */
async function relay(req, env, target) {
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Só leitura.");
  if (ON_CLOUDFLARE && isIpHost(target.hostname)) {
    throw new HttpError(502, "O servidor IPTV é um endereço IP e o Cloudflare não acessa IP direto. Use o nome do servidor (domínio) ou publique a ponte no Deno Deploy.");
  }
  const h = new Headers();
  const range = req.headers.get("Range");
  if (range) h.set("Range", range);
  h.set("User-Agent", req.headers.get("User-Agent") || "Mozilla/5.0");
  h.set("Accept", req.headers.get("Accept") || "*/*");

  // redirecionamento à mão: cada novo destino passa pelas mesmas regras (nada de cair na rede de casa)
  let up, cur = target;
  for (let hop = 0; ; hop++) {
    try {
      up = await fetch(cur.toString(), { method: req.method, headers: h, redirect: "manual" });
    } catch (e) {
      throw new HttpError(502, "O servidor IPTV não respondeu.");
    }
    const loc = up.status >= 300 && up.status < 400 && up.headers.get("Location");
    if (!loc) break;
    try { if (up.body) await up.body.cancel(); } catch (e) {}
    if (hop >= 5) throw new HttpError(502, "O servidor IPTV redirecionou vezes demais.");
    let next;
    try { next = new URL(loc, cur).toString(); } catch (e) { throw new HttpError(502, "O servidor IPTV mandou um endereço inválido."); }
    cur = parseTarget(next, env, false);
    if (ON_CLOUDFLARE && isIpHost(cur.hostname)) throw new HttpError(502, "O servidor IPTV redireciona para um endereço IP e o Cloudflare não acessa IP direto. Use a ponte de casa.");
  }

  const finalUrl = cur.toString();
  const ct = up.headers.get("Content-Type") || "";
  const path = new URL(finalUrl).pathname;
  const len = +(up.headers.get("Content-Length") || 0);
  const maybeHls = req.method === "GET" && up.ok && !/get\.php$/i.test(path) &&
    (/\.m3u8$/i.test(path) || /mpegurl/i.test(ct)) && (!len || len <= PLAYLIST_MAX);

  if (maybeHls) {
    const text = await up.text();
    const body = /#EXT-X-/.test(text) ? await rewriteHls(env, text, finalUrl) : text;
    return new Response(body, { status: up.status, headers: baseHeaders(env, req, { "Content-Type": ct || "application/vnd.apple.mpegurl" }) });
  }

  const out = baseHeaders(env, req);
  PASS.forEach((k) => { const v = up.headers.get(k); if (v) out.set(k, v); });
  return new Response(req.method === "HEAD" ? null : up.body, { status: up.status, headers: out });
}

/* ---------- 3) listas HLS: cada endereço vira um link assinado da ponte ---------- */
let SELF = "";
const TUNNEL_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;

/* ---------- 4) ponte de casa ---------- */
let HOME = { url: "", at: 0 };
async function homeOrigin(env) {
  if (!env || !env.PONTE_KV) return "";
  if (Date.now() - HOME.at < 30000) return HOME.url;     // evita ler o KV a cada pedaço de vídeo
  try { HOME.url = (await env.PONTE_KV.get("casa")) || ""; } catch (e) { HOME.url = ""; }
  HOME.at = Date.now();
  return HOME.url;
}
async function registerHome(req, env) {
  if (req.method !== "POST") throw new HttpError(405, "Use POST.");
  limit(req, "registrar", 10);
  if (!env || !env.PONTE_KV) throw new HttpError(500, "Falta ligar um KV com o nome PONTE_KV ao Worker.");
  let b = null;
  try { b = await req.json(); } catch (e) {}
  if (!b || typeof b.url !== "string" || !/^\d+$/.test(String(b.ts)) || typeof b.sig !== "string") throw new HttpError(400, "Pedido inválido.");
  if (Math.abs(Date.now() / 1000 - +b.ts) > 300) throw new HttpError(401, "Relógio do celular errado ou pedido antigo.");
  if (b.url !== "" && !TUNNEL_RE.test(b.url)) throw new HttpError(400, "Endereço de túnel inválido.");
  if (!(await verify(env, "r|" + b.url + "|" + b.ts, b.sig))) throw new HttpError(401, "Assinatura inválida (TICKET_SECRET diferente?).");
  if (b.url) await env.PONTE_KV.put("casa", b.url, { expirationTtl: 3600 });
  else await env.PONTE_KV.delete("casa");
  HOME = { url: b.url, at: Date.now() };
  return json(env, req, 200, { ok: true });
}
async function toHome(env, req, home, url) {
  const h = new Headers();
  ["Range", "User-Agent", "Accept", "Origin"].forEach((k) => { const v = req.headers.get(k); if (v) h.set(k, v); });
  let r;
  try {
    r = await fetch(home + url.pathname + url.search, { method: req.method, headers: h, redirect: "manual" });
  } catch (e) {
    throw new HttpError(502, "A ponte de casa (celular) está desligada ou sem internet.");
  }
  if (r.status === 530 || r.status === 1033) throw new HttpError(502, "A ponte de casa (celular) está desligada ou sem internet.");
  if (r.status >= 300 && r.status < 400) throw new HttpError(502, "A ponte de casa respondeu de um jeito inesperado.");
  const out = baseHeaders(env, req);
  PASS.forEach((k) => { const v = r.headers.get(k); if (v) out.set(k, v); });
  return new Response(req.method === "HEAD" ? null : r.body, { status: r.status, headers: out });
}
async function signedUrl(env, abs) {
  const e = Math.floor(Date.now() / 1000) + SIGNED_TTL;
  const s = await sign(env, "s|" + abs + "|" + e);
  return SELF + "/s/" + b64uStr(abs) + "?e=" + e + "&s=" + s;
}
async function rewriteHls(env, text, base) {
  const lines = text.split(/\r?\n/), out = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) { out.push(line); continue; }
    if (t[0] === "#") {
      const m = /URI="([^"]+)"/.exec(t);
      if (m) {
        const abs = new URL(m[1], base).toString();
        out.push(line.replace(m[0], 'URI="' + (await signedUrl(env, abs)) + '"'));
      } else out.push(line);
      continue;
    }
    out.push(await signedUrl(env, new URL(t, base).toString()));
  }
  return out.join("\n");
}

/* ---------- roteador ---------- */
async function handle(req, env) {
  const url = new URL(req.url);
  SELF = cfg(env, "SELF_URL").replace(/\/+$/, "") || url.origin;   // no celular: o endereço do Worker

  if (req.method === "OPTIONS") {
    const h = baseHeaders(env, req, {
      "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
      "Access-Control-Max-Age": "86400",
    });
    return new Response(null, { status: 204, headers: h });
  }

  if (url.pathname === "/" || url.pathname === "/saude") {
    await hkey(env); // confere se o segredo existe
    return json(env, req, 200, { ok: true, app: "Maik.Flix ponte", emails: list(env, "ALLOWED_EMAILS").length > 0,
      kv: !!(env && env.PONTE_KV), casa: !!(await homeOrigin(env)) });
  }

  if (url.pathname === "/ticket") return issueTicket(req, env);
  if (url.pathname === "/registrar") return registerHome(req, env);

  let m = /^\/p\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  if (m) {
    if (!(await checkTicket(env, url.searchParams.get("t")))) throw new HttpError(401, "Tíquete inválido ou vencido.");
    const home = await homeOrigin(env);
    if (home) return toHome(env, req, home, url);
    return relay(req, env, parseTarget(unb64uStr(m[1]), env, true));
  }

  m = /^\/s\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  if (m) {
    const target = unb64uStr(m[1]), e = url.searchParams.get("e") || "";
    if (!/^\d+$/.test(e) || +e < Date.now() / 1000) throw new HttpError(401, "Link vencido.");
    if (!(await verify(env, "s|" + target + "|" + e, url.searchParams.get("s") || ""))) throw new HttpError(401, "Assinatura inválida.");
    const home = await homeOrigin(env);
    if (home) return toHome(env, req, home, url);
    return relay(req, env, parseTarget(target, env, false));
  }

  throw new HttpError(404, "Não encontrado.");
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      const st = e instanceof HttpError ? e.status : 500;
      return json(env, req, st, { erro: e instanceof HttpError ? e.message : "Erro interno da ponte." });
    }
  },
};
