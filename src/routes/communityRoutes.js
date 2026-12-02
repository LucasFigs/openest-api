// Comunidades (hub estilo WhatsApp): /api/communities/...
// Todas as rotas exigem login. Regras em services/communities.js.
const express = require('express');
const auth = require('../middlewares/auth');
const uploadCloud = require('../config/cloudinary');
const c = require('../controllers/communityController');

const router = express.Router();
router.use(auth);

/**
 * @swagger
 * tags:
 *   - name: Comunidades
 *     description: Hub com canal de Avisos, subgrupos, eventos e adição de Matches
 */

/**
 * @swagger
 * /api/communities:
 *   get:
 *     summary: Minhas comunidades, pedidos pendentes e comunidades para descobrir
 *     tags: [Comunidades]
 *     parameters:
 *       - { in: query, name: category, schema: { type: string, enum: [Geral, Liberal, Casais, Não-Monogamia] } }
 *       - { in: query, name: q, schema: { type: string } }
 *   post:
 *     summary: Cria uma comunidade (nasce com Avisos e Geral) e já adiciona Matches
 *     tags: [Comunidades]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               avatar_url: { type: string }
 *               category: { type: string }
 *               privacy: { type: string, enum: [open, approval, invite_only] }
 *               initialMemberIds: { type: array, items: { type: string, format: uuid } }
 */
router.get('/', c.listar);
router.post('/', c.criar);

/**
 * @swagger
 * /api/communities/matches:
 *   get:
 *     summary: Meus Matches (para escolher quem entra ao criar uma comunidade)
 *     tags: [Comunidades]
 * /api/communities/upload-avatar:
 *   post:
 *     summary: Envia a foto da comunidade (multipart, campo "image") e devolve a URL
 *     tags: [Comunidades]
 */
router.get('/matches', c.meusMatches);
router.post('/upload-avatar', uploadCloud.single('image'), c.enviarFoto);

/**
 * @swagger
 * /api/communities/{id}:
 *   get:
 *     summary: Detalhes do hub (Avisos, subgrupos, resumo de eventos)
 *     tags: [Comunidades]
 *   patch:
 *     summary: Edita a comunidade (admin)
 *     tags: [Comunidades]
 *   delete:
 *     summary: Apaga a comunidade (admin)
 *     tags: [Comunidades]
 */
router.get('/:id', c.detalhes);
router.patch('/:id', c.atualizar);
router.delete('/:id', c.apagar);

router.post('/:id/join', c.entrar);
router.post('/:id/leave', c.sair);
router.get('/:id/members', c.membros);
router.get('/:id/requests', c.pedidos);
router.post('/:id/requests/:userId/approve', c.aprovar);
router.post('/:id/requests/:userId/reject', c.recusar);

/**
 * @swagger
 * /api/communities/{id}/eligible-matches:
 *   get:
 *     summary: Meus Matches que ainda não estão na comunidade
 *     tags: [Comunidades]
 * /api/communities/{id}/members/from-matches:
 *   post:
 *     summary: Adiciona Matches à comunidade (e aos grupos Avisos e Geral)
 *     description: Cada userId precisa ter Match com quem adiciona. Admins sempre podem; membros só em comunidade aberta.
 *     tags: [Comunidades]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userIds: { type: array, items: { type: string, format: uuid } }
 */
router.get('/:id/eligible-matches', c.matchesElegiveis);
router.post('/:id/members/from-matches', c.adicionarMatches);

/**
 * @swagger
 * /api/communities/{id}/groups/{groupId}/members:
 *   get:
 *     summary: Membros de um subgrupo (toque no nome do grupo, no chat)
 *     description: Só quem participa do grupo vê. Admins primeiro, depois em ordem alfabética. Cada membro traz id, name, avatar, photos, relationship_status, relationship_label, gender, role (admin | member), partner (sempre null — um perfil "Casal" é uma conta só) e joined_at.
 *     tags: [Comunidades]
 *     responses:
 *       200: { description: "{ community: { id, name }, group: { id, name, is_announcement, member_count }, members: [...] }" }
 *       403: { description: Não participa do grupo ou da comunidade }
 *       404: { description: Comunidade ou grupo não encontrado }
 */
router.get('/:id/groups', c.grupos);
router.post('/:id/groups', c.criarGrupo);
router.get('/:id/groups/:groupId/members', c.membrosDoGrupo);
router.post('/:id/groups/:groupId/join', c.entrarNoGrupo);
router.post('/:id/groups/:groupId/leave', c.sairDoGrupo);
router.get('/:id/groups/:groupId/messages', c.mensagens);
router.post('/:id/groups/:groupId/messages', c.enviarMensagem);
router.post('/:id/groups/:groupId/messages/image', c.podeEnviarFoto, uploadCloud.single('image'), c.enviarFotoMensagem);
router.post('/:id/groups/:groupId/read', c.marcarLido);
router.patch('/:id/messages/:messageId/open-view-once', c.abrirVisualizacaoUnica);

router.get('/:id/events', c.eventos);
router.post('/:id/events', c.criarEvento);
router.post('/:id/events/:eventId/rsvp', c.confirmarPresenca);
router.delete('/:id/events/:eventId', c.apagarEvento);

module.exports = router;
