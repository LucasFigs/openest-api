// Exclusão de conta: encerra os vínculos da pessoa com os outros usuários.
// Antes a conta era anonimizada e apagada, mas os Matches continuavam: quem
// ficava via uma conversa fantasma "Usuário" em Conversas e o convite dela em
// Encontros. Aqui cada Match é encerrado como no "Desfazer match" (conversa,
// mensagens, encontros agendados e fotos de visualização única pendentes), as
// curtidas dela somem de "Quem curtiu você" e os dois lados são avisados.
const { Op } = require('sequelize');
const { comTravaDoPar } = require('./pairLock');
const { userRoom, chatRoom } = require('../utils/rooms');

async function encerrarVinculosDaConta({ db, io, userId, destroyMedia }) {
  const matches = await db.Match.findAll({
    where: { [Op.or]: [{ user1_id: userId }, { user2_id: userId }] },
    attributes: ['id', 'user1_id', 'user2_id'],
  });
  const outros = [...new Set(matches.map((m) => String(String(m.user1_id) === String(userId) ? m.user2_id : m.user1_id)))];
  const avisos = [];
  const midias = [];

  for (const outroId of outros) {
    const r = await comTravaDoPar(userId, outroId, async (transaction) => {
      const doPar = await db.Match.findAll({
        where: { [Op.or]: [{ user1_id: userId, user2_id: outroId }, { user1_id: outroId, user2_id: userId }] },
        attributes: ['id'],
        transaction,
      });
      const matchIds = doPar.map((m) => m.id);
      const conversas = matchIds.length
        ? await db.Conversation.findAll({ where: { match_id: matchIds }, attributes: ['id'], transaction })
        : [];
      const conversaIds = conversas.map((c) => c.id);
      const pendentes = conversaIds.length
        ? await db.Message.findAll({ where: { conversation_id: conversaIds, is_view_once: true, is_opened: false }, attributes: ['content'], transaction })
        : [];
      if (conversaIds.length) {
        await db.Message.destroy({ where: { conversation_id: conversaIds }, transaction });
        await db.Conversation.destroy({ where: { id: conversaIds }, transaction });
      }
      if (matchIds.length) await db.Match.destroy({ where: { id: matchIds }, transaction });
      return { conversaIds, midias: pendentes.map((m) => m.content).filter(Boolean) };
    });
    avisos.push({ outroId, conversaIds: r.conversaIds });
    midias.push(...r.midias);
  }

  // Encontros agendados e curtidas (dadas e recebidas) da conta excluída.
  await db.sequelize
    .query('DELETE FROM scheduled_events WHERE created_by = :userId OR other_user_id = :userId', { replacements: { userId } })
    .catch(() => {}); // a tabela só existe depois do primeiro agendamento
  await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: userId }, { to_user_id: userId }] } });

  // Tempo real: a lista de conversas de quem ficou atualiza na hora.
  if (io) {
    for (const { outroId, conversaIds } of avisos) {
      try {
        io.to([userRoom(outroId), ...conversaIds.map(chatRoom)]).emit('match_removed', {
          conversation_id: conversaIds[0] ?? null,
          conversation_ids: conversaIds,
          reason: 'account_deleted',
        });
        io.to(userRoom(outroId)).emit('encontro_cancelado', { by: userId, other_user_id: userId });
      } catch (error) {
        console.error('Erro ao avisar a exclusão de conta:', error.message);
      }
    }
  }

  if (destroyMedia) {
    midias.forEach((url) => {
      Promise.resolve()
        .then(() => destroyMedia(url))
        .catch((e) => console.warn('[exclusão de conta] Mídia não apagada:', e && e.message));
    });
  }
  return { matchesEncerrados: matches.length, conversas: avisos.reduce((n, a) => n + a.conversaIds.length, 0) };
}

module.exports = { encerrarVinculosDaConta };
