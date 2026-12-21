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
   só busca endereços da internet, nunca aparelhos da rede de casa;
   o segredo fica em ~/.maikflix-ponte.json, só com permissão do dono.

   Uso:  node casa.mjs
   ========================================================= */
import http from "node:http";
import dns from "node:dns";
import net from "node:net";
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

/* ---------- nunca buscar nada na rede de casa ----------
   O nome do servidor é conferido no momento da conexão: se ele apontar para
   o roteador, a TV, câmeras ou o próprio celular, a conexão nem começa. */
const LOCAL = new net.BlockList();
for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) LOCAL.addSubnet(a, n, "ipv4");
for (const [a, n] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) LOCAL.addSubnet(a, n, "ipv6");
function ehLocal(ip) {
  const m = /^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/i.exec(ip);       // IPv4 dentro de IPv6 (redes só com IPv6)
  if (m) { const a = parseInt(m[1] || "0", 16), b = parseInt(m[2], 16); ip = [a >> 8, a & 255, b >> 8, b & 255].join("."); }
  return LOCAL.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
}
const lookupOriginal = dns.lookup;
dns.lookup = function (host, opts, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  if (typeof opts === "number") opts = { family: opts };
  if (net.isIP(host)) return lookupOriginal(host, opts || {}, cb);      // endereço IP escrito já é barrado no worker.js
  lookupOriginal(host, opts || {}, (err, addr, fam) => {
    if (err) return cb(err);
    const ips = Array.isArray(addr) ? addr.map((x) => x.address) : [addr];
    if (ips.some(ehLocal)) return cb(Object.assign(new Error("endereço da rede de casa não permitido"), { code: "EPERM" }));
    cb(null, addr, fam);
  });
};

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
      // aqui só chegam vídeos e listas já autorizados pelo Worker; o resto (tíquete, registro) é só no Worker
      if (!/^\/[ps]\//.test(req.url || "")) { res.writeHead(404, { "Content-Type": "application/json" }); res.end('{"erro":"Não encontrado."}'); return; }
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
if (!process.env.MF_PONTE && process.env.PREFIX) {
  console.log("\nA ponte não se atualiza mais sozinha a cada início. Para instalar a versão nova do comando, rode uma vez:\n" +
    "  curl -fsSL https://raw.githubusercontent.com/deliafilipe/Trailers-Maik.flix/main/proxy/termux.sh | bash\n");
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { log("Desligando…"); await t.parar(); process.exit(0); });
