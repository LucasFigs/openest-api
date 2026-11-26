// Curtidas: regra única para o Descobrir (/curtir/:id) e para a comunidade
// (POST /interactions). Também monta a lista "Quem curtiu você" e o status da
// relação comigo usado no perfil de um membro.
//
//   • curtida recíproca  → cria Match + Conversation e avisa os dois (new_match);
//   • curtida de um lado → avisa quem foi curtido em tempo real (new_like_received).
const { Op } = require('sequelize');
const { comTravaDoPar } = require('./pairLock');
const { notifyNewMatch } = require('./notificationService');
const { buildPublicProfile, PUBLIC_PROFILE_ATTRIBUTES } = require('./publicProfile');
const { userRoom } = require('../utils/rooms');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const isId = (v) => /^\d{1,9}$/.test(String(v ?? '')) && Number(v) > 0;
const SOURCES = ['discovery', 'community'];
const fotoReal = (url) => (url && !/ui-avatars\.com/i.test(url) ? url : null);

class LikeError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra; // campos a mais na resposta (ex.: nextResetAt do 429)
  }
}
const falha = (status, message, extra) => { throw new LikeError(status, message, extra); };

// ── Super Match (★) ────────────────────────────────────────────────────────
// Até 2 a cada 24h, em janela deslizante: cada Super Match "volta" 24h depois
// de enviado. nextResetAt = quando o mais antigo da janela sai dela.
const SUPER_LIMITE = 2;
const SUPER_JANELA_MS = 24 * 60 * 60 * 1000;
const MSG_LIMITE_SUPER = 'Limite de 2 Super Matches atingido. Tente novamente após o tempo de recarga.';

async function cotaSuperMatch({ db, userId, agora = new Date(), transaction }) {
  const desde = new Date(agora.getTime() - SUPER_JANELA_MS);
  const enviados = await db.Interaction.findAll({
    where: { from_user_id: userId, type: 'like', is_super: true, createdAt: { [Op.gte]: desde } },
    attributes: ['createdAt'],
    order: [['createdAt', 'ASC']],
    transaction,
  });
  const used = enviados.length;
  const maisAntigo = enviados[0]?.createdAt;
  return {
    limit: SUPER_LIMITE,
    used,
    remaining: Math.max(0, SUPER_LIMITE - used),
    nextResetAt: used && maisAntigo ? new Date(new Date(maisAntigo).getTime() + SUPER_JANELA_MS).toISOString() : null,
  };
}

const parDe = (a, b) => ({
  [Op.or]: [
    { user1_id: a, user2_id: b },
    { user1_id: b, user2_id: a },
  ],
});

async function validarAlvo(db, fromId, toId, acao) {
  if (!isUuid(toId)) falha(400, 'Identificador de usuário inválido.');
  if (String(fromId) === String(toId)) falha(400, `Você não pode ${acao} a si mesmo.`);
  const alvo = await db.User.findByPk(toId, { attributes: ['id', 'is_banned'] });
  if (!alvo || alvo.is_banned) falha(404, 'Usuário não encontrado.');
}

// Comunidade de origem: só vale se quem curte participa dela (senão, sem selo).
async function comunidadeDeOrigem(db, fromId, communityId) {
  if (!isId(communityId) || !db.CommunityMember) return null;
  const membro = await db.CommunityMember.findOne({
    where: { community_id: Number(communityId), user_id: fromId, status: 'active' },
    include: [{ model: db.Community, as: 'community', attributes: ['id', 'name'] }],
  });
  return membro?.community ? { id: membro.community.id, name: membro.community.name } : null;
}

// Match se a curtida for recíproca (dentro da trava do par). `novo` só quando
// o match acabou de nascer (para avisar depois do commit).
async function checarMatch(db, a, b, transaction) {
  const volta = await db.Interaction.findOne({ where: { from_user_id: b, to_user_id: a, type: 'like' }, transaction });
  if (!volta) return { isMatch: false, novo: null, conversationId: null, isSuperMatch: false };
  // Super Match se QUALQUER um dos dois lados mandou ★ (quem envia ou quem recebe).
  const ida = await db.Interaction.findOne({ where: { from_user_id: a, to_user_id: b, type: 'like' }, attributes: ['is_super'], transaction });
  const isSuperMatch = Boolean(volta.is_super || ida?.is_super);
  const existente = await db.Match.findOne({ where: parDe(a, b), transaction });
  if (existente) {
    const conversa = await db.Conversation.findOne({ where: { match_id: existente.id }, attributes: ['id'], transaction });
    return { isMatch: true, novo: null, matchId: existente.id, conversationId: conversa?.id || null, isSuperMatch };
  }
  const match = await db.Match.create({ user1_id: a, user2_id: b }, { transaction });
  const conversa = await db.Conversation.create({ match_id: match.id }, { transaction });
  return { isMatch: true, novo: { matchId: match.id, conversationId: conversa.id }, matchId: match.id, conversationId: conversa.id, isSuperMatch };
}

// Uma curtida recebida está PENDENTE enquanto eu não respondi a ela: não há
// match, não curti a pessoa e não a passei DEPOIS da curtida. Um "passar"
// antigo (ex.: no Descobrir) não esconde uma curtida nova feita depois
// (ex.: pela comunidade).
const respondeuDepois = (resposta, curtida) =>
  resposta.type === 'like' || new Date(resposta.createdAt || resposta.created_at) >= new Date(curtida.createdAt || curtida.created_at);

// Marca uma interação como "agora" (repetir passar/curtir renova a resposta).
async function renovar(db, interacao, extra, transaction) {
  await db.sequelize.query(
    'UPDATE interactions SET created_at = NOW(), updated_at = NOW(), source = COALESCE(:source, source), community_id = :communityId WHERE id = :id',
    { replacements: { id: interacao.id, source: extra.source || null, communityId: extra.communityId || null }, transaction }
  );
}

// Quantas curtidas aguardam resposta (badge "Quem curtiu você").
async function contarRecebidas(db, userId) {
  const [linha] = await db.sequelize.query(
    `SELECT COUNT(DISTINCT i.from_user_id)::int AS total
       FROM interactions i
       JOIN "Users" u ON u.id = i.from_user_id AND COALESCE(u.is_banned, false) = false AND u.deleted_at IS NULL
      WHERE i.to_user_id = :userId AND i.type = 'like'
        AND NOT EXISTS (SELECT 1 FROM interactions r WHERE r.from_user_id = :userId AND r.to_user_id = i.from_user_id
                          AND (r.type = 'like' OR r.created_at >= i.created_at))
        AND NOT EXISTS (SELECT 1 FROM matches m WHERE (m.user1_id = :userId AND m.user2_id = i.from_user_id)
                                                 OR (m.user2_id = :userId AND m.user1_id = i.from_user_id))`,
    { replacements: { userId }, type: db.sequelize.QueryTypes.SELECT }
  );
  return linha?.total || 0;
}

// Aviso em tempo real para quem foi curtido (sem match ainda).
async function avisarCurtida({ db, io, fromId, toId, source, comunidade, isSuper = false }) {
  if (!io) return;
  try {
    const [autor, count] = await Promise.all([
      db.User.findByPk(fromId, { attributes: ['id', 'name', 'foto_url'] }),
      contarRecebidas(db, toId),
    ]);
    io.to(userRoom(toId)).emit('new_like_received', {
      fromUser: { id: fromId, name: autor?.name || 'Alguém', avatar: fotoReal(autor?.foto_url) },
      source: source || 'discovery',
      communityId: comunidade?.id || null,
      communityName: comunidade?.name || null,
      isSuper: Boolean(isSuper),
      count,
    });
  } catch (error) {
    console.error('❌ Erro ao avisar curtida:', error.message || error);
  }
}

// Curtir ou passar. Idempotente: repetir não grava outra linha nem avisa de
// novo — exceto quando a outra pessoa me passou depois da minha curtida:
// curtir de novo renova a curtida (volta para o "Quem curtiu você" dela).
async function registrarInteracao({ db, io, fromId, toId, type = 'like', source, communityId, isSuper = false, agora = new Date() }) {
  if (!['like', 'pass'].includes(type)) falha(400, "O tipo precisa ser 'like' ou 'pass'.");
  const superMatch = type === 'like' && isSuper === true;
  await validarAlvo(db, fromId, toId, type === 'like' ? 'curtir' : 'passar');
  const origem = SOURCES.includes(source) ? source : (communityId ? 'community' : 'discovery');
  const comunidade = origem === 'community' ? await comunidadeDeOrigem(db, fromId, communityId) : null;

  const resultado = await comTravaDoPar(fromId, toId, async (transaction) => {
    const existente = await db.Interaction.findOne({ where: { from_user_id: fromId, to_user_id: toId, type }, transaction });
    const passouDepois = existente && type === 'like'
      ? await db.Interaction.findOne({
        where: { from_user_id: toId, to_user_id: fromId, type: 'pass', createdAt: { [Op.gte]: existente.createdAt } },
        transaction,
      })
      : null;

    // ★ novo gasta cota: curtida nova, curtida comum virando ★, ou ★ de novo
    // depois de ser passado. Repetir um ★ que já vale não gasta.
    const superNovo = superMatch && (!existente || !existente.is_super || Boolean(passouDepois));
    if (superNovo) {
      // A trava acima é do PAR; ★ para pessoas diferentes rodavam em paralelo,
      // todos viam a cota livre e gravavam (até 5 de uma vez). Esta trava é do
      // USUÁRIO: um ★ por vez conta e grava; o próximo já vê o anterior.
      // (Ordem fixa par → usuário em todo lugar: sem risco de deadlock.)
      await db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:chave))', {
        replacements: { chave: `super:${fromId}` },
        transaction,
      });
      const cota = await cotaSuperMatch({ db, userId: fromId, agora, transaction });
      if (cota.remaining <= 0) falha(429, MSG_LIMITE_SUPER, { nextResetAt: cota.nextResetAt, superQuota: cota });
    }

    let repetida = Boolean(existente);
    if (!existente) {
      await db.Interaction.create({
        from_user_id: fromId, to_user_id: toId, type, source: origem, community_id: comunidade?.id || null, is_super: superMatch,
      }, { transaction });
    } else if (type === 'pass') {
      // Passar de novo vale como resposta nova (tira a curtida mais recente da lista).
      await renovar(db, existente, { source: origem, communityId: comunidade?.id || null }, transaction);
    } else if (superNovo || passouDepois) {
      // Curtida renovada (agora conta na janela de 24h e volta ao topo da lista dela).
      if (superNovo) await db.Interaction.update({ is_super: true }, { where: { id: existente.id }, transaction });
      await renovar(db, existente, { source: origem, communityId: comunidade?.id || null }, transaction);
      repetida = false;
    }
    if (type === 'pass') return { repetida, isMatch: false, novo: null, isSuperMatch: false };
    return { repetida, ...(await checarMatch(db, fromId, toId, transaction)) };
  });

  if (type === 'like') {
    if (resultado.novo) {
      notifyNewMatch({ io, matchId: resultado.novo.matchId, conversationId: resultado.novo.conversationId, likerId: fromId, likedId: toId });
    } else if (!resultado.isMatch && !resultado.repetida) {
      // Sem await: o aviso nunca atrasa nem quebra a curtida.
      avisarCurtida({ db, io, fromId, toId, source: origem, comunidade, isSuper: superMatch });
    }
  }
  const superQuota = superMatch ? await cotaSuperMatch({ db, userId: fromId, agora }) : undefined;
  return { ...resultado, isSuper: superMatch, superQuota, source: origem, community: comunidade };
}

// Status da relação entre mim e outra pessoa.
async function relacaoCom(db, meId, outroId) {
  const match = await db.Match.findOne({ where: parDe(meId, outroId), attributes: ['id'] });
  if (match) {
    const conversa = await db.Conversation.findOne({ where: { match_id: match.id }, attributes: ['id'] });
    return { relationshipWithMe: 'matched', conversationId: conversa?.id || null, matchId: match.id };
  }
  const [minha, dela] = await Promise.all([
    db.Interaction.findOne({ where: { from_user_id: meId, to_user_id: outroId, type: 'like' }, attributes: ['id'] }),
    db.Interaction.findOne({ where: { from_user_id: outroId, to_user_id: meId, type: 'like' }, attributes: ['id'] }),
  ]);
  if (minha) return { relationshipWithMe: 'liked_by_me', conversationId: null, matchId: null };
  if (dela) return { relationshipWithMe: 'liked_me', conversationId: null, matchId: null };
  return { relationshipWithMe: 'none', conversationId: null, matchId: null };
}

// Comunidades (ativas) em comum entre mim e outra pessoa.
async function comunidadesEmComum(db, meId, outroIds) {
  const ids = [].concat(outroIds).filter(Boolean);
  const porUsuario = new Map(ids.map((id) => [String(id), []]));
  if (!db.CommunityMember || !ids.length) return porUsuario;
  const minhas = await db.CommunityMember.findAll({ where: { user_id: meId, status: 'active' }, attributes: ['community_id'] });
  if (!minhas.length) return porUsuario;
  const linhas = await db.CommunityMember.findAll({
    where: { user_id: ids, status: 'active', community_id: minhas.map((m) => m.community_id) },
    include: [{ model: db.Community, as: 'community', attributes: ['id', 'name'] }],
    order: [['created_at', 'ASC']],
  });
  for (const l of linhas) {
    if (l.community) porUsuario.get(String(l.user_id))?.push({ id: l.community.id, name: l.community.name });
  }
  return porUsuario;
}

// Perfil completo de um membro + relação comigo (GET /users/:id).
async function perfilComRelacao({ db, meId, userId }) {
  if (!isUuid(userId)) falha(400, 'Identificador de usuário inválido.');
  const user = await db.User.findByPk(userId, { attributes: [...PUBLIC_PROFILE_ATTRIBUTES, 'is_banned'] });
  if (!user || user.is_banned) falha(404, 'Usuário não encontrado.');
  const perfil = buildPublicProfile(user);
  const ehEu = String(meId) === String(userId);
  const [relacao, comuns] = await Promise.all([
    ehEu ? { relationshipWithMe: 'self', conversationId: null, matchId: null } : relacaoCom(db, meId, userId),
    ehEu ? new Map() : comunidadesEmComum(db, meId, [userId]),
  ]);
  return {
    ...perfil,
    avatar: perfil.photos[0] || null,
    partner: null, // não há vínculo de casal entre contas: um perfil "Casal" é uma conta só
    commonCommunities: comuns.get(String(userId)) || [],
    ...relacao,
  };
}

// "Quem curtiu você": curtidas recebidas que ainda não respondi (nem match).
async function curtidasRecebidas({ db, userId }) {
  const curtidas = await db.Interaction.findAll({
    where: { to_user_id: userId, type: 'like' },
    include: [
      { model: db.User, as: 'sender', attributes: [...PUBLIC_PROFILE_ATTRIBUTES, 'is_banned'], required: true },
      ...(db.Community ? [{ model: db.Community, as: 'community', attributes: ['id', 'name'], required: false }] : []),
    ],
    order: [['created_at', 'DESC']],
  });
  const autores = [...new Set(curtidas.map((c) => String(c.from_user_id)))];
  if (!autores.length) return { count: 0, likes: [] };

  const [respondidas, matches] = await Promise.all([
    db.Interaction.findAll({ where: { from_user_id: userId, to_user_id: autores }, attributes: ['to_user_id', 'type', 'createdAt'] }),
    db.Match.findAll({
      where: { [Op.or]: [{ user1_id: userId, user2_id: autores }, { user2_id: userId, user1_id: autores }] },
      attributes: ['user1_id', 'user2_id'],
    }),
  ]);
  const comMatch = new Set(matches.map((m) => String(String(m.user1_id) === String(userId) ? m.user2_id : m.user1_id)));
  const respondi = (c) => respondidas.some((r) => String(r.to_user_id) === String(c.from_user_id) && respondeuDepois(r, c));

  const vistos = new Set();
  const pendentes = curtidas.filter((c) => {
    const id = String(c.from_user_id);
    if (comMatch.has(id) || vistos.has(id) || c.sender?.is_banned || respondi(c)) return false;
    vistos.add(id);
    return true;
  });
  const comuns = await comunidadesEmComum(db, userId, pendentes.map((c) => c.from_user_id));

  const likes = pendentes.map((c) => {
    const perfil = buildPublicProfile(c.sender);
    const emComum = comuns.get(String(c.from_user_id)) || [];
    const comunidade = c.community ? { id: c.community.id, name: c.community.name } : emComum[0] || null;
    return {
      id: perfil.id,
      name: perfil.name,
      age: perfil.age,
      avatar: perfil.photos[0] || null,
      photos: perfil.photos,
      bio: perfil.bio,
      relationship_status: perfil.relationship_status,
      relationship_label: perfil.relationship_label,
      partner: null,
      source: c.source || 'discovery',
      communityId: comunidade?.id || null,
      communityName: comunidade?.name || null,
      liked_at: c.created_at || c.createdAt || null,
      is_super: Boolean(c.is_super),
    };
  });
  // ★ Super Match primeiro (mais recentes no topo), depois as curtidas comuns.
  const porData = (x, y) => new Date(y.liked_at || 0) - new Date(x.liked_at || 0);
  const ordenadas = [...likes.filter((l) => l.is_super).sort(porData), ...likes.filter((l) => !l.is_super).sort(porData)];
  return { count: ordenadas.length, superCount: ordenadas.filter((l) => l.is_super).length, likes: ordenadas };
}

module.exports = {
  LikeError,
  SUPER_LIMITE,
  SUPER_JANELA_MS,
  cotaSuperMatch,
  registrarInteracao,
  relacaoCom,
  perfilComRelacao,
  curtidasRecebidas,
  contarRecebidas,
  comunidadesEmComum,
};
