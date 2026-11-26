const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');

// Configurando as credenciais
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Configurando onde a imagem vai parar no Cloudinary
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'openest_uploads', // Nome da pasta que será criada lá
    format: async (req, file) => 'png', // Forçar formato para otimizar
    public_id: (req, file) => file.fieldname + '-' + Date.now(),
  },
});

// Foto de perfil e selfie: só imagem (o Cloudinary converte para PNG), até
// 10 MB e um arquivo por vez — ver middlewares/uploadRules.js.
const { limits, filtroPerfil } = require('../middlewares/uploadRules');
const upload = multer({ storage: storage, limits, fileFilter: filtroPerfil });

module.exports = upload;