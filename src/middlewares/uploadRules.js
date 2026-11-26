// Regras comuns dos uploads (multer + Cloudinary): só imagem e no máximo
// 10 MB, um arquivo por pedido. Antes não havia limite nem filtro: qualquer
// arquivo (PDF, vídeo, 500 MB...) seguia para o Cloudinary e a falha voltava
// como 500 em HTML com o stack trace. O erro daqui é traduzido em 400/413
// (JSON) pelo middlewares/errorHandler.js.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

// Chat e comunidades: o Cloudinary dessas rotas só aceita jpg/png.
const TIPOS_JPG_PNG = ['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png'];
// Foto de perfil e selfie: o Cloudinary converte para PNG, então dá para
// aceitar também os formatos comuns de celular.
const TIPOS_PERFIL = [...TIPOS_JPG_PNG, 'image/webp', 'image/heic', 'image/heif'];

class UploadError extends Error {
  constructor(message, status = 400, code = 'invalid_file_type') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function filtroDeImagem(tiposAceitos, mensagem) {
  const aceitos = new Set(tiposAceitos);
  return (req, file, cb) => {
    const tipo = String((file && file.mimetype) || '').toLowerCase();
    if (aceitos.has(tipo)) return cb(null, true);
    return cb(new UploadError(mensagem));
  };
}

const limits = { fileSize: MAX_IMAGE_BYTES, files: 1 };

module.exports = {
  MAX_IMAGE_BYTES,
  UploadError,
  limits,
  filtroJpgPng: filtroDeImagem(TIPOS_JPG_PNG, 'Envie uma imagem JPG ou PNG.'),
  filtroPerfil: filtroDeImagem(TIPOS_PERFIL, 'Envie uma imagem JPG, PNG, WEBP ou HEIC.'),
};
