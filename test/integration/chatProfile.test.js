// Integração REAL (PostgreSQL): perfil de quem está do outro lado da conversa
// (painel do chat / stories) e "Desfazer match" a partir da conversa.
//   node --test test/integration/chatProfile.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const conversationController = require('../../src/controllers/conversationController');
const interactionController = require('../../src/controllers/interactionController');

const q = (sql, replacements) =>
  db.sequelize.query(sql, { replacements, type: db.sequelize.QueryTypes.SELECT });

const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
// `io` falso: grava cada envio (salas + evento + dados).
const fakeIo = () => {
  const enviados = [];
  return {
    enviados,
    to(salas) {
      return { emit: (evento, dados) => enviados.push({ salas: [].concat(salas), evento, dados }) };
    },
  };
};
const mockReq = (userId, { params = {}, body = {}, io = null } = {}) => ({
  user: { id: userId }, params, body, query: {},
  app: { get: (chave) => (chave === 'socketio' ? io : null) },
});

const chamar = async (fn, userId, opcoes) => {
  const res = mockRes();
  await fn(mockReq(userId, opcoes), res);
  return res;
};
const listar = (userId) => chamar(conversationController.listConversations, userId);
const perfil = (userId, id) => chamar(conversationController.obterPerfilDaConversa, userId, { params: { id: String(id) } });
const desfazer = (userId, id, io) => chamar(conversationController.desfazerMatch, userId, { params: { id: String(id) }, io });

const criados = new Set();
async function criarUsuario(tag, extra = {}) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({
    email: `perfil-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: `Perfil ${tag}`, ...extra,
  });
  criados.add(u.id);
  return u;
}

// Par com curtidas recíprocas + match + conversa (como o app cria).
async function criarPar(tagA, tagB, extraA = {}) {
  const a = await criarUsuario(tagA, extraA);
  const b = await criarUsuario(tagB);
  await db.Interaction.create({ from_user_id: a.id, to_user_id: b.id, type: 'like' });
  await db.Interaction.create({ from_user_id: b.id, to_user_id: a.id, type: 'like' });
  const match = await db.Match.create({ user1_id: a.id, user2_id: b.id });
  const conversa = await db.Conversation.create({ match_id: match.id });
  return { a, b, match, conversa };
}

test.after(async () => {
  const ids = [...criados];
  if (ids.length) {
    const matches = await db.Match.findAll({
      where: { [db.Sequelize.Op.or]: [{ user1_id: ids }, { user2_id: ids }] }, attributes: ['id'],
    });
    const mIds = matches.map((m) => m.id);
    const convs = mIds.length ? await db.Conversation.findAll({ where: { match_id: mIds }, attributes: ['id'] }) : [];
    const cIds = convs.map((c) => c.id);
    await q('DELETE FROM scheduled_events WHERE created_by IN (:ids) OR other_user_id IN (:ids)', { ids });
    if (cIds.length) {
      await db.Message.destroy({ where: { conversation_id: cIds } });
      await db.Conversation.destroy({ where: { id: cIds } });
    }
    if (mIds.length) await db.Match.destroy({ where: { id: mIds } });
    await db.Message.destroy({ where: { sender_id: ids } });
    await db.Interaction.destroy({ where: { [db.Sequelize.Op.or]: [{ from_user_id: ids }, { to_user_id: ids }] } });
    await db.User.destroy({ where: { id: ids }, force: true });
  }
  conversationController.__setDestroyMedia((url) => require('../../src/services/viewOnce').defaultDestroyMedia(url));
  await db.sequelize.close();
});

const PERFIL_A = {
  birth_date: '1996-02-14',
  bio: 'Trilhas, café e cinema.',
  status_relacionamento: 'casal',
  gender: 'Mulher',
  cityNeighborhood: 'Recife · Boa Viagem',
  foto_url: 'https://res.cloudinary.com/demo/image/upload/v1/a1.jpg',
  photos: [
    'https://res.cloudinary.com/demo/image/upload/v1/a1.jpg',
    'https://res.cloudinary.com/demo/image/upload/v1/a2.jpg',
    'https://res.cloudinary.com/demo/image/upload/v1/a3.jpg',
  ],
};

test('lista de conversas traz o perfil completo de quem está do outro lado', async () => {
  const { b, conversa } = await criarPar('lista-a', 'lista-b', PERFIL_A);
  const res = await listar(b.id);
  assert.equal(res.statusCode, 200);
  const item = res.body.find((c) => c.id === conversa.id);
  assert.ok(item, 'a conversa precisa estar na lista');
  const outro = item.other_user;
  assert.deepEqual(outro.photos, PERFIL_A.photos, 'todas as fotos, sem repetir a principal');
  assert.equal(outro.foto_url, PERFIL_A.foto_url);
  assert.equal(outro.bio, PERFIL_A.bio);
  assert.equal(outro.relationship_label, 'Casal');
  assert.equal(outro.gender, 'Mulher');
  assert.equal(outro.location_label, 'Recife · Boa Viagem');
  assert.equal(typeof outro.age, 'number');
  assert.equal(outro.email, undefined, 'nunca expõe o e-mail');
  assert.equal(outro.birth_date, undefined, 'nunca expõe a data de nascimento');
  // Campos antigos continuam (clientes atuais dependem deles).
  assert.equal(item.avatar, PERFIL_A.foto_url);
  assert.equal(typeof item.name, 'string');
});

test('GET /conversas/:id/perfil: participante vê; quem não participa recebe 404', async () => {
  const { a, b, conversa } = await criarPar('get-a', 'get-b', PERFIL_A);
  const intruso = await criarUsuario('get-c');

  const deB = await perfil(b.id, conversa.id);
  assert.equal(deB.statusCode, 200, JSON.stringify(deB.body));
  assert.equal(deB.body.conversation_id, conversa.id);
  assert.equal(deB.body.other_user.id, a.id);
  assert.equal(deB.body.other_user.photos.length, 3);

  const deA = await perfil(a.id, conversa.id);
  assert.equal(deA.body.other_user.id, b.id, 'cada lado vê o OUTRO');
  assert.deepEqual(deA.body.other_user.photos, []);

  assert.equal((await perfil(intruso.id, conversa.id)).statusCode, 404);
  assert.equal((await perfil(a.id, 'abc')).statusCode, 404);
  assert.equal((await perfil(a.id, '999999999')).statusCode, 404);
});

test('Modo Discreto: a cidade não sai; só "Localização oculta · Perto de você"', async () => {
  const { b, conversa } = await criarPar('disc-a', 'disc-b', { ...PERFIL_A, modo_discreto: true });
  const res = await perfil(b.id, conversa.id);
  assert.equal(res.body.other_user.is_discreet, true);
  assert.equal(res.body.other_user.location, null);
  assert.equal(res.body.other_user.location_label, 'Localização oculta · Perto de você');
  assert.equal(JSON.stringify(res.body).includes('Boa Viagem'), false);
});

test('desfazer match: apaga conversa, mensagens, encontros e match — e avisa os dois', async () => {
  const { a, b, match, conversa } = await criarPar('del-a', 'del-b', PERFIL_A);
  await db.Message.create({ conversation_id: conversa.id, sender_id: a.id, content: 'oi' });
  await db.Message.create({
    conversation_id: conversa.id, sender_id: b.id, content: 'https://res.cloudinary.com/demo/image/upload/v1/unica.jpg',
    is_view_once: true,
  });
  await q(`INSERT INTO scheduled_events (created_by, other_user_id, conversation_id, titulo, scheduled_at, local, nota, created_at, updated_at)
           VALUES (:a, :b, :c, 'Café', NOW() + interval '1 day', 'Centro', '', NOW(), NOW())`, { a: a.id, b: b.id, c: conversa.id });
  const apagadas = [];
  conversationController.__setDestroyMedia(async (url) => { apagadas.push(url); });

  const intruso = await criarUsuario('del-c');
  assert.equal((await desfazer(intruso.id, conversa.id)).statusCode, 404, 'quem não participa não desfaz');
  assert.ok(await db.Conversation.findByPk(conversa.id), 'nada foi apagado pelo intruso');

  const io = fakeIo();
  const res = await desfazer(b.id, conversa.id, io);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.conversas_removidas, 1);
  assert.equal(res.body.matches_removidos, 1);

  assert.equal(await db.Conversation.findByPk(conversa.id), null);
  assert.equal(await db.Match.findByPk(match.id), null);
  assert.equal(await db.Message.count({ where: { conversation_id: conversa.id } }), 0);
  const [eventos] = await q('SELECT count(*)::int AS n FROM scheduled_events WHERE conversation_id = :c', { c: conversa.id });
  assert.equal(eventos.n, 0);

  // Tempo real: um único envio para as salas dos dois e da conversa.
  assert.equal(io.enviados.length, 1);
  assert.equal(io.enviados[0].evento, 'match_removed');
  assert.deepEqual(io.enviados[0].salas.sort(), [`chat_${conversa.id}`, `user:${a.id}`, `user:${b.id}`].sort());
  assert.equal(io.enviados[0].dados.conversation_id, conversa.id);

  // A foto de visualização única que nunca foi aberta sai do Cloudinary.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(apagadas, ['https://res.cloudinary.com/demo/image/upload/v1/unica.jpg']);

  // Some da lista dos dois e o perfil deixa de ser acessível.
  assert.equal((await listar(a.id)).body.some((c) => c.id === conversa.id), false);
  assert.equal((await listar(b.id)).body.some((c) => c.id === conversa.id), false);
  assert.equal((await perfil(a.id, conversa.id)).statusCode, 404);
  assert.equal((await desfazer(b.id, conversa.id)).statusCode, 404, 'repetir dá 404, sem 500');
});

test('depois de desfazer, o match NÃO volta sozinho com uma nova curtida', async () => {
  const { a, b, conversa } = await criarPar('volta-a', 'volta-b');
  assert.equal((await desfazer(a.id, conversa.id)).statusCode, 200);

  const minhas = await db.Interaction.findAll({ where: { from_user_id: a.id, to_user_id: b.id } });
  assert.deepEqual(minhas.map((i) => i.type), ['pass'], 'a curtida de quem desfez virou "passar"');

  // O outro curte de novo (retry, baralho velho): não pode recriar o match.
  const res = mockRes();
  await interactionController.curtirPerfil(mockReq(b.id, { params: { usuarioId: a.id } }), res);
  assert.ok(res.statusCode < 300, JSON.stringify(res.body));
  assert.equal(res.body.match, false);
  const matches = await db.Match.count({
    where: { [db.Sequelize.Op.or]: [{ user1_id: a.id, user2_id: b.id }, { user1_id: b.id, user2_id: a.id }] },
  });
  assert.equal(matches, 0);
});

test('matches duplicados antigos do mesmo par também saem (a conversa não "volta")', async () => {
  const { a, b, conversa } = await criarPar('dup-a', 'dup-b');
  const segundo = await db.Match.create({ user1_id: b.id, user2_id: a.id });
  const conversa2 = await db.Conversation.create({ match_id: segundo.id });

  const res = await desfazer(a.id, conversa.id);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.conversas_removidas, 2);
  assert.equal(res.body.matches_removidos, 2);
  assert.equal(await db.Conversation.findByPk(conversa2.id), null);
  assert.equal((await listar(a.id)).body.length, 0);
});

test('id de conversa inválido ou inexistente → 404 (não 500)', async () => {
  const u = await criarUsuario('inv');
  for (const id of ['abc', '1.5', '-1', '999999999']) {
    assert.equal((await desfazer(u.id, id)).statusCode, 404, id);
  }
});
