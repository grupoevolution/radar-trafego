// routes/api.js — tudo que as telas do Radar (e o Claude) pedem
const express = require('express');
const db = require('../db');
const T = require('../lib/time');
const settings = require('../lib/settings');
const metrics = require('../lib/metrics');
const actions = require('../lib/actions');
const notify = require('../lib/notify');
const meta = require('../lib/meta');
const collector = require('../lib/collector');
const andromeda = require('../lib/andromeda');
const appdb = require('../appdb');
const { encrypt, safeEqual } = require('../lib/crypto');
const { COOKIE, sign, requireAdmin, requireClaude } = require('../lib/auth');
const reports = require('../lib/reports');
const creatives = require('../lib/creatives');
const lab = require('../lib/lab');
const access = require('../lib/access');
const apphealth = require('../lib/apphealth');
const r2 = v => Math.round((v || 0) * 100) / 100;

const router = express.Router();
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error('[api]', req.method, req.path, err.message);
  res.status(err.status || 400).json({ error: err.message });
});
const bad = msg => Object.assign(new Error(msg), { status: 400 });
const dayParam = (v, def) => (T.isDay(v) ? v : def);
const bmParam = v => (Number(v) > 0 ? Number(v) : null);
const DEMO = () => process.env.DEMO_MODE === '1';

// ── Mapa campanha → BM → pixels (11/12) ─────────────────────────────────
// O app de membros pergunta isto pra mandar a venda da Stripe pro pixel da BM
// de onde o lead veio (utm_campaign={{campaign.id}} do link). Pixels de cada
// conta vêm do Face e ficam 6h em memória (poucas chamadas).
let _pxCache = { at: 0, val: null };
router.get('/claude/pixel-map', requireClaude, wrap(async (req, res) => res.json(await pixelMap(req.query.fresh === '1'))));
async function pixelMap(fresh) {
  if (_pxCache.val && Date.now() - _pxCache.at < 6 * 3600e3 && !fresh) return _pxCache.val;
  const { rows: camps } = await db.query(
    `SELECT c.id, b.id AS bm FROM campaigns c JOIN ad_accounts a ON a.id = c.account_id JOIN bms b ON b.id = a.bm_id`);
  const { rows: bms } = await db.query('SELECT id, name, token_enc FROM bms WHERE token_enc IS NOT NULL AND archived_at IS NULL ORDER BY id');
  const { decrypt } = require('../lib/crypto');
  const out = { campaigns: {}, bms: [] };
  for (const c of camps) out.campaigns[c.id] = c.bm;
  for (const bm of bms) {
    const pixels = new Map();
    try {
      const token = decrypt(bm.token_enc);
      const { rows: accs } = await db.query('SELECT id FROM ad_accounts WHERE bm_id = $1', [bm.id]);
      for (const a of accs) {
        try {
          const list = await meta.all(`/${a.id}/adspixels`, token, { fields: 'id,name' }, 50, 50);
          for (const p of list) pixels.set(String(p.id), p.name || '');
        } catch (_) {}
      }
    } catch (_) {}
    out.bms.push({ id: bm.id, name: bm.name, pixels: [...pixels].map(([id, name]) => ({ id, name })) });
  }
  _pxCache = { at: Date.now(), val: out };
  return out;
}

// ── Envio de evento pro pixel COM A CHAVE DA BM (11/12) ──────────────────
// O app de membros não precisa de token por pixel: manda o evento pra cá e o
// Argos envia com a chave da BM (a chave nunca sai do Argos).
async function bmToken(bmId) {
  const { rows: [bm] } = await db.query('SELECT token_enc FROM bms WHERE id = $1', [bmId]);
  if (!bm || !bm.token_enc) throw bad('BM sem chave');
  return require('../lib/crypto').decrypt(bm.token_enc);
}
router.post('/claude/capi', requireClaude, wrap(async (req, res) => {
  const { bm_id, pixel_id, data, test_event_code } = req.body || {};
  if (!/^\d{5,32}$/.test(String(pixel_id || '')) || !Array.isArray(data) || !data.length || data.length > 50) throw bad('pedido inválido');
  const token = await bmToken(Number(bm_id));
  try {
    const r = await meta.call('POST', `/${pixel_id}/events`, token, { data, test_event_code: test_event_code || undefined }, 1);
    res.json({ ok: true, received: r.events_received || 0 });
  } catch (e) { res.json({ ok: false, error: e.message }); }
}));
// teste: 1 evento de TESTE (só aparece em "Eventos de teste", não conta) em cada pixel de cada BM
router.post('/claude/pixel-test', requireClaude, wrap(async (req, res) => {
  const code = String((req.body && req.body.code) || 'TEST' + Date.now().toString().slice(-6));
  const { rows: bms } = await db.query('SELECT id, name FROM bms WHERE token_enc IS NOT NULL AND archived_at IS NULL ORDER BY id');
  const map = await pixelMap(false);
  const out = [];
  for (const bm of bms) {
    const pixels = ((map && map.bms.find(b => b.id === bm.id)) || {}).pixels || [];
    let token; try { token = await bmToken(bm.id); } catch (e) { out.push({ bm: bm.name, error: e.message }); continue; }
    for (const p of pixels) {
      try {
        const r = await meta.call('POST', `/${p.id}/events`, token, { test_event_code: code, data: [{
          event_name: 'PageView', event_time: Math.floor(Date.now() / 1000), action_source: 'website',
          event_source_url: 'https://m.membrosvips.com/', user_data: { client_ip_address: '177.0.0.1', client_user_agent: 'teste-argos' } }] }, 1);
        out.push({ bm: bm.name, pixel: p.id, name: p.name, ok: true, received: r.events_received || 0 });
      } catch (e) { out.push({ bm: bm.name, pixel: p.id, name: p.name, ok: false, error: e.message }); }
    }
  }
  res.json({ code, results: out });
}));

// ── login ────────────────────────────────────────────────────────────────
const tries = new Map();
router.post('/login', wrap(async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.ip;
  const t = tries.get(ip) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60000) { t.n = 0; t.at = Date.now(); }
  if (t.n >= 10) throw bad('Muitas tentativas. Espere 15 minutos.');
  if (!process.env.ADMIN_PASSWORD || !safeEqual(req.body.password, process.env.ADMIN_PASSWORD)) {
    t.n++; tries.set(ip, t);
    throw bad('Senha incorreta');
  }
  tries.delete(ip);
  res.cookie(COOKIE, sign(), { httpOnly: true, sameSite: 'lax', secure: req.secure || req.headers['x-forwarded-proto'] === 'https', maxAge: 60 * 86400000 });
  res.json({ ok: true });
}));
router.post('/logout', (req, res) => { res.clearCookie(COOKIE); res.json({ ok: true }); });

// relatório do Claude entra com a chave dele (antes do requireAdmin geral)
router.get('/claude/snapshot', requireClaude, wrap(async (req, res) => {
  const day = dayParam(req.query.day, T.yesterday());
  const period = req.query.period;
  if (period === 'week' || period === 'month') return res.json(await reports.snapshotPeriod(period, day));
  const snap = await reports.snapshot(day);
  // saúde do app no dia: o relatório separa "o app travou" de "a venda caiu por outro motivo"
  const h = await apphealth.dayReport(day).catch(() => null);
  if (h) snap.app_health = { summary: h.summary, slumps: h.slumps, incidents: h.incidents.map(i => ({ time: i.time, mins: i.mins, body: i.body, errors: i.errors, causes: i.causes.map(c => c.text) })) };
  res.json(snap);
}));
router.post('/reports', requireClaude, wrap(async (req, res) => {
  res.json(await reports.create(req.body));
}));
router.get('/claude/guide', requireClaude, (req, res) => res.type('text/plain').send(reports.GUIDE));

// ── SAÚDE DO APP (painel ou Claude com a chave dele) ──────────────────────
router.get('/apphealth', requireClaude, wrap(async (req, res) => res.json(await apphealth.dayReport(dayParam(req.query.day, T.today())))));

// ── LABORATÓRIO DE CRIATIVOS (painel ou Claude com a chave dele) ──────────
router.get('/lab', requireClaude, wrap(async (req, res) => res.json(await lab.list())));
router.post('/lab', requireClaude, wrap(async (req, res) => {
  const byClaude = String(req.headers.authorization || '').startsWith('Bearer ');
  res.json(await lab.create(req.body || {}, byClaude ? 'claude' : 'dono'));
}));
router.patch('/lab/:id', requireClaude, wrap(async (req, res) => res.json(await lab.update(Number(req.params.id), req.body || {}))));
router.delete('/lab/:id', requireClaude, wrap(async (req, res) => { await lab.remove(Number(req.params.id)); res.json({ ok: true }); }));
router.get('/lab/file/:id/:variant', requireClaude, wrap(async (req, res) => {
  const f = await lab.file(Number(req.params.id), req.params.variant);
  if (!f) return res.status(404).json({ error: 'Arquivo não encontrado' });
  res.set('Cache-Control', 'private, max-age=86400');
  if (req.query.dl) res.attachment(lab.fileName(f, req.params.variant));
  res.type(f.mime).send(f.bytes);
}));

router.use(requireAdmin);

router.get('/me', wrap(async (req, res) => {
  const s = await settings.all();
  res.json({
    ok: true, demo: DEMO(), app_connected: appdb.enabled(), today: T.today(), now: T.parts(),
    targets: s.targets, guards: s.guards, vapid: notify.publicKey(), meta_version: meta.VERSION,
    demo_data: !!s.demo
  });
}));

// ── VISÃO GERAL ──────────────────────────────────────────────────────────
// ?day=AAAA-MM-DD → um dia (hoje compara com ontem no mesmo horário)
// ?from=…&to=…   → período (soma os dias e compara com o período anterior do mesmo tamanho)
router.get('/overview', wrap(async (req, res) => {
  const today = T.today();
  let from = dayParam(req.query.from, null), to = dayParam(req.query.to, null);
  if (from && to && from > to) [from, to] = [to, from];
  if (to && to > today) to = today;
  const isRange = !!(from && to && from !== to);
  const day = isRange ? to : dayParam(req.query.day || from, today);
  if (!isRange) from = to = day;
  const isToday = !isRange && day === today;
  const hour = isToday ? T.parts().hour : 23;
  const bm = bmParam(req.query.bm);
  let cur, prev, series = null, hourly = null;
  if (isRange) {
    const len = T.daysBetween(from, to) + 1;
    series = await metrics.daySeries(from, to, { bm });
    cur = await metrics.sumDays(series);
    prev = await metrics.sumDays(await metrics.daySeries(T.addDays(from, -len), T.addDays(from, -1), { bm }));
  } else {
    [cur] = await metrics.daySeries(day, day, { bm });
    const prevDay = T.addDays(day, -1);
    prev = isToday ? await metrics.dayUntil(prevDay, hour, { bm }) : (await metrics.daySeries(prevDay, prevDay, { bm }))[0];
    hourly = await metrics.hourly(day, { bm });
  }
  const budget_goal = await metrics.budgetRange(from, to, bm);
  const camps = (await metrics.objectRows('campaign', from, to, { bm })).filter(c => c.spend > 0).sort((a, b) => (b.revenue - b.cost) - (a.revenue - a.cost));
  const { rows: alerts } = await db.query(`SELECT * FROM alerts WHERE created_at > NOW() - INTERVAL '36 hours' ORDER BY (severity='bad') DESC, created_at DESC LIMIT 6`);
  const { rows: accs } = await db.query(`
    SELECT a.id, a.name, a.account_status, a.is_reserve, b.name AS bm, COALESCE(f.spend,0)::float spend
    FROM ad_accounts a LEFT JOIN bms b ON b.id = a.bm_id
    LEFT JOIN (SELECT object_id, SUM(spend) spend FROM fb_daily WHERE level='account' AND day BETWEEN $1 AND $2 GROUP BY object_id) f ON f.object_id = a.id
    WHERE ($3::int IS NULL OR a.bm_id = $3::int)`, [from, to, bm]);
  const byBm = {};
  for (const a of accs) byBm[a.bm || 'Sem BM'] = (byBm[a.bm || 'Sem BM'] || 0) + a.spend;
  const { rows: and } = await db.query('SELECT * FROM andromeda_log ORDER BY sent_at DESC LIMIT 1');
  const { rows: pend } = await db.query(`SELECT COUNT(*)::int n FROM actions WHERE status='pending'`);
  const { rows: sync } = await db.query(`SELECT * FROM sync_log ORDER BY created_at DESC LIMIT 1`);
  const { rows: lastFull } = await db.query(`SELECT created_at, ok FROM sync_log WHERE kind = 'collect' ORDER BY created_at DESC LIMIT 1`);
  const { rows: lastLight } = await db.query(`SELECT created_at, ok FROM sync_log WHERE kind IN ('light', 'collect') ORDER BY created_at DESC LIMIT 1`);
  const s = await settings.all();
  res.json({
    bm, budget_goal, last_full: lastFull[0] || null, last_light: lastLight[0] || null,
    day, from, to, is_range: isRange, days: T.daysBetween(from, to) + 1, is_today: isToday, hour,
    prev_label: isRange ? 'período anterior' : isToday ? `ontem até ${hour}h` : 'dia anterior',
    cur, prev, hourly, series, top: camps.slice(0, 5),
    alerts, pending: pend[0].n,
    accounts: {
      running: accs.filter(a => a.account_status === 1 && !a.is_reserve).length,
      review: accs.filter(a => [3, 7, 8, 9].includes(a.account_status)).length,
      down: accs.filter(a => [2, 100, 101, 201, 202].includes(a.account_status)).length,
      reserve: accs.filter(a => a.is_reserve && a.account_status === 1).length,
      by_bm: Object.entries(byBm).map(([name, spend]) => ({ name, spend })).filter(x => x.spend > 0).sort((a, b) => b.spend - a.spend)
    },
    andromeda: and[0] || null, andromeda_on: !!(s.andromeda && s.andromeda.enabled),
    last_sync: sync[0] || null, targets: s.targets
  });
}));

// ── O QUE MUDOU ──────────────────────────────────────────────────────────
router.get('/diagnose', wrap(async (req, res) => {
  const b = dayParam(req.query.b, T.yesterday());
  const a = dayParam(req.query.a, T.addDays(b, -1));
  const [A] = await metrics.daySeries(a, a);
  const [B] = await metrics.daySeries(b, b);
  const parts = metrics.decompose(A, B);
  const from14 = T.addDays(b, -13);
  const series = await metrics.daySeries(from14, b);
  const { rows: notes } = await db.query(`SELECT id, to_char(day,'YYYY-MM-DD') AS day, title, detail, kind FROM notes WHERE day BETWEEN $1 AND $2 ORDER BY day DESC, id DESC`, [T.addDays(b, -30), T.today()]);
  const placements = await metrics.placements(b, b);
  res.json({ a, b, A, B, parts, verdict: verdict(A, B, parts), series, notes, placements });
}));

function verdict(A, B, parts) {
  const pct = (x, y) => (x ? (y - x) / x * 100 : 0);
  const p = v => `${v > 0 ? '+' : ''}${Math.round(v)}%`;
  const fmt = v => (Math.round(v * 10) / 10).toString().replace('.', ',') + '%';
  const up = B.roi >= A.roi;
  const sorted = [...parts].sort((x, y) => up ? y.effect - x.effect : x.effect - y.effect);
  const main = sorted[0];
  const roiTxt = `ROI foi de ${A.roi.toFixed(2).replace('.', ',')} para ${B.roi.toFixed(2).replace('.', ',')}`;
  if (!A.spend || !B.spend) return { tone: 'info', title: 'Sem gasto suficiente pra comparar esses dias', text: roiTxt };
  if (Math.abs(B.roi - A.roi) < 0.08) return { tone: 'good', title: 'Dias parecidos. Nada importante mudou.', text: roiTxt + '. Todos os elos ficaram perto do normal.' };
  const stage = [['Abriram conversa', A.chat_rate, B.chat_rate], ['Clicaram em comprar', A.checkout_rate, B.checkout_rate], ['Geraram Pix', A.pix_rate, B.pix_rate], ['Pagaram o Pix', A.pay_rate, B.pay_rate]]
    .map(([n, x, y]) => ({ n, x, y, d: pct(x, y) })).sort((s1, s2) => up ? s2.d - s1.d : s1.d - s2.d)[0];
  const face = ['CPM', 'CTR'].includes(main.name);
  let title, text;
  if (main.name === 'Conversão') {
    if (stage.n === 'Pagaram o Pix') {
      title = up ? 'Mais gente pagou o Pix.' : 'O Face entregou normal. A queda foi no pagamento do Pix.';
      text = `${roiTxt}. A mesma proporção de gente gerou Pix, mas ${fmt(B.pay_rate)} pagaram (antes ${fmt(A.pay_rate)}). ${up ? '' : 'Isso aponta pro checkout ou pro Pix, não pros anúncios.'}`;
    } else {
      title = up ? `Dentro do app foi melhor: "${stage.n.toLowerCase()}" subiu.` : `A queda foi dentro do app: menos gente ${stage.n === 'Abriram conversa' ? 'abriu conversa' : stage.n === 'Clicaram em comprar' ? 'clicou em comprar' : 'gerou Pix'}.`;
      text = `${roiTxt}. ${stage.n}: ${fmt(stage.x)} → ${fmt(stage.y)} (${p(stage.d)}). ${up ? '' : 'O Face entregou parecido; olhe oferta, preço e o público que chegou.'}`;
    }
  } else if (main.name === 'CPM') {
    title = up ? 'O Face ficou mais barato.' : 'O Face ficou mais caro pra aparecer.';
    text = `${roiTxt}. CPM: R$ ${A.cpm.toFixed(2).replace('.', ',')} → R$ ${B.cpm.toFixed(2).replace('.', ',')} (${p(main.change_pct)}). Com o mesmo dinheiro, menos gente viu o anúncio.`;
  } else if (main.name === 'CTR') {
    title = up ? 'Mais gente clicou nos anúncios.' : 'Menos gente clicou nos anúncios.';
    text = `${roiTxt}. CTR: ${fmt(A.ctr)} → ${fmt(B.ctr)} (${p(main.change_pct)}). ${up ? '' : 'Pode ser imagem cansando: confira a aba Criativos.'}`;
  } else if (main.name === 'Chegada') {
    title = up ? 'Mais cliques chegaram no app.' : 'Muita gente clicou e não chegou no app.';
    text = `${roiTxt}. Chegada: ${fmt(A.arrival)} → ${fmt(B.arrival)}. ${up ? '' : 'Confira se a página/app abriu rápido e se o link está certo.'}`;
  } else {
    title = up ? 'O ticket médio subiu.' : 'O ticket médio caiu.';
    text = `${roiTxt}. Ticket: R$ ${A.ticket.toFixed(2).replace('.', ',')} → R$ ${B.ticket.toFixed(2).replace('.', ',')}.`;
  }
  return { tone: up ? 'good' : 'bad', title, text, main: main.name, face };
}

// ── CAMPANHAS ────────────────────────────────────────────────────────────
router.get('/campaigns', wrap(async (req, res) => {
  const to = dayParam(req.query.to, T.today());
  const from = dayParam(req.query.from, to);
  const level = req.query.level === 'ad' ? 'ad' : 'campaign';
  const rows = await metrics.objectRows(level, from, to, { bm: bmParam(req.query.bm) });
  const from7 = T.addDays(to, -6);
  const series = await metrics.objectSeries(level, rows.map(r => r.id), from7, to);
  const s = await settings.all();
  const tax = 1 + s.targets.tax_pct / 100;
  // 7 casinhas fixas (uma por dia); dia sem gasto = null
  const days7 = T.range(from7, to);
  for (const r of rows) {
    const by = Object.fromEntries((series[r.id] || []).map(x => [x.day, x]));
    r.days7 = days7.map(d => { const x = by[d]; return x && x.spend > 0 ? { day: d, spend: r2(x.spend), sales: x.sales, roi: r2(metrics.div(x.revenue, x.spend * tax)) } : { day: d, spend: 0, sales: 0, roi: null }; });
  }
  // total de vendas do app no período (pra comparar com as que vieram com etiqueta)
  const app = await metrics.sumDays(await metrics.daySeries(from, to, { bm: bmParam(req.query.bm) }));
  res.json({ from, to, level, rows: rows.sort((a, b) => b.spend - a.spend), guards: s.guards, targets: s.targets,
    app_sales: app.sales, app_revenue: r2(app.revenue), tax_pct: s.targets.tax_pct });
}));
router.post('/objects/:level/:id/status', wrap(async (req, res) => {
  const level = ['campaign', 'ad'].includes(req.params.level) ? req.params.level : 'campaign';
  const act = req.body.action === 'activate' ? 'activate' : 'pause';
  res.json(await actions.direct(level, req.params.id, act, {}));
}));
router.post('/objects/campaign/:id/budget', wrap(async (req, res) => {
  const v = Number(req.body.value);
  if (!(v > 0)) throw bad('Valor inválido');
  res.json(await actions.direct('campaign', req.params.id, 'budget', { value: v }));
}));

// ── CAMPANHAS DE FORA (perfil que não integra) ───────────────────────────
// vendas/faturamento = etiqueta do link (app_attrib); gasto = digitado. ROI só dos dias com gasto.
// Campanha que depois entrou pelo token (já está em campaigns) some daqui sozinha.
router.get('/ext', wrap(async (req, res) => {
  const to = dayParam(req.query.to, T.today());
  const from = dayParam(req.query.from, to);
  const tax = 1 + (await settings.all()).targets.tax_pct / 100;
  const { rows } = await db.query(`
    SELECT c.id, c.name, to_char(d.day, 'YYYY-MM-DD') AS day, s.spend::float spend,
           COALESCE(a.visitors, 0)::int visitors, COALESCE(a.sales, 0)::int sales, COALESCE(a.revenue, 0)::float revenue
    FROM ext_campaigns c CROSS JOIN generate_series($1::date, $2::date, '1 day') AS d(day)
    LEFT JOIN ext_spend s ON s.campaign_id = c.id AND s.day = d.day::date
    LEFT JOIN app_attrib a ON a.kind = 'campaign' AND a.key = c.id AND a.day = d.day::date
    WHERE NOT EXISTS (SELECT 1 FROM campaigns i WHERE i.id = c.id)
    ORDER BY c.created_at, c.id, d.day`, [from, to]);
  const by = new Map();
  for (const r of rows) {
    const c = by.get(r.id) || { id: r.id, name: r.name, days: [], visitors: 0, sales: 0, revenue: 0, spend: 0, missing: 0, known: 0 };
    c.days.push({ day: r.day, spend: r.spend, visitors: r.visitors, sales: r.sales, revenue: r2(r.revenue), roi: r.spend > 0 ? r2(r.revenue / (r.spend * tax)) : null });
    c.visitors += r.visitors; c.sales += r.sales; c.revenue += r.revenue;
    if (r.spend == null) { if (r.sales || r.visitors) c.missing++; } else { c.spend += r.spend; c.known += r.revenue; }
    by.set(r.id, c);
  }
  res.json({ from, to, rows: [...by.values()].map(({ known, ...c }) => ({ ...c, spend: r2(c.spend), revenue: r2(c.revenue),
    roi: c.spend > 0 ? r2(known / (c.spend * tax)) : null, profit: c.spend > 0 ? r2(known - c.spend * tax) : null })) });
}));
router.post('/ext', wrap(async (req, res) => {
  const id = String(req.body.id || '').replace(/\D/g, ''), name = String(req.body.name || '').trim().slice(0, 80);
  if (id.length < 8 || id.length > 30) throw bad('Código da campanha inválido (são só números)');
  if (!name) throw bad('Dê um nome pra campanha');
  if ((await db.query('SELECT 1 FROM campaigns WHERE id = $1', [id])).rows[0]) throw bad('Essa campanha já está integrada no Argos');
  await db.query('INSERT INTO ext_campaigns (id, name) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET name = $2', [id, name]);
  res.json({ ok: true });
}));
router.post('/ext/:id/spend', wrap(async (req, res) => {
  if (!(await db.query('SELECT 1 FROM ext_campaigns WHERE id = $1', [req.params.id])).rows[0]) throw bad('Campanha não cadastrada');
  const list = Object.entries(req.body.days || {}).slice(0, 60).map(([day, v]) => {
    const n = v === '' || v == null ? null : Number(String(v).replace(',', '.'));
    if (!T.isDay(day) || day > T.today() || (n !== null && !(n >= 0 && n < 100000))) throw bad('Valor ou dia inválido');
    return [day, n];
  });
  await db.transaction(async c => {
    for (const [day, n] of list) {
      if (n === null) await c.query('DELETE FROM ext_spend WHERE campaign_id = $1 AND day = $2', [req.params.id, day]);
      else await c.query('INSERT INTO ext_spend (campaign_id, day, spend) VALUES ($1,$2,$3) ON CONFLICT (campaign_id, day) DO UPDATE SET spend = $3', [req.params.id, day, n]);
    }
  });
  res.json({ ok: true });
}));

// ── BMs (pro filtro) ─────────────────────────────────────────────────────
router.get('/bms/list', wrap(async (req, res) => {
  const { rows } = await db.query(`
    SELECT b.id, b.name, COUNT(a.id) FILTER (WHERE a.account_status = 1)::int active, COUNT(a.id)::int total
    FROM bms b LEFT JOIN ad_accounts a ON a.bm_id = b.id
    WHERE b.archived_at IS NULL OR $1::boolean GROUP BY b.id ORDER BY b.name`, [req.query.all === '1']);
  res.json(rows);
}));

// ── METAS DO MÊS ─────────────────────────────────────────────────────────
// progresso = soma do mês até hoje; projeção = ritmo de hoje (dia corrido proporcional) até o fim do mês
async function monthNumbers(month, bm) {
  const first = month + '-01';
  const last = T.addDays(T.addDays(first, 32).slice(0, 8) + '01', -1);
  const today = T.today();
  const to = today < last ? today : last;
  const series = first > today ? [] : await metrics.daySeries(first, to, { bm });
  const sum = await metrics.sumDays(series);
  const daysTotal = T.daysBetween(first, last) + 1;
  const now = T.parts();
  const elapsed = first > today ? 0 : today > last ? daysTotal : T.daysBetween(first, today) + Math.max(0.15, (now.hour + now.minute / 60) / 24);
  return { first, last, series, sum, daysTotal, elapsed };
}
router.get('/goals', wrap(async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : T.today().slice(0, 7);
  const bm = bmParam(req.query.bm);
  const { rows } = await db.query('SELECT * FROM goals WHERE month = $1', [month]);
  const g = rows[0] || null;
  const m = await monthNumbers(month, bm);
  const prevMonth = T.addDays(month + '-01', -1).slice(0, 7);
  const pm = await monthNumbers(prevMonth, bm);
  const k = m.elapsed ? m.daysTotal / m.elapsed : 0;
  const pick = o => ({ invest: o.spend, cost: o.cost, sales: o.sales, revenue: o.revenue, profit: o.profit, roi: o.roi, ticket: o.ticket, cpa: o.cpa });
  const done = pick(m.sum);
  const projection = { invest: done.invest * k, cost: done.cost * k, sales: done.sales * k, revenue: done.revenue * k, profit: done.profit * k, roi: done.roi };
  const remaining = Math.max(0, m.daysTotal - Math.floor(m.elapsed));
  const need = g ? {
    invest: g.invest != null ? Math.max(0, (g.invest - done.invest) / Math.max(1, remaining)) : null,
    sales: g.sales != null ? Math.max(0, (g.sales - done.sales) / Math.max(1, remaining)) : null,
    revenue: g.revenue != null ? Math.max(0, (g.revenue - done.revenue) / Math.max(1, remaining)) : null,
    profit: g.profit != null ? Math.max(0, (g.profit - done.profit) / Math.max(1, remaining)) : null
  } : null;
  res.json({
    month, bm, goal: g, done, projection, need, remaining_days: remaining, days_total: m.daysTotal, elapsed: m.elapsed,
    series: m.series.map(d => ({ day: d.day, invest: d.spend, cost: d.cost, sales: d.sales, revenue: d.revenue, profit: d.profit, roi: d.roi })),
    prev_month: { month: prevMonth, ...pick(pm.sum) }
  });
}));
router.put('/goals', wrap(async (req, res) => {
  const b = req.body || {};
  const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : null;
  if (!month) throw bad('Mês inválido');
  const num = v => (v === '' || v === null || v === undefined || !isFinite(Number(v)) ? null : Number(v));
  await db.query(
    `INSERT INTO goals (month, invest, sales, revenue, profit, roi, notes, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
     ON CONFLICT (month) DO UPDATE SET invest=$2, sales=$3, revenue=$4, profit=$5, roi=$6, notes=$7, updated_at=NOW()`,
    [month, num(b.invest), num(b.sales) == null ? null : Math.round(num(b.sales)), num(b.revenue), num(b.profit), num(b.roi), b.notes || null]);
  res.json({ ok: true });
}));

// ── CRIATIVOS ────────────────────────────────────────────────────────────
// ranking: com venda real (etiqueta) vale o ROI real; sem etiqueta, vale o que o Face mede:
// custo por compra do Face e, no empate, CTR. Só entra no ranking quem gastou o mínimo.
// os padrões dos criativos varrem 60 dias de anúncios: guarda o resultado por 10 min (mesma BM/dia)
const creCache = new Map();
router.get('/creatives', wrap(async (req, res, next) => {
  const ck = `${req.query.bm || ''}|${req.query.from || ''}|${req.query.to || ''}|${T.today()}`;
  const hit = creCache.get(ck);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return res.json(hit.body);
  const send = res.json.bind(res);
  res.json = body => { creCache.set(ck, { at: Date.now(), body }); if (creCache.size > 20) creCache.delete(creCache.keys().next().value); return send(body); };
  return creativesFull(req, res, next);
}));
const creativesFull = wrap(async (req, res) => {
  const to = dayParam(req.query.to, T.today());
  const from7 = dayParam(req.query.from, T.addDays(to, -6)), from30 = T.addDays(to, -29);
  const bm = bmParam(req.query.bm);
  const ads = (await metrics.objectRows('ad', from7, to, { bm })).filter(a => a.spend > 0 || a.status === 'ACTIVE');
  const series = await metrics.objectSeries('ad', ads.map(a => a.id), T.addDays(to, -6), to);
  const tg = await settings.get('targets');
  for (const a of ads) {
    const s = series[a.id] || [];
    a.ctr_series = s.map(x => Math.round(x.ctr * 100) / 100);
    a.fatigue = metrics.fatigue(s);
  }
  const minSpend = Math.max(15, tg.cpa_target * 2);
  const byReal = ads.some(a => a.sales > 0);
  const score = a => byReal ? a.roi : (a.cpa_face ? 1000 / a.cpa_face : 0) + a.ctr / 100;
  const ranked = ads.filter(a => a.spend >= minSpend && (byReal ? a.sales > 0 : a.fb_purchases > 0 || a.ctr > 0)).sort((x, y) => score(y) - score(x));
  ranked.forEach((a, i) => { a.rank = i + 1; });
  for (const a of ads) {
    a.state = a.status !== 'ACTIVE' ? 'off' : a.fatigue.score >= 75 ? 'saturated' : a.fatigue.score >= 55 ? 'tiring'
      : a.rank && a.rank <= 3 ? 'champion' : (a.days_on != null && a.days_on <= 2) ? 'new' : 'healthy';
  }
  ads.sort((a, b) => (a.rank || 9999) - (b.rank || 9999) || b.spend - a.spend);
  // padrões (30 dias): nº de imagens por campanha, modelo, vida útil
  const camps30 = await metrics.objectRows('campaign', from30, to, { bm, all: true });
  const byCount = {}, byModel = {};
  const cnt = await db.query(`SELECT campaign_id, COUNT(*)::int n FROM ads GROUP BY 1`);
  const cmap = Object.fromEntries(cnt.rows.map(r => [r.campaign_id, r.n]));
  const modelOf = name => { const p = String(name || '').toUpperCase().split(/[-_|\s]+/); const i = p.findIndex(x => x === 'IMG' || x === 'VID'); return i >= 0 && p[i + 1] ? p[i + 1] : null; };
  for (const c of camps30) {
    if (!c.spend) continue;
    const n = cmap[c.id] || 0;
    const k = n <= 1 ? '1' : n <= 3 ? '2–3' : n <= 5 ? '4–5' : '6+';
    const b = byCount[k] = byCount[k] || { spend: 0, revenue: 0, campaigns: 0 };
    b.spend += c.spend; b.revenue += c.revenue; b.campaigns++;
    const m = modelOf(c.name) || 'Outros';
    const bm = byModel[m] = byModel[m] || { spend: 0, revenue: 0, campaigns: 0 };
    bm.spend += c.spend; bm.revenue += c.revenue; bm.campaigns++;
  }
  // vida útil: dias do início até o 1º dia com cansaço ≥ 55
  const all = await metrics.objectRows('ad', T.addDays(to, -59), to, { bm, all: true });
  const s60 = await metrics.objectSeries('ad', all.map(a => a.id), T.addDays(to, -59), to);
  const life = { '1–3': 0, '4–6': 0, '7–9': 0, '10+': 0 };
  for (const a of all) {
    const s = s60[a.id] || [];
    for (let i = 3; i < s.length; i++) {
      if (metrics.fatigue(s.slice(Math.max(0, i - 5), i + 1)).score >= 55) {
        const d = i + 1;
        life[d <= 3 ? '1–3' : d <= 6 ? '4–6' : d <= 9 ? '7–9' : '10+']++;
        break;
      }
    }
  }
  const fmt = o => Object.entries(o).map(([k, v]) => ({ key: k, roi: metrics.div(v.revenue, v.spend), campaigns: v.campaigns, spend: v.spend }));
  const order = ['1', '2–3', '4–5', '6+'];
  res.json({
    ads, rank_by: byReal ? 'real' : 'face', min_spend: minSpend, from: from7, to,
    patterns: {
      by_count: fmt(byCount).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)),
      by_model: fmt(byModel).sort((a, b) => b.roi - a.roi),
      life: Object.entries(life).map(([key, n]) => ({ key, n }))
    }
  });
});

// ── CRIATIVOS POR IMAGEM ─────────────────────────────────────────────────
// cada item = uma imagem (mesmo hash), somando todos os anúncios/campanhas/contas onde ela roda
router.get('/creatives/images', wrap(async (req, res) => {
  const to = dayParam(req.query.to, T.today());
  const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
  res.json(await creatives.byImage(T.addDays(to, -(days - 1)), to, bmParam(req.query.bm)));
}));

// avisos graves das últimas 24h (barra fixa no topo do app)
router.get('/alerts/active', wrap(async (req, res) => {
  const { rows } = await db.query(`SELECT id, kind, title, detail, created_at FROM alerts
    WHERE kind IN ('account_down','ad_rejected','token') AND dismissed_at IS NULL AND created_at > NOW() - INTERVAL '24 hours' ORDER BY created_at DESC LIMIT 20`);
  res.json(rows);
}));
// "Ciente": some da barra em todos os aparelhos
router.post('/alerts/dismiss', wrap(async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger);
  if (ids.length) await db.query('UPDATE alerts SET dismissed_at = NOW() WHERE id = ANY($1) AND dismissed_at IS NULL', [ids]);
  res.json({ ok: true, dismissed: ids.length });
}));

// ── ESCALA ───────────────────────────────────────────────────────────────
router.get('/scale', wrap(async (req, res) => {
  const to = T.yesterday();
  const from = T.addDays(to, -59);
  const days = (await metrics.daySeries(from, to)).filter(d => d.spend > 0 && d.has_app);
  const tg = await settings.get('targets');
  // faixas de R$ 500: ROI médio em cada uma
  const bins = {};
  for (const d of days) {
    const k = Math.floor(d.spend / 500) * 500;
    const b = bins[k] = bins[k] || { from: k, to: k + 500, days: 0, spend: 0, revenue: 0 };
    b.days++; b.spend += d.spend; b.revenue += d.revenue;
  }
  const bands = Object.values(bins).sort((a, b) => a.from - b.from).map(b => ({ ...b, roi: metrics.div(b.revenue, b.spend) }));
  const okBands = bands.filter(b => b.roi >= tg.roi_goal && b.days >= 2);
  const ideal = okBands.length ? { from: Math.min(...okBands.map(b => b.from)), to: Math.max(...okBands.map(b => b.to)) } : null;
  const above = ideal ? days.filter(d => d.spend > ideal.to) : [];
  // custo por venda pelo tamanho da campanha (gasto diário de cada campanha)
  const { rows: cd } = await db.query(`
    SELECT f.spend::float spend, COALESCE(ai.sales, an.sales, 0)::float sales
    FROM fb_daily f LEFT JOIN campaigns c ON c.id = f.object_id
    LEFT JOIN app_attrib ai ON ai.day = f.day AND ai.kind='campaign' AND ai.key = f.object_id
    LEFT JOIN app_attrib an ON ai.key IS NULL AND an.day = f.day AND an.kind='campaign' AND LOWER(an.key) = LOWER(c.name)
    WHERE f.level='campaign' AND f.day BETWEEN $1 AND $2 AND f.spend > 5`, [T.addDays(to, -29), to]);
  const bk = [['até 50', 0, 50], ['50–100', 50, 100], ['100–200', 100, 200], ['200+', 200, 1e9]].map(([label, lo, hi]) => {
    const r = cd.filter(x => x.spend > lo && x.spend <= hi);
    const sp = r.reduce((s, x) => s + x.spend, 0), sl = r.reduce((s, x) => s + x.sales, 0);
    return { label, cpa: sl ? sp / sl : null, n: r.length };
  });
  const { rows: coh } = await db.query(`
    SELECT to_char(c.day,'YYYY-MM-DD') AS day, c.rev_d0::float d0, c.rev_d7::float d7, c.rev_d30::float d30,
           (SELECT COALESCE(SUM(spend),0) FROM fb_daily f WHERE f.level='account' AND f.day = c.day)::float spend
    FROM app_cohort c WHERE c.day BETWEEN $1 AND $2 ORDER BY c.day`, [T.addDays(to, -44), to]);
  const today = T.today();
  res.json({
    days: days.map(d => ({ day: d.day, spend: d.spend, roi: d.roi })),
    bands, ideal, goal: tg.roi_goal,
    above: { n: above.length, roi: metrics.div(above.reduce((s, d) => s + d.revenue, 0), above.reduce((s, d) => s + d.spend, 0)) },
    buckets: bk,
    cohort: coh.filter(c => c.spend > 0).map(c => ({
      day: c.day, d0: c.d0 / c.spend, d7: T.daysBetween(c.day, today) > 7 ? c.d7 / c.spend : null, d30: T.daysBetween(c.day, today) > 30 ? c.d30 / c.spend : null
    }))
  });
}));

// ── CONTAS E PERFIS ──────────────────────────────────────────────────────
router.get('/structure', wrap(async (req, res) => {
  const day = T.today();
  const [{ rows: profiles }, { rows: bms }, { rows: accs }, { rows: domains }] = await Promise.all([
    db.query('SELECT * FROM profiles ORDER BY (role = \'cofre\') DESC, id'),
    db.query(`SELECT id, meta_id, name, profile_id, token_ok, last_error, last_sync_at, archived_at, access, access_at, (token_enc IS NOT NULL OR meta_id LIKE 'demo_%') AS has_token FROM bms ORDER BY id`),
    db.query(`SELECT a.*, COALESCE(f.spend,0)::float spend_today,
                (SELECT COALESCE(SUM(COALESCE(c.daily_budget,0)),0) FROM campaigns c WHERE c.account_id = a.id AND c.status='ACTIVE')::float
                + (SELECT COALESCE(SUM(s.daily_budget),0) FROM adsets s JOIN campaigns c ON c.id = s.campaign_id WHERE s.account_id = a.id AND s.status='ACTIVE' AND c.status='ACTIVE' AND c.daily_budget IS NULL)::float AS budget
              FROM ad_accounts a LEFT JOIN fb_daily f ON f.level='account' AND f.object_id = a.id AND f.day = $1 ORDER BY a.name`, [day]),
    db.query(`SELECT d.*, (SELECT COUNT(*) FROM ad_accounts a WHERE a.domain_id = d.id)::int AS accounts FROM domains d ORDER BY d.id`)
  ]);
  // checagens só olham BMs em uso (arquivadas ficam de fora)
  const live = new Set(bms.filter(b => !b.archived_at).map(b => b.id));
  const liveAccs = accs.filter(a => a.bm_id == null || live.has(a.bm_id));
  const total = accs.reduce((s, a) => s + a.spend_today, 0);
  for (const a of accs) a.share = total ? a.spend_today / total * 100 : 0;
  const tg = await settings.get('targets');
  const vault = profiles.find(p => p.role === 'cofre');
  const checks = [];
  if (vault) {
    const idle = vault.last_used_at ? T.daysBetween(new Date(vault.last_used_at).toISOString().slice(0, 10), day) : null;
    checks.push({ ok: idle === null || idle >= 3, title: 'Perfil cofre não anuncia', detail: idle === null ? 'Sem registro de uso' : `Último uso há ${idle} dias` });
  } else checks.push({ ok: false, title: 'Falta o perfil cofre', detail: 'Um perfil admin de todas as BMs que nunca anuncia' });
  const top = [...liveAccs].sort((a, b) => b.share - a.share)[0];
  if (top && total) checks.push({ ok: top.share <= tg.max_account_share, title: `${top.name} tem ${Math.round(top.share)}% do gasto do dia`, detail: `O ideal é nenhuma conta passar de ${tg.max_account_share}%` });
  const cards = new Set(liveAccs.map(a => a.card_label || a.funding_label).filter(Boolean));
  const bmCount = new Set(liveAccs.map(a => a.bm_id)).size;
  checks.push({ ok: cards.size >= bmCount, title: cards.size >= bmCount ? 'Cada BM com cartão próprio' : 'Cartões repetidos entre BMs', detail: `${cards.size} cartões para ${bmCount} BMs` });
  const reserves = liveAccs.filter(a => a.is_reserve && a.account_status === 1).length;
  checks.push({ ok: reserves >= 2, title: `${reserves} conta${reserves === 1 ? '' : 's'} reserva pronta${reserves === 1 ? '' : 's'}`, detail: 'Ter 2 evita parar a operação se duas caírem no mesmo dia' });
  res.json({ profiles, bms, accounts: accs, domains, checks });
}));

router.post('/profiles', wrap(async (req, res) => {
  const { name, role = 'operador' } = req.body;
  if (!name) throw bad('Dê um nome ao perfil');
  const { rows } = await db.query('INSERT INTO profiles (name, role) VALUES ($1,$2) RETURNING *', [String(name).slice(0, 80), role === 'cofre' ? 'cofre' : 'operador']);
  res.json(rows[0]);
}));
router.patch('/profiles/:id', wrap(async (req, res) => {
  const f = pickFields(req.body, ['name', 'role', 'status', 'notes', 'last_used_at']);
  res.json(await patch('profiles', req.params.id, f));
}));
router.delete('/profiles/:id', wrap(async (req, res) => {
  await db.query('DELETE FROM profiles WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));
router.patch('/bms/:id', wrap(async (req, res) => {
  const f = pickFields(req.body, ['name', 'profile_id']);
  res.json(await patch('bms', req.params.id, f));
}));
// busca de novo no Face os últimos N dias das contas da BM e reenvia ao Andrômeda os dias que mudaram
router.post('/bms/:id/backfill', wrap(async (req, res) => res.json(await collector.backfillBm(+req.params.id, req.body.days || 45))));
// arquivar: para de ler a BM no Face e tira das listas/filtros; o histórico (gasto, vendas) fica
router.post('/bms/:id/archive', wrap(async (req, res) => {
  const { rows } = await db.query('UPDATE bms SET archived_at = NOW() WHERE id = $1 AND archived_at IS NULL RETURNING id, name', [req.params.id]);
  if (!rows[0]) throw bad('BM não encontrada ou já arquivada');
  // orçamento de hoje das contas dela sai da conta (não fica orçamento fantasma)
  await db.query('UPDATE budget_acc_log SET total = 0, updated_at = NOW() WHERE day = $1 AND bm_id = $2', [T.today(), req.params.id]).catch(() => {});
  res.json({ ok: true, bm: rows[0] });
}));
router.post('/bms/:id/unarchive', wrap(async (req, res) => {
  const { rows } = await db.query('UPDATE bms SET archived_at = NULL WHERE id = $1 RETURNING id, name', [req.params.id]);
  if (!rows[0]) throw bad('BM não encontrada');
  res.json({ ok: true, bm: rows[0] });
}));
// quem tem acesso à BM: ler agora no Face, convidar por e-mail, cancelar convite
router.get('/bms/:id/access', wrap(async (req, res) => {
  const a = await access.read(req.params.id);
  res.json({ ...a, history: await access.history(req.params.id) });
}));
router.post('/bms/:id/access/invite', wrap(async (req, res) => res.json(await access.invite(req.params.id, req.body || {}))));
router.post('/bms/:id/access/grant', wrap(async (req, res) => res.json(await access.grantAll(req.params.id, (req.body || {}).user))));
router.post('/bms/:id/access/cancel', wrap(async (req, res) => res.json(await access.cancelInvite(req.params.id, (req.body || {}).id))));
router.delete('/bms/:id', wrap(async (req, res) => {
  await db.query('UPDATE ad_accounts SET bm_id = NULL WHERE bm_id = $1', [req.params.id]);
  await db.query('DELETE FROM bms WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));
router.patch('/accounts/:id', wrap(async (req, res) => {
  const f = pickFields(req.body, ['card_label', 'is_reserve', 'domain_id', 'notes']);
  res.json(await patch('ad_accounts', req.params.id, f));
}));
router.post('/domains', wrap(async (req, res) => {
  const d = String(req.body.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!d) throw bad('Informe o domínio');
  const { rows } = await db.query('INSERT INTO domains (domain, status) VALUES ($1,$2) ON CONFLICT (domain) DO UPDATE SET status = $2 RETURNING *', [d, req.body.status || 'ok']);
  res.json(rows[0]);
}));
router.patch('/domains/:id', wrap(async (req, res) => res.json(await patch('domains', req.params.id, pickFields(req.body, ['status', 'notes'])))));
router.delete('/domains/:id', wrap(async (req, res) => { await db.query('DELETE FROM domains WHERE id = $1', [req.params.id]); res.json({ ok: true }); }));

// conta caiu → pra onde vai o orçamento
router.get('/redistribute/:account', wrap(async (req, res) => {
  const { rows } = await db.query(`
    SELECT a.id, a.name, a.account_status, a.is_reserve, a.spend_cap::float,
      (SELECT COALESCE(SUM(COALESCE(c.daily_budget,0)),0) FROM campaigns c WHERE c.account_id = a.id AND c.status='ACTIVE')::float
      + (SELECT COALESCE(SUM(s.daily_budget),0) FROM adsets s JOIN campaigns c ON c.id = s.campaign_id WHERE s.account_id = a.id AND s.status='ACTIVE' AND c.status='ACTIVE' AND c.daily_budget IS NULL)::float AS budget
    FROM ad_accounts a LEFT JOIN bms b ON b.id = a.bm_id WHERE b.archived_at IS NULL`);
  const down = rows.find(r => r.id === req.params.account);
  if (!down) throw bad('Conta não encontrada');
  const from = T.addDays(T.today(), -7), to = T.yesterday();
  const camps = await metrics.objectRows('campaign', from, to);
  const accRoi = {};
  for (const c of camps) { const x = accRoi[c.account_id] = accRoi[c.account_id] || { s: 0, r: 0 }; x.s += c.spend; x.r += c.revenue; }
  const tg = await settings.get('targets');
  const cands = rows.filter(r => r.id !== down.id && r.account_status === 1).map(r => {
    const roi = accRoi[r.id] ? metrics.div(accRoi[r.id].r, accRoi[r.id].s) : null;
    const room = r.spend_cap ? Math.max(0, r.spend_cap - r.budget) : 500;
    return { ...r, roi, room };
  }).filter(r => r.is_reserve || (r.roi !== null && r.roi >= tg.roi_goal * 0.9)).sort((a, b) => (b.is_reserve - a.is_reserve) || ((b.roi || 0) - (a.roi || 0)));
  let left = down.budget || 0;
  const plan = [];
  for (const c of cands) {
    if (left <= 0) break;
    const maxAdd = c.is_reserve ? Math.min(left, 150) : Math.min(left, Math.round(c.budget * tg.max_change_pct / 100) || 60, c.room);
    if (maxAdd <= 0) continue;
    plan.push({ id: c.id, name: c.name, add: Math.round(maxAdd), reserve: c.is_reserve, roi: c.roi });
    left -= maxAdd;
  }
  res.json({ account: down, budget: down.budget, plan, uncovered: Math.max(0, Math.round(left)) });
}));

// ── CONECTAR BM (chave do usuário do sistema) ────────────────────────────
router.post('/bms/connect', wrap(async (req, res) => {
  const token = String(req.body.token || '').trim();
  if (token.length < 20) throw bad('Cole a chave inteira (ela é bem longa)');
  let me, accs;
  try {
    me = await meta.whoAmI(token);
    accs = await meta.adAccounts(token);
  } catch (err) {
    if (err.tokenInvalid || /token/i.test(err.message)) throw bad('Essa chave não funcionou (inválida, incompleta ou expirada). Gere uma nova no usuário do sistema e cole de novo. Detalhe: ' + err.message);
    if (err.code === 200 || err.code === 10) throw bad('A chave não tem permissão pra ler as contas. Marque ads_read e business_management ao gerar. Detalhe: ' + err.message);
    throw bad('O Facebook recusou: ' + err.message);
  }
  if (!accs.length) throw bad('A chave funcionou, mas nenhuma conta de anúncio está atribuída a esse usuário do sistema. Atribua as contas a ele na BM.');
  const groups = {};
  for (const a of accs) {
    const k = a.business ? a.business.id : 'me_' + me.id;
    (groups[k] = groups[k] || { name: a.business ? a.business.name : (req.body.name || me.name), accs: [] }).accs.push(a);
  }
  const enc = encrypt(token);
  const out = [];
  const bmIds = [];
  for (const [metaId, g] of Object.entries(groups)) {
    const { rows } = await db.query(
      `INSERT INTO bms (meta_id, name, token_enc, token_ok, last_error, profile_id) VALUES ($1,$2,$3,true,NULL,$4)
       ON CONFLICT (meta_id) DO UPDATE SET token_enc = $3, token_ok = true, last_error = NULL, name = COALESCE(bms.name, $2) RETURNING id`,
      [metaId, g.name, enc, req.body.profile_id || null]);
    for (const a of g.accs) {
      await db.query(
        `INSERT INTO ad_accounts (id, bm_id, name, account_status, disable_reason, currency, timezone_name, spend_cap, amount_spent, funding_label, card_label, last_sync_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,NOW())
         ON CONFLICT (id) DO UPDATE SET bm_id=$2, name=$3, account_status=$4, disable_reason=$5, funding_label=COALESCE($10, ad_accounts.funding_label), last_sync_at=NOW()`,
        [a.id, rows[0].id, a.name, a.account_status, a.disable_reason, a.currency, a.timezone_name, a.spend_cap, a.amount_spent, a.funding_label]);
    }
    out.push({ bm: g.name, accounts: g.accs.map(a => a.name) });
    bmIds.push(rows[0].id);
  }
  // primeiro a leitura de hoje; depois busca os dias passados dessas contas (se já rodavam fora do Argos)
  collector.collect().catch(() => {}).finally(async () => { for (const id of bmIds) await collector.backfillBm(id).catch(() => {}); });
  res.json({ ok: true, user: me.name, bms: out, warning: DEMO() ? 'O Argos está em modo demonstração: desligue DEMO_MODE pra ver os dados reais.' : null });
}));

// ── REGRAS E APROVAÇÕES ──────────────────────────────────────────────────
router.get('/rules', wrap(async (req, res) => {
  const { rows } = await db.query('SELECT * FROM rules ORDER BY id');
  res.json({ rules: rows, guards: await settings.get('guards') });
}));
router.post('/rules', wrap(async (req, res) => {
  const { name, kind, params = {}, mode = 'notify' } = req.body;
  if (!['roi_low', 'roi_high', 'spend_no_sale', 'fatigue', 'day_roi_low'].includes(kind)) throw bad('Tipo de regra inválido');
  const { rows } = await db.query('INSERT INTO rules (name, kind, params, mode) VALUES ($1,$2,$3,$4) RETURNING *', [name || kind, kind, params, mode]);
  res.json(rows[0]);
}));
router.patch('/rules/:id', wrap(async (req, res) => {
  const f = pickFields(req.body, ['name', 'params', 'mode', 'enabled']);
  if (f.mode && !['notify', 'approve', 'auto'].includes(f.mode)) throw bad('Modo inválido');
  if (f.mode === 'auto' && !(await settings.get('guards')).auto_enabled) throw bad('O modo automático é liberado em Conexões, depois que você confiar nas regras');
  res.json(await patch('rules', req.params.id, f));
}));
router.delete('/rules/:id', wrap(async (req, res) => { await db.query('DELETE FROM rules WHERE id = $1', [req.params.id]); res.json({ ok: true }); }));

router.get('/actions', wrap(async (req, res) => {
  const pending = req.query.status === 'pending';
  const { rows } = await db.query(
    `SELECT a.*, r.name AS rule_name FROM actions a LEFT JOIN rules r ON r.id = a.rule_id
     WHERE ${pending ? "a.status = 'pending'" : "a.status <> 'pending'"} ORDER BY a.created_at DESC LIMIT 60`);
  res.json(rows);
}));
router.post('/actions/:id/approve', wrap(async (req, res) => res.json(await actions.execute(req.params.id))));
router.post('/actions/:id/ignore', wrap(async (req, res) => { await actions.ignore(req.params.id); res.json({ ok: true }); }));
router.post('/actions/:id/undo', wrap(async (req, res) => { await actions.undo(req.params.id); res.json({ ok: true }); }));

// ── ALERTAS E DIÁRIO ─────────────────────────────────────────────────────
router.get('/alerts', wrap(async (req, res) => {
  const { rows } = await db.query('SELECT * FROM alerts ORDER BY created_at DESC LIMIT 50');
  res.json(rows);
}));
router.post('/alerts/seen', wrap(async (req, res) => { await db.query('UPDATE alerts SET seen = true WHERE seen = false'); res.json({ ok: true }); }));
router.post('/notes', wrap(async (req, res) => {
  const day = dayParam(req.body.day, T.today());
  if (!req.body.title) throw bad('Escreva o que mudou');
  const { rows } = await db.query('INSERT INTO notes (day, title, detail, kind) VALUES ($1,$2,$3,$4) RETURNING *', [day, String(req.body.title).slice(0, 140), req.body.detail || null, req.body.kind || 'mudanca']);
  res.json(rows[0]);
}));
router.delete('/notes/:id', wrap(async (req, res) => { await db.query('DELETE FROM notes WHERE id = $1', [req.params.id]); res.json({ ok: true }); }));

// ── RELATÓRIOS ───────────────────────────────────────────────────────────
router.get('/reports', wrap(async (req, res) => {
  const period = reports.PERIODS.includes(req.query.period) ? req.query.period : 'day';
  const { rows } = await db.query(`SELECT id, to_char(day,'YYYY-MM-DD') AS day, to_char(period_end,'YYYY-MM-DD') AS period_end, period, title, summary, source, created_at, updated_at, content->'kpis' AS kpis
    FROM reports WHERE period = $1 ORDER BY day DESC, id DESC LIMIT 30`, [period]);
  res.json(rows);
}));
router.get('/reports/:id', wrap(async (req, res) => res.json(await reports.full(req.params.id))));
router.get('/daynums', wrap(async (req, res) => {
  const to = T.yesterday();
  res.json((await metrics.daySeries(T.addDays(to, -13), to)).reverse());
}));

// ── CONFIGURAÇÕES / CONEXÕES ─────────────────────────────────────────────
router.get('/settings', wrap(async (req, res) => {
  const s = await settings.all();
  const { rows: andLog } = await db.query('SELECT * FROM andromeda_log ORDER BY sent_at DESC LIMIT 6');
  const { rows: sync } = await db.query('SELECT * FROM sync_log ORDER BY created_at DESC LIMIT 8');
  const { rows: subs } = await db.query('SELECT COUNT(*)::int n FROM push_subs');
  const { rows: bms } = await db.query('SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE token_ok)::int ok FROM bms WHERE token_enc IS NOT NULL AND archived_at IS NULL');
  const { rows: rep } = await db.query(`SELECT created_at FROM reports WHERE source = 'claude' ORDER BY created_at DESC LIMIT 1`);
  const { rows: tagged } = await db.query(`SELECT COALESCE(SUM(tagged_visitors),0)::int t, COALESCE(SUM(visitors),0)::int v FROM app_daily WHERE day >= $1`, [T.addDays(T.today(), -2)]);
  res.json({
    targets: s.targets, guards: s.guards, collect: s.collect, notify: s.notify,
    andromeda: { ...s.andromeda, secret: s.andromeda.secret ? '••••' + String(s.andromeda.secret).slice(-4) : '' },
    andromeda_log: andLog, sync_log: sync, push_subs: subs[0].n, bms: bms[0], last_report: rep[0] || null,
    app_connected: appdb.enabled(), demo: DEMO(), demo_data: !!s.demo, collector: collector.status(),
    tagged: tagged[0], meta_version: meta.VERSION,
    utm_template: 'utm_source=fb&utm_campaign={{campaign.id}}&utm_medium={{adset.id}}&utm_content={{ad.id}}&utm_term={{placement}}'
  });
}));
router.patch('/settings/:key', wrap(async (req, res) => {
  const key = req.params.key;
  if (!['targets', 'guards', 'collect', 'notify', 'andromeda'].includes(key)) throw bad('Configuração desconhecida');
  const body = { ...req.body };
  if (key === 'andromeda' && (body.secret === undefined || String(body.secret).startsWith('••••'))) delete body.secret;
  await settings.merge(key, body);
  res.json({ ok: true, [key]: await settings.get(key) });
}));
router.post('/andromeda/test', wrap(async (req, res) => res.json(await andromeda.sendDay(T.today(), false))));
router.post('/sync', wrap(async (req, res) => res.json(await collector.collect({ force: true }))));
router.post('/demo/clear', wrap(async (req, res) => {
  if (DEMO()) throw bad('Primeiro troque DEMO_MODE para 0 no EasyPanel e reinicie; depois apague a demonstração.');
  await require('../lib/demo').clear();
  res.json({ ok: true });
}));

// ── NOTIFICAÇÕES ─────────────────────────────────────────────────────────
router.post('/push/subscribe', wrap(async (req, res) => {
  const s = req.body || {};
  if (!s.endpoint || !s.keys) throw bad('Inscrição inválida');
  await db.query('INSERT INTO push_subs (endpoint, keys, user_agent) VALUES ($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET keys = $2', [s.endpoint, s.keys, String(req.headers['user-agent'] || '').slice(0, 200)]);
  res.json({ ok: true });
}));
router.post('/push/test', wrap(async (req, res) => {
  const n = await notify.push(null, 'Argos conectado', 'As notificações estão funcionando neste aparelho.', '/');
  res.json({ ok: true, sent: n });
}));

// ── helpers ──────────────────────────────────────────────────────────────
function pickFields(body, allowed) {
  const out = {};
  for (const k of allowed) if (body[k] !== undefined) out[k] = body[k] === '' ? null : body[k];
  return out;
}
async function patch(table, id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) throw bad('Nada pra mudar');
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const { rows } = await db.query(`UPDATE ${table} SET ${sets} WHERE id = $1 RETURNING *`, [id, ...keys.map(k => fields[k])]);
  if (!rows[0]) throw Object.assign(new Error('Não encontrado'), { status: 404 });
  if (rows[0].token_enc) delete rows[0].token_enc;
  return rows[0];
}

module.exports = router;
