// Integração REAL (PostgreSQL): histórico de mensagens (GET /api/:id/mensagens).
// Substitui a versão antiga (Jest + supertest + src/app, que não existem
// neste projeto e faziam o arquivo falhar sempre).
//   node --test test/integration/message.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const messageController = require('../../src/controllers/messageController');

const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const mockReq = (userId, { params = {}, query = {} } = {}) => ({
  user: { id: userId }, params, query, body: {}, app: { get: () => null },
});

const listar = async (userId, conversationId, query = {}) => {
  const res = mockRes();
  await messageController.getChatMessages(mockReq(userId, { params: { id: String(conversationId) }, query }), res);
  return res;
};

let A; let B; let C; let match; let conversa;

test.before(async () => {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  [A, B, C] = await Promise.all(['a', 'b', 'c'].map((n) => db.User.create({
    email: `msg-${n}-${sufixo}@teste.local`, password_hash: 'x', name: `Msg ${n.toUpperCase()}`,
  })));
  match = await db.Match.create({ user1_id: A.id, user2_id: B.id });
  conversa = await db.Conversation.create({ match_id: match.id });
  for (let i = 1; i <= 25; i += 1) {
    // Sequencial: a ordem (id) precisa ser a de envio.
    await db.Message.create({ conversation_id: conversa.id, sender_id: i % 2 ? A.id : B.id, content: `Mensagem ${i}` });
  }
});

test.after(async () => {
  await db.Message.destroy({ where: { conversation_id: conversa.id } });
  await db.Conversation.destroy({ where: { id: conversa.id } });
  await db.Match.destroy({ where: { id: match.id } });
  await db.User.destroy({ where: { id: [A.id, B.id, C.id] }, force: true });
  await db.sequelize.close();
});

test('paginação: mais recentes primeiro, total e hasNext corretos', async () => {
  const p1 = await listar(A.id, conversa.id, { page: '1', limit: '10' });
  assert.equal(p1.statusCode, 200);
  assert.equal(p1.body.messages.length, 10);
  assert.equal(p1.body.messages[0].content, 'Mensagem 25');
  assert.equal(p1.body.messages[9].content, 'Mensagem 16');
  assert.deepEqual(p1.body.pagination, { total: 25, page: 1, limit: 10, hasNext: true });

  const p3 = await listar(A.id, conversa.id, { page: '3', limit: '10' });
  assert.equal(p3.body.messages.length, 5);
  assert.equal(p3.body.messages[4].content, 'Mensagem 1');
  assert.equal(p3.body.pagination.hasNext, false);
});

test('o outro participante também lê a conversa', async () => {
  const res = await listar(B.id, conversa.id, { page: '2', limit: '20' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.messages.length, 5);
});

test('quem NÃO participa da conversa não lê as mensagens (antes: 200 com tudo)', async () => {
  const res = await listar(C.id, conversa.id);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.messages, undefined, 'nenhuma mensagem pode vazar');
});

test('id de conversa inválido ou inexistente → 404 (não 500)', async () => {
  assert.equal((await listar(A.id, 'abc')).statusCode, 404);
  assert.equal((await listar(A.id, '999999999')).statusCode, 404);
});
