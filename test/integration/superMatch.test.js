// Integração REAL (PostgreSQL): Super Match (★).
//   • até 2 a cada 24h (janela deslizante); o 3º → 429 com nextResetAt;
//     passadas 24h do mais antigo, libera de novo;
//   • GET /interactions/super-like-quota;
//   • "Quem curtiu você": ★ primeiro, com is_super em cada item;
//   • Match a partir de um ★ → isSuperMatch: true; new_like_received com isSuper.
//   node --test test/integration/superMatch.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const interactionController = require('../../src/controllers/interactionController');

const { Op } = db.Sequelize;
const fakeIo = () => {
  const enviados = [];
  return {
    enviados,
    to(salas) { return { emit: (evento, dados) => enviados.push({ salas: [].concat(salas), evento, dados }) }; },
    doEvento(evento) { return enviados.filter((e) => e.evento === evento); },
  };
};
const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const chamar = async (fn, userId, { body = {}, io = null } = {}) => {
  const res = mockRes();
  await fn({ user: { id: userId }, params: {}, body, query: {}, app: { get: (k) => (k === 'socketio' ? io : null) } }, res);
  return res;
};
const aguardar = () => new Promise((r) => setTimeout(r, 300));

const criados = [];
async function usuario(tag) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `super-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: tag });
  criados.push(u.id);
  return u;
}

test.after(async () => {
  if (criados.length) {
    const matches = await db.Match.findAll({ where: { [Op.or]: [{ user1_id: criados }, { user2_id: criados }] }, attributes: ['id'] });
    if (matches.length) await db.Conversation.destroy({ where: { match_id: matches.map((m) => m.id) } });
    await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: criados }, { to_user_id: criados }] } });
    await db.Match.destroy({ where: { id: matches.map((m) => m.id) } });
    await db.User.destroy({ where: { id: criados }, force: true });
  }
  await db.sequelize.close();
});

test('2 Super Matches em 24h; o 3º → 429; depois de 24h libera de novo', async () => {
  const eu = await usuario('Regis');
  const [a, b, c] = [await usuario('A'), await usuario('B'), await usuario('C')];

  let cota = await chamar(interactionController.cotaSuper, eu.id);
  assert.deepEqual(cota.body, { limit: 2, used: 0, remaining: 2, nextResetAt: null });

  const io = fakeIo();
  let res = await chamar(interactionController.interagir, eu.id, { io, body: { targetUserId: a.id, isSuper: true } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.isSuper, true);
  assert.deepEqual([res.body.superQuota.used, res.body.superQuota.remaining], [1, 1]);
  await aguardar();
  assert.equal(io.doEvento('new_like_received')[0].dados.isSuper, true, 'o aviso em tempo real leva isSuper');

  // type: 'super_like' também vale.
  res = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: b.id, type: 'super_like' } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual([res.body.superQuota.used, res.body.superQuota.remaining], [2, 0]);

  // Repetir um ★ que já vale não gasta cota (nem dá 429).
  res = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: a.id, isSuper: true } });
  assert.equal(res.statusCode, 200);

  res = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: c.id, isSuper: true } });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'Limite de 2 Super Matches atingido. Tente novamente após o tempo de recarga.');
  assert.ok(res.body.nextResetAt, 'informa quando libera');
  assert.equal(await db.Interaction.count({ where: { from_user_id: eu.id, to_user_id: c.id } }), 0, 'nada é gravado no 429');

  // Curtida comum continua liberada.
  res = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: c.id } });
  assert.equal(res.statusCode, 201);

  cota = await chamar(interactionController.cotaSuper, eu.id);
  const maisAntigo = await db.Interaction.findOne({ where: { from_user_id: eu.id, to_user_id: a.id } });
  assert.equal(cota.body.nextResetAt, new Date(new Date(maisAntigo.createdAt).getTime() + 24 * 3600 * 1000).toISOString());

  // 25h depois do 1º ★ (simulado no banco): sobra 1 de novo.
  await db.sequelize.query(
    "UPDATE interactions SET created_at = NOW() - interval '25 hours' WHERE from_user_id = :eu AND to_user_id = :a",
    { replacements: { eu: eu.id, a: a.id } }
  );
  cota = await chamar(interactionController.cotaSuper, eu.id);
  assert.deepEqual([cota.body.used, cota.body.remaining], [1, 1]);
  // A curtida comum em C vira ★ (upgrade gasta cota e vale como nova).
  res = await chamar(interactionController.interagir, eu.id, { body: { targetUserId: c.id, isSuper: true } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.superQuota.remaining, 0);
  const emC = await db.Interaction.findOne({ where: { from_user_id: eu.id, to_user_id: c.id, type: 'like' } });
  assert.equal(emC.is_super, true);
});

test('"Quem curtiu você": ★ primeiro (mais recente no topo) e is_super em cada item', async () => {
  const alvo = await usuario('Alvo');
  const [comum1, super1, comum2, super2] = [await usuario('Comum1'), await usuario('Super1'), await usuario('Comum2'), await usuario('Super2')];
  for (const [quem, sup] of [[comum1, false], [super1, true], [comum2, false], [super2, true]]) {
    const res = await chamar(interactionController.interagir, quem.id, { body: { targetUserId: alvo.id, isSuper: sup } });
    assert.equal(res.statusCode, 201);
    await new Promise((r) => setTimeout(r, 15));
  }
  const res = await chamar(interactionController.recebidas, alvo.id);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.likes.map((l) => [l.name, l.is_super]), [
    ['Super2', true], ['Super1', true], ['Comum2', false], ['Comum1', false],
  ]);
  assert.equal(res.body.superCount, 2);
});

test('Match a partir de um ★ (de qualquer lado) → isSuperMatch: true', async () => {
  const [x, y] = [await usuario('X'), await usuario('Y')];
  await chamar(interactionController.interagir, x.id, { body: { targetUserId: y.id, isSuper: true } });
  let res = await chamar(interactionController.interagir, y.id, { body: { targetUserId: x.id } });
  assert.equal(res.body.matched, true);
  assert.equal(res.body.isSuperMatch, true);
  assert.equal(res.body.match.isSuperMatch, true);

  const [w, z] = [await usuario('W'), await usuario('Z')];
  await chamar(interactionController.interagir, w.id, { body: { targetUserId: z.id } });
  res = await chamar(interactionController.interagir, z.id, { body: { targetUserId: w.id } });
  assert.equal(res.body.matched, true);
  assert.equal(res.body.isSuperMatch, false, 'match comum não é Super Match');
});
