// Rotas REST das Comunidades. As regras ficam em services/communities.js
// (as mesmas usadas pelo Socket.IO); aqui só traduzimos para HTTP.
const db = require('../models');
const svc = require('../services/communities');

const toBool = (value) => value === true || ['true', '1', 'on'].includes(String(value).toLowerCase());

const responder = (fn, status = 200) => async (req, res) => {
  try {
    const resultado = await fn(req, req.app.get('socketio'));
    return res.status(status).json(resultado);
  } catch (error) {
    if (error instanceof svc.CommunityError) {
      return res.status(error.status).json({ error: error.message, ...error.extra });
    }
    console.error('Erro nas comunidades:', error);
    return res.status(500).json({ error: 'Erro interno nas comunidades.' });
  }
};

const ctx = (req) => ({ db, userId: req.user.id, communityId: req.params.id });

// ── Comunidades ────────────────────────────────────────────────────────────
exports.listar = responder((req) => svc.listar({ db, userId: req.user.id, category: req.query.category, q: req.query.q }));

exports.meusMatches = responder(async (req) => ({ matches: await svc.perfisDosMatches(db, req.user.id) }));

exports.criar = responder(async (req, io) => {
  const comunidade = await svc.criarComunidade({ db, io, actorId: req.user.id, data: req.body || {} });
  return svc.detalhes({ db, communityId: comunidade.id, userId: req.user.id });
}, 201);

exports.enviarFoto = (req, res) => {
  if (!req.file || !req.file.path) return res.status(400).json({ error: 'Nenhuma imagem foi enviada.' });
  return res.status(201).json({ url: req.file.path });
};

exports.detalhes = responder((req) => svc.detalhes(ctx(req)));

exports.atualizar = responder(async (req, io) => {
  await svc.atualizar({ db, io, communityId: req.params.id, actorId: req.user.id, data: req.body || {} });
  return svc.detalhes(ctx(req));
});

exports.apagar = responder((req, io) => svc.apagar({ db, io, communityId: req.params.id, actorId: req.user.id }));

exports.entrar = responder((req, io) => svc.entrar({ ...ctx(req), io }));

exports.sair = responder((req, io) => svc.sair({ ...ctx(req), io }));

exports.membros = responder(async (req) => ({ members: await svc.listarMembros(ctx(req)) }));

exports.pedidos = responder(async (req) => ({ requests: await svc.listarPedidos(ctx(req)) }));

const responderPedido = (aprovar) => responder((req, io) => svc.responderPedido({
  db, io, communityId: req.params.id, actorId: req.user.id, userId: req.params.userId, aprovar,
}));
exports.aprovar = responderPedido(true);
exports.recusar = responderPedido(false);

// ── Adicionar Matches ──────────────────────────────────────────────────────
exports.matchesElegiveis = responder((req) => svc.matchesElegiveis(ctx(req)));

exports.adicionarMatches = responder((req, io) => svc.adicionarMatches({
  db, io, communityId: req.params.id, actorId: req.user.id,
  userIds: req.body ? req.body.userIds ?? req.body.user_ids : undefined,
}));

// ── Subgrupos ──────────────────────────────────────────────────────────────
exports.grupos = responder(async (req) => {
  await svc.exigirMembro(db, req.params.id, req.user.id);
  return { groups: await svc.resumoDosGrupos(db, req.params.id, req.user.id) };
});

exports.criarGrupo = responder((req, io) => svc.criarGrupo({
  db, io, communityId: req.params.id, actorId: req.user.id, data: req.body || {},
}), 201);

exports.entrarNoGrupo = responder(async (req) => {
  const grupo = await svc.entrarNoGrupo({ ...ctx(req), groupId: req.params.groupId });
  return { joined: true, group_id: grupo.id };
});

exports.sairDoGrupo = responder((req, io) => svc.sairDoGrupo({ ...ctx(req), io, groupId: req.params.groupId }));

exports.membrosDoGrupo = responder((req) => svc.listarMembrosDoGrupo({ ...ctx(req), groupId: req.params.groupId }));

// ── Mensagens dos subgrupos ────────────────────────────────────────────────
exports.mensagens = responder((req) => svc.listarMensagens({
  ...ctx(req), groupId: req.params.groupId, page: req.query.page, limit: req.query.limit,
}));

exports.enviarMensagem = responder((req, io) => svc.enviarMensagem({
  ...ctx(req), io, groupId: req.params.groupId,
  content: req.body?.content, replyToId: req.body?.reply_to_id,
}), 201);

// Antes do upload: quem não pode escrever (ex.: Avisos sem ser admin) nem
// chega a subir a imagem para o Cloudinary.
exports.podeEnviarFoto = async (req, res, next) => {
  try {
    await svc.exigirEnvio(db, req.params.groupId, req.user.id, req.params.id);
    return next();
  } catch (error) {
    if (error instanceof svc.CommunityError) return res.status(error.status).json({ error: error.message, ...error.extra });
    console.error('Erro nas comunidades:', error);
    return res.status(500).json({ error: 'Erro interno nas comunidades.' });
  }
};

exports.enviarFotoMensagem = responder((req, io) => {
  if (!req.file || !req.file.path) throw new svc.CommunityError(400, 'Nenhuma imagem foi enviada.');
  return svc.enviarMensagem({
    ...ctx(req), io, groupId: req.params.groupId,
    mediaUrl: req.file.path, caption: req.body?.caption,
    isViewOnce: toBool(req.body?.is_view_once), replyToId: req.body?.reply_to_id,
  });
}, 201);

exports.marcarLido = responder((req) => svc.marcarLido({ ...ctx(req), groupId: req.params.groupId }));

exports.abrirVisualizacaoUnica = responder(async (req) => ({
  success: true,
  ...(await svc.abrirVisualizacaoUnica({ ...ctx(req), messageId: req.params.messageId })),
}));

// ── Eventos ────────────────────────────────────────────────────────────────
exports.eventos = responder((req) => svc.listarEventos(ctx(req)));

exports.criarEvento = responder((req, io) => svc.criarEvento({
  db, io, communityId: req.params.id, actorId: req.user.id, data: req.body || {},
}), 201);

exports.confirmarPresenca = responder((req, io) => svc.confirmarPresenca({
  ...ctx(req), io, eventId: req.params.eventId, going: req.body?.going,
}));

exports.apagarEvento = responder((req, io) => svc.apagarEvento({ ...ctx(req), io, eventId: req.params.eventId }));
