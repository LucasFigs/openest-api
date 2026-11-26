const db = require('../models');
const { DataTypes } = require('sequelize');

let Message = db.Message || db.sequelize.models.Message;
if (!Message) { const messageModel = require('../models/message'); Message = messageModel(db.sequelize, DataTypes); }

let Conversation = db.Conversation || db.sequelize.models.Conversation;
if (!Conversation) { const conversationModel = require('../models/conversation'); Conversation = conversationModel(db.sequelize, DataTypes); }

let Match = db.Match || db.sequelize.models.Match;
if (!Match) { const matchModel = require('../models/match'); Match = matchModel(db.sequelize, DataTypes); }

let User = db.User || db.sequelize.models.User;
if (!User) { const userModel = require('../models/user'); User = userModel(db.sequelize, DataTypes); }

// T048 — avisos em tempo real + push centralizados (REST e socket usam o mesmo fluxo)
const { notifyNewMessage } = require('../services/notificationService');
const { getOtherParticipantId } = require('../services/notificationContent');
const messageStatus = require('../services/messageStatus');
const {
  serializeMessage, parseMeeting, buildMeetingContent, INVITE_TAG, INVITE_REJECTED_TEXT, MAX_TEXT_MESSAGE,
} = require('../services/messageSerializer');
const { findReplyTarget, replyInclude } = require('../services/replies');
const viewOnce = require('../services/viewOnce');

// multipart/form-data manda tudo como string: 'true' | '1' | 'on' → true.
const toBool = (value) => value === true || ['true', '1', 'on'].includes(String(value).toLowerCase());

// Ids de conversa e de mensagem são inteiros: qualquer outra coisa é
// "não encontrada" (antes ia direto ao PostgreSQL e virava 500).
const ID_RE = /^\d{1,10}$/;
const idValido = (valor) => ID_RE.test(String(valor ?? ''));

// 500 sem detalhes internos: antes ia `error.message` cru (texto do
// PostgreSQL/Sequelize) para o cliente. O detalhe fica só no log.
const erroInterno = (res, error, mensagem = 'Erro interno ao processar a mensagem.') => {
  console.error(`❌ ${mensagem}`, error);
  return res.status(500).json({ error: mensagem });
};

// Foto já subiu para o Cloudinary (o multer roda antes do controller), mas o
// pedido foi recusado (conversa inexistente / não participa): apaga a imagem
// para não ficar arquivo órfão na nuvem — antes qualquer pessoa logada
// conseguia encher o Cloudinary mandando fotos para conversas alheias.
const descartarUpload = (req) => {
  const url = req.file && (req.file.path || req.file.secure_url);
  if (!url) return;
  Promise.resolve()
    .then(() => viewOnce.defaultDestroyMedia(url))
    .catch((e) => console.warn('[upload recusado] Não apagou a imagem:', e && e.message));
};

// Confirma que o usuário logado participa da conversa e devolve o outro id.
async function resolveParticipants(conversationId, userId) {
  if (!idValido(conversationId)) return null;
  const conversation = await Conversation.findByPk(conversationId);
  if (!conversation) return null;
  const match = await Match.findByPk(conversation.match_id);
  if (!match) return null;
  const otherUserId = getOtherParticipantId(match, userId);
  if (!otherUserId) return null;
  return { conversation, match, otherUserId };
}

// POST /api/conversas/:id/entregue — 2 checks cinzas.
exports.marcarComoEntregue = async (req, res) => {
  try {
    const conversationId = req.params.id;
    const access = await resolveParticipants(conversationId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Conversa não encontrada' });

    const io = req.app.get('socketio');
    const result = await messageStatus.markDelivered({
      db, io, conversationId, recipientId: req.user.id,
    });
    return res.json({ success: true, status: 'delivered', updated: result.updatedIds.length });
  } catch (error) { return erroInterno(res, error, 'Erro ao marcar como entregue.'); }
};

// POST /api/conversas/:id/ler — 2 checks AZUIS, exceto se qualquer um dos
// dois participantes estiver com o Modo Discreto ligado (aí para em entregue).
exports.marcarComoLida = async (req, res) => {
  try {
    const conversationId = req.params.id;
    const access = await resolveParticipants(conversationId, req.user.id);
    if (!access) return res.status(404).json({ error: 'Conversa não encontrada' });

    const io = req.app.get('socketio');
    const result = await messageStatus.markRead({
      db, io, conversationId, readerId: req.user.id, otherUserId: access.otherUserId,
    });
    return res.json({
      success: true,
      status: result.allowRead ? 'read' : 'delivered',
      updated: result.updatedIds.length,
      read_receipts_blocked: !result.allowRead,
    });
  } catch (error) { return erroInterno(res, error, 'Erro ao marcar como lida.'); }
};

exports.sendMessage = async (req, res) => {
  try {
    const { conversation_id, reply_to_id } = req.body || {};
    const sender_id = req.user.id;
    // Texto obrigatório e com teto (antes: vazio/objeto virava 500 no banco,
    // e não havia limite de tamanho).
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    if (!content) return res.status(400).json({ error: "A mensagem não pode ficar vazia." });
    if (content.length > MAX_TEXT_MESSAGE) {
      return res.status(400).json({ error: `A mensagem pode ter até ${MAX_TEXT_MESSAGE} caracteres.` });
    }
    if (!idValido(conversation_id)) return res.status(404).json({ message: "Conversa não encontrada", error: "Conversa não encontrada" });
    const conversation = await Conversation.findByPk(conversation_id);
    if (!conversation) return res.status(404).json({ message: "Conversa não encontrada" });

    const match = await Match.findByPk(conversation.match_id);
    if (!match) return res.status(404).json({ message: "Match não encontrado" });

    // Só quem participa do match pode escrever nesta conversa.
    const recipientId = getOtherParticipantId(match, sender_id);
    if (!recipientId) return res.status(403).json({ error: "Você não participa desta conversa" });

    // Resposta com citação: só vale uma mensagem da MESMA conversa.
    const citada = await findReplyTarget({ Message, User, conversationId: conversation_id, replyToId: reply_to_id });
    const newMessage = await Message.create({
      conversation_id, sender_id, content, reply_to_id: citada ? citada.id : null,
    });
    const publica = serializeMessage(newMessage, citada);

    const io = req.app.get('socketio');
    io.to(`chat_${conversation_id}`).emit('new_message', publica);
    // Sem await: o push é enviado em segundo plano e nunca derruba a resposta.
    notifyNewMessage({ io, conversationId: conversation_id, senderId: sender_id, senderName: req.user.name, senderAvatar: req.user.foto_url, recipientId, content });

    // Quem responde, leu o que recebeu nessa conversa (respeitando o Modo
    // Discreto). Em segundo plano: nunca derruba o envio.
    messageStatus.markRead({
      db, io, conversationId: conversation_id, readerId: sender_id, otherUserId: recipientId,
    }).catch((e) => console.error('Erro ao marcar lidas ao responder:', e.message));

    return res.status(201).json(publica);
  } catch (error) { return erroInterno(res, error, 'Erro ao enviar a mensagem.'); }
};

exports.sendImageMessage = async (req, res) => {
  try {
    const { conversation_id } = req.body;
    const isViewOnce = toBool(req.body.is_view_once);
    const caption = typeof req.body.caption === 'string' && req.body.caption.trim()
      ? req.body.caption.trim().slice(0, 1000)
      : null;
    const sender_id = req.user.id;
    if (!req.file) return res.status(400).json({ error: "Nenhuma imagem foi enviada" });

    const imageUrl = req.file.path;
    const conversation = idValido(conversation_id) ? await Conversation.findByPk(conversation_id) : null;
    if (!conversation) { descartarUpload(req); return res.status(404).json({ message: "Conversa não encontrada" }); }

    const match = await Match.findByPk(conversation.match_id);
    if (!match) { descartarUpload(req); return res.status(404).json({ message: "Match não encontrado" }); }

    const recipientId = getOtherParticipantId(match, sender_id);
    if (!recipientId) { descartarUpload(req); return res.status(403).json({ error: "Você não participa desta conversa" }); }

    const citada = await findReplyTarget({ Message, User, conversationId: conversation_id, replyToId: req.body.reply_to_id });
    const newMessage = await Message.create({
      conversation_id, sender_id, content: imageUrl, caption, is_view_once: isViewOnce,
      reply_to_id: citada ? citada.id : null,
    });
    const publica = serializeMessage(newMessage, citada);

    // Visualização única: a URL NÃO vai no new_message, nem na resposta, nem
    // na notificação — só na abertura (PATCH /mensagens/:id/open-view-once).
    const io = req.app.get('socketio');
    io.to(`chat_${conversation_id}`).emit('new_message', publica);
    notifyNewMessage({ io, conversationId: conversation_id, senderId: sender_id, senderName: req.user.name, senderAvatar: req.user.foto_url, recipientId, content: isViewOnce ? null : imageUrl, isImage: true, isViewOnce });

    return res.status(201).json(publica);
  } catch (error) { descartarUpload(req); return erroInterno(res, error, 'Erro ao enviar a foto.'); }
};

exports.getChatMessages = async (req, res) => {
  try {
    const { id } = req.params;
    // O id da conversa é inteiro: outra coisa é "não encontrada" (antes, 500).
    if (!/^\d+$/.test(String(id))) return res.status(404).json({ error: 'Conversa não encontrada' });
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    // Só quem participa do match lê o histórico. Antes, qualquer usuário
    // logado lia QUALQUER conversa trocando o número na URL (a checagem só
    // valia para marcar como lida). Mesmo 404 das outras rotas da conversa.
    const access = await resolveParticipants(id, req.user.id);
    if (!access) return res.status(404).json({ error: 'Conversa não encontrada' });

    // Abrir a conversa conta como leitura. Marca ANTES de buscar para a
    // resposta já sair com os status atualizados. Respeita o Modo Discreto
    // e nunca derruba a listagem se algo falhar aqui.
    if (page === 1) {
      try {
        await messageStatus.markRead({
          db, io: req.app.get('socketio'), conversationId: id,
          readerId: req.user.id, otherUserId: access.otherUserId,
        });
      } catch (statusError) {
        console.error('Erro ao marcar conversa como lida:', statusError.message);
      }
    }

    // Cada mensagem já vem com a citada (resposta estilo WhatsApp).
    const { count, rows } = await Message.findAndCountAll({
      where: { conversation_id: id }, limit, offset, order: [['id', 'DESC']],
      include: replyInclude(Message, User), distinct: true,
    });
    return res.json({ messages: rows.map((m) => serializeMessage(m)), pagination: { total: count, page, limit, hasNext: count > (offset + limit) } });
  } catch (error) { return erroInterno(res, error, 'Erro ao carregar as mensagens.'); }
};

// PATCH /api/mensagens/:id/open-view-once — o destinatário abre a foto.
// Devolve a URL UMA vez; depois disso, 410 para sempre.
exports.abrirVisualizacaoUnica = async (req, res) => {
  try {
    if (!idValido(req.params.id)) return res.status(404).json({ error: 'Mensagem não encontrada' });
    const result = await viewOnce.openViewOnce({
      db,
      io: req.app.get('socketio'),
      messageId: req.params.id,
      userId: req.user.id,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof viewOnce.ViewOnceError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return erroInterno(res, error, 'Erro ao abrir a foto.');
  }
};

exports.deleteMessage = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    if (!idValido(id)) return res.status(404).json({ error: "Mensagem não encontrada" });
    const message = await Message.findByPk(id);
    if (!message) return res.status(404).json({ error: "Mensagem não encontrada" });
    if (message.sender_id !== userId) return res.status(403).json({ error: "Permissão negada" });

    const conversationId = message.conversation_id;
    const midiaPendente = message.is_view_once && !message.is_opened ? message.content : null;
    await message.update({ content: "🚫 Mensagem apagada", caption: null, is_view_once: false });
    if (midiaPendente) {
      viewOnce.defaultDestroyMedia(midiaPendente)
        .catch((e) => console.error('Erro ao apagar mídia de visualização única:', e.message));
    }

    const io = req.app.get('socketio');
    io.to(`chat_${conversationId}`).emit('message_deleted', id);
    return res.json({ success: true, message: "Apagada" });
  } catch (error) { return erroInterno(res, error, 'Erro ao apagar a mensagem.'); }
};

// 🔥 NOVA FUNÇÃO: RESPONDE AO CONVITE
exports.responderConvite = async (req, res) => {
  try {
    const { id } = req.params;
    const { resposta } = req.body || {};
    if (!idValido(id)) return res.status(404).json({ error: "Mensagem não encontrada" });
    // Só "aceite" ou "recusado" (antes, um corpo vazio valia como recusa).
    if (resposta !== 'aceite' && resposta !== 'recusado') {
      return res.status(400).json({ error: "A resposta precisa ser 'aceite' ou 'recusado'." });
    }
    const message = await Message.findByPk(id);
    if (!message) return res.status(404).json({ error: "Mensagem não encontrada" });
    // Só um CONVITE ainda pendente pode ser respondido. Antes qualquer
    // mensagem da outra pessoa podia ser sobrescrita por "Convite Recusado".
    if (!String(message.content || '').startsWith(INVITE_TAG)) {
      return res.status(409).json({ error: "Esta mensagem não é um convite pendente." });
    }

    // Só quem participa da conversa responde, e nunca o próprio autor.
    const access = await resolveParticipants(message.conversation_id, req.user.id);
    if (!access) return res.status(403).json({ error: "Você não participa desta conversa" });
    if (String(message.sender_id) === String(req.user.id)) {
      return res.status(403).json({ error: "Quem enviou o convite não pode respondê-lo" });
    }

    // Aceito: vira "Encontro marcado" e GUARDA data/local do convite (antes o
    // texto fixo "✅ Convite Aceite!" apagava esses dados).
    const convite = parseMeeting(message.content, INVITE_TAG);
    const novoStatus = resposta === 'aceite' ? buildMeetingContent(convite) : INVITE_REJECTED_TEXT;
    await message.update({ content: novoStatus });

    const publica = serializeMessage(message);
    const io = req.app.get('socketio');
    io.to(`chat_${message.conversation_id}`).emit('invite_updated', {
      messageId: id, eventId: id, status: resposta, content: publica.content, meeting: publica.meeting || null,
    });

    return res.json({ success: true, message: novoStatus, data: publica });
  } catch (error) { return erroInterno(res, error, 'Erro ao responder o convite.'); }
};