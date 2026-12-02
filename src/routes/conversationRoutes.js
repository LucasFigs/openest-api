const express = require('express');
const router = express.Router();
const conversationController = require('../controllers/conversationController');
const auth = require('../middlewares/auth');

/**
 * @swagger
 * /api/conversas:
 *   get:
 *     summary: Retorna a lista de conversas do usuário logado
 *     tags: 
 *       - Conversas
 *     responses:
 *       200:
 *         description: Lista de conversas carregada com sucesso
 *       401:
 *         description: Não autorizado
 *       500:
 *         description: Erro interno do servidor
 */
router.get('/conversas', auth, conversationController.listConversations);

/**
 * @swagger
 * /api/conversas/{id}/perfil:
 *   get:
 *     summary: Perfil público de quem está do outro lado da conversa
 *     description: Todas as fotos (sem repetir), bio, idade, formato de relacionamento, gênero e localização (oculta no Modo Discreto). Só para quem participa da conversa.
 *     tags:
 *       - Conversas
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: "{ conversation_id, other_user }"
 *       404:
 *         description: Conversa não encontrada (ou você não participa dela)
 */
router.get('/conversas/:id/perfil', auth, conversationController.obterPerfilDaConversa);

/**
 * @swagger
 * /api/conversas/{id}/match:
 *   delete:
 *     summary: Desfaz o match (ou bloqueia) a partir da conversa
 *     description: Apaga a conversa, as mensagens, os encontros agendados e o match do par, para os dois lados. A curtida de quem desfez vira "passar", então o match não volta e os dois não se veem mais na Descoberta.
 *     tags:
 *       - Conversas
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Match desfeito
 *       404:
 *         description: Conversa não encontrada (ou você não participa dela)
 */
router.delete('/conversas/:id/match', auth, conversationController.desfazerMatch);

module.exports = router;