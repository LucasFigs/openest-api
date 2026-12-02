// Integração REAL (PostgreSQL): galeria de fotos do perfil (T021).
// Regressão: PUT /perfil com só { photos, foto_url } caía no 400 "Nenhum campo
// válido" — o web mostrava erro ao adicionar e não conseguia apagar foto.
//   node --test test/integration/photos.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/models');
const userController = require('../../src/controllers/userController');

const mockRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const mockReq = (userId, { body = {}, file } = {}) => ({ user: { id: userId }, body, file, params: {}, query: {} });

const FOTO = (n) => `https://res.cloudinary.com/demo/image/upload/v1/openest_uploads/foto${n}.jpg`;

async function criarUsuario(photos = []) {
  return db.User.create({
    email: `fotos-${Date.now()}-${Math.random().toString(16).slice(2, 8)}@teste.local`,
    password_hash: 'x', name: 'Fotos', photos, foto_url: photos[0] || null,
  });
}

const destruidas = [];
test.beforeEach(() => {
  destruidas.length = 0;
  userController.__setDestroyMedia(async (url) => { destruidas.push(url); });
});

// A remoção da nuvem roda em segundo plano DEPOIS de conferir no banco que a
// foto não é usada por mais ninguém (services/mediaRefs.js): espera um pouco.
const esperarSegundoPlano = () => new Promise((r) => setTimeout(r, 300));

test('PUT só com { photos, foto_url } salva a galeria (antes: 400)', async () => {
  const u = await criarUsuario([FOTO(1), FOTO(2)]);
  try {
    const res = mockRes();
    await userController.atualizarPerfil(mockReq(u.id, { body: { photos: [FOTO(2), FOTO(1)], foto_url: FOTO(2) } }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.user.photos, [FOTO(2), FOTO(1)]);
    assert.equal(res.body.user.foto_url, FOTO(2));
    const salvo = await db.User.findByPk(u.id);
    assert.deepEqual(salvo.photos, [FOTO(2), FOTO(1)]);
  } finally {
    await u.destroy({ force: true });
  }
});

test('apagar foto: some do banco e é removida do Cloudinary em segundo plano', async () => {
  const u = await criarUsuario([FOTO(1), FOTO(2), FOTO(3)]);
  try {
    const res = mockRes();
    await userController.atualizarPerfil(mockReq(u.id, { body: { photos: [FOTO(1), FOTO(3)], foto_url: FOTO(1) } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual((await db.User.findByPk(u.id)).photos, [FOTO(1), FOTO(3)]);
    await esperarSegundoPlano();
    assert.deepEqual(destruidas, [FOTO(2)]);
  } finally {
    await u.destroy({ force: true });
  }
});

test('Cloudinary falhando não impede apagar a foto', async () => {
  const warn = console.warn;
  console.warn = () => {};
  userController.__setDestroyMedia(async () => { throw new Error('not found'); });
  const u = await criarUsuario([FOTO(1), FOTO(2)]);
  try {
    const res = mockRes();
    await userController.atualizarPerfil(mockReq(u.id, { body: { photos: [FOTO(1)] } }), res);
    await esperarSegundoPlano();
    assert.equal(res.statusCode, 200);
    assert.deepEqual((await db.User.findByPk(u.id)).photos, [FOTO(1)]);
  } finally {
    console.warn = warn;
    await u.destroy({ force: true });
  }
});

test('photos inválido → 400; nada é alterado', async () => {
  const u = await criarUsuario([FOTO(1)]);
  try {
    const res = mockRes();
    await userController.atualizarPerfil(mockReq(u.id, { body: { photos: 'nao-e-lista' } }), res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual((await db.User.findByPk(u.id)).photos, [FOTO(1)]);
  } finally {
    await u.destroy({ force: true });
  }
});

test('upload devolve { url, photos } com a nova foto na frente (contrato do web)', async () => {
  const u = await criarUsuario([FOTO(1)]);
  try {
    const res = mockRes();
    await userController.uploadPhoto(mockReq(u.id, { file: { path: FOTO(9) } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.url, FOTO(9));
    assert.deepEqual(res.body.photos, [FOTO(9), FOTO(1)]);
  } finally {
    await u.destroy({ force: true });
  }
});

test.after(async () => {
  await db.sequelize.close();
});
