// Tratador GLOBAL de erros do Express (último middleware do server.js).
//
// Antes não existia: com NODE_ENV vazio o Express respondia 500 em HTML com o
// stack trace (caminhos do servidor, nomes de arquivo) para qualquer erro que
// escapasse de uma rota — JSON malformado no corpo, arquivo grande/inválido
// no upload, falha do Cloudinary. Agora todo erro vira JSON curto e o detalhe
// fica só no log do servidor.
const multer = require('multer');
const { UploadError, MAX_IMAGE_BYTES } = require('./uploadRules');

const MB = Math.round(MAX_IMAGE_BYTES / (1024 * 1024));

function traduzir(err) {
  if (err instanceof UploadError) return { status: err.status, body: { error: err.message, code: err.code } };
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return { status: 413, body: { error: `A imagem pode ter até ${MB} MB.`, code: 'file_too_large' } };
    }
    return { status: 400, body: { error: 'Envie uma única imagem no campo "image".', code: 'invalid_upload' } };
  }
  // express.json(): corpo que não é JSON válido / grande demais.
  if (err && err.type === 'entity.parse.failed') return { status: 400, body: { error: 'JSON inválido no corpo da requisição.' } };
  if (err && err.type === 'entity.too.large') return { status: 413, body: { error: 'Conteúdo grande demais.' } };
  // Cloudinary recusou o arquivo (ex.: formato não permitido) ou está fora.
  if (err && typeof err.http_code === 'number') {
    return err.http_code >= 400 && err.http_code < 500
      ? { status: 400, body: { error: 'Formato de imagem não suportado.', code: 'invalid_image' } }
      : { status: 502, body: { error: 'Não foi possível enviar a imagem agora. Tente de novo.' } };
  }
  return null;
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const conhecido = traduzir(err);
  if (conhecido) return res.status(conhecido.status).json(conhecido.body);
  console.error(`❌ Erro não tratado em ${req.method} ${req.originalUrl}:`, err);
  return res.status(500).json({ error: 'Erro interno no servidor.' });
}

// Rota inexistente: JSON (antes, "Cannot GET ..." em HTML).
function naoEncontrado(req, res) {
  return res.status(404).json({ error: 'Rota não encontrada.' });
}

module.exports = { errorHandler, naoEncontrado, traduzir };
