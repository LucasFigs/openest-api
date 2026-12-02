// Integração REAL (PostgreSQL): denúncia de perfil (POST /api/denunciar).
// Antes, o model Report não estava registrado e toda denúncia dava 500.
//   node --test test/integration/reports.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const reportController = require('../../src/controllers/reportController');

const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const mockReq = (userId, { body = {}, params = {}, query = {} } = {}) => ({
  user: { id: userId }, body, params, query, app: { get: () => null },
});

const denunciar = async (de, body) => {
  const res = mockRes();
  await reportController.createReport(mockReq(de.id, { body }), res);
  return res;
};

let A; let B; let admin;

test.before(async () => {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  [A, B, admin] = await Promise.all(['a', 'b', 'adm'].map((n) => db.User.create({
    email: `rep-${n}-${sufixo}@teste.local`, password_hash: 'x', name: `Rep ${n}`,
  })));
});

test.after(async () => {
  await db.Report.destroy({ where: { reported_id: [A.id, B.id, admin.id] } });
  await db.User.destroy({ where: { id: [A.id, B.id, admin.id] }, force: true });
  await db.sequelize.close();
});

test('o model Report está registrado (antes: undefined → 500)', () => {
  assert.ok(db.Report, 'db.Report precisa existir');
  assert.equal(db.Report.getTableName(), 'reports');
});

test('denúncia do jeito que o mobile/web enviam → 201 e grava com UUIDs', async () => {
  const res = await denunciar(A, { reported_id: B.id, reason: 'Golpe, fraude ou spam', description: '  detalhes  ' });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.ok(res.body.report_id);
  assert.equal(res.body.reporter_id, undefined, 'não expõe quem denunciou');

  const salvo = await db.Report.findByPk(res.body.report_id);
  assert.equal(salvo.reporter_id, A.id);
  assert.equal(salvo.reported_id, B.id);
  assert.equal(salvo.status, 'pending');
  assert.equal(salvo.description, 'detalhes');
});

test('denúncia pendente repetida → 400 com mensagem (sem duplicar)', async () => {
  const res = await denunciar(A, { reported_id: B.id, reason: 'Informação falsa' });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /pendente/);
  assert.equal(await db.Report.count({ where: { reporter_id: A.id, reported_id: B.id } }), 1);
});

test('validações: a si mesmo, id inválido, sem motivo → 400; perfil inexistente → 404', async () => {
  assert.equal((await denunciar(A, { reported_id: A.id, reason: 'x' })).statusCode, 400);
  assert.equal((await denunciar(A, { reported_id: 'nao-e-uuid', reason: 'x' })).statusCode, 400);
  assert.equal((await denunciar(A, { reported_id: B.id, reason: '   ' })).statusCode, 400);
  assert.equal((await denunciar(A, {})).statusCode, 400);
  const inexistente = await denunciar(A, { reported_id: '00000000-0000-4000-8000-000000000000', reason: 'x' });
  assert.equal(inexistente.statusCode, 404);
});

test('admin: lista com o perfil denunciado; ignorar/banir id inexistente → 404', async () => {
  const lista = mockRes();
  await reportController.listReports(mockReq(admin.id, { query: { reported_id: B.id } }), lista);
  assert.equal(lista.statusCode, 200, JSON.stringify(lista.body));
  assert.equal(lista.body.totalItems, 1);
  assert.equal(lista.body.reports[0].ReportedUser.id, B.id);

  for (const acao of [reportController.dismissReport, reportController.banUser, reportController.sendWarning]) {
    for (const id of ['999999999', 'abc']) {
      const res = mockRes();
      await acao(mockReq(admin.id, { params: { id }, body: { message: 'x' } }), res);
      assert.equal(res.statusCode, 404, `${acao.name} ${id}`);
    }
  }
});

test('apagar de vez o usuário denunciado apaga as denúncias contra ele (sem erro de FK)', async () => {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const alvo = await db.User.create({ email: `rep-alvo-${sufixo}@teste.local`, password_hash: 'x', name: 'Alvo' });
  assert.equal((await denunciar(A, { reported_id: alvo.id, reason: 'Golpe' })).statusCode, 201);
  await db.User.destroy({ where: { id: alvo.id }, force: true });
  assert.equal(await db.Report.count({ where: { reported_id: alvo.id } }), 0);
});
