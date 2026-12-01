#!/usr/bin/env node
// Bateria de fumaça da API (HTTP + Socket.IO reais), com contas temporárias.
//
//   npm run smoke                      → API em http://localhost:3000
//   npm run smoke -- http://host:porta → outra instância (ex.: o túnel)
//
// Cobre: health, autenticação (401), CORS + Private Network Access, perfil
// com campos nulos/vazios (sem 500), curtidas → "Quem curtiu você" → Match
// (sem encontro automático), conversa e mensagens, convite de encontro,
// comunidades (Avisos só admin, Geral, adicionar Matches, eventos com
// confirmados), eventos de socket (new_like_received, new_match,
// join_community_group, send_community_message), ids inválidos (4xx, nunca
// 500), troca de senha, rotas de admin e segurança (erros em JSON, upload só
// de imagem, força bruta no login, encontro só com Match, conta excluída fora
// do socket). No fim apaga TUDO o que criou.
const path = require('path');

process.chdir(path.join(__dirname, '..')); // o .env da API fica aqui
const db = require('../src/models');
const { io: conectarSocket } = require('socket.io-client');

const BASE = (process.argv[2] || process.env.SMOKE_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
const ORIGEM_VERCEL = 'https://openest-web.vercel.app';
const SENHA = 'Smoke#1234';
const SUFIXO = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;

const resultados = [];
function check(ok, rotulo, detalhe = '') {
  resultados.push({ ok: Boolean(ok), rotulo });
  console.log(`${ok ? '✅' : '❌'} ${rotulo}${!ok && detalhe ? ` — ${detalhe}` : ''}`);
  return Boolean(ok);
}

async function req(metodo, caminho, { token, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${caminho}`, {
    method: metodo,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  const texto = await res.text();
  try { json = texto ? JSON.parse(texto) : null; } catch { json = texto; }
  return { status: res.status, json, headers: res.headers };
}
const resumo = (r) => `HTTP ${r.status} ${JSON.stringify(r.json)?.slice(0, 160)}`;

function socketDe(token) {
  return new Promise((resolve, reject) => {
    const s = conectarSocket(BASE, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 8000 });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}
function esperar(socket, evento, filtro = () => true, ms = 5000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { socket.off(evento, ouvir); resolve(null); }, ms);
    function ouvir(dados) {
      if (!filtro(dados)) return;
      clearTimeout(t);
      socket.off(evento, ouvir);
      resolve(dados);
    }
    socket.on(evento, ouvir);
  });
}
const emitir = (socket, evento, dados) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ ok: false, error: 'sem resposta (timeout)' }), 6000);
  socket.emit(evento, dados, (resposta) => { clearTimeout(t); resolve(resposta); });
});

// Rotas reais da API (mesmas montagens do server.js).
function listarRotas() {
  const montagens = [
    ['/api/events', 'eventroutes'], ['/api/communities', 'communityRoutes'], ['/api', 'conversationRoutes'],
    ['/api', 'messageRoutes'], ['/api', 'reportRoutes'], ['/api/admin', 'adminRoutes'], ['/api/users', 'userRoutes'],
    ['/health', 'healthRoutes'], ['/api', 'interactionRoutes'],
  ];
  const lista = [];
  for (const [prefixo, arquivo] of montagens) {
    for (const layer of require(path.join(__dirname, '..', 'src', 'routes', arquivo)).stack) {
      if (!layer.route) continue;
      for (const m of Object.keys(layer.route.methods)) {
        lista.push({ metodo: m.toUpperCase(), caminho: (prefixo + layer.route.path).replace(/\/$/, '') || '/' });
      }
    }
  }
  return lista;
}

const criados = [];
const sockets = [];

async function registrar(tag) {
  const email = `smoke-${tag}-${SUFIXO}@teste.local`;
  const r = await req('POST', '/api/users/register', { body: { name: `Smoke ${tag}`, email, password: SENHA } });
  if (r.json?.user?.id) criados.push(r.json.user.id);
  check(r.status === 201 && r.json?.token, `cadastro da conta ${tag}`, resumo(r));
  return { id: r.json?.user?.id, token: r.json?.token, email, nome: `Smoke ${tag}` };
}

async function bateria() {
  console.log(`\n🔎 Bateria de fumaça contra ${BASE}\n`);

  // ── 1. Saúde, autenticação e CORS ───────────────────────────────────────
  check((await req('GET', '/health')).status === 200, 'GET /health responde 200');
  const a = await registrar('A');
  const b = await registrar('B');
  const c = await registrar('C');
  if (!a.token || !b.token || !c.token) throw new Error('Sem as 3 contas não dá para seguir.');

  let r = await req('GET', '/api/users/perfil');
  check(r.status === 401, 'rota protegida sem token → 401', resumo(r));
  r = await req('GET', '/api/users/perfil', { token: 'token-invalido' });
  check(r.status === 401, 'rota protegida com token inválido → 401', resumo(r));

  r = await req('OPTIONS', '/api/communities/1', {
    headers: {
      Origin: ORIGEM_VERCEL,
      'Access-Control-Request-Method': 'DELETE',
      'Access-Control-Request-Headers': 'authorization,content-type',
      'Access-Control-Request-Private-Network': 'true',
    },
  });
  const metodos = (r.headers.get('access-control-allow-methods') || '').toUpperCase();
  check(r.status === 204 || r.status === 200, 'preflight CORS da Vercel responde 2xx', resumo(r));
  check(r.headers.get('access-control-allow-origin') === ORIGEM_VERCEL, 'CORS libera a origem da Vercel');
  check(['DELETE', 'PATCH', 'OPTIONS'].every((m) => metodos.includes(m)), 'CORS permite DELETE, PATCH e OPTIONS', metodos);
  check(r.headers.get('access-control-allow-private-network') === 'true', 'Access-Control-Allow-Private-Network: true');
  r = await req('OPTIONS', '/api/communities/1', { headers: { Origin: 'https://site-malicioso.example', 'Access-Control-Request-Method': 'GET' } });
  check(!r.headers.get('access-control-allow-origin'), 'origem desconhecida não recebe CORS');

  // ── 2. Perfil com campos nulos/vazios (nunca 500) ───────────────────────
  const casosPerfil = [
    [{ bio: null }, 200, 'bio nula'],
    [{ bio: '' }, 200, 'bio vazia'],
    [{ photos: [] }, 200, 'galeria vazia'],
    [{ photos: null }, 400, 'photos nulo'],
    [{ name: '' }, 400, 'nome vazio'],
    [{ name: null }, 400, 'nome nulo'],
    [{ birth_date: 'abc' }, 400, 'data de nascimento inválida'],
    [{}, 400, 'corpo vazio'],
    [{ birth_date: '1995-05-10', gender: 'Mulher', status_relacionamento: 'casal', bio: 'Perfil de teste' }, 200, 'perfil completo'],
  ];
  for (const [body, esperado, rotulo] of casosPerfil) {
    r = await req('PUT', '/api/users/perfil', { token: a.token, body });
    check(r.status === esperado, `PUT /perfil: ${rotulo} → ${esperado}`, resumo(r));
  }
  r = await req('PATCH', '/api/users/perfil', { token: a.token, body: { modo_discreto: false } });
  check(r.status === 200, 'PATCH /perfil (modo discreto) → 200', resumo(r));
  r = await req('GET', '/api/users/perfil', { token: a.token });
  check(r.status === 200 && !('password_hash' in (r.json || {})) && 'verificado' in (r.json || {}), 'GET /perfil sem senha e com o campo verificado', resumo(r));
  r = await req('POST', '/api/users/upload-photo', { token: a.token, body: {} });
  check(r.status === 400, 'upload de foto sem arquivo → 400 (não 500)', resumo(r));
  r = await req('POST', '/api/users/verify-photo', { token: a.token, body: {} });
  check(r.status === 400, 'verificação por selfie sem arquivo → 400 (rota existe)', resumo(r));
  r = await req('GET', '/api/users/buscar', { token: a.token });
  check(r.status === 200, 'GET /users/buscar (Descobrir) → 200', resumo(r));

  // ── 3. Sockets + curtidas → Quem curtiu você → Match ────────────────────
  const sa = await socketDe(a.token); sockets.push(sa);
  const sb = await socketDe(b.token); sockets.push(sb);
  check(sa.connected && sb.connected, 'Socket.IO conecta com o JWT');

  const avisoCurtida = esperar(sb, 'new_like_received', (d) => d?.fromUser?.id === c.id);
  r = await req('POST', '/api/interactions', { token: c.token, body: { targetUserId: b.id, type: 'like', source: null, communityId: null } });
  check(r.status === 201 && r.json?.matched === false, 'curtir com source/communityId nulos → 201', resumo(r));
  check(Boolean(await avisoCurtida), 'socket new_like_received chega para quem foi curtido');

  r = await req('POST', '/api/interactions', { token: a.token, body: { targetUserId: b.id } });
  check(r.status === 201 && r.json?.status === 'liked_by_me', 'A curte B → liked_by_me', resumo(r));
  r = await req('GET', '/api/interactions/received', { token: b.token });
  const recebidas = r.json?.likes || [];
  check(r.status === 200 && recebidas.some((l) => l.id === a.id) && recebidas.some((l) => l.id === c.id), 'GET /interactions/received lista A e C', resumo(r));
  r = await req('GET', `/api/users/${a.id}`, { token: b.token });
  check(r.status === 200 && r.json?.relationshipWithMe === 'liked_me' && Array.isArray(r.json?.photos), 'GET /users/:id → relationshipWithMe liked_me', resumo(r));

  const matchA = esperar(sa, 'new_match');
  const matchB = esperar(sb, 'new_match');
  r = await req('POST', '/api/interactions', { token: b.token, body: { targetUserId: a.id, type: 'like' } });
  const conversationId = r.json?.conversationId;
  check(r.status === 201 && r.json?.matched === true && conversationId, 'B curte A de volta → Match com conversa', resumo(r));
  const [ma, mb] = await Promise.all([matchA, matchB]);
  check(ma && mb, 'socket new_match chega para os dois');

  for (const [quem, u, outro] of [['A', a, b], ['B', b, a]]) {
    r = await req('GET', '/api/events/meus-encontros', { token: u.token });
    check(r.status === 200 && Array.isArray(r.json) && !r.json.some((e) => e.otherUserId === outro.id), `Match não cria encontro em Encontros (${quem})`, resumo(r));
  }

  // ── 4. Conversa, mensagens e convite ────────────────────────────────────
  r = await req('GET', '/api/conversas', { token: a.token });
  check(r.status === 200 && JSON.stringify(r.json).includes(String(conversationId)), 'GET /conversas inclui a conversa do Match', resumo(r));
  r = await req('GET', `/api/conversas/${conversationId}/perfil`, { token: a.token });
  check(r.status === 200 && Array.isArray(r.json?.other_user?.photos), 'GET /conversas/:id/perfil (painel/Stories)', resumo(r));
  r = await req('POST', '/api/mensagens', { token: a.token, body: { conversation_id: conversationId, content: 'Oi! (smoke)' } });
  check(r.status === 201 || r.status === 200, 'POST /mensagens (REST)', resumo(r));
  const idComum = r.json?.id ?? r.json?.message?.id ?? r.json?.data?.id;
  if (idComum) {
    r = await req('POST', `/api/mensagens/${idComum}/responder`, { token: b.token, body: { resposta: 'recusado' } });
    check(r.status === 409, 'responder convite numa mensagem comum → 409 (não sobrescreve)', resumo(r));
    r = await req('POST', `/api/mensagens/${idComum}/responder`, { token: b.token, body: {} });
    check(r.status === 400, 'responder convite sem resposta → 400', resumo(r));
  } else {
    check(false, 'POST /mensagens devolve o id da mensagem', resumo(r));
  }
  r = await req('GET', `/api/${conversationId}/mensagens`, { token: b.token });
  check(r.status === 200 && JSON.stringify(r.json).includes('Oi! (smoke)'), 'GET /:id/mensagens traz a mensagem', resumo(r));
  r = await req('POST', `/api/conversas/${conversationId}/ler`, { token: b.token });
  check(r.status === 200, 'POST /conversas/:id/ler', resumo(r));

  const quando = new Date(Date.now() + 3 * 86400000).toISOString();
  r = await req('POST', '/api/mensagens', {
    token: a.token,
    body: { conversation_id: conversationId, content: `[CONVITE_EVENTO]${JSON.stringify({ titulo: 'Jantar smoke', scheduled_at: quando, local: 'Centro' })}` },
  });
  const conviteId = r.json?.id ?? r.json?.message?.id ?? r.json?.data?.id;
  r = await req('GET', '/api/events/meus-encontros', { token: a.token });
  const cardConvite = (r.json || []).find((e) => e.tipo === 'convite' && e.otherUserId === b.id);
  check(cardConvite && cardConvite.confirmation === 'waiting_them', 'convite no chat vira card "Convite enviado"', resumo(r));
  if (cardConvite) {
    r = await req('DELETE', `/api/events/cancelar/${cardConvite.id}`, { token: a.token });
    check(r.status === 200 && r.json?.status === 'cancelado', 'cancelar convite → 200 (match continua)', resumo(r));
    r = await req('GET', '/api/conversas', { token: a.token });
    check(JSON.stringify(r.json).includes(String(conversationId)), 'depois de cancelar o convite a conversa segue lá');
  }
  void conviteId;

  // Encontro MARCADO (convite aceito) e "Desistir" na tela Encontros: só o
  // encontro sai — o Match e a conversa continuam, e o card do chat vira
  // "Encontro cancelado" (antes, desistir desfazia o Match).
  const dadosMarcado = { titulo: 'Café smoke', scheduled_at: new Date(Date.now() + 4 * 86400000).toISOString(), local: 'Centro' };
  r = await req('POST', '/api/mensagens', { token: a.token, body: { conversation_id: conversationId, content: `[CONVITE_EVENTO]${JSON.stringify(dadosMarcado)}` } });
  const conviteMarcadoId = r.json?.id ?? r.json?.message?.id ?? r.json?.data?.id;
  r = await req('POST', '/api/events/agendar', { token: b.token, body: { ...dadosMarcado, conversation_id: conversationId, other_user_id: a.id } });
  check(r.status === 201, 'aceitar convite: POST /events/agendar → 201', resumo(r));
  r = await req('POST', `/api/mensagens/${conviteMarcadoId}/responder`, { token: b.token, body: { resposta: 'aceite' } });
  check(r.status === 200, 'aceitar convite: responder "aceite" → 200', resumo(r));
  r = await req('GET', '/api/events/meus-encontros', { token: a.token });
  const cardMarcado = (r.json || []).find((e) => e.tipo === 'agendado' && e.otherUserId === b.id);
  check(cardMarcado && cardMarcado.confirmation === 'confirmed', 'convite aceito vira encontro confirmado pelos dois', resumo(r));
  if (cardMarcado) {
    const avisoParaB = esperar(sb, 'encontro_cancelado');
    r = await req('DELETE', `/api/events/cancelar/${cardMarcado.id}`, { token: a.token, body: { other_user_id: b.id } });
    check(r.status === 200 && r.json?.status === 'cancelado', 'desistir do encontro marcado → 200', resumo(r));
    const aviso = await avisoParaB;
    check(aviso?.match_kept === true, 'socket encontro_cancelado chega ao outro lado (Match mantido)', JSON.stringify(aviso));
    for (const [quem, u, outro] of [['A', a, b], ['B', b, a]]) {
      r = await req('GET', '/api/events/meus-encontros', { token: u.token });
      check(r.status === 200 && !(r.json || []).some((e) => e.otherUserId === outro.id), `o encontro some de Encontros (${quem})`, resumo(r));
      r = await req('GET', '/api/conversas', { token: u.token });
      check(r.status === 200 && JSON.stringify(r.json).includes(String(conversationId)), `o Match e a conversa continuam depois de desistir (${quem})`, resumo(r));
    }
    r = await req('GET', `/api/${conversationId}/mensagens`, { token: b.token });
    check(JSON.stringify(r.json).includes('❌ Encontro Cancelado'), 'o card do chat vira "Encontro cancelado"', resumo(r));
    r = await req('DELETE', `/api/events/cancelar/${cardMarcado.id}`, { token: b.token, body: { other_user_id: a.id } });
    check(r.status === 404, 'desistir de novo (já cancelado) → 404', resumo(r));
  }

  // ── 5. Comunidades ──────────────────────────────────────────────────────
  r = await req('POST', '/api/communities', { token: a.token, body: { name: `Smoke ${SUFIXO}`, category: 'Geral', privacy: 'approval', description: null, initialMemberIds: [b.id] } });
  const com = r.json;
  check(r.status === 201 && com?.announcements?.name === 'Avisos' && com?.groups?.some((g) => g.name === 'Geral'), 'criar comunidade gera Avisos + Geral (descrição nula ok)', resumo(r));
  const avisosId = com?.announcements?.id;
  const geralId = com?.groups?.find((g) => g.name === 'Geral')?.id;

  r = await req('POST', `/api/communities/${com.id}/groups/${avisosId}/messages`, { token: b.token, body: { content: 'posso?' } });
  check(r.status === 403, 'Avisos: membro comum NÃO envia pelo REST → 403', resumo(r));
  r = await req('POST', `/api/communities/${com.id}/groups/${avisosId}/messages`, { token: a.token, body: { content: 'Bem-vindos (smoke)' } });
  check(r.status === 201 || r.status === 200, 'Avisos: admin envia', resumo(r));

  let ack = await emitir(sb, 'join_community_group', avisosId);
  check(ack?.ok === true && ack?.can_send === false, 'socket join_community_group: Avisos sem permissão de envio', JSON.stringify(ack));
  ack = await emitir(sb, 'send_community_message', { group_id: avisosId, content: 'furando o Avisos' });
  check(ack?.ok === false, 'socket send_community_message no Avisos (não admin) é bloqueado', JSON.stringify(ack));
  await emitir(sa, 'join_community_group', geralId);
  await emitir(sb, 'join_community_group', geralId);
  const chegou = esperar(sa, 'new_community_message', (d) => (d?.content || d?.message?.content) === 'Oi Geral (smoke)');
  ack = await emitir(sb, 'send_community_message', { group_id: geralId, content: 'Oi Geral (smoke)' });
  check(ack?.ok === true, 'socket send_community_message no Geral', JSON.stringify(ack));
  check(Boolean(await chegou), 'socket new_community_message chega para os outros membros');

  // Toque no nome do grupo → membros do grupo (admin primeiro).
  r = await req('GET', `/api/communities/${com.id}/groups/${geralId}/members`, { token: b.token });
  check(
    r.status === 200 && r.json?.members?.length === 2 && r.json.members[0].id === a.id && r.json.members[0].role === 'admin'
      && r.json.members.every((m) => Array.isArray(m.photos) && 'partner' in m),
    'GET membros do grupo Geral: admin primeiro, com fotos e formato',
    resumo(r)
  );
  r = await req('GET', `/api/communities/${com.id}/groups/${geralId}/messages`, { token: b.token });
  check(r.status === 200 && r.json?.group?.member_count === 2, 'mensagens do grupo trazem "X membros" para o cabeçalho', resumo(r));
  r = await req('GET', `/api/communities/${com.id}/groups/${geralId}/members`, { token: c.token });
  check(r.status === 403, 'membros do grupo: quem não participa → 403', resumo(r));

  r = await req('GET', `/api/communities/${com.id}/eligible-matches`, { token: a.token });
  check(r.status === 200 && Array.isArray(r.json?.matches) && !r.json.matches.some((m) => m.id === b.id), 'eligible-matches não repete quem já é membro', resumo(r));
  r = await req('POST', `/api/communities/${com.id}/members/from-matches`, { token: a.token, body: { userIds: [c.id] } });
  check(r.status === 400, 'from-matches recusa quem não é Match → 400', resumo(r));
  r = await req('POST', `/api/communities/${com.id}/members/from-matches`, { token: a.token, body: { userIds: [] } });
  check(r.status >= 400 && r.status < 500, 'from-matches com lista vazia → 4xx', resumo(r));

  const amanha = new Date(Date.now() + 86400000).toISOString();
  r = await req('POST', `/api/communities/${com.id}/events`, { token: a.token, body: { title: 'Evento smoke', event_date: amanha, location: null, description: null } });
  const evento = r.json;
  check(r.status === 201 && evento?.confirmedCount === 1, 'criar evento (campos opcionais nulos) → quem cria já vai', resumo(r));
  r = await req('POST', `/api/communities/${com.id}/events/${evento?.id}/rsvp`, { token: b.token, body: { going: true } });
  check(r.status === 200 && r.json?.confirmedUsers?.length === 2, 'RSVP devolve confirmedUsers (2)', resumo(r));
  r = await req('GET', '/api/events/meus-encontros', { token: b.token });
  const doEvento = (r.json || []).find((e) => e.id === `comm-${evento?.id}`);
  check(doEvento && doEvento.confirmedCount === 2, 'evento de comunidade aparece em Encontros com confirmados', resumo(r));

  // ── 6. Ids inválidos e corpos ruins (4xx, nunca 500) ────────────────────
  const invalidos = [
    ['GET', '/api/users/nao-e-uuid', undefined],
    ['GET', '/api/communities/abc', undefined],
    ['GET', '/api/communities/999999999', undefined],
    ['GET', '/api/conversas/abc/perfil', undefined],
    ['GET', '/api/abc/mensagens', undefined],
    ['DELETE', '/api/events/cancelar/xyz', undefined],
    ['DELETE', '/api/events/cancelar/convite-999999999', undefined],
    ['DELETE', '/api/events/cancelar/xyz', { other_user_id: 'abc' }],
    ['POST', '/api/interactions', { targetUserId: 'x' }],
    ['POST', '/api/interactions', {}],
    ['POST', '/api/interactions', { targetUserId: a.id, type: 'super' }],
    ['POST', '/api/mensagens', { conversation_id: null, content: null }],
    ['POST', '/api/denunciar', { reported_id: 'x', reason: '' }],
    ['POST', '/api/communities', { name: null }],
  ];
  for (const [metodo, caminho, body] of invalidos) {
    r = await req(metodo, caminho, { token: a.token, body });
    check(r.status >= 400 && r.status < 500, `${metodo} ${caminho}${body ? ' ' + JSON.stringify(body) : ''} → 4xx`, resumo(r));
  }
  // Varredura: TODAS as rotas com ids inválidos, UUID inexistente e corpo
  // vazio. Nenhuma pode responder 5xx. (Só a exclusão de conta fica de fora.)
  const rotas = listarRotas().filter((rt) => !(rt.metodo === 'DELETE' && rt.caminho === '/api/users/conta'));
  const uuidQualquer = '00000000-0000-4000-8000-000000000000';
  const quebradas = [];
  for (const rt of rotas) {
    for (const valor of ['abc', '0', uuidQualquer]) {
      const caminho = rt.caminho.replace(/:[^/]+/g, valor);
      const resp = await req(rt.metodo, caminho, { token: a.token, body: rt.metodo === 'GET' ? undefined : {} });
      if (resp.status >= 500) quebradas.push(`${rt.metodo} ${caminho} → ${resp.status}`);
      if (!rt.caminho.includes(':')) break;
    }
  }
  check(quebradas.length === 0, `varredura de ${rotas.length} rotas (ids inválidos, UUID inexistente, corpo vazio): nenhum 5xx`, quebradas.join(' | '));

  r = await req('GET', '/api/admin/kpis/usuarios', { token: a.token });
  check(r.status === 403, 'rota de admin com conta comum → 403', resumo(r));

  // ── 7. Troca de senha ───────────────────────────────────────────────────
  r = await req('PATCH', '/api/users/change-password', { token: c.token, body: { currentPassword: 'errada', newPassword: 'NovaSenha#1' } });
  check(r.status === 400, 'trocar senha com a senha atual errada → 400', resumo(r));
  r = await req('PATCH', '/api/users/change-password', { token: c.token, body: { currentPassword: SENHA, newPassword: '123' } });
  check(r.status === 400, 'trocar senha por uma curta demais → 400', resumo(r));
  r = await req('PATCH', '/api/users/change-password', { token: c.token, body: { currentPassword: SENHA, newPassword: 'NovaSenha#1' } });
  check(r.status === 200, 'trocar senha → 200', resumo(r));
  r = await req('POST', '/api/users/login', { body: { email: c.email, password: 'NovaSenha#1' } });
  check(r.status === 200 && r.json?.token, 'login com a senha nova', resumo(r));
  r = await req('POST', '/api/users/login', { body: { email: c.email, password: SENHA } });
  check(r.status === 401, 'senha antiga não entra mais', resumo(r));
}

// ── 8. Super Match (★) pelo HTTP real ────────────────────────────────────
async function bateriaSuperMatch() {
  const eu = await registrar('SuperEu');
  const alvos = await Promise.all(['S1', 'S2', 'S3', 'S4'].map(registrar));
  const s1 = await socketDe(alvos[0].token); sockets.push(s1);

  let r = await req('GET', '/api/interactions/super-like-quota', { token: eu.token });
  check(r.status === 200 && r.json?.limit === 2 && r.json?.remaining === 2 && r.json?.nextResetAt === null, 'super-like-quota começa em 2/2', resumo(r));

  const aviso = esperar(s1, 'new_like_received', (d) => d?.fromUser?.id === eu.id);
  // 4 ★ ao mesmo tempo pelo HTTP: só 2 passam (trava por usuário).
  const respostas = await Promise.all(alvos.map((a) => req('POST', '/api/interactions', { token: eu.token, body: { targetUserId: a.id, isSuper: true } })));
  const status = respostas.map((x) => x.status).sort();
  check(JSON.stringify(status) === JSON.stringify([201, 201, 429, 429]), '4 ★ simultâneos pelo HTTP → só 2 passam', status.join(','));
  const bloqueado = respostas.find((x) => x.status === 429);
  check(bloqueado?.json?.error === 'Limite de 2 Super Matches atingido. Tente novamente após o tempo de recarga.' && bloqueado?.json?.nextResetAt, '429 traz a mensagem e nextResetAt', resumo(bloqueado || {}));
  const quemRecebeu = respostas.findIndex((x) => x.status === 201);
  void quemRecebeu;

  r = await req('GET', '/api/interactions/super-like-quota', { token: eu.token });
  check(r.json?.used === 2 && r.json?.remaining === 0 && r.json?.nextResetAt, 'cota fica 0/2 com a hora de recarga', resumo(r));

  // O S1 só recebe o aviso se o ★ dele foi um dos aceitos.
  const aceitos = alvos.filter((_, i) => respostas[i].status === 201).map((a) => a.id);
  if (aceitos.includes(alvos[0].id)) {
    const dados = await aviso;
    check(dados?.isSuper === true, 'socket new_like_received chega com isSuper: true', JSON.stringify(dados));
  }

  // "Quem curtiu você" de quem recebeu: ★ antes da curtida comum.
  const recebeu = alvos.find((a) => aceitos.includes(a.id));
  const comum = await registrar('Comum');
  await req('POST', '/api/interactions', { token: comum.token, body: { targetUserId: recebeu.id } });
  r = await req('GET', '/api/interactions/received', { token: recebeu.token });
  const lista = r.json?.likes || [];
  check(lista[0]?.id === eu.id && lista[0]?.is_super === true && lista.some((l) => l.id === comum.id && l.is_super === false), '"Quem curtiu você": ★ no topo e is_super em cada item', resumo(r));

  // Curtir de volta → isSuperMatch; e o login traz as fotos para a sessão.
  r = await req('POST', '/api/interactions', { token: recebeu.token, body: { targetUserId: eu.id } });
  check(r.json?.matched === true && r.json?.isSuperMatch === true, 'Match vindo de ★ → isSuperMatch: true', resumo(r));
  r = await req('POST', '/api/users/login', { body: { email: eu.email, password: SENHA } });
  check(r.status === 200 && 'foto_url' in (r.json?.user || {}) && Array.isArray(r.json?.user?.photos) && 'avatar' in (r.json?.user || {}), 'login devolve foto_url, photos e avatar', resumo(r));
}

// ── 9. Quando a outra pessoa exclui a conta ───────────────────────────────
async function bateriaContaExcluida() {
  const fica = await registrar('Fica');
  const sai = await registrar('Sai');
  await req('POST', '/api/interactions', { token: fica.token, body: { targetUserId: sai.id } });
  let r = await req('POST', '/api/interactions', { token: sai.token, body: { targetUserId: fica.id } });
  const conversa = r.json?.conversationId;
  await req('POST', '/api/mensagens', { token: sai.token, body: { conversation_id: conversa, content: 'tchau (smoke)' } });
  await req('POST', '/api/mensagens', {
    token: sai.token,
    body: { conversation_id: conversa, content: `[CONVITE_EVENTO]${JSON.stringify({ titulo: 'Café', scheduled_at: new Date(Date.now() + 86400000).toISOString() })}` },
  });
  const terceiro = await registrar('Terceiro');
  await req('POST', '/api/interactions', { token: terceiro.token, body: { targetUserId: fica.id, isSuper: true } });

  r = await req('DELETE', '/api/users/conta', { token: sai.token });
  check(r.status === 200 || r.status === 204, 'excluir a conta (DELETE /users/conta)', resumo(r));
  r = await req('DELETE', '/api/users/conta', { token: terceiro.token });

  for (const [rotulo, metodo, caminho] of [
    ['lista de conversas', 'GET', '/api/conversas'],
    ['Encontros', 'GET', '/api/events/meus-encontros'],
    ['Quem curtiu você', 'GET', '/api/interactions/received'],
    ['histórico da conversa', 'GET', `/api/${conversa}/mensagens`],
    ['perfil da conversa', 'GET', `/api/conversas/${conversa}/perfil`],
    ['perfil de quem saiu', 'GET', `/api/users/${sai.id}`],
    ['Descobrir', 'GET', '/api/users/buscar'],
  ]) {
    r = await req(metodo, caminho, { token: fica.token });
    check(r.status < 500, `depois da exclusão, ${rotulo} não quebra (sem 5xx)`, resumo(r));
  }
  r = await req('GET', '/api/interactions/received', { token: fica.token });
  check((r.json?.likes || []).length === 0 && r.json?.count === 0, 'curtida de quem excluiu a conta some de "Quem curtiu você"', resumo(r));
  r = await req('GET', `/api/users/${sai.id}`, { token: fica.token });
  check(r.status === 404, 'perfil de quem excluiu a conta → 404', resumo(r));
  r = await req('GET', '/api/conversas', { token: fica.token });
  check(!JSON.stringify(r.json || []).includes(sai.id), 'conversa com quem excluiu a conta sai da lista', resumo(r));
  r = await req('GET', '/api/events/meus-encontros', { token: fica.token });
  check(!(r.json || []).some((e) => e.otherUserId === sai.id), 'convite de quem excluiu a conta sai de Encontros', resumo(r));
}

// ── 10. Segurança (auditoria final) ───────────────────────────────────────
async function bateriaSeguranca() {
  const ana = await registrar('SegAna');
  const bia = await registrar('SegBia');
  const estranha = await registrar('SegEstranha');
  const amanha = new Date(Date.now() + 86400000).toISOString();

  // Erros em JSON, nunca HTML com stack trace.
  let res = await fetch(`${BASE}/api/users/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email": ' });
  let texto = await res.text();
  check(res.status === 400 && texto.trim().startsWith('{') && !/\.js:\d+/.test(texto), 'JSON malformado → 400 em JSON, sem stack trace', `HTTP ${res.status} ${texto.slice(0, 120)}`);
  let r = await req('GET', '/api/nao-existe/de-jeito-nenhum', { token: ana.token });
  check(r.status === 404 && r.json && typeof r.json === 'object' && r.json.error, 'rota inexistente → 404 em JSON', resumo(r));

  // Upload: arquivo que não é imagem é recusado ANTES de ir para o Cloudinary.
  const form = new FormData();
  form.append('image', new Blob(['nao sou uma imagem'], { type: 'text/plain' }), 'nota.txt');
  res = await fetch(`${BASE}/api/users/upload-photo`, { method: 'POST', headers: { Authorization: `Bearer ${ana.token}` }, body: form });
  texto = await res.text();
  check(res.status === 400 && /imagem/i.test(texto) && texto.trim().startsWith('{'), 'upload de arquivo que não é imagem → 400 em JSON', `HTTP ${res.status} ${texto.slice(0, 120)}`);

  // Força bruta no login: 10 senhas erradas e a 11ª é barrada; outra conta da
  // mesma rede continua entrando normalmente.
  for (let i = 0; i < 10; i++) await req('POST', '/api/users/login', { body: { email: ana.email, password: `errada-${i}` } });
  r = await req('POST', '/api/users/login', { body: { email: ana.email, password: 'errada-final' } });
  check(r.status === 429, 'login: 11ª senha errada seguida → 429 (força bruta barrada)', resumo(r));
  r = await req('POST', '/api/users/login', { body: { email: bia.email, password: SENHA } });
  check(r.status === 200, 'login de outra conta da mesma rede continua funcionando', resumo(r));

  // Double opt-in: encontro só com Match, pela conversa dos dois.
  r = await req('POST', '/api/events/agendar', { token: ana.token, body: { conversation_id: 1, other_user_id: estranha.id, scheduled_at: amanha } });
  check(r.status === 403, 'marcar encontro com quem não é Match → 403', resumo(r));
  r = await req('GET', '/api/events/meus-encontros', { token: estranha.token });
  check(Array.isArray(r.json) && r.json.length === 0, 'nada aparece na agenda de quem não é Match', resumo(r));
  await req('POST', '/api/interactions', { token: ana.token, body: { targetUserId: bia.id } });
  r = await req('POST', '/api/interactions', { token: bia.token, body: { targetUserId: ana.id } });
  const conversa = r.json?.conversationId;
  r = await req('POST', '/api/events/agendar', { token: bia.token, body: { conversation_id: conversa, other_user_id: ana.id, titulo: 'Café (smoke)', scheduled_at: amanha } });
  check(r.status === 201, 'com Match, marcar encontro pela conversa dos dois → 201', resumo(r));

  // Chat e galeria.
  r = await req('POST', '/api/mensagens', { token: ana.token, body: { conversation_id: conversa, content: 'a'.repeat(4001) } });
  check(r.status === 400, 'mensagem acima de 4000 caracteres → 400', resumo(r));
  r = await req('PUT', '/api/users/perfil', { token: ana.token, body: { photos: ['javascript:alert(1)'] } });
  check(r.status === 200 && Array.isArray(r.json?.user?.photos) && r.json.user.photos.length === 0, 'galeria descarta endereço "javascript:"', resumo(r));

  // Conta excluída: o token antigo não abre mais o socket nem o REST.
  const tokenAntigo = estranha.token;
  await req('DELETE', '/api/users/conta', { token: estranha.token });
  let recusado = false;
  try { sockets.push(await socketDe(tokenAntigo)); } catch { recusado = true; }
  check(recusado, 'socket com token de conta excluída é recusado no handshake');
  r = await req('GET', '/api/users/perfil', { token: tokenAntigo });
  check(r.status === 401, 'REST com token de conta excluída → 401', resumo(r));
}

async function limpar() {
  sockets.forEach((s) => s.disconnect());
  if (!criados.length) return;
  const { Op } = db.Sequelize;
  const ids = criados;
  const matches = await db.Match.findAll({ where: { [Op.or]: [{ user1_id: ids }, { user2_id: ids }] }, attributes: ['id'] });
  const conversas = matches.length
    ? await db.Conversation.findAll({ where: { match_id: matches.map((m) => m.id) }, attributes: ['id'] })
    : [];
  const convIds = conversas.map((cv) => cv.id);
  await db.Message.destroy({ where: { [Op.or]: [{ sender_id: ids }, ...(convIds.length ? [{ conversation_id: convIds }] : [])] } });
  await db.sequelize.query('DELETE FROM scheduled_events WHERE created_by IN (:ids) OR other_user_id IN (:ids)', { replacements: { ids } }).catch(() => {});
  await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: ids }, { to_user_id: ids }] } });
  if (db.Community) await db.Community.destroy({ where: { creator_id: ids } });
  if (db.CommunityMember) await db.CommunityMember.destroy({ where: { user_id: ids } });
  if (db.Report) await db.Report.destroy({ where: { [Op.or]: [{ reporter_id: ids }, { reported_id: ids }] } }).catch(() => {});
  if (db.PushToken) await db.PushToken.destroy({ where: { user_id: ids } }).catch(() => {});
  if (convIds.length) await db.Conversation.destroy({ where: { id: convIds } });
  await db.Match.destroy({ where: { [Op.or]: [{ user1_id: ids }, { user2_id: ids }] } });
  await db.User.destroy({ where: { id: ids }, force: true });
  console.log(`\n🧹 Limpeza: ${ids.length} contas temporárias e tudo o que elas criaram foram apagados.`);
}

(async () => {
  let codigo = 0;
  try {
    await bateria();
    await bateriaSuperMatch();
    await bateriaContaExcluida();
    await bateriaSeguranca();
  } catch (error) {
    check(false, 'bateria interrompida', error.message);
  } finally {
    try { await limpar(); } catch (error) { console.error('⚠️ Falha na limpeza:', error.message); codigo = 1; }
    await db.sequelize.close().catch(() => {});
  }
  const falhas = resultados.filter((x) => !x.ok);
  console.log(`\n${falhas.length ? '❌' : '✅'} ${resultados.length - falhas.length}/${resultados.length} verificações passaram.`);
  falhas.forEach((f) => console.log(`   • ${f.rotulo}`));
  process.exit(falhas.length || codigo ? 1 : 0);
})();
