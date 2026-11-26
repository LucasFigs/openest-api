// Integração REAL (PostgreSQL): defeitos achados na auditoria final.
//   • troca de senha logado (PATCH /users/change-password);
//   • verificação por selfie (POST /users/verify-photo) e campo verificado;
//   • PUT /perfil com nome/data inválidos → 400 (antes 500);
//   • responder convite só vale para convite PENDENTE (antes sobrescrevia
//     qualquer mensagem) e só com "aceite" | "recusado";
//   • ids inválidos em mensagens/conversas/encontros → 404 (antes 500);
//   • esqueci a senha sem e-mail → 400 (antes 500).
//   node --test test/integration/auditoria.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const db = require('../../src/models');
const userController = require('../../src/controllers/userController');
const messageController = require('../../src/controllers/messageController');
const eventController = require('../../src/controllers/eventcontroller');
const { INVITE_TAG } = require('../../src/services/messageSerializer');

const { Op } = db.Sequelize;
const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const fakeIo = { to: () => ({ emit: () => {} }) };
const chamar = async (fn, userId, { params = {}, body = {}, file } = {}) => {
  const res = mockRes();
  await fn({ user: { id: userId }, params, body, file, query: {}, app: { get: (k) => (k === 'socketio' ? fakeIo : null) } }, res);
  return res;
};

const criados = [];
async function usuario(tag, senha = 'Senha#123') {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `audit-${tag}-${sufixo}@teste.local`, password_hash: await bcrypt.hash(senha, 4), name: tag });
  criados.push(u.id);
  return u;
}

test.after(async () => {
  if (criados.length) {
    const matches = await db.Match.findAll({ where: { [Op.or]: [{ user1_id: criados }, { user2_id: criados }] }, attributes: ['id'] });
    const conversas = matches.length ? await db.Conversation.findAll({ where: { match_id: matches.map((m) => m.id) }, attributes: ['id'] }) : [];
    await db.Message.destroy({ where: { sender_id: criados } });
    if (conversas.length) await db.Conversation.destroy({ where: { id: conversas.map((c) => c.id) } });
    await db.Match.destroy({ where: { id: matches.map((m) => m.id) } });
    await db.User.destroy({ where: { id: criados }, force: true });
  }
  await db.sequelize.close();
});

test('trocar senha: confere a atual, valida a nova e passa a valer no login', async () => {
  const u = await usuario('Senha');
  let res = await chamar(userController.alterarSenha, u.id, { body: { currentPassword: 'errada', newPassword: 'Nova#1234' } });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /senha atual está incorreta/);
  res = await chamar(userController.alterarSenha, u.id, { body: { currentPassword: 'Senha#123', newPassword: '123' } });
  assert.equal(res.statusCode, 400);
  res = await chamar(userController.alterarSenha, u.id, { body: { currentPassword: 'Senha#123', newPassword: 'Senha#123' } });
  assert.equal(res.statusCode, 400, 'a nova precisa ser diferente');
  res = await chamar(userController.alterarSenha, u.id, { body: {} });
  assert.equal(res.statusCode, 400);

  res = await chamar(userController.alterarSenha, u.id, { body: { currentPassword: 'Senha#123', newPassword: 'Nova#1234' } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const atualizado = await db.User.findByPk(u.id, { attributes: ['password_hash'] });
  assert.equal(await bcrypt.compare('Nova#1234', atualizado.password_hash), true);
});

test('verificação por selfie: sem arquivo 400; com selfie marca verificado e guarda a URL', async () => {
  const u = await usuario('Selfie');
  let res = await chamar(userController.verificarFoto, u.id, {});
  assert.equal(res.statusCode, 400);
  res = await chamar(userController.verificarFoto, u.id, { file: { path: 'https://res.cloudinary.com/x/selfie.jpg' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual([res.body.verificado, res.body.selfie_url], [true, 'https://res.cloudinary.com/x/selfie.jpg']);
  const perfil = await chamar(userController.obterPerfil, u.id);
  assert.equal(perfil.body.verificado ?? perfil.body.dataValues?.verificado, true);
});

test('PUT /perfil: nome vazio/nulo e data inválida → 400 (antes 500); data válida passa', async () => {
  const u = await usuario('Perfil');
  for (const body of [{ name: '' }, { name: null }, { name: '   ' }, { birth_date: 'abc' }, { birth_date: '2999-01-01' }]) {
    const res = await chamar(userController.atualizarPerfil, u.id, { body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  const ok = await chamar(userController.atualizarPerfil, u.id, { body: { name: '  Novo Nome  ', birth_date: '1990-02-03', bio: null } });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  const salvo = await db.User.findByPk(u.id, { attributes: ['name', 'birth_date', 'bio'] });
  assert.deepEqual([salvo.name, String(salvo.birth_date).slice(0, 10), salvo.bio], ['Novo Nome', '1990-02-03', null]);
});

test('responder convite: só convite pendente e só "aceite" | "recusado"', async () => {
  const a = await usuario('Ana');
  const b = await usuario('Bia');
  const match = await db.Match.create({ user1_id: a.id, user2_id: b.id });
  const conversa = await db.Conversation.create({ match_id: match.id });
  const comum = await db.Message.create({ conversation_id: conversa.id, sender_id: a.id, content: 'mensagem comum' });
  const convite = await db.Message.create({ conversation_id: conversa.id, sender_id: a.id, content: `${INVITE_TAG}{"titulo":"Jantar"}` });

  let res = await chamar(messageController.responderConvite, b.id, { params: { id: String(comum.id) }, body: { resposta: 'recusado' } });
  assert.equal(res.statusCode, 409);
  assert.equal((await comum.reload()).content, 'mensagem comum', 'a mensagem comum não é sobrescrita');

  res = await chamar(messageController.responderConvite, b.id, { params: { id: String(convite.id) }, body: {} });
  assert.equal(res.statusCode, 400);
  assert.ok((await convite.reload()).content.startsWith(INVITE_TAG), 'corpo vazio não recusa mais o convite');

  res = await chamar(messageController.responderConvite, b.id, { params: { id: String(convite.id) }, body: { resposta: 'recusado' } });
  assert.equal(res.statusCode, 200);
  res = await chamar(messageController.responderConvite, b.id, { params: { id: String(convite.id) }, body: { resposta: 'aceite' } });
  assert.equal(res.statusCode, 409, 'convite já respondido não é respondido de novo');
});

test('ids inválidos → 404 (antes 500) e esqueci a senha sem e-mail → 400', async () => {
  const u = await usuario('Ids');
  const casos = [
    [messageController.marcarComoEntregue, { id: 'abc' }],
    [messageController.marcarComoLida, { id: '00000000-0000-4000-8000-000000000000' }],
    [messageController.deleteMessage, { id: 'abc' }],
    [messageController.abrirVisualizacaoUnica, { id: 'abc' }],
    [messageController.responderConvite, { id: 'abc' }],
    [eventController.cancelarEvento, { id: 'xyz' }],
  ];
  for (const [fn, params] of casos) {
    const res = await chamar(fn, u.id, { params, body: { resposta: 'aceite', other_user_id: 'abc' } });
    assert.equal(res.statusCode, 404, `${fn.name} ${JSON.stringify(params)} → ${res.statusCode}`);
  }
  const res = await chamar(userController.forgotPassword, null, { body: {} });
  assert.equal(res.statusCode, 400);
});
