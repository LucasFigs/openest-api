const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'openest_uploads',
    allowed_formats: ['jpg', 'png', 'jpeg'],
  },
});

// Chat e comunidades: só JPG/PNG (o mesmo que o allowed_formats acima), até
// 10 MB e um arquivo por vez — ver middlewares/uploadRules.js.
const { limits, filtroJpgPng } = require('../middlewares/uploadRules');
const uploadCloud = multer({ storage, limits, fileFilter: filtroJpgPng });

module.exports = uploadCloud;