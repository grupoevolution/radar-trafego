// lib/access.js — quem tem acesso a cada BM: ver, convidar e cancelar convite
//
// Usa a chave do usuário do sistema ("radar") da própria BM. O convite é o
// oficial do Facebook: a pessoa recebe um e-mail e precisa ACEITAR.
// Regras: um toque = um pedido (nunca repete sozinho, a Meta trava quem
// convida demais), só com a Edição ligada, e tudo fica em access_log.
const db = require('../db');
const meta = require('./meta');
const settings = require('./settings');
const notify = require('./notify');
const { decrypt } = require('./crypto');

const DEMO = () => process.env.DEMO_MODE === '1';
const bad = msg => Object.assign(new Error(msg), { status: 400 });
const isAdmin = r => /ADMIN/i.test(String(r || '')) && !/PARTNER/i.test(String(r || ''));
const ROLES = { ADMIN: 'administrador', EMPLOYEE: 'funcionário' };
const busy = new Set();

function explain(err) {
  const c = err.code;
  const why = c === 17 || c === 613 ? 'A Meta limitou os convites dessa BM. Espere 24 horas antes de tentar de novo'
    : c === 415 ? 'A BM exige verificação em duas etapas pra fazer isso'
    : c === 368 ? 'A Meta bloqueou essa ação por enquanto. Não insista agora'
    : c === 190 || c === 102 ? 'A chave dessa BM não vale mais. Gere outra e cole em Conexões'
    : c === 200 || c === 10 || c === 3 ? 'A chave do Argos nessa BM não tem permissão pra isso'
    : c === 0 ? 'O Facebook não respondeu. Atualize a lista antes de tentar de novo, o pedido pode ter chegado'
    : 'O Facebook recusou';
  return `${why}. Resposta do Facebook: ${err.message}${c ? ` (código ${c})` : ''}`;
}

async function load(bmId) {
  const { rows } = await db.query('SELECT id, meta_id, name, token_enc, archived_at FROM bms WHERE id = $1', [Number(bmId) || 0]);
  const bm = rows[0];
  if (!bm) throw bad('BM não encontrada');
  if (bm.archived_at) throw bad('Essa BM está arquivada');
  if (!DEMO()) {
    if (!bm.token_enc) throw bad('Essa BM está sem chave');
    if (!/^\d+$/.test(bm.meta_id || '')) throw bad('O Argos não sabe o número dessa BM no Facebook. Cole a chave dela de novo em Conexões');
  }
  return bm;
}

const val = p => (p.status === 'fulfilled' ? p.value : null);
const why = p => (p.status === 'rejected' ? explain(p.reason) : null);
const n = (q, one, many) => `${q} ${q === 1 ? one : many}`;

// pessoas, convites e o próprio usuário do Argos. Cada parte pode falhar sozinha.
async function whoIsIn(bm, token) {
  const [people, pending, system, me, perms] = await Promise.allSettled([
    meta.all(`/${bm.meta_id}/business_users`, token, { fields: 'id,name,email,role' }, 500, 100),
    meta.all(`/${bm.meta_id}/pending_users`, token, { fields: 'id,email,role,status' }, 500, 100),
    meta.all(`/${bm.meta_id}/system_users`, token, { fields: 'id,name,role' }, 200, 100),
    meta.whoAmI(token),
    meta.all('/me/permissions', token, {}, 200, 100)
  ]);
  const sys = val(system) || [], who = val(me), pm = val(perms);
  const mine = who ? sys.find(u => u.id === who.id) : null;
  const out = {
    people: val(people) && val(people).map(u => ({ id: u.id, name: u.name || '', email: u.email || '', admin: isAdmin(u.role) })),
    pending: val(pending) && val(pending).filter(u => !u.status || u.status === 'PENDING').map(u => ({ id: u.id, email: u.email || '', admin: isAdmin(u.role) })),
    people_error: why(people), pending_error: why(pending),
    robot: who ? who.name : null,
    robot_admin: mine ? isAdmin(mine.role) : null,                                                    // null = não deu pra saber
    can_manage: pm ? pm.some(x => x.permission === 'business_management' && x.status === 'granted') : null,
    robots: [...sys.map(u => u.id), who && who.id].filter(Boolean)
  };
  // leitura vazia não é "ninguém tem acesso": toda BM tem ao menos uma pessoa
  if (out.people && !out.people.length) { out.people = null; out.people_error = 'O Facebook não mostra a lista de pessoas dessa BM pro Argos'; }
  out.admins = out.people ? out.people.filter(p => p.admin).length : null;
  return out;
}

// contas, páginas e pixels da BM, e quem já tem controle total de cada um
const FULL = { account: t => t.includes('MANAGE'), page: t => t.includes('MANAGE') || t.includes('PROFILE_PLUS_FULL_CONTROL'), pixel: t => t.includes('EDIT') };
async function assetsOf(bm, token) {
  const accs = (await db.query('SELECT id, name FROM ad_accounts WHERE bm_id = $1 ORDER BY name', [bm.id])).rows;
  const [own, client, px] = await Promise.allSettled([
    meta.all(`/${bm.meta_id}/owned_pages`, token, { fields: 'id,name' }, 30, 30),
    meta.all(`/${bm.meta_id}/client_pages`, token, { fields: 'id,name' }, 30, 30),
    meta.all(`/${bm.meta_id}/adspixels`, token, { fields: 'id,name' }, 30, 30)
  ]);
  const uniq = list => [...new Map(list.map(x => [x.id, x])).values()];
  const list = [
    ...accs.map(x => ({ kind: 'account', id: x.id, name: x.name })),
    ...uniq([...(val(own) || []), ...(val(client) || [])]).map(x => ({ kind: 'page', id: x.id, name: x.name })),
    ...uniq(val(px) || []).map(x => ({ kind: 'pixel', id: x.id, name: x.name }))
  ];
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async x => {
      try {
        const us = await meta.all(`/${x.id}/assigned_users`, token, { business: bm.meta_id, fields: 'id,name,tasks' }, 100, 50);
        x.users = us.map(u => ({ id: u.id, name: u.name || '', full: FULL[x.kind](u.tasks || []) }));
      } catch (err) { x.users = null; x.error = explain(err); }
    }));
  }
  return { list, errors: [['Páginas', own], ['Páginas de clientes', client], ['Pixels', px]].filter(([, p]) => p.status === 'rejected').map(([k, p]) => `${k}: ${why(p)}`) };
}

// convidados pelo Argos (o e-mail e o número ficam guardados, mesmo com a lista escondida)
const invited = async bmId => (await db.query(
  `SELECT DISTINCT ON (email) email, role, ref, created_at, action FROM access_log
   WHERE bm_id = $1 AND ok AND action IN ('invite','cancel') ORDER BY email, id DESC`, [bmId])).rows.filter(r => r.action === 'invite');

async function full(bm) {
  const token = decrypt(bm.token_enc);
  const [w, as, inv] = await Promise.all([whoIsIn(bm, token), assetsOf(bm, token), invited(bm.id)]);
  // junta: lista oficial + quem aparece dentro de cada conta/página/pixel + convidados
  const map = new Map((w.people || []).map(p => [p.id, p]));
  for (const x of as.list) for (const u of x.users || []) {
    if (!w.robots.includes(u.id) && !map.has(u.id)) map.set(u.id, { id: u.id, name: u.name, email: '', admin: null });
  }
  const mails = new Set([...(w.people || []), ...(w.pending || [])].map(p => p.email.toLowerCase()).filter(Boolean));
  const guests = [];
  for (const g of inv) {
    if (g.ref && map.has(g.ref)) { const p = map.get(g.ref); p.email = p.email || g.email; continue; }
    if (!mails.has(g.email) && !(w.robots.includes(g.ref))) guests.push({ id: g.ref, email: g.email, name: '', admin: g.role === 'ADMIN', at: g.created_at });
  }
  const has = {};
  for (const p of [...map.values(), ...guests]) {
    has[p.id] = {};
    for (const k of ['account', 'page', 'pixel']) {
      const of = as.list.filter(x => x.kind === k);
      has[p.id][k] = [of.filter(x => (x.users || []).some(u => u.id === p.id && u.full)).length, of.length];
    }
  }
  const { robots, ...rest } = w;
  return { rest, robots, assets: as, everyone: [...map.values()], guests, has };
}

// lê no Facebook e guarda a última foto na BM
async function read(bmId) {
  const bm = await load(bmId);
  if (DEMO()) throw bad('No modo demonstração não há pessoas pra mostrar');
  const f = await full(bm);
  const snap = { ...f.rest, seen: f.everyone.map(p => ({ ...p, has: f.has[p.id] })), guests: f.guests.map(p => ({ ...p, has: f.has[p.id] })),
    assets: f.assets.list.map(x => ({ kind: x.kind, id: x.id, name: x.name })), asset_errors: f.assets.errors };
  const { rows } = await db.query('UPDATE bms SET access = $2, access_at = NOW() WHERE id = $1 RETURNING access_at', [bm.id, snap]);
  return { bm: { id: bm.id, name: bm.name }, ...snap, at: rows[0].access_at };
}

const log = (bm, action, email, role, ok, detail, ref) => db.query(
  'INSERT INTO access_log (bm_id, bm_name, action, email, role, ok, detail, ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
  [bm.id, bm.name, action, email, role, ok, detail ? String(detail).slice(0, 500) : null, ref || null]);

async function mustEdit() {
  const g = await settings.get('guards');
  if (!g.edit_enabled) throw bad('A edição pelo Argos está desligada. Ligue em Conexões pra mexer nos acessos');
}

async function invite(bmId, { email, role } = {}) {
  await mustEdit();
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Confira o e-mail');
  if (!ROLES[role]) throw bad('Escolha o tipo de acesso');
  const bm = await load(bmId);
  const key = `${bm.id}:${email}`;
  if (busy.has(key)) throw bad('Esse convite já está sendo enviado');
  busy.add(key);
  try {
    const now = await whoIsIn(bm, decrypt(bm.token_enc));
    if ((now.people || []).some(p => p.email.toLowerCase() === email)) throw bad('Essa pessoa já tem acesso a essa BM');
    if ((now.pending || []).some(p => p.email.toLowerCase() === email)) throw bad('Já existe um convite esperando resposta nesse e-mail');
    // com a lista escondida, o histórico do Argos é o que evita convite repetido
    const last = (await invited(bm.id)).find(g => g.email === email);
    if (last && Date.now() - new Date(last.created_at) < 86400000) throw bad('O Argos já mandou convite pra esse e-mail nas últimas 24 horas. Confira a caixa de entrada e o spam');
    let ref;
    try {
      const r = await meta.call('POST', `/${bm.meta_id}/business_users`, decrypt(bm.token_enc), { email, role }, 1);
      ref = r.id;
    } catch (err) {
      await log(bm, 'invite', email, role, false, explain(err));
      throw bad(explain(err));
    }
    await log(bm, 'invite', email, role, true, null, ref);
  } finally { busy.delete(key); }
  return { ok: true };
}

async function cancelInvite(bmId, pendingId) {
  await mustEdit();
  const bm = await load(bmId);
  const now = await whoIsIn(bm, decrypt(bm.token_enc));
  const p = (now.pending || []).find(x => x.id === String(pendingId));   // só cancela convite DESTA BM
  if (!p) throw bad('Esse convite não está mais aberto');
  try {
    await meta.call('DELETE', `/${p.id}`, decrypt(bm.token_enc), {}, 1);
  } catch (err) {
    await log(bm, 'cancel', p.email, null, false, explain(err));
    throw bad(explain(err));
  }
  await log(bm, 'cancel', p.email, null, true, null);
  return { ok: true };
}

// controle total das contas de anúncio e páginas da BM pra UMA pessoa que já aceitou o convite.
// Pixel: a Meta não aceita esse pedido de fora (só pela tela dela), então volta como "falta na mão".
const TASKS = { account: [['MANAGE', 'ADVERTISE', 'ANALYZE']],
  page: [['MANAGE', 'CREATE_CONTENT', 'MODERATE', 'MESSAGING', 'ADVERTISE', 'ANALYZE'], ['PROFILE_PLUS_FULL_CONTROL']] }; // 2ª opção: página no formato novo
const STOP = [4, 17, 190, 102, 368, 613];
async function grantAll(bmId, userId) {
  await mustEdit();
  const bm = await load(bmId);
  userId = String(userId || '');
  const key = `${bm.id}:grant`;
  if (busy.has(key)) throw bad('Já tem uma liberação em andamento nessa BM');
  busy.add(key);
  try {
    const f = await full(bm);
    const p = [...f.everyone, ...f.guests].find(x => x.id && x.id === userId);   // só gente DESTA BM
    if (!p || f.robots.includes(userId)) throw bad('Essa pessoa não aparece nessa BM');
    const token = decrypt(bm.token_enc), items = [];
    let stop = null;
    for (const x of f.assets.list) {
      const it = { kind: x.kind, name: x.name };
      items.push(it);
      if ((x.users || []).some(u => u.id === userId && u.full)) { it.state = 'had'; continue; }
      if (x.kind === 'pixel') { it.state = 'manual'; continue; }
      if (stop) { it.state = 'skipped'; continue; }
      let err = null;
      for (const tasks of TASKS[x.kind]) {
        try { await meta.call('POST', `/${x.id}/assigned_users`, token, { user: userId, tasks }, 1); err = null; break; }
        catch (e) { err = e; if (e.code !== 100) break; }
      }
      if (!err) it.state = 'done';
      else { it.state = 'failed'; it.detail = explain(err); if (STOP.includes(err.code)) stop = err; }
    }
    const c = s => items.filter(i => i.state === s).length;
    const ok = c('failed') + c('skipped') === 0;
    const bad1 = items.find(i => i.state === 'failed');
    await log(bm, 'grant', p.email || p.name || userId, null, ok, `${n(c('done'), 'item liberado', 'itens liberados')}${ok ? '' : ', ' + n(c('failed') + c('skipped'), 'não foi', 'não foram')}${bad1 ? ' · ' + bad1.detail : ''}`, userId);
    return { ok, person: p.name || p.email, items };
  } finally { busy.delete(key); }
}

const history = async bmId => (await db.query('SELECT action, email, role, ok, detail, created_at FROM access_log WHERE bm_id = $1 ORDER BY id DESC LIMIT 5', [Number(bmId) || 0])).rows;

// 1x por dia: relê todas e avisa UMA vez quando a BM depende de um administrador só
async function refreshAll() {
  if (DEMO()) return;
  const { rows } = await db.query(`SELECT id, name FROM bms WHERE archived_at IS NULL AND token_enc IS NOT NULL AND token_ok IS NOT FALSE ORDER BY id`);
  for (const b of rows) {
    try {
      const a = await read(b.id);
      const key = `one-admin-${b.id}`;
      if (a.admins === 1) {
        await notify.alert({ kind: 'access', severity: 'warn', title: `${b.name} depende de um administrador só`,
          detail: 'Se esse perfil cair, você perde a BM. Coloque mais uma pessoa de confiança em Contingência → Ver acessos.', ref: String(b.id), dedupe: key });
      } else if (a.admins > 1) {
        // resolveu: libera o aviso pra uma próxima vez
        await db.query(`UPDATE alerts SET dedupe_key = NULL, dismissed_at = COALESCE(dismissed_at, NOW()) WHERE dedupe_key = $1`, [key]);
      }
    } catch (err) { console.warn('[access]', b.name, err.message); }
  }
}

module.exports = { read, invite, cancelInvite, grantAll, history, refreshAll };
