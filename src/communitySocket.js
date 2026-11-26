// Comunidades em tempo real (Socket.IO). Registrado por socket.js em cada
// conexão já autenticada (socket.user.id vem do JWT, nunca do payload).
//
//   cliente → servidor
//     join_community (communityId, ack?)          hub aberto → sala community_<id>
//     leave_community (communityId)
//     join_community_group (groupId, ack?)        chat aberto → sala community_group_<id>
//     leave_community_group (groupId)
//     send_community_message ({ group_id, content, reply_to_id }, ack?)
//   servidor → cliente
//     new_community_message (mensagem)            sala do subgrupo
//     community_activity / community_updated / community_event_updated / community_deleted
//     community_added / community_join_request    sala pessoal user:<id>
//
// O envio no canal de Avisos por quem não é admin é BLOQUEADO aqui também
// (mesma regra do REST, em services/communities.js).
const communities = require('./services/communities');

const toAck = (ack) => (typeof ack === 'function' ? ack : () => {});

const erroParaAck = (error, logger, contexto) => {
  if (error instanceof communities.CommunityError) {
    return { ok: false, status: error.status, error: error.message, ...error.extra };
  }
  logger.error(`❌ Erro em ${contexto}:`, error);
  return { ok: false, status: 500, error: 'Erro interno nas comunidades.' };
};

function registerCommunityHandlers({ io, socket, db, logger = console, service = communities }) {
  socket.on('join_community', async (communityId, ack) => {
    const reply = toAck(ack);
    try {
      await service.exigirMembro(db, communityId, socket.user.id);
      socket.join(service.communityRoom(communityId));
      return reply({ ok: true });
    } catch (error) {
      return reply(erroParaAck(error, logger, 'join_community'));
    }
  });

  socket.on('leave_community', (communityId) => {
    socket.leave(service.communityRoom(communityId));
  });

  socket.on('join_community_group', async (groupId, ack) => {
    const reply = toAck(ack);
    try {
      const { grupo, isAdmin } = await service.exigirGrupo(db, groupId, socket.user.id);
      socket.join(service.groupRoom(grupo.id));
      await service.marcarLido({ db, groupId: grupo.id, userId: socket.user.id });
      return reply({ ok: true, is_announcement: grupo.is_announcement, can_send: !grupo.is_announcement || isAdmin });
    } catch (error) {
      return reply(erroParaAck(error, logger, 'join_community_group'));
    }
  });

  socket.on('leave_community_group', (groupId) => {
    socket.leave(service.groupRoom(groupId));
  });

  socket.on('send_community_message', async (data, ack) => {
    const reply = toAck(ack);
    try {
      const message = await service.enviarMensagem({
        db,
        io,
        groupId: data && data.group_id,
        userId: socket.user.id,
        content: data && data.content,
        replyToId: data && data.reply_to_id,
      });
      return reply({ ok: true, message });
    } catch (error) {
      return reply(erroParaAck(error, logger, 'send_community_message'));
    }
  });
}

module.exports = { registerCommunityHandlers };
