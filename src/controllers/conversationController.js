const db = require('../models');
const { Conversation, Message, User, Match, Interaction } = db;
const { Op } = require('sequelize');
const { classifyMessage, previewText } = require('../services/messageSerializer');
const { getOtherParticipantId } = require('../services/notificationContent');
const { buildPublicProfile, PUBLIC_PROFILE_ATTRIBUTES } = require('../services/publicProfile');
const { comTravaDoPar } = require('../services/pairLock');
const { userRoom, chatRoom } = require('../utils/rooms');

// Apaga do Cloudinary (em segundo plano) as fotos de visualização única que
// nunca mais poderão ser abertas. Trocável nos testes.
let destroyMedia = (url) => require('../services/viewOnce').defaultDestroyMedia(url);
exports.__setDestroyMedia = (fn) => { destroyMedia = fn; };

// Confirma que `userId` participa da conversa `conversationId`. Devolve
// { conversation, match, otherUserId } ou null (id inválido, conversa ou
// match inexistente, ou quem pede não faz parte do par).
async function participacao(conversationId, userId) {
  if (!/^\d+$/.test(String(conversationId))) return null;
  const conversation = await Conversation.findByPk(conversationId);
  if (!conversation) return null;
  const match = await Match.findByPk(conversation.match_id);
  const otherUserId = getOtherParticipantId(match, userId);
  if (!otherUserId) return null;
  return { conversation, match, otherUserId };
}

// Resumo da última mensagem para a lista estilo WhatsApp: tipo (o cliente
// desenha o ícone), texto curto, quem mandou e o status (ticks na lista).
// Nunca expõe a URL de uma foto de visualização única.
function resumoUltimaMensagem(message, userId) {
  if (!message) return null;
  return {
    id: message.id,
    type: classifyMessage(message),
    preview: previewText(message),
    sender_id: message.sender_id,
    is_mine: String(message.sender_id) === String(userId),
    status: message.status || 'sent',
    is_view_once: !!message.is_view_once,
    is_opened: !!message.is_opened,
    created_at: message.created_at || message.createdAt || null,
  };
}

exports.listConversations = async (req, res) => {
  try {
    const userId = req.user.id;

    const matches = await Match.findAll({
      where: { [Op.or]: [{ user1_id: userId }, { user2_id: userId }] }
    });

    if (!matches.length) return res.status(200).json([]);

    const matchIds = matches.map(m => m.id);

    const conversations = await Conversation.findAll({
      where: { match_id: { [Op.in]: matchIds } },
    });

    const formatted = await Promise.all(conversations.map(async (conv) => {
      const match       = matches.find(m => m.id === conv.match_id);
      const otherUserId = match.user1_id === userId ? match.user2_id : match.user1_id;

      const [otherUser, ultima, unreadCount] = await Promise.all([
        User.findByPk(otherUserId, { attributes: PUBLIC_PROFILE_ATTRIBUTES }),
        Message.findOne({ where: { conversation_id: conv.id }, order: [['id', 'DESC']] }),
        // Não lidas = chegaram do OUTRO e eu ainda não vi (seen_at). Vale
        // mesmo com Modo Discreto, que só esconde o recibo azul do remetente.
        Message.count({
          where: { conversation_id: conv.id, sender_id: { [Op.ne]: userId }, seen_at: null },
        }),
      ]);

      const lastMessage = resumoUltimaMensagem(ultima, userId);
      const atividade = lastMessage?.created_at || conv.created_at || conv.createdAt || match.created_at || null;

      return {
        id:            conv.id,
        other_user_id: otherUserId,   // ← campo necessário para o agendamento
        name:          otherUser?.name || 'Usuário',
        // `avatar` é a foto real (ou null → o cliente desenha as iniciais).
        avatar:        otherUser?.foto_url || null,
        img:           otherUser?.foto_url || `https://ui-avatars.com/api/?name=${encodeURIComponent(otherUser?.name || 'U')}`,
        timestamp:     atividade,
        lastMessage:   lastMessage ? lastMessage.preview : null,
        last_message:  lastMessage,
        unreadCount,
        // Perfil completo de quem está do outro lado (painel do chat no web,
        // "Ver foto de perfil" no mobile): todas as fotos, bio, idade etc.
        other_user:    buildPublicProfile(otherUser),
      };
    }));

    // Conta excluída (soft delete) do outro lado: não mostra conversa fantasma.
    for (let i = formatted.length - 1; i >= 0; i--) {
      if (!formatted[i].other_user) formatted.splice(i, 1);
    }

    // Mais recente primeiro (como o WhatsApp).
    formatted.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

    // 🔒 Deduplicação: cada contato aparece UMA vez na lista de conversas,
    // mesmo que existam matches/conversas duplicados para o mesmo par. Como a
    // lista já está ordenada, fica a conversa com atividade mais recente.
    const porContato = new Map();
    for (const conv of formatted) {
      const chave = conv.other_user_id ? String(conv.other_user_id) : `conv-${conv.id}`;
      if (!porContato.has(chave)) porContato.set(chave, conv);
    }

    return res.status(200).json(Array.from(porContato.values()));
  } catch (error) {
    console.error("Erro ao listar conversas:", error);
    return res.status(500).json({ error: 'Erro ao carregar as conversas.' });
  }
};

// GET /api/conversas/:id/perfil — perfil público do outro participante.
// Só para quem participa da conversa (mesmo 404 das demais rotas dela).
exports.obterPerfilDaConversa = async (req, res) => {
  try {
    const acesso = await participacao(req.params.id, req.user.id);
    if (!acesso) return res.status(404).json({ error: 'Conversa não encontrada' });

    const outro = await User.findByPk(acesso.otherUserId, { attributes: PUBLIC_PROFILE_ATTRIBUTES });
    if (!outro) return res.status(404).json({ error: 'Perfil não encontrado' });

    return res.status(200).json({
      conversation_id: acesso.conversation.id,
      other_user: buildPublicProfile(outro),
    });
  } catch (error) {
    console.error('Erro ao buscar o perfil da conversa:', error);
    return res.status(500).json({ error: 'Erro ao carregar o perfil.' });
  }
};

// DELETE /api/conversas/:id/match — desfazer o match (ou bloquear) a partir
// da conversa. Vale para os dois lados e é definitivo:
//   • apaga a conversa com as mensagens e os encontros agendados do par;
//   • apaga o match (e duplicados antigos do mesmo par, senão a conversa
//     "voltava" pela deduplicação da lista);
//   • a curtida de quem desfez vira "passar": um novo like do outro não
//     recria o match e os dois não se veem mais na Descoberta.
// (DELETE /api/desfazer/:usuarioId é outra coisa: o "voltar" do swipe, que
// nunca apaga conversa com mensagens.)
exports.desfazerMatch = async (req, res) => {
  try {
    const userId = req.user.id;
    const acesso = await participacao(req.params.id, userId);
    if (!acesso) return res.status(404).json({ error: 'Conversa não encontrada' });
    const { otherUserId } = acesso;

    const removido = await comTravaDoPar(userId, otherUserId, async (transaction) => {
      const matches = await Match.findAll({
        where: {
          [Op.or]: [
            { user1_id: userId, user2_id: otherUserId },
            { user1_id: otherUserId, user2_id: userId },
          ],
        },
        attributes: ['id'],
        transaction,
      });
      const matchIds = matches.map((m) => m.id);
      const conversas = matchIds.length
        ? await Conversation.findAll({ where: { match_id: matchIds }, attributes: ['id'], transaction })
        : [];
      const conversaIds = conversas.map((c) => c.id);

      // Fotos de visualização única ainda fechadas: ninguém mais vai abrir.
      const pendentes = conversaIds.length
        ? await Message.findAll({
          where: { conversation_id: conversaIds, is_view_once: true, is_opened: false },
          attributes: ['content'],
          transaction,
        })
        : [];

      await db.sequelize.query(
        `DELETE FROM scheduled_events
          WHERE (created_by = :userId AND other_user_id = :otherUserId)
             OR (created_by = :otherUserId AND other_user_id = :userId)
             ${conversaIds.length ? 'OR conversation_id IN (:conversaIds)' : ''}`,
        { replacements: { userId, otherUserId, conversaIds }, transaction }
      );
      if (conversaIds.length) {
        // Explícito (não depende do ON DELETE CASCADE existir em todo banco).
        await Message.destroy({ where: { conversation_id: conversaIds }, transaction });
        await Conversation.destroy({ where: { id: conversaIds }, transaction });
      }
      if (matchIds.length) await Match.destroy({ where: { id: matchIds }, transaction });

      await Interaction.update(
        { type: 'pass' },
        { where: { from_user_id: userId, to_user_id: otherUserId, type: 'like' }, transaction }
      );
      const jaTemInteracao = await Interaction.count({
        where: { from_user_id: userId, to_user_id: otherUserId },
        transaction,
      });
      if (!jaTemInteracao) {
        await Interaction.create({ from_user_id: userId, to_user_id: otherUserId, type: 'pass' }, { transaction });
      }

      return {
        conversaIds,
        matchesRemovidos: matchIds.length,
        midias: pendentes.map((m) => m.content).filter(Boolean),
      };
    });

    // Tempo real: a lista dos dois lados atualiza e quem estiver com a
    // conversa aberta sai dela. Nunca derruba a resposta.
    try {
      const io = req.app.get('socketio');
      if (io) {
        // Um envio só para a união das salas: cada socket recebe UMA vez.
        const salas = [userRoom(userId), userRoom(otherUserId), ...removido.conversaIds.map(chatRoom)];
        io.to(salas).emit('match_removed', {
          conversation_id: acesso.conversation.id,
          conversation_ids: removido.conversaIds,
        });
      }
    } catch (socketError) {
      console.error('Erro ao avisar match_removed:', socketError.message);
    }

    removido.midias.forEach((url) => {
      Promise.resolve()
        .then(() => destroyMedia(url))
        .catch((e) => console.warn('[desfazer match] Mídia não apagada:', e && e.message));
    });

    return res.status(200).json({
      success: true,
      conversation_id: acesso.conversation.id,
      conversas_removidas: removido.conversaIds.length,
      matches_removidos: removido.matchesRemovidos,
    });
  } catch (error) {
    console.error('Erro ao desfazer o match:', error);
    return res.status(500).json({ error: 'Não foi possível desfazer o match agora.' });
  }
};

exports._resumoUltimaMensagem = resumoUltimaMensagem; // exposto para testes
