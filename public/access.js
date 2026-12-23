/* Argos — quem tem acesso a cada BM: cartão na tela Contas + janela pra ver e convidar pessoas.
   Carregado depois do app.js; usa as funções que ele expõe em window.ARGOS. */
(function () {
'use strict';
const { $, $$, ic, esc, api, toast, sheet, ago, initials, me } = window.ARGOS;

// cartão com a última leitura guardada (abrir a BM lê no Facebook na hora)
function accessCard(bms) {
  const withKey = bms.filter(b => b.has_token);
  if (!withKey.length) return '';
  const line = b => {
    const a = b.access;
    if (!a) return ['info', 'Ainda não lida', 'Toque em Ver acessos'];
    if (a.admins == null) return ['warn', 'Não deu pra ler', 'Abra pra ver o motivo'];
    const names = (a.people || []).filter(p => p.admin).map(p => p.name || p.email).join(', ');
    const wait = (a.pending || []).length;
    const label = a.admins === 1 ? '1 administrador só' : a.admins ? `${a.admins} administradores` : 'Nenhum administrador';
    return [a.admins > 1 ? 'good' : 'warn', label, [names, wait ? `${wait} convite${wait > 1 ? 's' : ''} sem resposta` : ''].filter(Boolean).join(' · ')];
  };
  const row = b => {
    const [k, l, t] = line(b);
    return `<div class="row acs"><div class="ico-box ib-${k}">${ic(k === 'good' ? 'check' : k === 'info' ? 'bm' : 'alert')}</div>
      <div class="acs-m"><div class="t">${esc(b.name)} <span class="pill p-${k}">${l}</span></div><div class="d">${esc(t)}${b.access_at ? ` · lido ${ago(b.access_at)}` : ''}</div></div>
      <button class="btn sm" data-act="bmAccess" data-id="${b.id}">Ver acessos</button></div>`;
  };
  return `<div class="card"><div class="card-h"><h3>Quem tem acesso às BMs</h3><span class="hint">Com 2 administradores ou mais, a queda de um perfil não leva a BM junto</span></div>
    <div class="card-b rows">${withKey.map(row).join('')}</div></div>`;
}

async function openAccess(b) {
  sheet({ title: `Acessos · ${esc(b.name)}`, wide: true, noOk: true, body: '<div id="acsB"><p>Lendo no Facebook…</p></div>' });
  const box = $('#acsB');
  const here = () => document.body.contains(box);
  const fail = m => { const e = $('#sheetErr'); if (here() && e) e.textContent = m; };

  // tudo que mexe no Face pede 2 toques: o 1º mostra o que vai acontecer
  const twice = (btn, label, run) => {
    btn.onclick = async () => {
      fail('');
      const l = label();
      if (!l) return;
      if (btn.dataset.sure !== l) { btn.dataset.sure = l; btn.textContent = l; return; }
      btn.disabled = true; btn.textContent = 'Enviando…';
      try { await run(); }
      catch (err) { fail(err.message); btn.disabled = false; btn.dataset.sure = ''; btn.textContent = btn.dataset.txt; }
    };
  };

  const person = (p, extra) => `<div class="row acs"><div class="avatar">${esc(initials(p.name || p.email))}</div>
    <div class="acs-m"><div class="t">${esc(p.name || p.email || 'Sem nome')}</div><div class="d">${p.name && p.email ? esc(p.email) + ' · ' : ''}${p.admin ? 'Administrador' : 'Funcionário'}</div></div>${extra || ''}</div>`;

  const draw = a => {
    if (!here()) return;
    const off = !me().guards.edit_enabled ? 'A edição do Argos está desligada. Ligue em Conexões pra convidar.'
      : a.can_manage === false ? 'A chave dessa BM foi criada sem a permissão business_management. Gere outra com todas as permissões e cole em Conexões.' : '';
    const doubt = a.robot_admin === false ? `O usuário "${esc(a.robot || 'radar')}" não é administrador dessa BM, então o Facebook pode recusar o convite.` : '';
    const people = a.people ? a.people.map(p => person(p)).join('') : `<p class="down">${esc(a.people_error || 'Não deu pra ler')}</p>`;
    const pend = a.pending
      ? a.pending.map(p => person(p, `<button class="btn sm" type="button" data-cancel="${esc(p.id)}" data-txt="Cancelar convite">Cancelar convite</button>`)).join('')
      : `<p class="down">${esc(a.pending_error || 'Não deu pra ler os convites')}</p>`;
    const form = off ? `<p class="down">${off}</p>` : `${doubt ? `<p class="acs-w">${doubt}</p>` : ''}
      <div class="form-row"><div class="field"><label for="acE">E-mail da pessoa</label><input id="acE" type="email" autocomplete="off" autocapitalize="none" placeholder="nome@email.com"></div>
      <div class="field"><label for="acR">Tipo de acesso</label><select id="acR"><option value="ADMIN">Administrador</option><option value="EMPLOYEE">Funcionário</option></select></div></div>
      <p>O Facebook manda o convite por e-mail e a pessoa precisa aceitar. Administrador controla a BM inteira: convide só gente de confiança.</p>
      <button class="btn primary" type="button" id="acS" data-txt="Enviar convite">Enviar convite</button>`;
    const hist = (a.history || []).map(h => `<div class="row acs"><div class="acs-m"><div class="t">${h.action === 'invite' ? 'Convite' : 'Cancelamento'} · ${esc(h.email)}</div>
      <div class="d">${h.ok ? 'O Facebook aceitou o pedido' : esc(h.detail)} · ${ago(h.created_at)}</div></div></div>`).join('');
    box.innerHTML = `
      <h4>Pessoas</h4><div class="rows">${people}</div>
      ${a.admins === 1 ? '<p class="acs-w">Só uma pessoa administra essa BM. Se o perfil dela cair, a BM vai junto.</p>' : ''}
      ${!a.pending || a.pending.length ? `<h4>Convites sem resposta</h4><div class="rows">${pend}</div>` : ''}
      <h4>Convidar pessoa</h4>${form}
      ${hist ? `<h4>Últimos pedidos pelo Argos</h4><div class="rows">${hist}</div>` : ''}`;

    const send = $('#acS');
    if (send) {
      const reset = () => { send.dataset.sure = ''; send.textContent = send.dataset.txt; };
      $('#acE').oninput = reset;
      $('#acR').onchange = reset;
      const form = () => ({ email: $('#acE').value.trim(), role: $('#acR').value });
      twice(send, () => {
        const f = form();
        if (!f.email || !$('#acE').checkValidity()) { fail('Confira o e-mail'); return ''; }
        return `Confirmar: ${f.email} como ${f.role === 'ADMIN' ? 'administrador' : 'funcionário'}`;
      }, async () => {
        await api(`/bms/${b.id}/access/invite`, { body: form() });
        toast('Convite enviado. Falta a pessoa aceitar');
        await load();
      });
    }
    $$('[data-cancel]', box).forEach(x => twice(x, () => 'Toque de novo pra cancelar', async () => {
      await api(`/bms/${b.id}/access/cancel`, { body: { id: x.dataset.cancel } });
      toast('Convite cancelado');
      await load();
    }));
  };

  const load = async () => {
    try { const a = await api(`/bms/${b.id}/access`); b.access = a; b.access_at = a.at; draw(a); }
    catch (err) { if (here()) { box.innerHTML = ''; fail(err.message); } }
  };
  await load();
}

window.ARGOS_ACCESS = { card: accessCard, open: openAccess };
})();
