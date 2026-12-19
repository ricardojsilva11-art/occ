// occ-api — sincronização da app OC Diário
// Cloudflare Worker com base de dados D1 ligada como "DB".
// Cada pessoa é identificada só pelo hash do seu código pessoal: o código nunca é guardado.
//
// Segurança:
// - CORS só para a app (GitHub Pages); variável ORIGENS acrescenta outras origens, separadas por vírgulas.
// - Por endereço IP e por dia: no máximo NOVOS_POR_DIA códigos novos (por omissão 10) e 20 códigos inválidos.
//   Quem tenta adivinhar códigos cria "contas novas" a cada tentativa, por isso fica travado depressa.
// - Cada código guarda no máximo MAX_DOCS documentos (por omissão 5000) de até 250 KB cada.

const ORIGENS_BASE = ["https://ricardojsilva11-art.github.io"];
const SEG = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};
const MAX_CORPO = 30 * 1024 * 1024;
const FALHAS_POR_DIA = 20;

function cors(req, env) {
  const lista = String(env.ORIGENS || "").split(",").map((s) => s.trim()).filter(Boolean).concat(ORIGENS_BASE);
  const o = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": lista.includes(o) ? o : lista[0],
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

const json = (h, o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...h, ...SEG, "Content-Type": "application/json" } });

async function sha256(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const diaUTC = () => new Date().toISOString().slice(0, 10);

let preparado = false;
async function preparar(env) {
  if (preparado) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS limites (ip TEXT NOT NULL, dia TEXT NOT NULL, novos INTEGER NOT NULL DEFAULT 0, falhas INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip, dia))"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS desconhecidos (ip TEXT NOT NULL, dia TEXT NOT NULL, uid TEXT NOT NULL, PRIMARY KEY (ip, dia, uid))"
    ),
  ]);
  preparado = true;
}

async function lerLimites(env, ip) {
  const r = await env.DB.prepare("SELECT novos, falhas FROM limites WHERE ip = ?1 AND dia = ?2").bind(ip, diaUTC()).first();
  return r || { novos: 0, falhas: 0 };
}

async function somar(env, ip, campo) {
  // campo vem só de dentro do código ("novos" ou "falhas")
  await env.DB.prepare(
    `INSERT INTO limites (ip, dia, ${campo}) VALUES (?1, ?2, 1)
     ON CONFLICT (ip, dia) DO UPDATE SET ${campo} = ${campo} + 1`
  ).bind(ip, diaUTC()).run();
  // limpeza ocasional de dias antigos
  if (Math.random() < 0.02) await env.DB.batch([
    env.DB.prepare("DELETE FROM limites WHERE dia < ?1").bind(diaUTC()),
    env.DB.prepare("DELETE FROM desconhecidos WHERE dia < ?1").bind(diaUTC()),
  ]);
}

// Código sem dados no servidor: conta como falha só a primeira vez que este IP o usa hoje.
// Assim, uma pessoa nova que sincroniza várias vezes com o seu código vazio não é bloqueada,
// mas quem experimenta muitos códigos diferentes fica travado ao fim de FALHAS_POR_DIA.
async function codigoDesconhecido(env, ip, uid) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO desconhecidos (ip, dia, uid) VALUES (?1, ?2, ?3)").bind(ip, diaUTC(), uid).run();
  if (r.meta && r.meta.changes) await somar(env, ip, "falhas");
}

export default {
  async fetch(req, env) {
    const h = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    const url = new URL(req.url);

    if (url.pathname === "/" || url.pathname === "/health") return json(h, { ok: true, app: "occ-api" });
    if (Number(req.headers.get("Content-Length") || 0) > MAX_CORPO) return json(h, { error: "pedido demasiado grande" }, 413);

    await preparar(env);
    const ip = req.headers.get("CF-Connecting-IP") || "desconhecido";
    const lim = await lerLimites(env, ip);
    if (lim.falhas >= FALHAS_POR_DIA) return json(h, { error: "demasiadas tentativas, tenta amanhã" }, 429);

    const key = (req.headers.get("X-Key") || "").trim();
    if (key.length < 10 || key.length > 200) {
      await somar(env, ip, "falhas");
      return json(h, { error: "código inválido" }, 401);
    }
    const uid = await sha256(key + "|occ-v1");

    if (url.pathname === "/sync" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json(h, { error: "pedido inválido" }, 400); }

      // código novo (sem dados no servidor)?
      const existe = await env.DB.prepare("SELECT 1 AS x FROM docs WHERE uid = ?1 LIMIT 1").bind(uid).first();
      const docs = Array.isArray(body.docs) ? body.docs.slice(0, 1000) : [];
      if (!existe && docs.length) {
        const maxNovos = Number(env.NOVOS_POR_DIA) || 10;
        if (lim.novos >= maxNovos) return json(h, { error: "limite de códigos novos atingido hoje neste endereço" }, 429);
        await somar(env, ip, "novos");
      } else if (!existe) {
        // código sem dados e sem nada para gravar: pode ser alguém a adivinhar
        await codigoDesconhecido(env, ip, uid);
      }

      const now = Date.now();
      const stmts = [];
      for (const d of docs) {
        if (!d || typeof d.id !== "string" || !/^[\w.:-]{1,64}$/.test(d.id)) continue;
        const data = JSON.stringify(d.data ?? null);
        if (data.length > 250000) continue;
        const updated = Number(d.updated) || now;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO docs (uid, id, data, updated, srv) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (uid, id) DO UPDATE SET data = excluded.data, updated = excluded.updated, srv = excluded.srv
             WHERE excluded.updated >= docs.updated`
          ).bind(uid, d.id, data, updated, now)
        );
      }
      if (stmts.length && existe) {
        const maxDocs = Number(env.MAX_DOCS) || 5000;
        const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM docs WHERE uid = ?1").bind(uid).first();
        if ((c?.n || 0) >= maxDocs) return json(h, { error: "limite de armazenamento atingido" }, 413);
      }
      for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

      const since = Number(body.since) || 0;
      const { results } = await env.DB.prepare(
        "SELECT id, data, updated FROM docs WHERE uid = ?1 AND srv > ?2"
      ).bind(uid, since).all();

      return json(h, {
        now,
        docs: results.map((r) => ({ id: r.id, data: JSON.parse(r.data), updated: r.updated })),
      });
    }

    return json(h, { error: "não encontrado" }, 404);
  },
};
