const express = require('express');
const router = express.Router();
const userController = require('../controllers/userController');
const authMiddleware = require('../middlewares/auth');
const upload = require('../services/uploadService');
const pushTokenController = require('../controllers/pushTokenController');

// Health check
router.get('/health', (req, res) => {
  res.json({ status: "Operacional", message: "Rotas do Openest OK!" });
});

// Rotas públicas (sem autenticação)
router.post('/register',       userController.register);
router.post('/login',          userController.login);
router.post('/forgot-password', userController.forgotPassword);
router.post('/reset-password', userController.resetPassword);

// Rotas protegidas (com autenticação)
router.get( '/perfil',         authMiddleware, userController.obterPerfil);
router.put( '/perfil',         authMiddleware, userController.atualizarPerfil);
// ✅ T022 — Modo Discreto: atualização parcial (só a flag de privacidade)
router.patch('/perfil',        authMiddleware, userController.atualizarModoDiscreto);
router.get( '/buscar',         authMiddleware, userController.buscarPerfis);
router.get( '/exportar-dados', authMiddleware, userController.exportUserData);
router.delete('/conta',        authMiddleware, userController.deleteAccount);

// ✅ T048 — Push Notifications: registra/remove o Expo Push Token do aparelho
router.post(  '/push-token',   authMiddleware, pushTokenController.register);
router.delete('/push-token',   authMiddleware, pushTokenController.unregister);

// ✅ Upload de foto — rota única com auth + multer + controller
// upload.single('image') processa o arquivo e popula req.file com os dados do Cloudinary
router.post('/upload-photo',   authMiddleware, upload.single('image'), userController.uploadPhoto);

// ✅ T023 — Verificação de selfie: mesma pilha do upload (auth + multer + Cloudinary).
router.post('/verify-photo',   authMiddleware, upload.single('image'), userController.verificarFoto);

// Trocar a senha estando logado (Ajustes do web e do app).
router.patch('/change-password', authMiddleware, userController.alterarSenha);

// Perfil completo de outra pessoa + relação comigo (membro de comunidade,
// autor de mensagem, quem curtiu). Fica por último: não pode engolir /perfil etc.
router.get('/:id', authMiddleware, userController.perfilDeUsuario);

module.exports = router;