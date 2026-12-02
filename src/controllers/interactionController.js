const db = require('../models');
const { Interaction, Match, Conversation, Message, User } = db;
const { Op } = require('sequelize'); // Importante para o Op.or

// IDs de usuário são UUID: qualquer outra coisa é 400 (antes virava 500 no banco).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);

// Valida o alvo de uma interação. Devolve { status, body } quando é inválido.
const validarAlvo = async (from_user_id, to_user_id, { acao }) => {
  if (!isUuid(to_user_id)) {
    return { status: 400, body: { message: "Identificador de usuário inválido." } };
  }
  if (from_user_id === to_user_id) {
    return { status: 400, body: { message: `Você não pode ${acao} a si mesmo.` } };
  }
  const alvo = await User.findByPk(to_user_id, { attributes: ['id'] });
  if (!alvo) {
    return { status: 404, body: { message: "Usuário não encontrado." } };
  }
  return null;
};

// Trava do par (curtir, passar, criar/desfazer match): ver services/pairLock.
// A mesma trava é usada ao desfazer o match pela conversa.
const { comTravaDoPar } = require('../services/pairLock');
// Regra única da curtida (Descobrir e comunidade): match recíproco com
// new_match, ou aviso new_like_received para quem foi curtido.
const likes = require('../services/likes');

const responderErro = (res, error, mensagemPadrao) => {
  if (error instanceof likes.LikeError) {
    return res.status(error.status).json({ message: error.message, error: error.message, ...(error.extra || {}) });
  }
  console.error(error);
  return res.status(500).json({ error: mensagemPadrao });
};

// Descobrir: POST /api/curtir/:usuarioId (formato de resposta mantido).
const curtirPerfil = async (req, res) => {
  try {
    const r = await likes.registrarInteracao({
      db, io: req.app.get('socketio'), fromId: req.user.id, toId: req.params.usuarioId, type: 'like', source: 'discovery',
    });
    // conversationId (só com match): o app abre o chat direto do "É um Match!".
    const conversationId = r.isMatch ? r.conversationId || null : null;
    if (r.repetida) {
      return res.status(200).json({ message: "Você já curtiu este perfil.", ja_curtiu: true, match: r.isMatch, data: r.isMatch || null, conversationId });
    }
    return res.status(201).json({ message: "Interação registrada!", match: r.isMatch, data: r.isMatch || null, conversationId });
  } catch (error) {
    return responderErro(res, error, "Erro ao processar curtida.");
  }
};

// POST /api/interactions { targetUserId, type: 'like'|'pass'|'super_like', isSuper, source, communityId }
// Super Match (★): isSuper: true (ou type 'super_like'). Máximo 2 a cada 24h → 429.
const interagir = async (req, res) => {
  const { targetUserId, source, communityId } = req.body || {};
  const tipoPedido = (req.body || {}).type || 'like';
  const isSuper = tipoPedido === 'super_like' || req.body?.isSuper === true;
  const type = tipoPedido === 'super_like' ? 'like' : tipoPedido;
  try {
    const r = await likes.registrarInteracao({
      db, io: req.app.get('socketio'), fromId: req.user.id, toId: targetUserId, type, source, communityId, isSuper,
    });
    if (type === 'pass') return res.status(r.repetida ? 200 : 201).json({ matched: false, status: 'passed' });
    const extra = r.isSuper ? { isSuper: true, superQuota: r.superQuota } : {};
    if (r.isMatch) {
      return res.status(r.repetida ? 200 : 201).json({
        matched: true,
        status: 'matched',
        match: { id: r.matchId, conversationId: r.conversationId, isSuperMatch: Boolean(r.isSuperMatch) },
        conversationId: r.conversationId,
        isSuperMatch: Boolean(r.isSuperMatch),
        ...extra,
      });
    }
    return res.status(r.repetida ? 200 : 201).json({ matched: false, status: 'liked_by_me', ...extra });
  } catch (error) {
    return responderErro(res, error, "Erro ao registrar a interação.");
  }
};

// GET /api/interactions/super-like-quota — { limit: 2, used, remaining, nextResetAt }.
const cotaSuper = async (req, res) => {
  try {
    return res.status(200).json(await likes.cotaSuperMatch({ db, userId: req.user.id }));
  } catch (error) {
    return responderErro(res, error, "Erro ao consultar os Super Matches.");
  }
};

// GET /api/interactions/received — "Quem curtiu você".
const recebidas = async (req, res) => {
  try {
    return res.status(200).json(await likes.curtidasRecebidas({ db, userId: req.user.id }));
  } catch (error) {
    return responderErro(res, error, "Erro ao buscar as curtidas recebidas.");
  }
};

const passarPerfil = async (req, res) => {
  const from_user_id = req.user.id;
  const to_user_id = req.params.usuarioId;

  try {
    const invalido = await validarAlvo(from_user_id, to_user_id, { acao: 'passar' });
    if (invalido) return res.status(invalido.status).json(invalido.body);

    const jaPassou = await comTravaDoPar(from_user_id, to_user_id, async (transaction) => {
      // Idempotente: um "passar" repetido não duplica a linha.
      const existente = await Interaction.findOne({
        where: { from_user_id, to_user_id, type: 'pass' },
        transaction,
      });
      if (existente) return true;
      await Interaction.create({ from_user_id, to_user_id, type: 'pass' }, { transaction });
      return false;
    });

    if (jaPassou) {
      return res.status(200).json({ message: "Perfil já passado.", ja_passou: true, match: false });
    }
    return res.status(201).json({
      message: "Interação registrada (pass)!",
      match: false
    });

  } catch (error) {
    console.error("Erro na T035:", error);
    return res.status(500).json({ error: "Erro ao processar 'passar'." });
  }
};

// ─── T034 — Desfazer (undo) da última interação ─────────────────────────────
// Remove o último like/pass registrado por mim contra um perfil. Se a
// interação desfeita era um 'like' e originou um match, o match (e a conversa
// vazia vinculada) também é removido — nunca apagamos conversas com mensagens,
// para não destruir histórico do usuário.
const desfazerInteracao = async (req, res) => {
  const from_user_id = req.user.id;
  const to_user_id = req.params.usuarioId;

  try {
    if (!isUuid(to_user_id)) {
      return res.status(400).json({ message: "Identificador de usuário inválido." });
    }
    if (from_user_id === to_user_id) {
      return res.status(400).json({ message: "Você não pode desfazer uma interação consigo mesmo." });
    }

    // Última interação registrada por mim contra esse perfil (like ou pass).
    const ultima = await Interaction.findOne({
      where: { from_user_id, to_user_id },
      order: [['created_at', 'DESC']],
    });

    if (!ultima) {
      return res.status(404).json({ message: "Nenhuma interação para desfazer." });
    }

    const tipo = ultima.type;
    await ultima.destroy();

    let match_removido = false;
    if (tipo === 'like') {
      const match = await Match.findOne({
        where: {
          [Op.or]: [
            { user1_id: from_user_id, user2_id: to_user_id },
            { user1_id: to_user_id, user2_id: from_user_id },
          ]
        }
      });

      if (match) {
        const conversa = await Conversation.findOne({ where: { match_id: match.id } });
        const temMensagens = conversa
          ? await Message.count({ where: { conversation_id: conversa.id } })
          : 0;

        // Só remove o match se a conversa (quando existe) estiver vazia.
        if (!conversa || temMensagens === 0) {
          if (conversa) await conversa.destroy();
          await match.destroy();
          match_removido = true;
        }
      }
    }

    return res.status(200).json({
      message: "Interação desfeita!",
      tipo,
      match_removido,
    });

  } catch (error) {
    console.error("Erro na T034 (desfazer):", error);
    return res.status(500).json({ error: "Erro ao desfazer a interação." });
  }
};

module.exports = { curtirPerfil, passarPerfil, desfazerInteracao, interagir, recebidas, cotaSuper };