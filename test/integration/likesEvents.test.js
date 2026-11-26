// Integração REAL (PostgreSQL): curtir um membro a partir da comunidade
// (aviso new_like_received + "Quem curtiu você"), curtir de volta (Match +
// conversa + new_match), perfil com relationshipWithMe e a lista de quem
// confirmou presença nos eventos da comunidade e nos Encontros.
//   node --test test/integration/likesEvents.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const svc = require('../../src/services/communities');
const interactionController = require('../../src/controllers/interactionController');
const userController = require('../../src/controllers/userController');
const communityController = require('../../src/controllers/communityController');
const eventController = require('../../src/controllers/eventcontroller');
const { INVITE_TAG } = require('../../src/services/messageSerializer');

const { Op } = db.Sequelize;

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
const chamar = async (fn, userId, { params = {}, body = {}, query = {}, io = null } = {}) => {
  const res = mockRes();
  await fn({ user: { id: userId }, params, body, query, app: { get: (k) => (k === 'socketio' ? io : null) } }, res);
  return res;
};
// Avisos saem em segundo plano (sem await na curtida): espera o próximo tique.
const aguardarAvisos = () => new Promise((r) => setTimeout(r, 300));

const criados = new Set();
async function usuario(tag, extra = {}) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `likes-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: tag, ...extra });
  criados.add(u.id);
  return u;
}

let ana; let bia; let caio; let comunidade;
test.before(async () => {
  ana = await usuario('Ana', { status_relacionamento: 'casal', foto_url: 'https://res.cloudinary.com/x/ana1.jpg', photos: ['https://res.cloudinary.com/x/ana1.jpg', 'https://res.cloudinary.com/x/ana2.jpg'], bio: 'Oi!', birth_date: '1995-05-10' });
  bia = await usuario('Bia', { status_relacionamento: 'individual', foto_url: 'https://res.cloudinary.com/x/bia.jpg' });
  caio = await usuario('Caio', { status_relacionamento: 'individual' });
  // Comunidade aberta: Ana cria, Bia e Caio entram.
  comunidade = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Liberais de Olinda', privacy: 'open' } });
  await svc.entrar({ db, communityId: comunidade.id, userId: bia.id });
  await svc.entrar({ db, communityId: comunidade.id, userId: caio.id });
});

test.after(async () => {
  const ids = [...criados];
  if (ids.length) {
    await db.Message.destroy({ where: { sender_id: ids } });
    await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: ids }, { to_user_id: ids }] } });
    await db.Community.destroy({ where: { creator_id: ids } });
    await db.Match.destroy({ where: { [Op.or]: [{ user1_id: ids }, { user2_id: ids }] } });
    await db.User.destroy({ where: { id: ids }, force: true });
  }
  await db.sequelize.close();
});

test('curtir membro pela comunidade: avisa new_like_received e aparece em "Quem curtiu você"', async () => {
  const io = fakeIo();
  const res = await chamar(interactionController.interagir, bia.id, {
    io, body: { targetUserId: ana.id, type: 'like', source: 'community', communityId: comunidade.id },
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body, { matched: false, status: 'liked_by_me' });
  await aguardarAvisos();

  const avisos = io.doEvento('new_like_received');
  assert.equal(avisos.length, 1);
  assert.deepEqual(avisos[0].salas, [`user:${ana.id}`]);
  assert.deepEqual(avisos[0].dados.fromUser, { id: bia.id, name: 'Bia', avatar: 'https://res.cloudinary.com/x/bia.jpg' });
  assert.equal(avisos[0].dados.source, 'community');
  assert.equal(avisos[0].dados.communityName, 'Liberais de Olinda');
  assert.equal(avisos[0].dados.count, 1);

  // Repetir a curtida não grava de novo nem avisa outra vez.
  const io2 = fakeIo();
  const repetida = await chamar(interactionController.interagir, bia.id, { io: io2, body: { targetUserId: ana.id, communityId: comunidade.id } });
  assert.equal(repetida.statusCode, 200);
  await aguardarAvisos();
  assert.equal(io2.doEvento('new_like_received').length, 0);
  assert.equal(await db.Interaction.count({ where: { from_user_id: bia.id, to_user_id: ana.id } }), 1);

  const lista = await chamar(interactionController.recebidas, ana.id);
  assert.equal(lista.statusCode, 200);
  assert.equal(lista.body.count, 1);
  const [quem] = lista.body.likes;
  assert.equal(quem.id, bia.id);
  assert.equal(quem.name, 'Bia');
  assert.equal(quem.avatar, 'https://res.cloudinary.com/x/bia.jpg');
  assert.deepEqual(quem.photos, ['https://res.cloudinary.com/x/bia.jpg']);
  assert.equal(quem.relationship_status, 'individual');
  assert.equal(quem.source, 'community');
  assert.equal(quem.communityName, 'Liberais de Olinda');
  assert.ok('partner' in quem && 'age' in quem && 'bio' in quem);
});

test('Descobrir também avisa; comunidade em comum vira o selo; passar tira da lista', async () => {
  const io = fakeIo();
  const res = await chamar(interactionController.curtirPerfil, caio.id, { io, params: { usuarioId: ana.id } });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.match, false); // formato antigo mantido
  await aguardarAvisos();
  assert.equal(io.doEvento('new_like_received')[0].dados.source, 'discovery');

  let lista = (await chamar(interactionController.recebidas, ana.id)).body;
  assert.equal(lista.count, 2);
  const doCaio = lista.likes.find((l) => l.id === caio.id);
  assert.equal(doCaio.source, 'discovery');
  assert.equal(doCaio.communityName, 'Liberais de Olinda'); // estão na mesma comunidade

  const passar = await chamar(interactionController.interagir, ana.id, { body: { targetUserId: caio.id, type: 'pass' } });
  assert.equal(passar.statusCode, 201);
  lista = (await chamar(interactionController.recebidas, ana.id)).body;
  assert.deepEqual(lista.likes.map((l) => l.id), [bia.id]);
});

test('perfil de um membro: todas as fotos e relationshipWithMe em cada etapa', async () => {
  let res = await chamar(userController.perfilDeUsuario, ana.id, { params: { id: bia.id } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.relationshipWithMe, 'liked_me');
  assert.deepEqual(res.body.commonCommunities.map((c) => c.name), ['Liberais de Olinda']);

  res = await chamar(userController.perfilDeUsuario, bia.id, { params: { id: ana.id } });
  assert.equal(res.body.relationshipWithMe, 'liked_by_me');
  assert.deepEqual(res.body.photos, ['https://res.cloudinary.com/x/ana1.jpg', 'https://res.cloudinary.com/x/ana2.jpg']);
  assert.equal(res.body.relationship_label, 'Casal');
  assert.equal(typeof res.body.age, 'number');
  assert.equal(res.body.email, undefined);

  res = await chamar(userController.perfilDeUsuario, ana.id, { params: { id: 'nao-e-uuid' } });
  assert.equal(res.statusCode, 400);
});

test('curtir de volta: Match + conversa privada, new_match para os dois, some da lista', async () => {
  const io = fakeIo();
  const res = await chamar(interactionController.interagir, ana.id, {
    io, body: { targetUserId: bia.id, type: 'like', source: 'community', communityId: comunidade.id },
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.matched, true);
  assert.ok(res.body.conversationId);
  assert.equal(res.body.match.conversationId, res.body.conversationId);
  assert.ok(await db.Conversation.findByPk(res.body.conversationId));
  await aguardarAvisos();
  assert.deepEqual(io.doEvento('new_match').map((e) => e.salas[0]).sort(), [`user:${ana.id}`, `user:${bia.id}`].sort());
  assert.equal(io.doEvento('new_like_received').length, 0);

  const perfil = await chamar(userController.perfilDeUsuario, bia.id, { params: { id: ana.id } });
  assert.equal(perfil.body.relationshipWithMe, 'matched');
  assert.equal(perfil.body.conversationId, res.body.conversationId);
  assert.equal((await chamar(interactionController.recebidas, ana.id)).body.count, 0);
});

test('validação: tipo inválido, alvo inválido e curtir a si mesmo', async () => {
  assert.equal((await chamar(interactionController.interagir, ana.id, { body: { targetUserId: bia.id, type: 'super' } })).statusCode, 400);
  assert.equal((await chamar(interactionController.interagir, ana.id, { body: { targetUserId: 'x' } })).statusCode, 400);
  assert.equal((await chamar(interactionController.interagir, ana.id, { body: { targetUserId: ana.id } })).statusCode, 400);
  // Comunidade de que quem curte não participa: a curtida vale, sem selo.
  const outra = await svc.criarComunidade({ db, actorId: caio.id, data: { name: 'Só do Caio', privacy: 'invite_only' } });
  await chamar(interactionController.interagir, bia.id, { body: { targetUserId: caio.id, source: 'community', communityId: outra.id } });
  const linha = await db.Interaction.findOne({ where: { from_user_id: bia.id, to_user_id: caio.id } });
  assert.equal(linha.community_id, null);
});

test('confirmedUsers nos eventos da comunidade (lista, hub e presença)', async () => {
  const amanha = new Date(Date.now() + 86400000).toISOString();
  const criado = await chamar(communityController.criarEvento, ana.id, {
    params: { id: String(comunidade.id) }, body: { title: 'Luau em Olinda', event_date: amanha, location: 'Praia' },
  });
  assert.equal(criado.statusCode, 201, JSON.stringify(criado.body));
  assert.equal(criado.body.confirmedCount, 1);
  assert.deepEqual(criado.body.confirmedUsers.map((u) => u.name), ['Ana']);

  const rsvp = await chamar(communityController.confirmarPresenca, bia.id, {
    params: { id: String(comunidade.id), eventId: String(criado.body.id) }, body: { going: true },
  });
  assert.equal(rsvp.statusCode, 200, JSON.stringify(rsvp.body));
  assert.deepEqual(rsvp.body.confirmedUsers.map((u) => u.name), ['Ana', 'Bia']);
  assert.equal(rsvp.body.going_count, 2);

  const lista = await chamar(communityController.eventos, caio.id, { params: { id: String(comunidade.id) } });
  const evento = lista.body.upcoming.find((e) => e.id === criado.body.id);
  assert.equal(evento.confirmedCount, 2);
  assert.equal(evento.going, false);
  const [primeiro] = evento.confirmedUsers;
  assert.deepEqual(Object.keys(primeiro).sort(), ['avatar', 'gender', 'id', 'name', 'relationship_label', 'relationship_status'].sort());
  assert.equal(primeiro.relationship_status, 'casal');

  const hub = await chamar(communityController.detalhes, caio.id, { params: { id: String(comunidade.id) } });
  assert.deepEqual(hub.body.events.next.confirmedUsers.map((u) => u.name), ['Ana', 'Bia']);
});

test('Encontros: comunidade com confirmados; 1:1 com participantes e quem confirmou', async () => {
  // Ana × Bia já têm match (teste acima). Bia convidou Ana e ela ainda não respondeu.
  const match = await db.Match.findOne({ where: { [Op.or]: [{ user1_id: ana.id, user2_id: bia.id }, { user1_id: bia.id, user2_id: ana.id }] } });
  const conversa = await db.Conversation.findOne({ where: { match_id: match.id } });
  await db.Message.create({ conversation_id: conversa.id, sender_id: bia.id, content: `${INVITE_TAG}{"titulo":"Jantar"}` });

  const daAna = await chamar(eventController.meusEncontros, ana.id);
  assert.equal(daAna.statusCode, 200, JSON.stringify(daAna.body));
  const comunidadeAna = daAna.body.find((e) => e.tipo === 'comunidade' && e.titulo === 'Luau em Olinda');
  assert.deepEqual(comunidadeAna.confirmedUsers.map((u) => u.name), ['Ana', 'Bia']);
  assert.equal(comunidadeAna.confirmedCount, 2);

  const umAUm = daAna.body.find((e) => e.otherUserId === bia.id);
  assert.equal(umAUm.confirmation, 'waiting_me');
  assert.deepEqual(umAUm.participants.map((p) => [p.name, p.is_me, p.status]), [['Ana', true, 'pending'], ['Bia', false, 'confirmed']]);
  assert.deepEqual(umAUm.confirmedUsers.map((u) => u.name), ['Bia']);
  assert.equal(umAUm.otherUser.name, 'Bia');

  const daBia = (await chamar(eventController.meusEncontros, bia.id)).body.find((e) => e.otherUserId === ana.id);
  assert.equal(daBia.confirmation, 'waiting_them');

  // Convite aceito → encontro agendado: os dois confirmaram.
  await chamar(eventController.criarEncontro, ana.id, {
    body: { conversation_id: conversa.id, other_user_id: bia.id, titulo: 'Jantar', scheduled_at: new Date(Date.now() + 2 * 86400000).toISOString() },
  });
  const agendado = (await chamar(eventController.meusEncontros, ana.id)).body.find((e) => e.otherUserId === bia.id);
  assert.equal(agendado.tipo, 'agendado');
  assert.equal(agendado.confirmation, 'confirmed');
  assert.equal(agendado.confirmedCount, 2);
  await db.sequelize.query('DELETE FROM scheduled_events WHERE created_by = :a OR other_user_id = :a', { replacements: { a: ana.id } });
});

test('passar ANTES não esconde uma curtida nova; passar de novo tira; curtir de novo volta', async () => {
  const leandro = await usuario('Leandro');
  const tres = await usuario('Tres');
  await svc.entrar({ db, communityId: comunidade.id, userId: leandro.id });
  await svc.entrar({ db, communityId: comunidade.id, userId: tres.id });

  // Dia 1: Leandro passa o Tres no Descobrir.
  await chamar(interactionController.passarPerfil, leandro.id, { params: { usuarioId: tres.id } });
  await new Promise((r) => setTimeout(r, 20));

  // Dia 2: Tres curte o Leandro pela comunidade → aparece para o Leandro.
  const io = fakeIo();
  await chamar(interactionController.interagir, tres.id, { io, body: { targetUserId: leandro.id, source: 'community', communityId: comunidade.id } });
  await aguardarAvisos();
  assert.equal(io.doEvento('new_like_received')[0].dados.count, 1);
  let lista = (await chamar(interactionController.recebidas, leandro.id)).body;
  assert.deepEqual(lista.likes.map((l) => [l.name, l.communityName]), [['Tres', 'Liberais de Olinda']]);
  const perfil = await chamar(userController.perfilDeUsuario, leandro.id, { params: { id: tres.id } });
  assert.equal(perfil.body.relationshipWithMe, 'liked_me');

  // Leandro passa de novo → sai da lista.
  await new Promise((r) => setTimeout(r, 20));
  await chamar(interactionController.interagir, leandro.id, { body: { targetUserId: tres.id, type: 'pass' } });
  lista = (await chamar(interactionController.recebidas, leandro.id)).body;
  assert.equal(lista.count, 0);

  // Tres curte de novo (outra comunidade/momento) → volta e avisa de novo.
  await new Promise((r) => setTimeout(r, 20));
  const io2 = fakeIo();
  const res = await chamar(interactionController.interagir, tres.id, { io: io2, body: { targetUserId: leandro.id, source: 'community', communityId: comunidade.id } });
  assert.equal(res.statusCode, 201);
  await aguardarAvisos();
  assert.equal(io2.doEvento('new_like_received').length, 1);
  assert.equal((await chamar(interactionController.recebidas, leandro.id)).body.count, 1);
  assert.equal(await db.Interaction.count({ where: { from_user_id: tres.id, to_user_id: leandro.id } }), 1);

  // Leandro curte de volta → Match (a passada antiga não atrapalha).
  const match = await chamar(interactionController.interagir, leandro.id, { body: { targetUserId: tres.id } });
  assert.equal(match.body.matched, true);
  assert.equal((await chamar(interactionController.recebidas, leandro.id)).body.count, 0);
});

test('Match recíproco NÃO cria encontro; só um convite no chat aparece em Encontros', async () => {
  const io = fakeIo();
  const duda = await usuario('Duda');
  const edu = await usuario('Edu');
  await chamar(interactionController.interagir, duda.id, { io, body: { targetUserId: edu.id } });
  const match = await chamar(interactionController.interagir, edu.id, { io, body: { targetUserId: duda.id } });
  assert.equal(match.body.matched, true);
  const conversa = await db.Conversation.findByPk(match.body.conversationId);
  assert.ok(conversa, 'cria a conversa privada');
  assert.ok(await db.Match.findByPk(conversa.match_id), 'cria o match');

  // Nada em Encontros para nenhum dos dois (antes aparecia "A combinar").
  for (const u of [duda, edu]) {
    const lista = (await chamar(eventController.meusEncontros, u.id)).body;
    assert.deepEqual(lista.filter((e) => [duda.id, edu.id].includes(e.otherUserId)), [], `sem encontro automático para ${u.name}`);
  }

  // Duda envia um convite no chat → vira card de convite para os dois.
  const quando = new Date(Date.now() + 3 * 86400000).toISOString();
  const convite = await db.Message.create({
    conversation_id: conversa.id, sender_id: duda.id,
    content: `${INVITE_TAG}${JSON.stringify({ titulo: 'Jantar', scheduled_at: quando, local: 'Recife Antigo' })}`,
  });
  const daDuda = (await chamar(eventController.meusEncontros, duda.id)).body.find((e) => e.otherUserId === edu.id);
  assert.equal(daDuda.tipo, 'convite');
  assert.equal(daDuda.id, `convite-${convite.id}`);
  assert.equal(daDuda.titulo, 'Jantar');
  assert.equal(daDuda.local, 'Recife Antigo');
  assert.equal(new Date(daDuda.data_encontro).toISOString(), quando);
  assert.equal(daDuda.confirmation, 'waiting_them');
  assert.equal((await chamar(eventController.meusEncontros, edu.id)).body.find((e) => e.otherUserId === duda.id).confirmation, 'waiting_me');

  // Duda desiste do convite: o convite é cancelado, o Match continua.
  const desistir = await chamar(eventController.cancelarEvento, duda.id, { io, params: { id: `convite-${convite.id}` } });
  assert.equal(desistir.statusCode, 200, JSON.stringify(desistir.body));
  assert.equal(desistir.body.status, 'cancelado');
  assert.equal((await convite.reload()).content, '❌ Convite Cancelado');
  assert.ok(await db.Match.findByPk(conversa.match_id), 'o match continua');
  assert.equal((await chamar(eventController.meusEncontros, duda.id)).body.filter((e) => e.otherUserId === edu.id).length, 0);
  assert.equal(io.doEvento('invite_updated').length, 1);

  // Quem não participa da conversa não consegue mexer no convite.
  const outro = await chamar(eventController.cancelarEvento, ana.id, { params: { id: `convite-${convite.id}` } });
  assert.equal(outro.statusCode, 404);
});

test('Descobrir (/curtir): o match devolve a conversa para abrir o chat direto', async () => {
  const fe = await usuario('Fe');
  const gil = await usuario('Gil');
  const primeira = await chamar(interactionController.curtirPerfil, fe.id, { params: { usuarioId: gil.id } });
  assert.equal(primeira.body.conversationId, null);
  const res = await chamar(interactionController.curtirPerfil, gil.id, { params: { usuarioId: fe.id } });
  assert.equal(res.body.match, true);
  assert.ok(await db.Conversation.findByPk(res.body.conversationId));
  const encontros = (await chamar(eventController.meusEncontros, gil.id)).body;
  assert.equal(encontros.filter((e) => e.otherUserId === fe.id).length, 0, 'match pelo Descobrir também não vira encontro');
});
