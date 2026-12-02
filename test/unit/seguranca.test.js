// Auditoria de segurança: erros sempre em JSON (sem stack trace), filtro e
// limite dos uploads, e trava do public_id antes de apagar da nuvem.
// Sem banco nem rede.  node --test test/unit/seguranca.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const multer = require('multer');
const { errorHandler, naoEncontrado } = require('../../src/middlewares/errorHandler');
const { UploadError, filtroJpgPng, filtroPerfil, limits, MAX_IMAGE_BYTES } = require('../../src/middlewares/uploadRules');
const { defaultDestroyMedia } = require('../../src/services/viewOnce');

const mockRes = () => ({
  statusCode: 200, body: null, headersSent: false,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const tratar = (err) => {
  const res = mockRes();
  const erro = console.error;
  console.error = () => {};
  try {
    errorHandler(err, { method: 'POST', originalUrl: '/x' }, res, () => {});
  } finally {
    console.error = erro;
  }
  return res;
};

test('arquivo grande demais → 413 em JSON', () => {
  const res = tratar(new multer.MulterError('LIMIT_FILE_SIZE', 'image'));
  assert.equal(res.statusCode, 413);
  assert.equal(res.body.code, 'file_too_large');
});

test('tipo de arquivo recusado pelo filtro → 400 com a mensagem do filtro', () => {
  const res = tratar(new UploadError('Envie uma imagem JPG ou PNG.'));
  assert.deepEqual([res.statusCode, res.body.error], [400, 'Envie uma imagem JPG ou PNG.']);
});

test('JSON malformado no corpo → 400 (antes: HTML com stack trace)', () => {
  const err = Object.assign(new SyntaxError('Unexpected token'), { type: 'entity.parse.failed', status: 400 });
  const res = tratar(err);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /JSON inválido/);
});

test('Cloudinary recusou o arquivo → 400; Cloudinary fora → 502', () => {
  assert.equal(tratar({ http_code: 400, message: 'Image file format pdf not allowed' }).statusCode, 400);
  assert.equal(tratar({ http_code: 500, message: 'boom' }).statusCode, 502);
});

test('erro desconhecido → 500 genérico, sem stack nem mensagem interna', () => {
  const res = tratar(new Error('relation "segredo" does not exist'));
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Erro interno no servidor.' });
  assert.ok(!JSON.stringify(res.body).includes('segredo'));
});

test('rota inexistente → 404 em JSON', () => {
  const res = mockRes();
  naoEncontrado({}, res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error, 'Rota não encontrada.');
});

const filtrar = (filtro, mimetype) => new Promise((resolve) => {
  filtro({}, { mimetype }, (err, ok) => resolve(err ? err : ok));
});

test('upload só aceita imagem: PDF/vídeo/SVG são recusados', async () => {
  for (const tipo of ['application/pdf', 'video/mp4', 'image/svg+xml', 'text/html', '']) {
    assert.ok(await filtrar(filtroJpgPng, tipo) instanceof UploadError, tipo);
    assert.ok(await filtrar(filtroPerfil, tipo) instanceof UploadError, tipo);
  }
  assert.equal(await filtrar(filtroJpgPng, 'image/jpeg'), true);
  assert.equal(await filtrar(filtroJpgPng, 'image/png'), true);
  assert.ok(await filtrar(filtroJpgPng, 'image/webp') instanceof UploadError, 'chat: só jpg/png (allowed_formats)');
  assert.equal(await filtrar(filtroPerfil, 'image/heic'), true);
  assert.equal(await filtrar(filtroPerfil, 'image/webp'), true);
});

test('upload tem limite de tamanho e de quantidade', () => {
  assert.equal(limits.fileSize, MAX_IMAGE_BYTES);
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
  assert.equal(limits.files, 1);
});

test('apagar da nuvem: public_id com & ou = (montado pelo cliente) é ignorado', async () => {
  const r = await defaultDestroyMedia('https://res.cloudinary.com/demo/image/upload/v1/openest_uploads/a&invalidate=true.jpg');
  assert.deepEqual(r, { skipped: true });
  assert.deepEqual(await defaultDestroyMedia('https://example.com/foto.jpg'), { skipped: true });
});
