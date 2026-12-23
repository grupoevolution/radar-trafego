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
    : c === 200 || c === 10 || c === 3 ? 'A chave dessa BM não tem permissão pra mexer em pessoas'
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

// lê no Facebook e guarda a última foto na BM. Cada parte pode falhar sozinha.
async function read(bmId) {
  const bm = await load(bmId);
  if (DEMO()) throw bad('No modo demonstração não há pessoas pra mostrar');
  const token = decrypt(bm.token_enc);
  const [people, pending, system, me, perms] = await Promise.allSettled([
    meta.all(`/${bm.meta_id}/business_users`, token, { fields: 'id,name,email,role' }, 500, 100),
    meta.all(`/${bm.meta_id}/pending_users`, token, { fields: 'id,email,role,status' }, 500, 100),
    meta.all(`/${bm.meta_id}/system_users`, token, { fields: 'id,name,role' }, 200, 100),
    meta.whoAmI(token),
    meta.all('/me/permissions', token, {}, 200, 100)
  ]);
  const val = p => (p.status === 'fulfilled' ? p.value : null);
  const why = p => (p.status === 'rejected' ? explain(p.reason) : null);
  const sys = val(system), who = val(me), pm = val(perms);
  const mine = who && sys ? sys.find(u => u.id === who.id) : null;
  const snap = {
    people: val(people) && val(people).map(u => ({ id: u.id, name: u.name || '', email: u.email || '', admin: isAdmin(u.role) })),
    pending: val(pending) && val(pending).filter(u => !u.status || u.status === 'PENDING').map(u => ({ id: u.id, email: u.email || '', admin: isAdmin(u.role) })),
    people_error: why(people), pending_error: why(pending),
    robot: who ? who.name : null,
    robot_admin: mine ? isAdmin(mine.role) : null,                                                    // null = não deu pra saber
    can_manage: pm ? pm.some(x => x.permission === 'business_management' && x.status === 'granted') : null
  };
  // leitura vazia não é "ninguém tem acesso": toda BM tem ao menos uma pessoa
  if (snap.people && !snap.people.length) { snap.people = null; snap.people_error = 'O Facebook devolveu a lista vazia (a chave não enxerga as pessoas dessa BM)'; }
  snap.admins = snap.people ? snap.people.filter(p => p.admin).length : null;
  const { rows } = await db.query('UPDATE bms SET access = $2, access_at = NOW() WHERE id = $1 RETURNING access_at', [bm.id, snap]);
  return { bm: { id: bm.id, name: bm.name }, ...snap, at: rows[0].access_at };
}

const log = (bm, action, email, role, ok, detail) => db.query(
  'INSERT INTO access_log (bm_id, bm_name, action, email, role, ok, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)',
  [bm.id, bm.name, action, email, role, ok, detail ? String(detail).slice(0, 500) : null]);

async function mustEdit() {
  const g = await settings.get('guards');
  if (!g.edit_enabled) throw bad('A edição pelo Argos está desligada. Ligue em Conexões pra convidar pessoas');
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
    const now = await read(bm.id);
    if ((now.people || []).some(p => p.email.toLowerCase() === email)) throw bad('Essa pessoa já tem acesso a essa BM');
    if ((now.pending || []).some(p => p.email.toLowerCase() === email)) throw bad('Já existe um convite esperando resposta nesse e-mail');
    try {
      await meta.call('POST', `/${bm.meta_id}/business_users`, decrypt(bm.token_enc), { email, role }, 1);
    } catch (err) {
      await log(bm, 'invite', email, role, false, explain(err));
      throw bad(explain(err));
    }
    await log(bm, 'invite', email, role, true, null);
  } finally { busy.delete(key); }
  // o convite já foi: se a releitura falhar, isso não vira erro de convite
  return { ok: true, access: await read(bm.id).catch(() => null) };
}

async function cancelInvite(bmId, pendingId) {
  await mustEdit();
  const bm = await load(bmId);
  const now = await read(bm.id);
  const p = (now.pending || []).find(x => x.id === String(pendingId));   // só cancela convite DESTA BM
  if (!p) throw bad('Esse convite não está mais aberto');
  try {
    await meta.call('DELETE', `/${p.id}`, decrypt(bm.token_enc), {}, 1);
  } catch (err) {
    await log(bm, 'cancel', p.email, null, false, explain(err));
    throw bad(explain(err));
  }
  await log(bm, 'cancel', p.email, null, true, null);
  return { ok: true, access: await read(bm.id).catch(() => null) };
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

module.exports = { read, invite, cancelInvite, history, refreshAll };
