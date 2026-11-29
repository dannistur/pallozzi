// Agenda Eduardo Pallozzi — servidor no Cloudflare (Worker + D1).
// Guarda a agenda inteira de cada professor na nuvem, com login por celular + PIN de 6 números.
// Ligação esperada: DB (D1).
// Variáveis: ORIGENS (sites que podem usar a API), CELULARES (celulares liberados, só números, separados por vírgula).

const DIAS_SESSAO = 365;
const ITER = 50000; // PBKDF2: ~7 ms de CPU no plano grátis
const MAX_ESTADO = 3 * 1024 * 1024;
const MAX_FOTO = 400 * 1024;

/* ---------- utilitários ---------- */
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const aleatorio = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const agora = () => Date.now();
async function sha256(txt) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(txt))); }
async function pbkdf2(segredo, salt, iter) {
  const k = await crypto.subtle.importKey("raw", enc.encode(segredo), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: iter }, k, 256));
}
function iguais(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
}
const normCel = c => { let d = String(c || "").replace(/\D/g, ""); if (d.length >= 12 && d.startsWith("55")) d = d.slice(2); return d; };
const pinValido = p => /^\d{6}$/.test(String(p || ""));
const liberado = (env, cel) => (env.CELULARES || "").split(",").map(normCel).filter(Boolean).includes(cel);

/* ---------- respostas e CORS ---------- */
function cors(req, env) {
  const origem = req.headers.get("Origin") || "";
  const ok = (env.ORIGENS || "https://dannistur.github.io").split(",").map(s => s.trim()).filter(Boolean);
  const h = { "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
  if (ok.includes(origem)) h["Access-Control-Allow-Origin"] = origem;
  return h;
}
const json = (req, env, corpo, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { ...cors(req, env), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const erro = (req, env, msg, status = 400, extra = {}) => json(req, env, { error: { message: msg, ...extra } }, status);

/* ---------- tabelas: criadas sozinhas ---------- */
const TABELAS = [
  "CREATE TABLE IF NOT EXISTS contas (cel TEXT PRIMARY KEY, pin_hash TEXT NOT NULL, pin_salt TEXT NOT NULL, criado_em TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sessoes (token_hash TEXT PRIMARY KEY, cel TEXT NOT NULL, expira INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS falhas (chave TEXT NOT NULL, ts INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS falhas_chave ON falhas (chave, ts)",
  "CREATE TABLE IF NOT EXISTS estado (cel TEXT PRIMARY KEY, dados TEXT NOT NULL, versao INTEGER NOT NULL, atualizado TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS historico (cel TEXT NOT NULL, dia TEXT NOT NULL, dados TEXT NOT NULL, PRIMARY KEY (cel, dia))",
  "CREATE TABLE IF NOT EXISTS fotos (cel TEXT NOT NULL, aluno_id TEXT NOT NULL, fv INTEGER NOT NULL DEFAULT 0, dados TEXT NOT NULL, PRIMARY KEY (cel, aluno_id))",
];
let tabelasOk = false;
async function garantirTabelas(env) {
  if (tabelasOk) return;
  await env.DB.batch(TABELAS.map(s => env.DB.prepare(s)));
  tabelasOk = true;
}

/* ---------- login ---------- */
async function falhasDesde(env, chave, ms) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM falhas WHERE chave = ? AND ts > ?").bind(chave, agora() - ms).first();
  return r?.n || 0;
}
async function bloqueado(env, chave) {
  return (await falhasDesde(env, chave, 15 * 60e3)) >= 8 || (await falhasDesde(env, chave, 24 * 3600e3)) >= 30;
}
async function registrarFalha(env, chave) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO falhas (chave, ts) VALUES (?, ?)").bind(chave, agora()),
    env.DB.prepare("DELETE FROM falhas WHERE ts < ?").bind(agora() - 2 * 24 * 3600e3),
  ]);
}
async function criarSessao(env, cel) {
  const token = aleatorio(32);
  await env.DB.prepare("INSERT INTO sessoes (token_hash, cel, expira) VALUES (?, ?, ?)").bind(await sha256(token), cel, agora() + DIAS_SESSAO * 864e5).run();
  return token;
}
async function quemE(req, env) {
  const a = req.headers.get("Authorization") || "";
  if (!a.startsWith("Bearer ")) return null;
  const th = await sha256(a.slice(7).trim());
  const s = await env.DB.prepare("SELECT cel, expira FROM sessoes WHERE token_hash = ?").bind(th).first();
  if (!s || s.expira < agora()) return null;
  if (s.expira - agora() < (DIAS_SESSAO - 1) * 864e5)
    await env.DB.prepare("UPDATE sessoes SET expira = ? WHERE token_hash = ?").bind(agora() + DIAS_SESSAO * 864e5, th).run();
  return { cel: s.cel, th };
}

async function status(req, env) {
  const { cel: c } = await req.json().catch(() => ({}));
  const cel = normCel(c);
  if (cel.length < 10) return erro(req, env, "Celular inválido.");
  const conta = await env.DB.prepare("SELECT cel FROM contas WHERE cel = ?").bind(cel).first();
  return json(req, env, { existe: !!conta, liberado: liberado(env, cel) });
}

async function entrar(req, env) {
  const corpo = await req.json().catch(() => ({}));
  const cel = normCel(corpo.cel), pin = String(corpo.pin || "");
  if (!liberado(env, cel)) return erro(req, env, "Este celular não está liberado. Fale com o Murilo.", 403);
  if (!pinValido(pin)) return erro(req, env, "O PIN tem que ter 6 números.");
  const chave = "pin:" + cel;
  if (await bloqueado(env, chave)) return erro(req, env, "Muitas tentativas erradas. Espere 15 minutos.", 429);
  const conta = await env.DB.prepare("SELECT * FROM contas WHERE cel = ?").bind(cel).first();
  if (!conta) {
    if (!corpo.criar) return erro(req, env, "Ainda não tem PIN para este celular.", 404);
    const salt = aleatorio(16), h = await pbkdf2(pin, salt, ITER);
    await env.DB.prepare("INSERT INTO contas (cel, pin_hash, pin_salt, criado_em) VALUES (?, ?, ?, ?)").bind(cel, `${ITER}$${h}`, salt, new Date().toISOString()).run();
    return json(req, env, { token: await criarSessao(env, cel), novo: true });
  }
  const [it, h] = conta.pin_hash.split("$");
  if (!iguais(await pbkdf2(pin, conta.pin_salt, Number(it)), h)) {
    await registrarFalha(env, chave);
    return erro(req, env, "PIN errado.", 401, { pin: true });
  }
  return json(req, env, { token: await criarSessao(env, cel) });
}

/* ---------- agenda ---------- */
async function lerEstado(req, env, u) {
  const ver = Number(new URL(req.url).searchParams.get("ver") || -1);
  const r = await env.DB.prepare("SELECT dados, versao, atualizado FROM estado WHERE cel = ?").bind(u.cel).first();
  if (!r) return json(req, env, { versao: 0, dados: null });
  if (r.versao === ver) return json(req, env, { versao: r.versao, atualizado: r.atualizado });
  return json(req, env, { versao: r.versao, atualizado: r.atualizado, dados: JSON.parse(r.dados) });
}

async function gravarEstado(req, env, u) {
  const txt = await req.text();
  if (txt.length > MAX_ESTADO) return erro(req, env, "Agenda grande demais.", 413);
  let corpo; try { corpo = JSON.parse(txt); } catch { return erro(req, env, "Corpo inválido."); }
  const d = corpo?.dados;
  if (!d || typeof d !== "object" || !Array.isArray(d.alunos)) return erro(req, env, "Agenda inválida.");
  for (const a of d.alunos) if (a && typeof a.foto === "string" && a.foto.length > 100) a.foto = ""; // fotos vão à parte
  const atual = await env.DB.prepare("SELECT versao FROM estado WHERE cel = ?").bind(u.cel).first();
  const v0 = atual?.versao || 0;
  if (!corpo.forcar && Number(corpo.base) !== v0) return erro(req, env, "A agenda mudou em outro aparelho.", 409, { versao: v0 });
  const v = v0 + 1, dados = JSON.stringify(d), quando = new Date().toISOString();
  const ids = JSON.stringify(d.alunos.map(a => String(a?.id || "")));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO estado (cel, dados, versao, atualizado) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (cel) DO UPDATE SET dados = ?2, versao = ?3, atualizado = ?4").bind(u.cel, dados, v, quando),
    env.DB.prepare("INSERT INTO historico (cel, dia, dados) VALUES (?1, date('now', '-3 hours'), ?2) ON CONFLICT (cel, dia) DO UPDATE SET dados = ?2").bind(u.cel, dados),
    env.DB.prepare("DELETE FROM historico WHERE cel = ? AND dia < date('now', '-90 days')").bind(u.cel),
    env.DB.prepare("DELETE FROM fotos WHERE cel = ?1 AND aluno_id NOT IN (SELECT value FROM json_each(?2))").bind(u.cel, ids),
  ]);
  return json(req, env, { versao: v, atualizado: quando });
}

async function foto(req, env, u, id) {
  id = decodeURIComponent(id);
  if (!/^[\w-]{1,40}$/.test(id)) return erro(req, env, "Aluno inválido.");
  if (req.method === "GET") {
    const r = await env.DB.prepare("SELECT fv, dados FROM fotos WHERE cel = ? AND aluno_id = ?").bind(u.cel, id).first();
    return r ? json(req, env, r) : erro(req, env, "Sem foto.", 404);
  }
  if (req.method === "PUT") {
    const c = await req.json().catch(() => ({}));
    const dados = String(c.dados || "");
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(dados) || dados.length > MAX_FOTO) return erro(req, env, "Foto inválida.");
    await env.DB.prepare("INSERT INTO fotos (cel, aluno_id, fv, dados) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (cel, aluno_id) DO UPDATE SET fv = ?3, dados = ?4")
      .bind(u.cel, id, Number(c.fv) || 0, dados).run();
    return json(req, env, { ok: true });
  }
  if (req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM fotos WHERE cel = ? AND aluno_id = ?").bind(u.cel, id).run();
    return json(req, env, { ok: true });
  }
  return erro(req, env, "Método não permitido.", 405);
}

/* ---------- roteador ---------- */
export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req, env) });
    const p = new URL(req.url).pathname;
    try {
      await garantirTabelas(env);
      if (p === "/" || p === "/api/saude") return json(req, env, { ok: true, app: "Pallozzi" });
      if (p === "/api/status" && req.method === "POST") return await status(req, env);
      if (p === "/api/entrar" && req.method === "POST") return await entrar(req, env);
      const u = await quemE(req, env);
      if (!u) return erro(req, env, "Entre de novo com seu PIN.", 401);
      if (p === "/api/sair" && req.method === "POST") {
        await env.DB.prepare("DELETE FROM sessoes WHERE token_hash = ?").bind(u.th).run();
        return json(req, env, { ok: true });
      }
      if (p === "/api/estado" && req.method === "GET") return await lerEstado(req, env, u);
      if (p === "/api/estado" && req.method === "PUT") return await gravarEstado(req, env, u);
      if (p.startsWith("/api/foto/")) return await foto(req, env, u, p.slice(10));
      return erro(req, env, "Rota desconhecida.", 404);
    } catch (e) {
      console.error(e);
      return erro(req, env, "Erro no servidor: " + (e.message || e), 500);
    }
  },
};
