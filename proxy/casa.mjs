#!/usr/bin/env node
/* =========================================================
   Maik.Flix — PONTE DE CASA (Termux no celular, ou qualquer PC com Node 18+)

   Para quando o provedor IPTV bloqueia o Cloudflare: o mesmo código
   da ponte (worker.js) roda aqui e busca no IPTV pela internet de casa.
   Um túnel gratuito do Cloudflare (cloudflared) dá um endereço https
   temporário, que este programa registra no Worker (assinado com o
   TICKET_SECRET). O app continua usando só o endereço fixo do Worker.

   Segurança: só escuta em 127.0.0.1 (nada aberto na rede de casa);
   cada pedido é conferido de novo aqui (tíquete ou assinatura);
   o segredo fica em ~/.maikflix-ponte.json, só com permissão do dono.

   Uso:  node casa.mjs
   ========================================================= */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import ponte from "./worker.js";

const WORKER_PADRAO = "https://maikflix-ponte.filipe-delia1.workers.dev";
const PORTA = 8787;
const ARQ = path.join(os.homedir(), ".maikflix-ponte.json");

function log(...a) { console.log(new Date().toLocaleTimeString("pt-BR"), ...a); }

async function configurar() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(ARQ, "utf8")); } catch (e) {}
  if (process.argv.includes("--reconfigurar")) c = {};
  if (!c.secret || !c.worker) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log("\nPrimeira vez: configure a ponte de casa do Maik.Flix.\n");
    c.secret = (await rl.question("Cole o TICKET_SECRET (o mesmo do Cloudflare): ")).trim();
    c.worker = (await rl.question("Endereço do Worker [" + WORKER_PADRAO + "]: ")).trim() || WORKER_PADRAO;
    rl.close();
    if (c.secret.length < 24) { console.error("O TICKET_SECRET precisa ter 24+ caracteres."); process.exit(1); }
    fs.writeFileSync(ARQ, JSON.stringify(c), { mode: 0o600 });
    log("Configuração salva em", ARQ);
  }
  c.worker = c.worker.replace(/\/+$/, "");
  return c;
}

/* ---------- servidor local (só 127.0.0.1) ---------- */
function servidor(env) {
  const srv = http.createServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const r = await ponte.fetch(new Request("http://127.0.0.1:" + PORTA + req.url, { method: req.method, headers }), env);
      const out = {};
      r.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(r.status, out);
      if (!r.body) return res.end();
      const body = Readable.fromWeb(r.body);
      res.on("close", () => body.destroy());        // quem assistia fechou: para de baixar do IPTV
      body.on("error", () => res.destroy());
      body.pipe(res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end('{"erro":"Erro na ponte de casa."}');
    }
  });
  srv.listen(PORTA, "127.0.0.1", () => log("Ponte local ouvindo em 127.0.0.1:" + PORTA));
  return srv;
}

/* ---------- registro no Worker ---------- */
async function assinar(secret, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
  return Buffer.from(sig).toString("base64url");
}
async function registrar(c, url) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = await assinar(c.secret, "r|" + url + "|" + ts);
  try {
    const r = await fetch(c.worker + "/registrar", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, ts, sig }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { log(url ? "Registrado no Worker: " + url : "Saída registrada no Worker."); return true; }
    log("O Worker recusou o registro:", j.erro || "HTTP " + r.status);
  } catch (e) {
    log("Não consegui falar com o Worker:", e.message);
  }
  return false;
}

/* ---------- túnel (cloudflared) ---------- */
function tunel(c) {
  let atual = "", timer = null, filho = null;
  function iniciar() {
    log("Abrindo o túnel do Cloudflare…");
    filho = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:" + PORTA], { stdio: ["ignore", "pipe", "pipe"] });
    filho.on("error", (e) => {
      if (e.code === "ENOENT") { console.error("\nNão achei o cloudflared. No Termux: pkg install cloudflared\n"); process.exit(1); }
      log("Erro no túnel:", e.message);
    });
    const ler = (d) => {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(d));
      if (m && m[0] !== atual) {
        atual = m[0];
        // o endereço novo demora uns segundos para funcionar
        setTimeout(() => registrar(c, atual), 8000);
        clearInterval(timer);
        timer = setInterval(() => registrar(c, atual), 10 * 60000);   // renova (o registro vence em 1 h)
      }
    };
    filho.stdout.on("data", ler);
    filho.stderr.on("data", ler);
    filho.on("exit", (code) => {
      log("O túnel caiu (código " + code + "). Reabrindo em 5 s…");
      atual = ""; clearInterval(timer);
      setTimeout(iniciar, 5000);
    });
  }
  iniciar();
  return { parar: async () => { clearInterval(timer); if (filho) filho.removeAllListeners("exit"), filho.kill(); await registrar(c, ""); } };
}

const c = await configurar();
const env = { TICKET_SECRET: c.secret, SELF_URL: c.worker };
servidor(env);
const t = tunel(c);
log("Deixe esta tela aberta. Para sair: Ctrl+C.");
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { log("Desligando…"); await t.parar(); process.exit(0); });
