const db = require('../models');
const { Match, User, Conversation } = db;
const { Op } = require('sequelize');
const { resolverOutroParticipante, mesclarEncontros } = require('../utils/eventos');
const { userRoom, chatRoom } = require('../utils/rooms');
const { confirmadosDosEventos, perfilResumo, communityRoom } = require('../services/communities');
const {
  INVITE_TAG, MEETING_TAG, INVITE_ACCEPTED_TEXT, INVITE_REJECTED_TEXT, INVITE_CANCELED_TEXT, MEETING_CANCELED_TEXT,
  parseMeeting, serializeMessage,
} = require('../services/messageSerializer');

// Eventos de comunidade em que o usuário confirmou presença (e ainda participa).
async function eventosDeComunidadeConfirmados(userId, periodo) {
  if (!db.CommunityEventParticipant) return [];
  const eventoWhere = periodo
    ? { event_date: { [Op.gte]: new Date(periodo.inicio), [Op.lt]: new Date(periodo.fim) } }
    : {};
  const presencas = await db.CommunityEventParticipant.findAll({
    where: { user_id: userId },
    include: [{
      model: db.CommunityEvent,
      as: 'event',
      where: eventoWhere,
      include: [{ model: db.Community, as: 'community', attributes: ['id', 'name', 'avatar_url'] }],
    }],
  });
  const ativas = new Set((await db.CommunityMember.findAll({
    where: { user_id: userId, status: 'active' }, attributes: ['community_id'],
  })).map((m) => m.community_id));

  const validas = presencas
    .filter((p) => p.event && p.event.community && ativas.has(p.event.community_id))
    .sort((a, b) => new Date(a.event.event_date) - new Date(b.event.event_date));
  // Quem confirmou presença em cada evento (avatares e nomes no card).
  const confirmados = await confirmadosDosEventos(db, validas.map((p) => p.event.id));
  return validas
    .map(({ event: e }) => ({
      id: `comm-${e.id}`,
      titulo: e.title,
      data_encontro: e.event_date,
      local: e.location || 'A combinar',
      matchId: null,
      matchName: e.community.name,
      fotos: e.community.avatar_url ? [e.community.avatar_url] : [],
      bio: e.description || '',
      nota: e.description || '',
      tipo: 'comunidade',
      communityId: e.community_id,
      otherUserId: null,
      confirmedUsers: confirmados.get(e.id) || [],
      confirmedCount: (confirmados.get(e.id) || []).length,
    }));
}

// Convites de encontro ainda SEM resposta nas conversas dos meus matches.
// Só isso (e o encontro aceito) aparece em Encontros: dar Match sozinho não
// cria encontro nenhum. Cada conversa entra com o convite mais recente.
async function convitesPendentes(userId, periodo) {
  if (!db.Message) return [];
  const matches = await Match.findAll({
    where: { [Op.or]: [{ user1_id: userId }, { user2_id: userId }] },
    attributes: ['id', 'user1_id', 'user2_id'],
  });
  if (!matches.length) return [];
  const conversas = await Conversation.findAll({ where: { match_id: matches.map((m) => m.id) }, attributes: ['id', 'match_id'] });
  const outroDa = new Map(conversas.map((c) => {
    const m = matches.find((x) => String(x.id) === String(c.match_id));
    return [c.id, String(m.user1_id) === String(userId) ? m.user2_id : m.user1_id];
  }));
  if (!outroDa.size) return [];

  const convites = await db.Message.findAll({
    where: { conversation_id: [...outroDa.keys()], content: { [Op.startsWith]: INVITE_TAG } },
    attributes: ['id', 'conversation_id', 'sender_id', 'content', 'created_at'],
    order: [['created_at', 'DESC']],
  });
  const porConversa = new Map();
  for (const c of convites) if (!porConversa.has(c.conversation_id)) porConversa.set(c.conversation_id, c);
  if (!porConversa.size) return [];

  const ids = [...new Set([...porConversa.keys()].map((id) => String(outroDa.get(id))))];
  const usuarios = await User.findAll({ where: { id: ids }, attributes: ['id', 'name', 'foto_url', 'bio'] });
  const porId = new Map(usuarios.map((u) => [String(u.id), u]));

  return [...porConversa.values()].map((msg) => {
    const dados = parseMeeting(msg.content, INVITE_TAG) || {};
    const quando = dados.scheduled_at ? new Date(dados.scheduled_at) : null;
    const dataValida = quando && !Number.isNaN(quando.getTime());
    if (periodo && dataValida && (quando < new Date(periodo.inicio) || quando >= new Date(periodo.fim))) return null;
    const outroId = String(outroDa.get(msg.conversation_id));
    const outro = porId.get(outroId);
    if (!outro) return null; // conta excluída do outro lado
    const nome = outro?.name || 'Usuário';
    return {
      id: `convite-${msg.id}`,
      titulo: dados.titulo || `Encontro com ${nome}`,
      data_encontro: dataValida ? quando.toISOString() : null,
      local: dados.local || 'A combinar',
      matchId: msg.conversation_id,
      matchName: nome,
      fotos: outro?.foto_url ? [outro.foto_url] : [],
      bio: outro?.bio || '',
      nota: dados.nota || '',
      tipo: 'convite',
      otherUserId: outroId,
      // Quem convidou já confirmou; o outro ainda vai responder no chat.
      confirmation: String(msg.sender_id) === String(userId) ? 'waiting_them' : 'waiting_me',
    };
  }).filter(Boolean);
}

// Encontros 1:1: os dois participantes e quem já confirmou.
//   • 'agendado' → o convite foi aceito: os dois confirmaram;
//   • 'convite'  → quem convidou confirmou; o outro está "aguardando resposta".
async function participantesDosEncontros(userId, encontros) {
  const lista = encontros.filter((e) => e.tipo === 'agendado' || e.tipo === 'convite');
  if (!lista.length) return encontros;
  const ids = [...new Set([userId, ...lista.map((e) => e.otherUserId).filter(Boolean)])];
  const usuarios = await User.findAll({ where: { id: ids }, attributes: ['id', 'name', 'foto_url', 'status_relacionamento', 'gender'] });
  const perfil = new Map(usuarios.map((u) => [String(u.id), perfilResumo(u)]));

  return encontros.map((e) => {
    if (e.tipo !== 'agendado' && e.tipo !== 'convite') return e;
    const eu = perfil.get(String(userId)) || { id: userId, name: 'Você', avatar: null };
    const outro = perfil.get(String(e.otherUserId)) || { id: e.otherUserId, name: e.matchName, avatar: null };
    const confirmation = e.tipo === 'agendado' ? 'confirmed' : e.confirmation;
    const euConfirmei = confirmation === 'confirmed' || confirmation === 'waiting_them';
    const outroConfirmou = confirmation === 'confirmed' || confirmation === 'waiting_me';
    const participants = [
      { ...eu, is_me: true, status: euConfirmei ? 'confirmed' : 'pending' },
      { ...outro, is_me: false, status: outroConfirmou ? 'confirmed' : 'pending' },
    ];
    const confirmedUsers = participants.filter((p) => p.status === 'confirmed');
    return { ...e, otherUser: outro, participants, confirmation, confirmedUsers, confirmedCount: confirmedUsers.length };
  });
}

const meusEncontros = async (req, res) => {
  try {
    const userId = req.user.id;
    const { mes, ano } = req.query;

    let inicioStr, fimStr;

    // Mês/ano que não são números válidos: 400 (antes, "Invalid Date" no
    // toISOString derrubava a rota com 500).
    if ((mes || ano) && !(/^\d{1,2}$/.test(String(mes)) && Number(mes) >= 1 && Number(mes) <= 12 && /^\d{4}$/.test(String(ano)))) {
      return res.status(400).json({ error: 'Informe mes (1 a 12) e ano (AAAA) válidos.' });
    }

    // Filtro rigoroso por Mês e Ano
    if (mes && ano) {
      const inicio = new Date(parseInt(ano), parseInt(mes) - 1, 1);
      const fim    = new Date(parseInt(ano), parseInt(mes), 1);
      inicioStr = inicio.toISOString();
      fimStr = fim.toISOString();
    }

    // Convites enviados no chat que ainda esperam resposta (nunca um match sozinho).
    const convites = await convitesPendentes(userId, mes && ano ? { inicio: inicioStr, fim: fimStr } : null)
      .catch((err) => { console.error('Erro ao buscar convites:', err.message); return []; });

    let eventosAgendados = [];
    try {
      let schedQuery = `
        SELECT se.*
        FROM scheduled_events se
        WHERE (se.created_by = :userId OR se.other_user_id = :userId)
      `;
      const replacements = { userId };

      // Aplica o filtro de datas também aos encontros do chat!
      if (mes && ano) {
        schedQuery += ` AND se.scheduled_at >= :inicio AND se.scheduled_at < :fim`;
        replacements.inicio = inicioStr;
        replacements.fim = fimStr;
      }

      schedQuery += ` ORDER BY se.scheduled_at ASC`;

      const rows = await db.sequelize.query(schedQuery, {
        replacements,
        type: db.sequelize.QueryTypes.SELECT
      });

      eventosAgendados = await Promise.all((rows || []).map(async (e) => {
        // 🔑 Resolve SEMPRE o OUTRO participante (nunca o próprio usuário logado):
        // o criador do convite vê o convidado; o convidado vê o criador.
        const outroUserId = resolverOutroParticipante(e, userId);
        const outroUser = await User.findByPk(outroUserId, { attributes: ['id', 'name', 'foto_url', 'bio'] });
        if (!outroUser) return null; // conta excluída do outro lado
        return {
          id: `sched-${e.id}`, titulo: e.titulo || `Encontro com ${outroUser?.name || 'Usuário'}`,
          data_encontro: e.scheduled_at, local: e.local || 'A combinar', matchId: e.conversation_id || null,
          matchName: outroUser?.name || 'Usuário', fotos: outroUser?.foto_url ? [outroUser.foto_url] : [],
          bio: outroUser?.bio || '', tipo: 'agendado', nota: e.nota || '',
          otherUserId: outroUserId ? String(outroUserId) : null,
        };
      }));
    } catch (_) {}

    // 🔒 Deduplicação por par de usuários: cada pessoa aparece UMA única vez.
    // Um encontro AGENDADO (convite aceito) substitui o convite pendente do par.
    const resultado = mesclarEncontros(convites, eventosAgendados.filter(Boolean));

    // Eventos de comunidade com presença confirmada entram na mesma agenda
    // (tipo 'comunidade', id 'comm-<id>'). Não participam da deduplicação.
    const eventosDeComunidade = await eventosDeComunidadeConfirmados(userId, mes && ano ? { inicio: inicioStr, fim: fimStr } : null)
      .catch((err) => { console.error('Erro ao buscar eventos de comunidade:', err.message); return []; });

    const comParticipantes = await participantesDosEncontros(userId, resultado)
      .catch((err) => { console.error('Erro ao montar participantes:', err.message); return resultado; });

    return res.status(200).json([...comParticipantes, ...eventosDeComunidade]);
  } catch (error) { return res.status(500).json({ error: 'Erro interno ao buscar eventos.' }); }
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const criarEncontro = async (req, res) => {
  try {
    const userId = req.user.id;
    const { conversation_id, other_user_id, titulo, scheduled_at, local, nota } = req.body || {};
    if (!conversation_id || !other_user_id || !scheduled_at) return res.status(400).json({ error: 'Faltam dados obrigatórios.' });

    // Double opt-in: só se marca encontro com quem é Match, NA conversa dos
    // dois. Antes conversation_id/other_user_id vinham do corpo sem conferência:
    // qualquer pessoa logada punha um "Encontro" na agenda de qualquer usuário.
    if (!/^\d{1,10}$/.test(String(conversation_id)) || !UUID_RE.test(String(other_user_id))) {
      return res.status(400).json({ error: 'Conversa ou pessoa inválida.' });
    }
    if (String(other_user_id) === String(userId)) {
      return res.status(400).json({ error: 'Não dá para marcar um encontro consigo mesmo.' });
    }
    const quando = new Date(scheduled_at);
    if (Number.isNaN(quando.getTime())) return res.status(400).json({ error: 'Data do encontro inválida.' });
    const conversa = await Conversation.findByPk(Number(conversation_id), { attributes: ['id', 'match_id'] });
    const matchDoPar = conversa
      ? await Match.findOne({
        where: {
          id: conversa.match_id,
          [Op.or]: [
            { user1_id: userId, user2_id: other_user_id },
            { user1_id: other_user_id, user2_id: userId },
          ],
        },
        attributes: ['id'],
      })
      : null;
    if (!matchDoPar) return res.status(403).json({ error: 'Você só pode marcar encontros com seus Matches, pela conversa de vocês.' });

    await db.sequelize.query(`
      CREATE TABLE IF NOT EXISTS scheduled_events (
        id SERIAL PRIMARY KEY, created_by UUID NOT NULL, other_user_id UUID NOT NULL,
        conversation_id INTEGER, titulo VARCHAR(255), scheduled_at TIMESTAMPTZ NOT NULL,
        local VARCHAR(255), nota TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // 🔒 Trava anti-duplicação: um par de usuários tem no máximo UM encontro
    // agendado ativo. Antes de inserir, remove qualquer agendamento anterior
    // entre as mesmas duas pessoas (em qualquer direção) — isso evita cards
    // duplicados caso o convite seja aceito/reenviado mais de uma vez.
    await db.sequelize.query(
      `DELETE FROM scheduled_events
        WHERE (created_by = :userId AND other_user_id = :other_user_id)
           OR (created_by = :other_user_id AND other_user_id = :userId)`,
      {
        replacements: { userId, other_user_id },
        type: db.sequelize.QueryTypes.DELETE,
      }
    );

    const [result] = await db.sequelize.query(
      `INSERT INTO scheduled_events (created_by, other_user_id, conversation_id, titulo, scheduled_at, local, nota)
       VALUES (:userId, :other_user_id, :conversation_id, :titulo, :scheduled_at, :local, :nota) RETURNING *`,
      {
        replacements: {
          userId, other_user_id, conversation_id: Number(conversation_id),
          titulo: String(titulo || 'Encontro pelo Openest').slice(0, 255), scheduled_at: quando,
          local: String(local || 'A combinar').slice(0, 255), nota: String(nota || '').slice(0, 2000),
        },
        type: db.sequelize.QueryTypes.INSERT,
      }
    );

    const outroUser = await User.findByPk(other_user_id, { attributes: ['name', 'foto_url'] });
    return res.status(201).json({
      id: `sched-${result[0]?.id}`, titulo: result[0]?.titulo, data_encontro: result[0]?.scheduled_at,
      local: result[0]?.local, matchId: conversation_id, matchName: outroUser?.name || 'Usuário',
      fotos: outroUser?.foto_url ? [outroUser.foto_url] : [], bio: '', tipo: 'agendado', nota: result[0]?.nota
    });
  } catch (error) { return res.status(500).json({ error: 'Erro interno ao criar evento.' }); }
};

// "Desistir" de um encontro (tela Encontros). Cada card encerra SÓ o que é
// dele — nunca o Match, a conversa 1:1 nem as curtidas do par:
//   • 'comm-<id>'    evento de comunidade → só a MINHA presença (a
//                    participação na comunidade continua);
//   • 'convite-<id>' convite pendente     → quem convidou cancela, quem
//                    recebeu recusa;
//   • 'sched-<id>'   encontro marcado     → sai da agenda dos dois e o card
//                    do chat vira "Encontro cancelado".
// Antes, desistir de um encontro marcado também apagava o Match: a conversa
// sumia da aba Conversas e o par perdia o vínculo por causa de um encontro.
//
// Aceita o id em qualquer formato: 'sched-<n>', 'match-<uuid>' (legado), ou
// os ids crus ('3' / '<uuid>') que o mobile antigo enviava sem o prefixo.

async function resolverVinculo(rawId, userId, body = {}) {
  const id = String(rawId == null ? '' : rawId).trim();
  const semPrefixo = id.replace(/^(sched|match)-/, '');
  const pedeMatch = id.startsWith('match-');
  const pedeSched = id.startsWith('sched-') || (!pedeMatch && /^\d+$/.test(semPrefixo));

  // 1) Encontro agendado → descobre o par pelo próprio evento. Só ids que
  // cabem num INTEGER do PostgreSQL (um número enorme virava 500).
  if (pedeSched && semPrefixo) {
    const eventId = /^\d{1,9}$/.test(semPrefixo) ? Number(semPrefixo) : NaN;
    if (Number.isInteger(eventId)) {
      const rows = await db.sequelize.query(
        `SELECT created_by, other_user_id FROM scheduled_events
          WHERE id = :eventId AND (created_by = :userId OR other_user_id = :userId)`,
        { replacements: { eventId, userId }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (rows && rows.length) {
        const ev = rows[0];
        const otherUserId = String(ev.created_by) === String(userId) ? ev.other_user_id : ev.created_by;
        return { otherUserId };
      }
    }
  }

  // 2) Match → descobre o par pelo match. O id do match é UUID: qualquer
  // outra coisa (ex.: "xyz") ia direto ao PostgreSQL e virava 500.
  if (!pedeSched && UUID_RE.test(semPrefixo)) {
    const match = await Match.findOne({
      where: {
        id: semPrefixo,
        [Op.or]: [{ user1_id: userId }, { user2_id: userId }],
      },
    });
    if (match) {
      const otherUserId = String(match.user1_id) === String(userId) ? match.user2_id : match.user1_id;
      return { otherUserId };
    }
  }

  // 3) Último recurso: o cliente pode mandar com quem é o encontro.
  const hint = body.other_user_id || body.otherUserId;
  if (hint && UUID_RE.test(String(hint))) return { otherUserId: hint };

  return null;
}

// Conversa 1:1 do par (a do Match deles), para atualizar o card do chat.
// Vem sempre do Match — nunca do conversation_id guardado no encontro, que
// em linhas antigas não era conferido.
async function conversaDoPar(userId, otherUserId) {
  const match = await Match.findOne({
    where: {
      [Op.or]: [
        { user1_id: userId, user2_id: otherUserId },
        { user1_id: otherUserId, user2_id: userId },
      ],
    },
    attributes: ['id'],
  });
  if (!match) return null;
  const conversa = await Conversation.findOne({ where: { match_id: match.id }, attributes: ['id'] });
  return conversa ? conversa.id : null;
}

// Card "Encontro marcado" do chat que corresponde ao encontro desmarcado: o
// de mesma data (aceitar um convite grava o card e o encontro com o mesmo
// scheduled_at). Sem nenhum de mesma data, só um card antigo SEM data (o
// "✅ Convite Aceite!" de antes) pode ser o dele — um card com OUTRA data é
// de outro encontro e fica como está.
async function cardDoEncontro(conversationId, horarios) {
  if (!db.Message || conversationId == null) return null;
  const cards = await db.Message.findAll({
    where: {
      conversation_id: conversationId,
      [Op.or]: [{ content: { [Op.startsWith]: MEETING_TAG } }, { content: INVITE_ACCEPTED_TEXT }],
    },
    order: [['created_at', 'DESC'], ['id', 'DESC']],
  });
  const alvos = new Set(horarios.map((h) => new Date(h).getTime()).filter((t) => !Number.isNaN(t)));
  const quando = (msg) => {
    const dados = parseMeeting(msg.content, MEETING_TAG);
    const t = dados?.scheduled_at ? new Date(dados.scheduled_at).getTime() : NaN;
    return Number.isNaN(t) ? null : t;
  };
  return cards.find((m) => alvos.has(quando(m))) || cards.find((m) => quando(m) === null) || null;
}

// Encontro marcado: tira da agenda dos dois e marca o card do chat como
// "Encontro cancelado". O Match, a conversa e as curtidas ficam intactos.
async function desmarcarEncontro(req, res, userId, otherUserId) {
  const doPar = await db.sequelize.query(
    `SELECT id, scheduled_at FROM scheduled_events
      WHERE (created_by = :userId AND other_user_id = :otherUserId)
         OR (created_by = :otherUserId AND other_user_id = :userId)`,
    { replacements: { userId, otherUserId }, type: db.sequelize.QueryTypes.SELECT }
  ).catch(() => []);
  // Nada marcado entre os dois (ex.: o outro lado já desmarcou): 404, sem
  // mexer em mais nada.
  if (!doPar.length) return res.status(404).json({ error: 'Este encontro já foi cancelado ou não existe mais.' });

  // TODOS os encontros do par (o par tem no máximo um ativo; apagar todos
  // garante que nenhum card volte no refresh).
  await db.sequelize.query(
    'DELETE FROM scheduled_events WHERE id IN (:ids)',
    { replacements: { ids: doPar.map((e) => e.id) }, type: db.sequelize.QueryTypes.DELETE }
  );

  const conversationId = await conversaDoPar(userId, otherUserId);
  const card = await cardDoEncontro(conversationId, doPar.map((e) => e.scheduled_at));
  if (card) await card.update({ content: MEETING_CANCELED_TEXT });

  try {
    const io = req.app.get('socketio');
    if (io) {
      if (card) {
        const publica = serializeMessage(card);
        io.to(chatRoom(conversationId)).emit('invite_updated', {
          messageId: card.id, eventId: card.id, status: 'cancelado', content: publica.content, meeting: null,
        });
      }
      // Os dois lados (todas as telas abertas) tiram o card de Encontros.
      const aviso = { by: userId, tipo: 'agendado', conversation_id: conversationId, message_id: card ? card.id : null, match_kept: true };
      io.to(userRoom(userId)).emit('encontro_cancelado', { ...aviso, other_user_id: otherUserId });
      io.to(userRoom(otherUserId)).emit('encontro_cancelado', { ...aviso, other_user_id: userId });
    }
  } catch (socketError) {
    console.error('Erro ao emitir encontro_cancelado:', socketError.message);
  }

  return res.status(200).json({
    success: true,
    tipo: 'agendado',
    status: 'cancelado',
    message: 'Encontro cancelado. O match e a conversa continuam.',
    other_user_id: otherUserId,
    conversation_id: conversationId,
    message_id: card ? card.id : null,
    removidos: doPar.length,
  });
}

const cancelarEvento = async (req, res) => {
  try {
    const userId = req.user.id;

    // Evento de comunidade ('comm-<id>'): "Desistir" só cancela a MINHA
    // presença — o evento continua para os outros participantes, e a
    // participação na comunidade e os Matches não mudam.
    const comunidade = /^comm-(\d{1,9})$/.exec(String(req.params.id || ''));
    if (comunidade) {
      const eventId = Number(comunidade[1]);
      const removidas = db.CommunityEventParticipant
        ? await db.CommunityEventParticipant.destroy({ where: { event_id: eventId, user_id: userId } })
        : 0;
      if (!removidas) return res.status(404).json({ error: 'Encontro não encontrado.' });
      // Quem está com a comunidade aberta vê a contagem de "Quem vai" mudar
      // (o mesmo aviso do RSVP pela tela da comunidade).
      try {
        const io = req.app.get('socketio');
        const evento = io && db.CommunityEvent ? await db.CommunityEvent.findByPk(eventId, { attributes: ['id', 'community_id'] }) : null;
        if (evento) {
          const goingCount = await db.CommunityEventParticipant.count({ where: { event_id: evento.id } });
          io.to(communityRoom(evento.community_id)).emit('community_event_updated', {
            community_id: evento.community_id, event_id: evento.id, going_count: goingCount,
          });
        }
      } catch (socketError) {
        console.error('Erro ao avisar a presença cancelada:', socketError.message);
      }
      return res.status(200).json({ success: true, message: 'Presença cancelada.', tipo: 'comunidade' });
    }

    // Convite pendente ('convite-<mensagem>'): "Desistir" só encerra o CONVITE.
    // Quem convidou cancela; quem recebeu recusa. O Match continua.
    const convite = /^convite-(\d{1,9})$/.exec(String(req.params.id || ''));
    if (convite) {
      const msg = db.Message ? await db.Message.findByPk(Number(convite[1])) : null;
      const conversa = msg ? await Conversation.findByPk(msg.conversation_id, { attributes: ['id', 'match_id'] }) : null;
      const match = conversa ? await Match.findByPk(conversa.match_id, { attributes: ['user1_id', 'user2_id'] }) : null;
      const participa = match && [String(match.user1_id), String(match.user2_id)].includes(String(userId));
      if (!participa || !String(msg.content || '').startsWith(INVITE_TAG)) {
        return res.status(404).json({ error: 'Encontro não encontrado.' });
      }
      const fuiEu = String(msg.sender_id) === String(userId);
      await msg.update({ content: fuiEu ? INVITE_CANCELED_TEXT : INVITE_REJECTED_TEXT });
      try {
        const io = req.app.get('socketio');
        if (io) {
          const publica = serializeMessage(msg);
          io.to(chatRoom(msg.conversation_id)).emit('invite_updated', {
            messageId: msg.id, eventId: msg.id, status: fuiEu ? 'cancelado' : 'recusado', content: publica.content, meeting: null,
          });
          const outroId = String(match.user1_id) === String(userId) ? match.user2_id : match.user1_id;
          const aviso = { by: userId, tipo: 'convite', conversation_id: msg.conversation_id, message_id: msg.id, match_kept: true };
          io.to(userRoom(userId)).emit('encontro_cancelado', { ...aviso, other_user_id: outroId });
          io.to(userRoom(outroId)).emit('encontro_cancelado', { ...aviso, other_user_id: userId });
        }
      } catch (socketError) {
        console.error('Erro ao avisar o convite cancelado:', socketError.message);
      }
      return res.status(200).json({ success: true, tipo: 'convite', status: fuiEu ? 'cancelado' : 'recusado' });
    }

    // Encontro marcado ('sched-<n>', ou 'match-<uuid>' legado): descobre o
    // par — só quem participa do encontro chega até aqui — e desmarca.
    const vinculo = await resolverVinculo(req.params.id, userId, req.body || {});
    if (!vinculo || !vinculo.otherUserId || String(vinculo.otherUserId) === String(userId)) {
      return res.status(404).json({ error: 'Encontro não encontrado.' });
    }
    return await desmarcarEncontro(req, res, userId, vinculo.otherUserId);
  } catch (error) {
    console.error('Erro ao cancelar:', error);
    return res.status(500).json({ error: 'Erro ao cancelar evento.' });
  }
};

module.exports = { meusEncontros, criarEncontro, cancelarEvento };