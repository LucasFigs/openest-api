const express = require('express');
const router = express.Router();
const interactionController = require('../controllers/interactionController');
const authMiddleware = require('../middlewares/auth'); //VerifyToken Middleware

// Rota para curtir um perfil
router.post('/curtir/:usuarioId', authMiddleware, interactionController.curtirPerfil);
router.post('/passar/:usuarioId', authMiddleware, interactionController.passarPerfil);

// Curtir/passar com origem (comunidade ou Descobrir) e "Quem curtiu você".
router.post('/interactions', authMiddleware, interactionController.interagir);
router.get('/interactions/received', authMiddleware, interactionController.recebidas);
// Super Match (★): quantos ainda restam nas últimas 24h.
router.get('/interactions/super-like-quota', authMiddleware, interactionController.cotaSuper);

// ✅ T034 — Desfazer (undo) da última interação com um perfil.
// DELETE /api/desfazer/:usuarioId — remove o último like/pass registrado
// pelo usuário logado e o match/conversa vazia originados por esse like.
router.delete('/desfazer/:usuarioId', authMiddleware, interactionController.desfazerInteracao);

module.exports = router;