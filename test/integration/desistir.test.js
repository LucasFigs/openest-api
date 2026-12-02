// Integração REAL (PostgreSQL): "Desistir" de um encontro na tela Encontros.
//
// Regra: desistir de um encontro desmarca SÓ o encontro. O Match, a conversa
// privada 1:1 e as curtidas do par continuam intactos (antes, desistir de um
// encontro marcado apagava o Match e a conversa sumia da aba Conversas).
// O card do encontro também não pode voltar no refresh: os testes chamam os
// controllers de verdade e conferem o GET seguinte, como a tela faz.
//
//   node --test test/integration/desistir.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
// Nome do arquivo em minúsculas: com "eventController" o require só
// funcionava no Windows.
const { meusEncontros, criarEncontro, cancelarEvento } = require('../../src/controllers/eventcontroller');
const interactionController = require('../../src/controllers/interactionController');
const conversationController = require('../../src/controllers/conversationController');
const messageController = require('../../src/controllers/messageController');
const { INVITE_TAG, MEETING_TAG, MEETING_CANCELED_TEXT } = require('../../src/services/messageSerializer');

const { Op } = db.Sequelize;

const q = (sql, replacements) =>
  db.sequelize.query(sql, { replacements, type: db.sequelize.QueryTypes.SELECT });

// Socket.io de mentira: guarda cada emit (sala + evento + dados).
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
// req/res de mentira, no formato que o Express entrega aos controllers.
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

const listar = async (userId) => {
  const res = await chamar(meusEncontros, userId);
  assert.equal(res.statusCode, 200);
  return res.body;
};
const doPar = (lista, outroId) => lista.filter((e) => String(e.otherUserId) === String(outroId));
const desistir = (userId, id, { body = {}, io = null } = {}) => chamar(cancelarEvento, userId, { params: { id }, body, io });

const criados = new Set();
async function usuario(tag) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `desistir-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: tag });
  criados.add(u.id);
  return u;
}

// A e B dão Match pela rota real de curtidas (curtida dos dois lados).
async function darMatch(a, b) {
  const io = fakeIo();
  await chamar(interactionController.interagir, a.id, { io, body: { targetUserId: b.id } });
  const res = await chamar(interactionController.interagir, b.id, { io, body: { targetUserId: a.id } });
  assert.equal(res.body?.matched, true, JSON.stringify(res.body));
  await new Promise((r) => setTimeout(r, 300)); // avisos da curtida saem em segundo plano
  const conversa = await db.Conversation.findByPk(res.body.conversationId);
  assert.ok(conversa, 'o Match cria a conversa privada');
  return { conversa, match: await db.Match.findByPk(conversa.match_id) };
}

// A convida pelo chat e B aceita — exatamente como o web e o mobile fazem:
// POST /events/agendar e depois POST /mensagens/:id/responder (aceite).
async function marcarEncontro({ a, b, conversa, dias = 2, titulo = 'Café' }) {
  const quando = new Date(Date.now() + dias * 86400000).toISOString();
  const convite = { titulo, scheduled_at: quando, local: 'Centro' };
  const msg = await db.Message.create({
    conversation_id: conversa.id, sender_id: a.id, content: `${INVITE_TAG}${JSON.stringify(convite)}`,
  });
  const io = fakeIo();
  const agendado = await chamar(criarEncontro, b.id, {
    io, body: { ...convite, conversation_id: conversa.id, other_user_id: a.id },
  });
  assert.equal(agendado.statusCode, 201, JSON.stringify(agendado.body));
  const aceite = await chamar(messageController.responderConvite, b.id, { io, params: { id: String(msg.id) }, body: { resposta: 'aceite' } });
  assert.equal(aceite.statusCode, 200, JSON.stringify(aceite.body));
  assert.ok((await msg.reload()).content.startsWith(MEETING_TAG), 'o convite aceito vira "Encontro marcado"');
  return { msg, quando, eventId: Number(String(agendado.body.id).replace('sched-', '')) };
}

const conversasDe = async (userId) => {
  const res = await chamar(conversationController.listConversations, userId);
  assert.equal(res.statusCode, 200);
  return res.body;
};

test.after(async () => {
  const ids = [...criados];
  if (ids.length) {
    await q('DELETE FROM scheduled_events WHERE created_by IN (:ids) OR other_user_id IN (:ids)', { ids });
    const matches = await db.Match.findAll({ where: { [Op.or]: [{ user1_id: ids }, { user2_id: ids }] }, attributes: ['id'] });
    if (matches.length) await db.Conversation.destroy({ where: { match_id: matches.map((m) => m.id) } });
    await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: ids }, { to_user_id: ids }] } });
    await db.Match.destroy({ where: { [Op.or]: [{ user1_id: ids }, { user2_id: ids }] } });
    await db.User.destroy({ where: { id: ids }, force: true });
  }
  await db.sequelize.close();
});

test('Match → encontro marcado e aceito → A desiste: some de Encontros, mas o Match e a conversa continuam', async () => {
  const a = await usuario('Ana');
  const b = await usuario('Beto');
  const { conversa, match } = await darMatch(a, b);
  const { msg, eventId } = await marcarEncontro({ a, b, conversa });

  // Antes: o encontro aparece para os dois, confirmado pelos dois.
  for (const [eu, outro] of [[a, b], [b, a]]) {
    const cards = doPar(await listar(eu.id), outro.id);
    assert.equal(cards.length, 1, `${eu.name} vê o encontro`);
    assert.equal(cards[0].tipo, 'agendado');
    assert.equal(cards[0].id, `sched-${eventId}`);
    assert.equal(cards[0].confirmation, 'confirmed');
  }

  // A desiste (o web e o mobile mandam o id do card + o outro participante).
  const io = fakeIo();
  const res = await desistir(a.id, `sched-${eventId}`, { io, body: { other_user_id: b.id } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, 'cancelado');
  assert.equal(res.body.tipo, 'agendado');
  assert.equal(String(res.body.conversation_id), String(conversa.id));
  assert.equal(res.body.matchesRemovidos, undefined, 'nenhum match é removido');

  // O encontro sumiu de Encontros (o GET seguinte é o refresh da tela) para os dois.
  assert.deepEqual(doPar(await listar(a.id), b.id), [], 'não volta no refresh de quem desistiu');
  assert.deepEqual(doPar(await listar(b.id), a.id), [], 'o outro lado também não vê mais');
  assert.equal((await q('SELECT id FROM scheduled_events WHERE id = :eventId', { eventId })).length, 0, 'o encontro saiu do banco');

  // …mas o Match, a conversa e as curtidas continuam lá.
  assert.ok(await db.Match.findByPk(match.id), 'o Match continua');
  assert.ok(await db.Conversation.findByPk(conversa.id), 'a conversa continua');
  const curtidas = await db.Interaction.count({
    where: { [Op.or]: [{ from_user_id: a.id, to_user_id: b.id }, { from_user_id: b.id, to_user_id: a.id }] },
  });
  assert.equal(curtidas, 2, 'as curtidas dos dois continuam');
  for (const [eu, outro] of [[a, b], [b, a]]) {
    const lista = await conversasDe(eu.id);
    const daConversa = lista.find((c) => String(c.id) === String(conversa.id));
    assert.ok(daConversa, `a conversa segue na aba Conversas de ${eu.name}`);
    assert.equal(String(daConversa.other_user_id), String(outro.id));
    assert.equal(daConversa.lastMessage, 'Encontro cancelado', 'a prévia mostra o encontro cancelado');
  }

  // O card do chat virou "Encontro cancelado" (sem os dados de encontro marcado).
  assert.equal((await msg.reload()).content, MEETING_CANCELED_TEXT);
  const historico = await chamar(messageController.getChatMessages, b.id, { io: fakeIo(), params: { id: String(conversa.id) } });
  const noChat = historico.body.messages.find((m) => m.id === msg.id);
  assert.equal(noChat.content, MEETING_CANCELED_TEXT);
  assert.equal(noChat.meeting, undefined, 'não aparece mais como "Encontro marcado"');

  // Tempo real: o chat aberto troca o card e as duas telas de Encontros recarregam.
  const [atualizado] = io.doEvento('invite_updated');
  assert.deepEqual(atualizado.salas, [`chat_${conversa.id}`]);
  assert.equal(atualizado.dados.messageId, msg.id);
  assert.equal(atualizado.dados.status, 'cancelado');
  assert.equal(atualizado.dados.content, MEETING_CANCELED_TEXT);
  const avisos = io.doEvento('encontro_cancelado');
  assert.deepEqual(avisos.map((e) => e.salas[0]).sort(), [`user:${a.id}`, `user:${b.id}`].sort());
  for (const aviso of avisos) {
    assert.equal(aviso.dados.match_kept, true);
    assert.equal(String(aviso.dados.conversation_id), String(conversa.id));
  }

  // E o par continua podendo marcar outro encontro (só quem é Match consegue).
  const denovo = await chamar(criarEncontro, a.id, {
    body: { conversation_id: conversa.id, other_user_id: b.id, titulo: 'Outro dia', scheduled_at: new Date(Date.now() + 5 * 86400000).toISOString() },
  });
  assert.equal(denovo.statusCode, 201, 'o Match segue valendo para um novo encontro');
});

test('o convidado também pode desistir; quem não participa não cancela; a 2ª desistência é 404', async () => {
  const a = await usuario('Caio');
  const b = await usuario('Duda');
  const intruso = await usuario('Intruso');
  const { conversa, match } = await darMatch(a, b);
  const { eventId } = await marcarEncontro({ a, b, conversa });

  // Quem não participa do encontro não consegue desmarcá-lo — nem pelo id,
  // nem indicando um dos participantes como "outro".
  assert.equal((await desistir(intruso.id, `sched-${eventId}`)).statusCode, 404);
  assert.equal((await desistir(intruso.id, `sched-${eventId}`, { body: { other_user_id: a.id } })).statusCode, 404);
  assert.equal(doPar(await listar(a.id), b.id).length, 1, 'o encontro continua lá');

  // O convidado (quem aceitou) desiste.
  const res = await desistir(b.id, `sched-${eventId}`, { body: { other_user_id: a.id } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(doPar(await listar(a.id), b.id), []);

  // O outro lado tenta desistir do mesmo (tela desatualizada): 404, e nada muda.
  const segunda = await desistir(a.id, `sched-${eventId}`, { body: { other_user_id: b.id } });
  assert.equal(segunda.statusCode, 404);
  assert.ok(await db.Match.findByPk(match.id), 'o Match continua');
  assert.ok(await db.Conversation.findByPk(conversa.id), 'a conversa continua');
});

test('ids legados (match-<uuid> e número cru) só desmarcam o encontro — o Match fica', async () => {
  const a = await usuario('Eva');
  const b = await usuario('Fabio');
  const { conversa, match } = await darMatch(a, b);

  await marcarEncontro({ a, b, conversa });
  let res = await desistir(a.id, `match-${match.id}`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(doPar(await listar(a.id), b.id), []);

  const { eventId } = await marcarEncontro({ a, b, conversa, titulo: 'Cinema' });
  res = await desistir(a.id, String(eventId)); // sem o prefixo 'sched-'
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(doPar(await listar(a.id), b.id), []);

  assert.ok(await db.Match.findByPk(match.id), 'o Match continua depois das duas desistências');
  assert.ok((await conversasDe(a.id)).some((c) => String(c.id) === String(conversa.id)), 'a conversa segue na lista');
});

test('só o card "Encontro marcado" do encontro desmarcado vira "Encontro cancelado"', async () => {
  const a = await usuario('Gabi');
  const b = await usuario('Hugo');
  const { conversa } = await darMatch(a, b);
  // Um encontro antigo (outra data) que já aconteceu continua como estava.
  const antigo = await db.Message.create({
    conversation_id: conversa.id, sender_id: a.id,
    content: `${MEETING_TAG}${JSON.stringify({ titulo: 'Antigo', scheduled_at: new Date(Date.now() - 30 * 86400000).toISOString() })}`,
  });
  const { msg, eventId } = await marcarEncontro({ a, b, conversa, dias: 4, titulo: 'Novo' });

  const res = await desistir(b.id, `sched-${eventId}`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.message_id, msg.id);
  assert.equal((await msg.reload()).content, MEETING_CANCELED_TEXT);
  assert.ok((await antigo.reload()).content.startsWith(MEETING_TAG), 'o card do encontro antigo não muda');
});

test('desistir de algo inexistente responde 404 (o card não some à toa) e não mexe no Match', async () => {
  const a = await usuario('Iris');
  const b = await usuario('Joao');
  const { match } = await darMatch(a, b);
  for (const id of ['sched-99999999', 'sched-99999999999999', 'xyz', `match-${match.id}`, 'convite-99999999999']) {
    const res = await desistir(a.id, id);
    assert.equal(res.statusCode, 404, `${id} → 404 (${JSON.stringify(res.body)})`);
  }
  assert.ok(await db.Match.findByPk(match.id), 'o Match continua');
});
