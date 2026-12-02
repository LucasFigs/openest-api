// Integração REAL (PostgreSQL): casos de borda das curtidas / Super Match.
//   • concorrência: 3 ★ ao mesmo tempo com cota 2 → só 2 passam;
//   • o mesmo ★ disparado duas vezes ao mesmo tempo → 1 linha, 1 de cota;
//   • contador de "Quem curtiu você" = tamanho da lista (conta excluída não conta);
//   • login devolve as fotos (sessão do web/app com foto no "É um Match!");
//   • desfazer um ★ devolve a cota; isSuper só vale como true booleano;
//   • ★ que vira Match sai da lista de quem curtiu.
//   node --test test/integration/bordas.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const db = require('../../src/models');
const interactionController = require('../../src/controllers/interactionController');
const userController = require('../../src/controllers/userController');
const likes = require('../../src/services/likes');

const { Op } = db.Sequelize;
const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const chamar = async (fn, userId, { body = {}, params = {} } = {}) => {
  const res = mockRes();
  await fn({ user: { id: userId }, params, body, query: {}, app: { get: () => null } }, res);
  return res;
};

const criados = [];
async function usuario(tag, extra = {}) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `borda-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: tag, ...extra });
  criados.push(u.id);
  return u;
}

test.after(async () => {
  if (criados.length) {
    const matches = await db.Match.findAll({ where: { [Op.or]: [{ user1_id: criados }, { user2_id: criados }] }, attributes: ['id'], paranoid: false });
    if (matches.length) await db.Conversation.destroy({ where: { match_id: matches.map((m) => m.id) } });
    await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: criados }, { to_user_id: criados }] } });
    await db.Match.destroy({ where: { id: matches.map((m) => m.id) } });
    await db.User.destroy({ where: { id: criados }, force: true });
  }
  await db.sequelize.close();
});

test('concorrência: 6 Super Matches ao mesmo tempo com cota 2 → só 2 passam (3 rodadas)', async () => {
  // Antes a trava era só do PAR: ★ para pessoas diferentes passavam juntos
  // e até 5 eram gravados.
  for (let rodada = 0; rodada < 3; rodada++) {
    const eu = await usuario(`Rapido${rodada}`);
    const alvos = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => usuario(`T${rodada}-${n}`)));
    const respostas = await Promise.all(alvos.map((a) =>
      chamar(interactionController.interagir, eu.id, { body: { targetUserId: a.id, isSuper: true } })));
    const status = respostas.map((r) => r.statusCode).sort();
    assert.deepEqual(status, [201, 201, 429, 429, 429, 429], `rodada ${rodada}: ${status}`);
    assert.equal(await db.Interaction.count({ where: { from_user_id: eu.id, is_super: true } }), 2, 'nunca mais de 2 no banco');
  }
});

test('o mesmo ★ disparado duas vezes ao mesmo tempo → 1 linha e só 1 de cota', async () => {
  const eu = await usuario('Duplo');
  const alvo = await usuario('AlvoDuplo');
  await Promise.all([1, 2].map(() =>
    chamar(interactionController.interagir, eu.id, { body: { targetUserId: alvo.id, isSuper: true } })));
  assert.equal(await db.Interaction.count({ where: { from_user_id: eu.id, to_user_id: alvo.id } }), 1);
  const cota = await likes.cotaSuperMatch({ db, userId: eu.id });
  assert.equal(cota.used, 1);
});

test('contador de "Quem curtiu você" bate com a lista (conta excluída não conta)', async () => {
  const eu = await usuario('Contado');
  const fica = await usuario('Fica');
  const sai = await usuario('Sai');
  await chamar(interactionController.interagir, fica.id, { body: { targetUserId: eu.id } });
  await chamar(interactionController.interagir, sai.id, { body: { targetUserId: eu.id, isSuper: true } });
  await sai.destroy(); // exclusão de conta é "suave" (paranoid): as curtidas ficam no banco

  const lista = (await chamar(interactionController.recebidas, eu.id)).body;
  const contador = await likes.contarRecebidas(db, eu.id);
  assert.deepEqual(lista.likes.map((l) => l.name), ['Fica']);
  assert.equal(contador, lista.count, `badge ${contador} x lista ${lista.count}`);
});

test('login devolve foto_url, photos e avatar (sessão com foto no "É um Match!")', async () => {
  const foto = 'https://res.cloudinary.com/x/image/upload/regis.jpg';
  const u = await usuario('Regis', { password_hash: await bcrypt.hash('Senha#123', 4), photos: [foto], foto_url: foto });
  const res = await chamar(userController.login, null, { body: { email: u.email, password: 'Senha#123' } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.user.foto_url, res.body.user.avatar, res.body.user.photos], [foto, foto, [foto]]);
  assert.equal(res.body.user.password_hash, undefined);
});

test('desfazer um ★ devolve a cota; isSuper só vale como true booleano', async () => {
  const eu = await usuario('Desfaz');
  const alvo = await usuario('AlvoDesfaz');
  await chamar(interactionController.interagir, eu.id, { body: { targetUserId: alvo.id, isSuper: true } });
  assert.equal((await likes.cotaSuperMatch({ db, userId: eu.id })).used, 1);
  const desfazer = await chamar(interactionController.desfazerInteracao, eu.id, { params: { usuarioId: alvo.id } });
  assert.equal(desfazer.statusCode, 200);
  assert.equal((await likes.cotaSuperMatch({ db, userId: eu.id })).used, 0);

  const outro = await usuario('Texto');
  const res = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: outro.id, isSuper: 'true' } });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.isSuper, undefined, '"true" em texto não gasta Super Match');
  const pass = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: alvo.id, type: 'pass', isSuper: true } });
  assert.equal(pass.statusCode, 201);
  assert.equal((await likes.cotaSuperMatch({ db, userId: eu.id })).used, 0, 'passar com isSuper não gasta');
});

test('★ que vira Match sai de "Quem curtiu você" e o contador acompanha', async () => {
  const eu = await usuario('Recebe');
  const fa = await usuario('Fa');
  await chamar(interactionController.interagir, fa.id, { body: { targetUserId: eu.id, isSuper: true } });
  assert.equal(await likes.contarRecebidas(db, eu.id), 1);
  const match = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: fa.id } });
  assert.equal(match.body.isSuperMatch, true);
  assert.equal((await chamar(interactionController.recebidas, eu.id)).body.count, 0);
  assert.equal(await likes.contarRecebidas(db, eu.id), 0);
});

test('excluir a conta encerra os Matches dela: sem conversa/convite fantasma para quem fica', async () => {
  const { INVITE_TAG } = require('../../src/services/messageSerializer');
  const eventController = require('../../src/controllers/eventcontroller');
  const conversationController = require('../../src/controllers/conversationController');
  const fica = await usuario('Fica2');
  const sai = await usuario('Sai2');
  await chamar(interactionController.interagir, fica.id, { body: { targetUserId: sai.id } });
  const match = await chamar(interactionController.interagir, sai.id, { body: { targetUserId: fica.id } });
  const conversaId = match.body.conversationId;
  await db.Message.create({ conversation_id: conversaId, sender_id: sai.id, content: `${INVITE_TAG}{"titulo":"Café"}` });

  const avisos = [];
  const io = { to: (salas) => ({ emit: (evento, dados) => avisos.push({ salas: [].concat(salas), evento, dados }) }) };
  const res = mockRes();
  await userController.deleteAccount({ user: { id: sai.id }, params: {}, body: {}, app: { get: (k) => (k === 'socketio' ? io : null) } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));

  assert.equal(await db.Conversation.count({ where: { id: conversaId } }), 0, 'a conversa foi encerrada');
  assert.equal(await db.Match.count({ where: { [Op.or]: [{ user1_id: sai.id }, { user2_id: sai.id }] } }), 0);
  assert.equal(await db.Interaction.count({ where: { [Op.or]: [{ from_user_id: sai.id }, { to_user_id: sai.id }] } }), 0);
  assert.ok(avisos.some((a) => a.evento === 'match_removed' && a.salas.includes(`user:${fica.id}`)), 'quem fica é avisado em tempo real');

  const conversas = mockRes();
  await conversationController.listConversations({ user: { id: fica.id }, params: {}, query: {} }, conversas);
  assert.equal(conversas.body.some((c) => c.other_user_id === sai.id), false, 'sem "Usuário" fantasma em Conversas');
  const encontros = await chamar(eventController.meusEncontros, fica.id);
  assert.equal(encontros.body.some((e) => e.otherUserId === sai.id), false, 'sem convite fantasma em Encontros');
});
