// Integração REAL (PostgreSQL): Comunidades — criação com Avisos/Geral,
// adição de Matches, bloqueio do canal de Avisos, entradas, subgrupos,
// mensagens, eventos (sincronizados com Encontros) e saída.
//   node --test test/integration/communities.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const svc = require('../../src/services/communities');
const controller = require('../../src/controllers/communityController');
const eventController = require('../../src/controllers/eventcontroller');
const { registerCommunityHandlers } = require('../../src/communitySocket');

const { Op } = db.Sequelize;

// ── utilitários ───────────────────────────────────────────────────────────
const fakeIo = () => {
  const enviados = [];
  return {
    enviados,
    to(salas) {
      return { emit: (evento, dados) => enviados.push({ salas: [].concat(salas), evento, dados }) };
    },
    doEvento(evento) { return enviados.filter((e) => e.evento === evento); },
  };
};
const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const mockReq = (userId, { params = {}, body = {}, query = {}, io = null, file } = {}) => ({
  user: { id: userId }, params, body, query, file,
  app: { get: (k) => (k === 'socketio' ? io : null) },
});
const chamar = async (fn, userId, opcoes) => {
  const res = mockRes();
  await fn(mockReq(userId, opcoes), res, () => { res.nextChamado = true; });
  return res;
};
const espera = (promessa) => promessa.then(() => assert.fail('deveria ter falhado'), (e) => e);

const criados = new Set();
async function usuario(tag, extra = {}) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `comm-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: tag, ...extra });
  criados.add(u.id);
  return u;
}
const darMatch = (a, b) => db.Match.create({ user1_id: a.id, user2_id: b.id });

test.after(async () => {
  const ids = [...criados];
  if (ids.length) {
    await db.Community.destroy({ where: { creator_id: ids } });
    await db.Match.destroy({ where: { [Op.or]: [{ user1_id: ids }, { user2_id: ids }] } });
    await db.User.destroy({ where: { id: ids }, force: true });
  }
  await db.sequelize.close();
});

// Cenário base: Ana (criadora) com Match com Bia e Caio; Duda sem Match.
let ana; let bia; let caio; let duda; let eli;
test.before(async () => {
  ana = await usuario('Ana', { status_relacionamento: 'casal' });
  bia = await usuario('Bia', { status_relacionamento: 'individual', gender: 'Mulher', foto_url: 'https://res.cloudinary.com/x/bia.jpg' });
  caio = await usuario('Caio', { status_relacionamento: 'individual' });
  duda = await usuario('Duda');
  eli = await usuario('Eli');
  await darMatch(ana, bia);
  await darMatch(caio, ana);
  await darMatch(bia, eli);
});

// ── 1. Criação gera Avisos (só admin) + Geral ─────────────────────────────
test('criar comunidade gera "Avisos" (só admins) e "Geral", com quem criou como admin', async () => {
  const res = await chamar(controller.criar, ana.id, {
    body: { name: 'Liberais do Recife', description: 'Encontros e conversas', category: 'Liberal', privacy: 'approval' },
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const c = res.body;
  assert.equal(c.is_admin, true);
  assert.equal(c.member_count, 1);
  assert.equal(c.category, 'Liberal');
  assert.equal(c.privacy, 'approval');

  const grupos = await db.CommunityGroup.findAll({ where: { community_id: c.id }, order: [['id', 'ASC']] });
  assert.deepEqual(grupos.map((g) => [g.name, g.is_announcement, g.is_default]), [['Avisos', true, true], ['Geral', false, true]]);
  assert.equal(c.announcements.name, 'Avisos');
  assert.equal(c.announcements.is_announcement, true);
  assert.deepEqual(c.groups.map((g) => g.name), ['Geral']);

  const membro = await db.CommunityMember.findOne({ where: { community_id: c.id, user_id: ana.id } });
  assert.equal(membro.role, 'admin');
  assert.equal(await db.CommunityGroupMember.count({ where: { user_id: ana.id, group_id: grupos.map((g) => g.id) } }), 2);
  assert.match(c.announcements.last_message.text, /criou a comunidade/);
});

test('criar: nome curto, categoria e privacidade inválidas → 400 (nada é criado)', async () => {
  const antes = await db.Community.count({ where: { creator_id: ana.id } });
  for (const body of [{ name: 'ab' }, { name: 'Válida', category: 'Outra' }, { name: 'Válida', privacy: 'secreta' }]) {
    const res = await chamar(controller.criar, ana.id, { body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  assert.equal(await db.Community.count({ where: { creator_id: ana.id } }), antes);
});

test('criar já adicionando Matches (initialMemberIds); quem não é Match → 400 e nada criado', async () => {
  const io = fakeIo();
  const res = await chamar(controller.criar, ana.id, {
    io, body: { name: 'Casais do Sertão', category: 'Casais', initialMemberIds: [bia.id, caio.id] },
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.member_count, 3);
  assert.equal(io.doEvento('community_added').length, 2);
  const avisos = await db.CommunityGroup.findOne({ where: { community_id: res.body.id, is_announcement: true } });
  const sistema = await db.CommunityMessage.findAll({ where: { group_id: avisos.id, is_system: true }, order: [['id', 'ASC']] });
  assert.equal(sistema.at(-1).content, 'Bia e Caio foram adicionados à comunidade');

  const antes = await db.Community.count();
  const ruim = await chamar(controller.criar, ana.id, { body: { name: 'Não deveria existir', initialMemberIds: [duda.id] } });
  assert.equal(ruim.statusCode, 400);
  assert.deepEqual(ruim.body.invalid_ids, [duda.id]);
  assert.equal(await db.Community.count(), antes);
});

// ── 2. Adicionar perfis com Match ─────────────────────────────────────────
test('eligible-matches: só Matches que ainda não estão na comunidade, com os campos pedidos', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Elegíveis', privacy: 'open' } });
  let res = await chamar(controller.matchesElegiveis, ana.id, { params: { id: String(c.id) } });
  assert.equal(res.statusCode, 200);
  const ids = res.body.matches.map((m) => m.id).sort();
  assert.deepEqual(ids, [bia.id, caio.id].sort());
  const b = res.body.matches.find((m) => m.id === bia.id);
  assert.deepEqual(b, {
    id: bia.id, name: 'Bia', avatar: 'https://res.cloudinary.com/x/bia.jpg',
    relationship_status: 'individual', relationship_label: 'Individual', gender: 'Mulher',
  });

  await svc.adicionarMatches({ db, communityId: c.id, actorId: ana.id, userIds: [bia.id] });
  res = await chamar(controller.matchesElegiveis, ana.id, { params: { id: String(c.id) } });
  assert.deepEqual(res.body.matches.map((m) => m.id), [caio.id]);
});

test('POST from-matches: adiciona aos grupos Avisos e Geral, avisa em tempo real e registra no Avisos', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Adição', privacy: 'invite_only' } });
  const io = fakeIo();
  const res = await chamar(controller.adicionarMatches, ana.id, {
    io, params: { id: String(c.id) }, body: { userIds: [bia.id, caio.id, bia.id] },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.added.map((p) => p.name).sort(), ['Bia', 'Caio']);
  assert.equal(res.body.member_count, 3);

  const grupos = await db.CommunityGroup.findAll({ where: { community_id: c.id, is_default: true } });
  for (const u of [bia, caio]) {
    const m = await db.CommunityMember.findOne({ where: { community_id: c.id, user_id: u.id } });
    assert.equal(m.status, 'active');
    assert.equal(m.role, 'member');
    assert.equal(m.added_by, ana.id);
    assert.equal(await db.CommunityGroupMember.count({ where: { user_id: u.id, group_id: grupos.map((g) => g.id) } }), 2);
  }
  const msg = io.doEvento('new_community_message')[0];
  assert.match(msg.dados.content, /^(Bia e Caio|Caio e Bia) foram adicionados à comunidade$/);
  assert.equal(msg.dados.type, 'system');
  assert.deepEqual(io.doEvento('community_added').map((e) => e.salas[0]).sort(), [`user:${bia.id}`, `user:${caio.id}`].sort());

  // Repetir: ninguém é duplicado.
  const de_novo = await chamar(controller.adicionarMatches, ana.id, { params: { id: String(c.id) }, body: { userIds: [bia.id] } });
  assert.equal(de_novo.statusCode, 200);
  assert.deepEqual(de_novo.body.added, []);
  assert.deepEqual(de_novo.body.already_members, [bia.id]);
  assert.equal(await db.CommunityMember.count({ where: { community_id: c.id } }), 3);
});

test('from-matches valida Match de QUEM adiciona e a permissão na comunidade', async () => {
  const aberta = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Aberta', privacy: 'open' }, });
  await svc.adicionarMatches({ db, communityId: aberta.id, actorId: ana.id, userIds: [bia.id] });

  // Sem Match com quem adiciona → 400 com os ids recusados (e nada entra).
  let res = await chamar(controller.adicionarMatches, ana.id, { params: { id: String(aberta.id) }, body: { userIds: [caio.id, duda.id] } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body.invalid_ids, [duda.id]);
  assert.equal(await db.CommunityMember.count({ where: { community_id: aberta.id, user_id: caio.id } }), 0);

  // Membro comum numa comunidade ABERTA adiciona os próprios Matches (Bia → Eli).
  res = await chamar(controller.adicionarMatches, bia.id, { params: { id: String(aberta.id) }, body: { userIds: [eli.id] } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.added.map((p) => p.id), [eli.id]);

  // …mas não os Matches de outra pessoa (Caio é Match da Ana, não da Bia).
  res = await chamar(controller.adicionarMatches, bia.id, { params: { id: String(aberta.id) }, body: { userIds: [caio.id] } });
  assert.equal(res.statusCode, 400);

  // Comunidade sob aprovação: membro comum não adiciona ninguém.
  const fechada = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Fechada', privacy: 'approval' } });
  await svc.adicionarMatches({ db, communityId: fechada.id, actorId: ana.id, userIds: [bia.id] });
  res = await chamar(controller.adicionarMatches, bia.id, { params: { id: String(fechada.id) }, body: { userIds: [eli.id] } });
  assert.equal(res.statusCode, 403);

  // Quem não participa → 403; lista vazia / inválida → 400.
  res = await chamar(controller.adicionarMatches, caio.id, { params: { id: String(fechada.id) }, body: { userIds: [ana.id] } });
  assert.equal(res.statusCode, 403);
  for (const body of [{}, { userIds: [] }, { userIds: ['nao-e-uuid'] }, { userIds: 'x' }]) {
    res = await chamar(controller.adicionarMatches, ana.id, { params: { id: String(fechada.id) }, body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
});

// ── 3. Canal de Avisos: só admins enviam ──────────────────────────────────
test('Avisos: membro comum NÃO envia (REST, upload e socket); admin envia; Geral é para todos', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Avisos Teste', initialMemberIds: [bia.id] } });
  const avisos = await db.CommunityGroup.findOne({ where: { community_id: c.id, is_announcement: true } });
  const geral = await db.CommunityGroup.findOne({ where: { community_id: c.id, name: 'Geral' } });
  const params = (g) => ({ id: String(c.id), groupId: String(g.id) });

  let res = await chamar(controller.enviarMensagem, bia.id, { params: params(avisos), body: { content: 'posso falar?' } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'Apenas administradores podem enviar mensagens neste canal.');
  assert.equal(res.body.code, 'announcement_only_admins');

  // A checagem roda ANTES do upload da foto (não sobe imagem que seria recusada).
  res = await chamar(controller.podeEnviarFoto, bia.id, { params: params(avisos) });
  assert.equal(res.statusCode, 403);
  assert.notEqual(res.nextChamado, true);

  // Socket: mesma regra.
  const handlers = {};
  const socket = { user: { id: bia.id }, on: (ev, fn) => { handlers[ev] = fn; }, join() {}, leave() {} };
  registerCommunityHandlers({ io: fakeIo(), socket, db, logger: { error() {}, log() {} } });
  const ack = await new Promise((ok) => handlers.send_community_message({ group_id: avisos.id, content: 'pelo socket' }, ok));
  assert.equal(ack.ok, false);
  assert.equal(ack.status, 403);
  const entrou = await new Promise((ok) => handlers.join_community_group(avisos.id, ok));
  assert.deepEqual(entrou, { ok: true, is_announcement: true, can_send: false });

  assert.equal(await db.CommunityMessage.count({ where: { group_id: avisos.id, sender_id: bia.id } }), 0);

  // Admin envia no Avisos; membro conversa no Geral.
  const io = fakeIo();
  res = await chamar(controller.enviarMensagem, ana.id, { io, params: params(avisos), body: { content: 'Bem-vindos!' } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(io.doEvento('new_community_message')[0].salas[0], `community_group_${avisos.id}`);
  res = await chamar(controller.enviarMensagem, bia.id, { params: params(geral), body: { content: 'Oi, gente!' } });
  assert.equal(res.statusCode, 201);
  const okSocket = await new Promise((ok) => handlers.send_community_message({ group_id: geral.id, content: 'pelo socket' }, ok));
  assert.equal(okSocket.ok, true);
  assert.equal(okSocket.message.sender.name, 'Bia');

  // Quem vê o Avisos sabe se pode escrever.
  res = await chamar(controller.mensagens, bia.id, { params: params(avisos) });
  assert.equal(res.body.can_send, false);
  res = await chamar(controller.mensagens, ana.id, { params: params(avisos) });
  assert.equal(res.body.can_send, true);
});

// ── Entrada: aberta, sob aprovação e só por convite ───────────────────────
test('entrar: aberta entra direto; aprovação vira pedido e o admin aprova; só convite fica escondida', async () => {
  const aberta = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Entrada Aberta', privacy: 'open', category: 'Não-Monogamia' } });
  let res = await chamar(controller.entrar, duda.id, { params: { id: String(aberta.id) } });
  assert.deepEqual(res.body, { status: 'active' });
  assert.equal(await db.CommunityGroupMember.count({ where: { user_id: duda.id } }), 2);

  const aprovacao = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Entrada Aprovação', privacy: 'approval' } });
  const io = fakeIo();
  res = await chamar(controller.entrar, duda.id, { io, params: { id: String(aprovacao.id) } });
  assert.deepEqual(res.body, { status: 'pending' });
  assert.equal(io.doEvento('community_join_request')[0].salas[0], `user:${ana.id}`);
  res = await chamar(controller.mensagens, duda.id, { params: { id: String(aprovacao.id), groupId: '1' } });
  assert.ok([403, 404].includes(res.statusCode));
  res = await chamar(controller.pedidos, ana.id, { params: { id: String(aprovacao.id) } });
  assert.deepEqual(res.body.requests.map((r) => r.id), [duda.id]);
  res = await chamar(controller.pedidos, duda.id, { params: { id: String(aprovacao.id) } });
  assert.equal(res.statusCode, 403);
  res = await chamar(controller.aprovar, ana.id, { params: { id: String(aprovacao.id), userId: duda.id } });
  assert.deepEqual(res.body, { status: 'active' });
  res = await chamar(controller.detalhes, duda.id, { params: { id: String(aprovacao.id) } });
  assert.equal(res.body.membership.status, 'active');
  assert.equal(res.body.announcements.name, 'Avisos');

  const convite = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Entrada Convite', privacy: 'invite_only' } });
  res = await chamar(controller.entrar, duda.id, { params: { id: String(convite.id) } });
  assert.equal(res.statusCode, 404);
  res = await chamar(controller.detalhes, duda.id, { params: { id: String(convite.id) } });
  assert.equal(res.statusCode, 404);

  // Descobrir: aberta/aprovação aparecem (filtro por categoria); só convite nunca.
  res = await chamar(controller.listar, eli.id, { query: {} });
  const descobrir = res.body.discover.map((d) => d.id);
  assert.ok(descobrir.includes(aberta.id));
  assert.ok(!descobrir.includes(convite.id));
  res = await chamar(controller.listar, eli.id, { query: { category: 'Não-Monogamia' } });
  assert.ok(res.body.discover.every((d) => d.category === 'Não-Monogamia'));
  res = await chamar(controller.listar, duda.id, { query: {} });
  assert.ok(res.body.mine.some((m) => m.id === aberta.id));
  assert.ok(!res.body.discover.some((d) => d.id === aberta.id));
});

// ── Subgrupos e mensagens ─────────────────────────────────────────────────
test('subgrupos: só admin cria; membro entra/sai; ninguém sai do Avisos', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Subgrupos', initialMemberIds: [bia.id] } });
  const p = { id: String(c.id) };
  let res = await chamar(controller.criarGrupo, bia.id, { params: p, body: { name: 'Solteiros' } });
  assert.equal(res.statusCode, 403);
  res = await chamar(controller.criarGrupo, ana.id, { params: p, body: { name: 'Solteiros', description: 'Para quem está solteiro' } });
  assert.equal(res.statusCode, 201);
  const solteiros = res.body;
  res = await chamar(controller.criarGrupo, ana.id, { params: p, body: { name: 'solteiros' } });
  assert.equal(res.statusCode, 400, 'nome repetido');

  res = await chamar(controller.detalhes, bia.id, { params: p });
  assert.deepEqual(res.body.other_groups.map((g) => g.name), ['Solteiros']);
  res = await chamar(controller.entrarNoGrupo, bia.id, { params: { ...p, groupId: String(solteiros.id) } });
  assert.equal(res.statusCode, 200);
  res = await chamar(controller.detalhes, bia.id, { params: p });
  assert.deepEqual(res.body.groups.map((g) => g.name).sort(), ['Geral', 'Solteiros']);

  res = await chamar(controller.sairDoGrupo, bia.id, { params: { ...p, groupId: String(solteiros.id) } });
  assert.equal(res.statusCode, 200);
  const avisos = await db.CommunityGroup.findOne({ where: { community_id: c.id, is_announcement: true } });
  res = await chamar(controller.sairDoGrupo, bia.id, { params: { ...p, groupId: String(avisos.id) } });
  assert.equal(res.statusCode, 400);
});

test('membros do subgrupo (toque no nome do grupo): admins primeiro, perfil resumido e só para quem está no grupo', async () => {
  await bia.update({ photos: ['https://res.cloudinary.com/x/bia.jpg', 'https://res.cloudinary.com/x/bia2.jpg'] });
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Membros do grupo', initialMemberIds: [bia.id, caio.id] } });
  const geral = await db.CommunityGroup.findOne({ where: { community_id: c.id, name: 'Geral' } });
  const p = { id: String(c.id) };

  let res = await chamar(controller.membrosDoGrupo, bia.id, { params: { ...p, groupId: String(geral.id) } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.community, { id: c.id, name: 'Membros do grupo' });
  assert.equal(res.body.group.name, 'Geral');
  assert.equal(res.body.group.member_count, 3);
  assert.deepEqual(res.body.members.map((m) => m.name), ['Ana', 'Bia', 'Caio'], 'admin primeiro, depois em ordem alfabética');
  const [doAna, daBia] = res.body.members;
  assert.equal(doAna.role, 'admin');
  assert.equal(doAna.relationship_label, 'Casal');
  assert.equal(daBia.role, 'member');
  assert.equal(daBia.relationship_status, 'individual');
  assert.equal(daBia.relationship_label, 'Individual');
  assert.equal(daBia.avatar, 'https://res.cloudinary.com/x/bia.jpg');
  assert.deepEqual(daBia.photos, ['https://res.cloudinary.com/x/bia.jpg', 'https://res.cloudinary.com/x/bia2.jpg'], 'fotos para os Stories');
  assert.equal(daBia.partner, null, 'um perfil "Casal" é uma conta só');
  for (const m of res.body.members) {
    assert.deepEqual(Object.keys(m).sort(), ['avatar', 'gender', 'id', 'joined_at', 'name', 'partner', 'photos', 'relationship_label', 'relationship_status', 'role'].sort());
    assert.ok(m.joined_at, 'traz quando entrou no grupo');
  }

  // O cabeçalho do chat já recebe a contagem junto com as mensagens.
  res = await chamar(controller.mensagens, caio.id, { params: { ...p, groupId: String(geral.id) } });
  assert.equal(res.body.group.member_count, 3);

  // Grupo criado depois: só quem entrou nele aparece (e só eles veem a lista).
  res = await chamar(controller.criarGrupo, ana.id, { params: p, body: { name: 'Casais' } });
  const casais = res.body;
  await chamar(controller.entrarNoGrupo, bia.id, { params: { ...p, groupId: String(casais.id) } });
  res = await chamar(controller.membrosDoGrupo, ana.id, { params: { ...p, groupId: String(casais.id) } });
  assert.deepEqual(res.body.members.map((m) => m.name), ['Ana', 'Bia']);
  res = await chamar(controller.membrosDoGrupo, caio.id, { params: { ...p, groupId: String(casais.id) } });
  assert.equal(res.statusCode, 403, 'quem não está no grupo não vê os membros');
  res = await chamar(controller.membrosDoGrupo, duda.id, { params: { ...p, groupId: String(geral.id) } });
  assert.equal(res.statusCode, 403, 'quem não está na comunidade não vê os membros');

  // Grupo de OUTRA comunidade, id inválido ou inexistente → 404.
  const outra = await svc.criarComunidade({ db, actorId: bia.id, data: { name: 'Outra comunidade' } });
  const geralDaOutra = await db.CommunityGroup.findOne({ where: { community_id: outra.id, name: 'Geral' } });
  for (const groupId of [String(geralDaOutra.id), 'xyz', '0', '999999999']) {
    res = await chamar(controller.membrosDoGrupo, bia.id, { params: { ...p, groupId } });
    assert.equal(res.statusCode, 404, groupId);
  }

  // Quem sai da comunidade sai também da lista (e da contagem).
  await svc.sair({ db, communityId: c.id, userId: caio.id });
  res = await chamar(controller.membrosDoGrupo, bia.id, { params: { ...p, groupId: String(geral.id) } });
  assert.deepEqual(res.body.members.map((m) => m.name), ['Ana', 'Bia']);
  assert.equal(res.body.group.member_count, 2);
});

test('mensagens: remetente com badge do perfil, citação só do mesmo grupo e visualização única', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Mensagens', initialMemberIds: [bia.id, caio.id] } });
  const geral = await db.CommunityGroup.findOne({ where: { community_id: c.id, name: 'Geral' } });
  const avisos = await db.CommunityGroup.findOne({ where: { community_id: c.id, is_announcement: true } });
  const p = { id: String(c.id), groupId: String(geral.id) };

  const original = await svc.enviarMensagem({ db, groupId: geral.id, userId: ana.id, content: 'Quem topa sábado?' });
  const doAvisos = await svc.enviarMensagem({ db, groupId: avisos.id, userId: ana.id, content: 'Regras da casa' });
  let res = await chamar(controller.enviarMensagem, bia.id, { params: p, body: { content: 'Eu!', reply_to_id: original.id } });
  assert.equal(res.body.reply_to.id, original.id);
  assert.equal(res.body.reply_to.sender_name, 'Ana');
  assert.equal(res.body.sender.relationship_label, 'Individual');
  res = await chamar(controller.enviarMensagem, bia.id, { params: p, body: { content: 'cita outro grupo', reply_to_id: doAvisos.id } });
  assert.equal(res.body.reply_to, null, 'citação de outro grupo é ignorada');

  // Foto de visualização única (upload simulado: o multer já entregou req.file).
  res = await chamar(controller.enviarFotoMensagem, bia.id, {
    params: p, body: { is_view_once: 'true', caption: 'só uma vez' }, file: { path: 'https://res.cloudinary.com/demo/image/upload/unica.jpg' },
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const unica = res.body;
  assert.equal(unica.type, 'view_once');
  assert.equal(unica.media_url, null, 'a URL não vai junto');

  res = await chamar(controller.mensagens, ana.id, { params: p });
  const lista = res.body.messages;
  assert.equal(lista[0].id, unica.id, 'mais recentes primeiro');
  assert.equal(lista[0].media_url, null);
  assert.equal(lista.find((m) => m.id === original.id).sender.relationship_label, 'Casal');
  assert.ok(!JSON.stringify(lista).includes('unica.jpg'));

  const abrir = (quem) => chamar(controller.abrirVisualizacaoUnica, quem, { params: { id: String(c.id), messageId: String(unica.id) } });
  res = await abrir(bia.id);
  assert.equal(res.statusCode, 403, 'quem enviou não abre');
  res = await abrir(ana.id);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.url, 'https://res.cloudinary.com/demo/image/upload/unica.jpg');
  res = await abrir(ana.id);
  assert.equal(res.statusCode, 410, 'cada pessoa abre uma vez');
  res = await abrir(caio.id);
  assert.equal(res.statusCode, 200, 'outra pessoa ainda pode abrir');
  res = await chamar(controller.mensagens, ana.id, { params: p });
  assert.equal(res.body.messages.find((m) => m.id === unica.id).is_opened, true);

  // Fora do grupo / da comunidade → sem acesso.
  res = await chamar(controller.mensagens, duda.id, { params: p });
  assert.equal(res.statusCode, 403);
  res = await chamar(controller.enviarMensagem, bia.id, { params: p, body: { content: '   ' } });
  assert.equal(res.statusCode, 400);

  // Prévia e não lidas no hub.
  res = await chamar(controller.detalhes, caio.id, { params: { id: String(c.id) } });
  const g = res.body.groups.find((x) => x.name === 'Geral');
  assert.equal(g.last_message.type, 'view_once');
  assert.ok(g.unread >= 3);
});

// ── Eventos (sincronizados com Encontros) ─────────────────────────────────
test('eventos: próximos/anteriores, presença e sincronização com Encontros', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Eventos', initialMemberIds: [bia.id] } });
  const p = { id: String(c.id) };
  const amanha = new Date(Date.now() + 86400000).toISOString();

  let res = await chamar(controller.criarEvento, bia.id, { params: p, body: { title: 'Festa na praia', event_date: amanha, location: 'Boa Viagem' } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const evento = res.body;
  assert.equal(evento.going, true, 'quem cria já vai');
  res = await chamar(controller.criarEvento, bia.id, { params: p, body: { title: 'No passado', event_date: '2020-01-01T10:00:00Z' } });
  assert.equal(res.statusCode, 400);

  // Evento que já passou (inserido direto) vai para "anteriores".
  await db.CommunityEvent.create({ community_id: c.id, title: 'Antigo', event_date: new Date(Date.now() - 86400000), created_by: ana.id });

  res = await chamar(controller.confirmarPresenca, ana.id, { params: { ...p, eventId: String(evento.id) }, body: { going: true } });
  assert.equal(res.body.going_count, 2);
  res = await chamar(controller.eventos, ana.id, { params: p });
  assert.deepEqual(res.body.upcoming.map((e) => e.title), ['Festa na praia']);
  assert.deepEqual(res.body.past.map((e) => e.title), ['Antigo']);
  assert.equal(res.body.upcoming[0].going, true);

  res = await chamar(controller.detalhes, ana.id, { params: p });
  assert.equal(res.body.events.next.title, 'Festa na praia');
  assert.equal(res.body.events.upcoming_count, 1);
  assert.equal(res.body.events.past_count, 1);

  // Aparece nos Encontros de quem confirmou…
  const encontros = await chamar(eventController.meusEncontros, ana.id);
  const card = encontros.body.find((e) => e.id === `comm-${evento.id}`);
  assert.ok(card, 'evento confirmado aparece nos Encontros');
  assert.equal(card.tipo, 'comunidade');
  assert.equal(card.matchName, 'Eventos');
  assert.equal(card.local, 'Boa Viagem');

  // …e "Desistir" ali cancela só a presença.
  const io = fakeIo();
  res = await chamar(eventController.cancelarEvento, ana.id, { io, params: { id: `comm-${evento.id}` } });
  assert.equal(res.statusCode, 200);
  const depois = await chamar(eventController.meusEncontros, ana.id);
  assert.ok(!depois.body.some((e) => e.id === `comm-${evento.id}`));
  assert.ok(await db.CommunityEvent.findByPk(evento.id), 'o evento continua para os outros');
  // Só a presença: a participação na comunidade e os Matches não mudam.
  const membro = await db.CommunityMember.findOne({ where: { community_id: c.id, user_id: ana.id } });
  assert.equal(membro?.status, 'active', 'continua na comunidade');
  assert.equal(membro.role, 'admin', 'e com o mesmo papel');
  assert.equal(await db.Match.count({
    where: { [Op.or]: [{ user1_id: ana.id, user2_id: bia.id }, { user1_id: bia.id, user2_id: ana.id }] },
  }), 1, 'o Match com a Bia continua');
  const [aviso] = io.doEvento('community_event_updated');
  assert.equal(aviso?.dados.going_count, 1, 'quem está na comunidade vê a contagem cair');
  assert.deepEqual(aviso.salas, [`community_${c.id}`]);

  // Quem não participa da comunidade não vê nem confirma.
  res = await chamar(controller.eventos, duda.id, { params: p });
  assert.equal(res.statusCode, 403);
});

// ── Saída ─────────────────────────────────────────────────────────────────
test('sair: o último admin passa a vez; sem ninguém, a comunidade é apagada', async () => {
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Saída', initialMemberIds: [bia.id] } });
  let res = await chamar(controller.sair, ana.id, { params: { id: String(c.id) } });
  assert.deepEqual(res.body, { left: true, community_deleted: false });
  const bianca = await db.CommunityMember.findOne({ where: { community_id: c.id, user_id: bia.id } });
  assert.equal(bianca.role, 'admin', 'Bia virou admin');
  assert.equal(await db.CommunityGroupMember.count({ where: { user_id: ana.id, group_id: (await db.CommunityGroup.findAll({ where: { community_id: c.id } })).map((g) => g.id) } }), 0);

  res = await chamar(controller.sair, bia.id, { params: { id: String(c.id) } });
  assert.deepEqual(res.body, { left: true, community_deleted: true });
  assert.equal(await db.Community.findByPk(c.id), null);
  assert.equal(await db.CommunityGroup.count({ where: { community_id: c.id } }), 0);
});

test('ids inválidos ou inexistentes → 404 (não 500)', async () => {
  for (const id of ['abc', '0', '-1', '999999999']) {
    const res = await chamar(controller.detalhes, ana.id, { params: { id } });
    assert.equal(res.statusCode, 404, id);
  }
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Ids' } });
  let res = await chamar(controller.mensagens, ana.id, { params: { id: String(c.id), groupId: 'xyz' } });
  assert.equal(res.statusCode, 404);
  res = await chamar(controller.confirmarPresenca, ana.id, { params: { id: String(c.id), eventId: '999999' } });
  assert.equal(res.statusCode, 404);
});

test('frases do aviso de entrada', () => {
  assert.equal(svc.fraseAdicionados(['Maria']), 'Maria agora faz parte da comunidade');
  assert.equal(svc.fraseAdicionados(['Maria', 'João']), 'Maria e João foram adicionados à comunidade');
  assert.equal(svc.juntarNomes(['A', 'B', 'C']), 'A, B e C');
  assert.equal(svc.juntarNomes(['A', 'B', 'C', 'D', 'E']), 'A, B, C e mais 2 pessoas');
});
