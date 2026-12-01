// Regras das Comunidades, usadas pelas rotas REST e pelo Socket.IO.
//
// Permissões:
//   • ler/escrever num subgrupo: membro ATIVO da comunidade e do subgrupo;
//   • canal de Avisos (is_announcement): só administradores escrevem;
//   • adicionar Matches: administradores sempre; membros só em comunidade
//     aberta. Cada pessoa adicionada precisa ter Match com QUEM adiciona;
//   • criar subgrupos, aprovar entradas e editar a comunidade: administradores.
//
// Tempo real (salas):
//   community_<id>        quem está com o hub da comunidade aberto
//   community_group_<id>  quem está com o chat do subgrupo aberto
//   user:<id>             sala pessoal (avisos de "você foi adicionado")
const { Op } = require('sequelize');
const { CATEGORIES, PRIVACIES } = require('../models/community');
const { rotuloDoFormato, fotosDoPerfil } = require('./publicProfile');
const { userRoom } = require('../utils/rooms');

const communityRoom = (id) => `community_${id}`;
const groupRoom = (id) => `community_group_${id}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const isId = (v) => /^\d{1,9}$/.test(String(v ?? '')) && Number(v) > 0;

const MAX_ADD_PER_REQUEST = 50;
const MAX_MESSAGE = 4000;
const ANNOUNCEMENT_GROUP = 'Avisos';
const GENERAL_GROUP = 'Geral';
const ONLY_ADMINS_MESSAGE = 'Apenas administradores podem enviar mensagens neste canal.';

class CommunityError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
const falha = (status, message, extra) => { throw new CommunityError(status, message, extra); };

const texto = (v) => (typeof v === 'string' ? v.trim() : '');
const plain = (m) => (m && typeof m.get === 'function' ? m.get({ plain: true }) : m);
const fotoReal = (url) => (url && !/ui-avatars\.com/i.test(url) ? url : null);

// "Maria", "Maria e João", "Ana, Bia e Caio", "Ana, Bia, Caio e mais 2 pessoas".
function juntarNomes(nomes) {
  const lista = nomes.filter(Boolean);
  if (lista.length <= 1) return lista[0] || '';
  if (lista.length > 4) return `${lista.slice(0, 3).join(', ')} e mais ${lista.length - 3} pessoas`;
  return `${lista.slice(0, -1).join(', ')} e ${lista[lista.length - 1]}`;
}
function fraseAdicionados(nomes) {
  if (nomes.length === 1) return `${nomes[0]} agora faz parte da comunidade`;
  return `${juntarNomes(nomes)} foram adicionados à comunidade`;
}

// Resumo público de um perfil (lista de Matches, membros, remetente).
function perfilResumo(user) {
  const u = plain(user);
  if (!u) return null;
  return {
    id: u.id,
    name: u.name || 'Usuário',
    avatar: fotoReal(u.foto_url),
    relationship_status: u.status_relacionamento || null,
    relationship_label: rotuloDoFormato(u.status_relacionamento),
    gender: u.gender || null,
  };
}
const PERFIL_ATTRS = ['id', 'name', 'foto_url', 'status_relacionamento', 'gender'];

// ── Mensagens ──────────────────────────────────────────────────────────────
function tipoDaMensagem(m) {
  if (m.is_system) return 'system';
  if (m.is_view_once) return 'view_once';
  if (m.media_url) return 'image';
  return 'text';
}

function previaTexto(m) {
  switch (tipoDaMensagem(m)) {
    case 'view_once': return 'Foto de visualização única';
    case 'image': return m.caption ? String(m.caption) : 'Foto';
    default: {
      const t = String(m.content || '');
      return t.length > 140 ? `${t.slice(0, 140)}…` : t;
    }
  }
}

// Formato público de uma mensagem. A URL de uma foto de visualização única
// NUNCA vai aqui: só sai ao abrir (abrirVisualizacaoUnica).
function serializarMensagem(mensagem, { abertas } = {}) {
  const m = plain(mensagem);
  const tipo = tipoDaMensagem(m);
  const citada = m.replyTo ? plain(m.replyTo) : null;
  return {
    id: m.id,
    group_id: m.group_id,
    sender_id: m.sender_id || null,
    type: tipo,
    content: tipo === 'text' || tipo === 'system' ? m.content || '' : null,
    media_url: tipo === 'image' ? m.media_url : null,
    caption: m.caption || null,
    is_view_once: !!m.is_view_once,
    is_opened: !!(m.is_view_once && abertas && abertas.has(m.id)),
    is_system: !!m.is_system,
    sender: m.sender ? perfilResumo(m.sender) : null,
    reply_to: citada ? {
      id: citada.id,
      sender_id: citada.sender_id || null,
      sender_name: citada.sender ? citada.sender.name : null,
      type: tipoDaMensagem(citada),
      content: previaTexto(citada),
    } : null,
    created_at: m.created_at || m.createdAt || null,
  };
}

const includeMensagem = (db) => [
  { model: db.User, as: 'sender', attributes: PERFIL_ATTRS, paranoid: false },
  {
    model: db.CommunityMessage,
    as: 'replyTo',
    attributes: ['id', 'sender_id', 'content', 'media_url', 'caption', 'is_view_once', 'is_system'],
    include: [{ model: db.User, as: 'sender', attributes: ['id', 'name'], paranoid: false }],
  },
];

// ── Acesso ─────────────────────────────────────────────────────────────────
async function carregarComunidade(db, communityId) {
  if (!isId(communityId)) falha(404, 'Comunidade não encontrada.');
  const comunidade = await db.Community.findByPk(communityId);
  if (!comunidade) falha(404, 'Comunidade não encontrada.');
  return comunidade;
}

async function participacao(db, communityId, userId) {
  return db.CommunityMember.findOne({ where: { community_id: communityId, user_id: userId } });
}

// Membro ativo (e a comunidade). Quem não participa recebe 404 nas
// comunidades "só por convite" (elas nem aparecem) e 403 nas demais.
async function exigirMembro(db, communityId, userId) {
  const comunidade = await carregarComunidade(db, communityId);
  const membro = await participacao(db, communityId, userId);
  if (!membro || membro.status !== 'active') {
    if (comunidade.privacy === 'invite_only') falha(404, 'Comunidade não encontrada.');
    falha(403, 'Você não participa desta comunidade.');
  }
  return { comunidade, membro, isAdmin: membro.role === 'admin' };
}

async function exigirAdmin(db, communityId, userId) {
  const acesso = await exigirMembro(db, communityId, userId);
  if (!acesso.isAdmin) falha(403, 'Só administradores podem fazer isso.');
  return acesso;
}

// Subgrupo que o usuário pode ler: comunidade ativa + participa do subgrupo.
async function exigirGrupo(db, groupId, userId, communityId = null) {
  if (!isId(groupId)) falha(404, 'Grupo não encontrado.');
  const grupo = await db.CommunityGroup.findByPk(groupId);
  if (!grupo || (communityId != null && String(grupo.community_id) !== String(communityId))) {
    falha(404, 'Grupo não encontrado.');
  }
  const acesso = await exigirMembro(db, grupo.community_id, userId);
  const noGrupo = await db.CommunityGroupMember.findOne({ where: { group_id: grupo.id, user_id: userId } });
  if (!noGrupo) falha(403, 'Entre no grupo para ver as mensagens.');
  return { ...acesso, grupo, noGrupo };
}

const podeAdicionar = (comunidade, isAdmin) => isAdmin || comunidade.privacy === 'open';

// ── Matches ────────────────────────────────────────────────────────────────
async function idsDosMatches(db, userId) {
  const matches = await db.Match.findAll({
    where: { [Op.or]: [{ user1_id: userId }, { user2_id: userId }] },
    attributes: ['user1_id', 'user2_id'],
  });
  const ids = new Set();
  matches.forEach((m) => ids.add(String(m.user1_id) === String(userId) ? String(m.user2_id) : String(m.user1_id)));
  ids.delete(String(userId));
  return ids;
}

async function perfisDosMatches(db, userId, { excluir = new Set() } = {}) {
  const ids = [...(await idsDosMatches(db, userId))].filter((id) => !excluir.has(id));
  if (!ids.length) return [];
  const usuarios = await db.User.findAll({
    where: { id: ids, is_banned: { [Op.not]: true } },
    attributes: PERFIL_ATTRS,
    order: [['name', 'ASC']],
  });
  return usuarios.map(perfilResumo);
}

// Normaliza a lista enviada pelo cliente e confere os Matches de quem adiciona.
async function validarMatches(db, actorId, userIds) {
  if (userIds == null) return [];
  if (!Array.isArray(userIds)) falha(400, 'Envie a lista de pessoas em userIds.');
  const ids = [...new Set(userIds.map((v) => String(v || '').trim()))].filter((id) => id && id !== String(actorId));
  if (ids.length > MAX_ADD_PER_REQUEST) falha(400, `Adicione no máximo ${MAX_ADD_PER_REQUEST} pessoas por vez.`);
  if (ids.some((id) => !isUuid(id))) falha(400, 'Lista de pessoas inválida.');
  if (!ids.length) return [];

  const matches = await idsDosMatches(db, actorId);
  const semMatch = ids.filter((id) => !matches.has(id));
  if (semMatch.length) {
    falha(400, 'Só é possível adicionar pessoas com quem você tem Match.', { invalid_ids: semMatch });
  }
  const usuarios = await db.User.findAll({
    where: { id: ids, is_banned: { [Op.not]: true } },
    attributes: PERFIL_ATTRS,
  });
  if (usuarios.length !== ids.length) {
    const achados = new Set(usuarios.map((u) => String(u.id)));
    falha(400, 'Algumas pessoas não estão mais disponíveis.', { invalid_ids: ids.filter((id) => !achados.has(id)) });
  }
  return usuarios;
}

// ── Escrita (sempre dentro de transação quando mexe em várias tabelas) ─────
async function gruposPadrao(db, communityId, transaction) {
  return db.CommunityGroup.findAll({ where: { community_id: communityId, is_default: true }, transaction });
}

async function colocarNosGrupos(db, grupos, userIds, transaction) {
  for (const grupo of grupos) {
    for (const userId of userIds) {
      await db.CommunityGroupMember.findOrCreate({
        where: { group_id: grupo.id, user_id: userId },
        defaults: { group_id: grupo.id, user_id: userId, last_read_at: new Date() },
        transaction,
      });
    }
  }
}

async function mensagemDeSistema(db, groupId, content, transaction) {
  return db.CommunityMessage.create({ group_id: groupId, sender_id: null, content, is_system: true }, { transaction });
}

async function contarMembros(db, communityId) {
  return db.CommunityMember.count({ where: { community_id: communityId, status: 'active' } });
}

// Quem SAI deixa de receber em tempo real. Antes, quem saía da comunidade
// (ou de um subgrupo) continuava nas salas do Socket.IO e seguia recebendo
// cada mensagem nova (new_community_message) até reconectar.
function tirarDasSalas(io, userId, salas) {
  if (!io || typeof io.in !== 'function' || !salas.length) return;
  try {
    io.in(userRoom(userId)).socketsLeave(salas);
  } catch (error) {
    console.error('❌ Erro ao tirar o usuário das salas da comunidade:', error.message);
  }
}

async function avisarNovaMensagem({ db, io, mensagem, communityId }) {
  if (!io) return null;
  const completa = await db.CommunityMessage.findByPk(mensagem.id, { include: includeMensagem(db) });
  const publica = serializarMensagem(completa || mensagem);
  io.to(groupRoom(publica.group_id)).emit('new_community_message', publica);
  io.to(communityRoom(communityId)).emit('community_activity', {
    community_id: Number(communityId),
    group_id: publica.group_id,
    message: { id: publica.id, type: publica.type, text: previaTexto(completa || mensagem), sender_name: publica.sender?.name || null, created_at: publica.created_at },
  });
  return publica;
}

function validarDados(data, { parcial = false } = {}) {
  const campos = {};
  if (!parcial || data.name !== undefined) {
    const nome = texto(data.name);
    if (nome.length < 3 || nome.length > 80) falha(400, 'O nome precisa ter entre 3 e 80 caracteres.');
    campos.name = nome;
  }
  if (data.description !== undefined) {
    const descricao = texto(data.description);
    if (descricao.length > 1000) falha(400, 'A descrição pode ter até 1000 caracteres.');
    campos.description = descricao || null;
  }
  if (data.category !== undefined || !parcial) {
    const categoria = data.category === undefined || data.category === null || data.category === '' ? 'Geral' : data.category;
    if (!CATEGORIES.includes(categoria)) falha(400, 'Categoria inválida.', { allowed: CATEGORIES });
    campos.category = categoria;
  }
  if (data.privacy !== undefined || !parcial) {
    const privacidade = data.privacy === undefined || data.privacy === null || data.privacy === '' ? 'open' : data.privacy;
    if (!PRIVACIES.includes(privacidade)) falha(400, 'Privacidade inválida.', { allowed: PRIVACIES });
    campos.privacy = privacidade;
  }
  const foto = data.avatar_url !== undefined ? data.avatar_url : data.avatarUrl;
  if (foto !== undefined) {
    const url = texto(foto);
    if (url && (!/^https?:\/\//i.test(url) || url.length > 500)) falha(400, 'Foto da comunidade inválida.');
    campos.avatar_url = url || null;
  }
  return campos;
}

async function criarComunidade({ db, io, actorId, data = {} }) {
  const campos = validarDados(data);
  const iniciais = await validarMatches(db, actorId, data.initialMemberIds ?? data.initial_member_ids);
  const criador = await db.User.findByPk(actorId, { attributes: ['id', 'name'] });

  const comunidade = await db.sequelize.transaction(async (transaction) => {
    const nova = await db.Community.create({ ...campos, creator_id: actorId }, { transaction });
    await db.CommunityMember.create({
      community_id: nova.id, user_id: actorId, role: 'admin', status: 'active', added_by: actorId,
    }, { transaction });
    for (const u of iniciais) {
      await db.CommunityMember.create({
        community_id: nova.id, user_id: u.id, role: 'member', status: 'active', added_by: actorId,
      }, { transaction });
    }
    // Regra automática: toda comunidade nasce com Avisos (só admins) + Geral.
    const avisos = await db.CommunityGroup.create({
      community_id: nova.id, name: ANNOUNCEMENT_GROUP, is_announcement: true, is_default: true, created_by: actorId,
      description: 'Comunicados dos administradores. Só eles enviam mensagens aqui.',
    }, { transaction });
    const geral = await db.CommunityGroup.create({
      community_id: nova.id, name: GENERAL_GROUP, is_announcement: false, is_default: true, created_by: actorId,
      description: 'Conversa aberta para todos da comunidade.',
    }, { transaction });
    await colocarNosGrupos(db, [avisos, geral], [actorId, ...iniciais.map((u) => u.id)], transaction);

    await mensagemDeSistema(db, avisos.id, `${criador?.name || 'Alguém'} criou a comunidade "${nova.name}"`, transaction);
    if (iniciais.length) {
      await mensagemDeSistema(db, avisos.id, fraseAdicionados(iniciais.map((u) => u.name)), transaction);
    }
    return nova;
  });

  if (io) {
    iniciais.forEach((u) => io.to(userRoom(u.id)).emit('community_added', {
      community_id: comunidade.id, name: comunidade.name, added_by: actorId,
    }));
  }
  return comunidade;
}

async function adicionarMatches({ db, io, communityId, actorId, userIds }) {
  const { comunidade, isAdmin } = await exigirMembro(db, communityId, actorId);
  if (!podeAdicionar(comunidade, isAdmin)) falha(403, 'Só administradores podem adicionar pessoas nesta comunidade.');
  if (!Array.isArray(userIds) || !userIds.length) falha(400, 'Selecione pelo menos uma pessoa.');
  const usuarios = await validarMatches(db, actorId, userIds);
  if (!usuarios.length) falha(400, 'Selecione pelo menos uma pessoa.');

  const existentes = await db.CommunityMember.findAll({
    where: { community_id: comunidade.id, user_id: usuarios.map((u) => u.id) },
  });
  const porUsuario = new Map(existentes.map((m) => [String(m.user_id), m]));
  const jaMembros = usuarios.filter((u) => porUsuario.get(String(u.id))?.status === 'active');
  const novos = usuarios.filter((u) => porUsuario.get(String(u.id))?.status !== 'active');

  let aviso = null;
  if (novos.length) {
    aviso = await db.sequelize.transaction(async (transaction) => {
      for (const u of novos) {
        const pendente = porUsuario.get(String(u.id));
        if (pendente) {
          // Tinha pedido para entrar: a adição vale como aprovação.
          await pendente.update({ status: 'active', added_by: actorId }, { transaction });
        } else {
          await db.CommunityMember.create({
            community_id: comunidade.id, user_id: u.id, role: 'member', status: 'active', added_by: actorId,
          }, { transaction });
        }
      }
      const grupos = await gruposPadrao(db, comunidade.id, transaction);
      await colocarNosGrupos(db, grupos, novos.map((u) => u.id), transaction);
      const avisos = grupos.find((g) => g.is_announcement);
      return avisos
        ? mensagemDeSistema(db, avisos.id, fraseAdicionados(novos.map((u) => u.name)), transaction)
        : null;
    });
  }

  const membros = await contarMembros(db, comunidade.id);
  if (io && novos.length) {
    if (aviso) await avisarNovaMensagem({ db, io, mensagem: aviso, communityId: comunidade.id });
    novos.forEach((u) => io.to(userRoom(u.id)).emit('community_added', {
      community_id: comunidade.id, name: comunidade.name, added_by: actorId,
    }));
    io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id, member_count: membros });
  }
  return {
    added: novos.map(perfilResumo),
    already_members: jaMembros.map((u) => u.id),
    member_count: membros,
  };
}

async function entrar({ db, io, communityId, userId }) {
  const comunidade = await carregarComunidade(db, communityId);
  const atual = await participacao(db, comunidade.id, userId);
  if (atual?.status === 'active') return { status: 'active' };
  if (comunidade.privacy === 'invite_only') {
    falha(atual ? 403 : 404, atual ? 'Esta comunidade é só por convite.' : 'Comunidade não encontrada.');
  }
  if (atual?.status === 'pending') return { status: 'pending' };

  const usuario = await db.User.findByPk(userId, { attributes: PERFIL_ATTRS });
  if (comunidade.privacy === 'approval') {
    await db.CommunityMember.create({ community_id: comunidade.id, user_id: userId, role: 'member', status: 'pending' });
    if (io) {
      const admins = await db.CommunityMember.findAll({ where: { community_id: comunidade.id, role: 'admin', status: 'active' } });
      admins.forEach((a) => io.to(userRoom(a.user_id)).emit('community_join_request', {
        community_id: comunidade.id, name: comunidade.name, user: perfilResumo(usuario),
      }));
      io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id });
    }
    return { status: 'pending' };
  }

  const aviso = await db.sequelize.transaction(async (transaction) => {
    await db.CommunityMember.create({ community_id: comunidade.id, user_id: userId, role: 'member', status: 'active' }, { transaction });
    const grupos = await gruposPadrao(db, comunidade.id, transaction);
    await colocarNosGrupos(db, grupos, [userId], transaction);
    const avisos = grupos.find((g) => g.is_announcement);
    return avisos ? mensagemDeSistema(db, avisos.id, `${usuario?.name || 'Alguém'} entrou na comunidade`, transaction) : null;
  });
  if (io && aviso) await avisarNovaMensagem({ db, io, mensagem: aviso, communityId: comunidade.id });
  return { status: 'active' };
}

async function responderPedido({ db, io, communityId, actorId, userId, aprovar }) {
  const { comunidade } = await exigirAdmin(db, communityId, actorId);
  if (!isUuid(userId)) falha(404, 'Pedido não encontrado.');
  const pedido = await db.CommunityMember.findOne({ where: { community_id: comunidade.id, user_id: userId, status: 'pending' } });
  if (!pedido) falha(404, 'Pedido não encontrado.');
  if (!aprovar) {
    await pedido.destroy();
    if (io) io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id });
    return { status: 'rejected' };
  }
  const usuario = await db.User.findByPk(userId, { attributes: PERFIL_ATTRS });
  const aviso = await db.sequelize.transaction(async (transaction) => {
    await pedido.update({ status: 'active', added_by: actorId }, { transaction });
    const grupos = await gruposPadrao(db, comunidade.id, transaction);
    await colocarNosGrupos(db, grupos, [userId], transaction);
    const avisos = grupos.find((g) => g.is_announcement);
    return avisos ? mensagemDeSistema(db, avisos.id, `${usuario?.name || 'Alguém'} entrou na comunidade`, transaction) : null;
  });
  if (io) {
    if (aviso) await avisarNovaMensagem({ db, io, mensagem: aviso, communityId: comunidade.id });
    io.to(userRoom(userId)).emit('community_added', { community_id: comunidade.id, name: comunidade.name, added_by: actorId });
    io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id, member_count: await contarMembros(db, comunidade.id) });
  }
  return { status: 'active' };
}

// Sair: tira de todos os subgrupos e das presenças em eventos. O último
// admin passa a vez para o membro mais antigo; sem ninguém, a comunidade some.
async function sair({ db, io, communityId, userId }) {
  const comunidade = await carregarComunidade(db, communityId);
  const membro = await participacao(db, comunidade.id, userId);
  if (!membro) falha(404, 'Você não participa desta comunidade.');
  const usuario = await db.User.findByPk(userId, { attributes: ['id', 'name'] });

  const resultado = await db.sequelize.transaction(async (transaction) => {
    const grupos = await db.CommunityGroup.findAll({ where: { community_id: comunidade.id }, attributes: ['id', 'is_announcement'], transaction });
    const eventos = await db.CommunityEvent.findAll({ where: { community_id: comunidade.id }, attributes: ['id'], transaction });
    await db.CommunityGroupMember.destroy({ where: { user_id: userId, group_id: grupos.map((g) => g.id) }, transaction });
    if (eventos.length) {
      await db.CommunityEventParticipant.destroy({ where: { user_id: userId, event_id: eventos.map((e) => e.id) }, transaction });
    }
    const eraAdminAtivo = membro.role === 'admin' && membro.status === 'active';
    await membro.destroy({ transaction });

    const restantes = await db.CommunityMember.findAll({
      where: { community_id: comunidade.id, status: 'active' }, order: [['created_at', 'ASC']], transaction,
    });
    if (!restantes.length) {
      await comunidade.destroy({ transaction });
      return { apagada: true, grupoIds: grupos.map((g) => g.id) };
    }
    if (eraAdminAtivo && !restantes.some((m) => m.role === 'admin')) {
      await restantes[0].update({ role: 'admin' }, { transaction });
    }
    const avisos = grupos.find((g) => g.is_announcement);
    const aviso = membro.status === 'active' && avisos
      ? await mensagemDeSistema(db, avisos.id, `${usuario?.name || 'Alguém'} saiu da comunidade`, transaction)
      : null;
    return { apagada: false, aviso, grupoIds: grupos.map((g) => g.id) };
  });

  tirarDasSalas(io, userId, [communityRoom(comunidade.id), ...resultado.grupoIds.map(groupRoom)]);
  if (io) {
    if (resultado.apagada) io.to(communityRoom(comunidade.id)).emit('community_deleted', { community_id: comunidade.id });
    else {
      if (resultado.aviso) await avisarNovaMensagem({ db, io, mensagem: resultado.aviso, communityId: comunidade.id });
      io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id, member_count: await contarMembros(db, comunidade.id) });
    }
  }
  return { left: true, community_deleted: resultado.apagada };
}

async function atualizar({ db, io, communityId, actorId, data = {} }) {
  const { comunidade } = await exigirAdmin(db, communityId, actorId);
  const campos = validarDados(data, { parcial: true });
  if (!Object.keys(campos).length) falha(400, 'Nada para atualizar.');
  await comunidade.update(campos);
  if (io) io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id });
  return comunidade;
}

async function apagar({ db, io, communityId, actorId }) {
  const { comunidade } = await exigirAdmin(db, communityId, actorId);
  await comunidade.destroy();
  if (io) io.to(communityRoom(comunidade.id)).emit('community_deleted', { community_id: comunidade.id });
  return { deleted: true };
}

// ── Subgrupos ──────────────────────────────────────────────────────────────
// Prévia da última mensagem e não lidas de cada subgrupo da comunidade.
async function resumoDosGrupos(db, communityId, userId) {
  const grupos = await db.CommunityGroup.findAll({
    where: { community_id: communityId },
    order: [['is_announcement', 'DESC'], ['is_default', 'DESC'], ['created_at', 'ASC']],
  });
  if (!grupos.length) return [];
  const ids = grupos.map((g) => g.id);
  const [minhas, contagens, ultimas] = await Promise.all([
    db.CommunityGroupMember.findAll({ where: { group_id: ids, user_id: userId } }),
    db.sequelize.query(
      'SELECT group_id, COUNT(*)::int AS total FROM community_group_members WHERE group_id IN (:ids) GROUP BY group_id',
      { replacements: { ids }, type: db.sequelize.QueryTypes.SELECT }
    ),
    db.sequelize.query(
      `SELECT DISTINCT ON (m.group_id) m.id, m.group_id, m.sender_id, m.content, m.media_url, m.caption,
              m.is_view_once, m.is_system, m.created_at, u.name AS sender_name
         FROM community_messages m
         LEFT JOIN "Users" u ON u.id = m.sender_id
        WHERE m.group_id IN (:ids)
        ORDER BY m.group_id, m.id DESC`,
      { replacements: { ids }, type: db.sequelize.QueryTypes.SELECT }
    ),
  ]);
  const membroDe = new Map(minhas.map((m) => [m.group_id, m]));
  const naoLidas = new Map();
  const participo = minhas.map((m) => m.group_id);
  if (participo.length) {
    const linhas = await db.sequelize.query(
      `SELECT gm.group_id, COUNT(m.id)::int AS total
         FROM community_group_members gm
         JOIN community_messages m ON m.group_id = gm.group_id
          AND m.created_at > COALESCE(gm.last_read_at, gm.created_at)
          AND (m.sender_id IS NULL OR m.sender_id <> :userId)
        WHERE gm.user_id = :userId AND gm.group_id IN (:participo)
        GROUP BY gm.group_id`,
      { replacements: { userId, participo }, type: db.sequelize.QueryTypes.SELECT }
    );
    linhas.forEach((l) => naoLidas.set(l.group_id, l.total));
  }
  const totalPor = new Map(contagens.map((c) => [c.group_id, c.total]));
  const ultimaPor = new Map(ultimas.map((u) => [u.group_id, u]));

  return grupos.map((g) => {
    const ultima = ultimaPor.get(g.id);
    const joined = membroDe.has(g.id);
    return {
      id: g.id,
      community_id: g.community_id,
      name: g.name,
      description: g.description || null,
      is_announcement: g.is_announcement,
      is_default: g.is_default,
      joined,
      member_count: totalPor.get(g.id) || 0,
      unread: joined ? naoLidas.get(g.id) || 0 : 0,
      last_message: ultima && joined ? {
        id: ultima.id,
        type: tipoDaMensagem(ultima),
        text: previaTexto(ultima),
        sender_id: ultima.sender_id || null,
        sender_name: ultima.sender_name || null,
        is_mine: String(ultima.sender_id) === String(userId),
        created_at: ultima.created_at,
      } : null,
    };
  });
}

async function criarGrupo({ db, io, communityId, actorId, data = {} }) {
  const { comunidade } = await exigirAdmin(db, communityId, actorId);
  const nome = texto(data.name);
  if (nome.length < 2 || nome.length > 60) falha(400, 'O nome do grupo precisa ter entre 2 e 60 caracteres.');
  const existe = await db.CommunityGroup.findOne({
    where: {
      community_id: comunidade.id,
      [Op.and]: db.sequelize.where(db.sequelize.fn('lower', db.sequelize.col('name')), nome.toLowerCase()),
    },
  });
  if (existe) falha(400, 'Já existe um grupo com esse nome nesta comunidade.');
  const descricao = texto(data.description).slice(0, 500) || null;
  const autor = await db.User.findByPk(actorId, { attributes: ['name'] });

  const { grupo, aviso } = await db.sequelize.transaction(async (transaction) => {
    const novo = await db.CommunityGroup.create({
      community_id: comunidade.id, name: nome, description: descricao, is_announcement: false, is_default: false, created_by: actorId,
    }, { transaction });
    await colocarNosGrupos(db, [novo], [actorId], transaction);
    const msg = await mensagemDeSistema(db, novo.id, `${autor?.name || 'Um administrador'} criou o grupo "${nome}"`, transaction);
    return { grupo: novo, aviso: msg };
  });
  if (io) {
    await avisarNovaMensagem({ db, io, mensagem: aviso, communityId: comunidade.id });
    io.to(communityRoom(comunidade.id)).emit('community_updated', { community_id: comunidade.id });
  }
  return grupo;
}

async function entrarNoGrupo({ db, communityId, groupId, userId }) {
  await exigirMembro(db, communityId, userId);
  if (!isId(groupId)) falha(404, 'Grupo não encontrado.');
  const grupo = await db.CommunityGroup.findOne({ where: { id: groupId, community_id: communityId } });
  if (!grupo) falha(404, 'Grupo não encontrado.');
  await db.CommunityGroupMember.findOrCreate({
    where: { group_id: grupo.id, user_id: userId },
    defaults: { group_id: grupo.id, user_id: userId, last_read_at: new Date() },
  });
  return grupo;
}

async function sairDoGrupo({ db, io, communityId, groupId, userId }) {
  await exigirMembro(db, communityId, userId);
  if (!isId(groupId)) falha(404, 'Grupo não encontrado.');
  const grupo = await db.CommunityGroup.findOne({ where: { id: groupId, community_id: communityId } });
  if (!grupo) falha(404, 'Grupo não encontrado.');
  if (grupo.is_announcement) falha(400, 'Não dá para sair do canal de Avisos; para isso, saia da comunidade.');
  await db.CommunityGroupMember.destroy({ where: { group_id: grupo.id, user_id: userId } });
  tirarDasSalas(io, userId, [groupRoom(grupo.id)]);
  return { left: true };
}

// ── Mensagens ──────────────────────────────────────────────────────────────
async function listarMensagens({ db, groupId, userId, communityId = null, page = 1, limit = 30 }) {
  const { grupo, isAdmin } = await exigirGrupo(db, groupId, userId, communityId);
  const pagina = Math.max(1, parseInt(page, 10) || 1);
  const tamanho = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
  const { count, rows } = await db.CommunityMessage.findAndCountAll({
    where: { group_id: grupo.id },
    include: includeMensagem(db),
    order: [['id', 'DESC']],
    limit: tamanho,
    offset: (pagina - 1) * tamanho,
    distinct: true,
  });
  const unicas = rows.filter((m) => m.is_view_once).map((m) => m.id);
  const vistas = unicas.length
    ? await db.CommunityMessageView.findAll({ where: { message_id: unicas, user_id: userId }, attributes: ['message_id'] })
    : [];
  const abertas = new Set(vistas.map((v) => v.message_id));
  // "X membros" no cabeçalho do chat: só na 1ª página (as outras só trazem
  // mensagens mais antigas).
  const memberCount = pagina === 1 ? await contarMembrosDoGrupo(db, grupo) : undefined;
  return {
    group: {
      id: grupo.id, community_id: grupo.community_id, name: grupo.name, is_announcement: grupo.is_announcement,
      ...(memberCount !== undefined ? { member_count: memberCount } : {}),
    },
    can_send: !grupo.is_announcement || isAdmin,
    messages: rows.map((m) => serializarMensagem(m, { abertas })),
    pagination: { total: count, page: pagina, limit: tamanho, hasNext: count > pagina * tamanho },
  };
}

// Confere se pode ENVIAR (usado antes do upload da foto, para não subir
// imagem que seria recusada).
async function exigirEnvio(db, groupId, userId, communityId = null) {
  const acesso = await exigirGrupo(db, groupId, userId, communityId);
  if (acesso.grupo.is_announcement && !acesso.isAdmin) falha(403, ONLY_ADMINS_MESSAGE, { code: 'announcement_only_admins' });
  return acesso;
}

async function enviarMensagem({ db, io, groupId, userId, communityId = null, content, replyToId, mediaUrl, caption, isViewOnce }) {
  const { grupo } = await exigirEnvio(db, groupId, userId, communityId);
  const textoMsg = texto(content);
  const legenda = texto(caption).slice(0, 1000) || null;
  if (!mediaUrl && !textoMsg) falha(400, 'Mensagem vazia.');
  if (textoMsg.length > MAX_MESSAGE) falha(400, `A mensagem pode ter até ${MAX_MESSAGE} caracteres.`);

  // Citação: só vale uma mensagem do MESMO subgrupo.
  let citada = null;
  if (replyToId != null && isId(replyToId)) {
    citada = await db.CommunityMessage.findOne({ where: { id: replyToId, group_id: grupo.id }, attributes: ['id'] });
  }
  const nova = await db.CommunityMessage.create({
    group_id: grupo.id,
    sender_id: userId,
    content: mediaUrl ? null : textoMsg,
    media_url: mediaUrl || null,
    caption: mediaUrl ? legenda : null,
    is_view_once: !!(mediaUrl && isViewOnce),
    reply_to_id: citada ? citada.id : null,
  });
  // Quem escreve leu tudo até aqui.
  await db.CommunityGroupMember.update({ last_read_at: new Date() }, { where: { group_id: grupo.id, user_id: userId } });

  const completa = await db.CommunityMessage.findByPk(nova.id, { include: includeMensagem(db) });
  const publica = serializarMensagem(completa);
  if (io) {
    io.to(groupRoom(grupo.id)).emit('new_community_message', publica);
    io.to(communityRoom(grupo.community_id)).emit('community_activity', {
      community_id: grupo.community_id,
      group_id: grupo.id,
      message: { id: publica.id, type: publica.type, text: previaTexto(completa), sender_name: publica.sender?.name || null, created_at: publica.created_at },
    });
  }
  return publica;
}

async function marcarLido({ db, groupId, userId, communityId = null }) {
  const { grupo } = await exigirGrupo(db, groupId, userId, communityId);
  await db.CommunityGroupMember.update({ last_read_at: new Date() }, { where: { group_id: grupo.id, user_id: userId } });
  return { ok: true };
}

// Foto de visualização única num grupo: cada pessoa abre UMA vez; quem
// enviou não abre a própria. A URL só sai nesta resposta.
async function abrirVisualizacaoUnica({ db, messageId, userId, communityId = null }) {
  if (!isId(messageId)) falha(404, 'Mensagem não encontrada.');
  const mensagem = await db.CommunityMessage.findByPk(messageId);
  if (!mensagem) falha(404, 'Mensagem não encontrada.');
  await exigirGrupo(db, mensagem.group_id, userId, communityId);
  if (!mensagem.is_view_once) falha(400, 'Esta mensagem não é de visualização única.', { code: 'not_view_once' });
  if (String(mensagem.sender_id) === String(userId)) {
    falha(403, 'Quem enviou não pode abrir a própria foto de visualização única.', { code: 'sender' });
  }
  const [, criada] = await db.CommunityMessageView.findOrCreate({
    where: { message_id: mensagem.id, user_id: userId },
    defaults: { message_id: mensagem.id, user_id: userId },
  });
  if (!criada) falha(410, 'Esta foto já foi aberta.', { code: 'already_opened' });
  return { url: mensagem.media_url, caption: mensagem.caption || null };
}

// ── Eventos ────────────────────────────────────────────────────────────────
function serializarEvento(evento, { goingCount = 0, euVou = false, confirmados = [] } = {}) {
  const e = plain(evento);
  const confirmedCount = Math.max(goingCount, confirmados.length);
  return {
    id: e.id,
    community_id: e.community_id,
    title: e.title,
    description: e.description || null,
    location: e.location || null,
    event_date: e.event_date,
    created_by: e.created_by || null,
    going_count: confirmedCount,
    going: euVou,
    // Quem confirmou presença ("Vou"), na ordem em que confirmou.
    confirmedCount,
    confirmedUsers: confirmados,
  };
}

// Confirmados de cada evento: { [eventId]: [{ id, name, avatar, relationship_status, ... }] }.
async function confirmadosDosEventos(db, ids) {
  const porEvento = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return porEvento;
  const presencas = await db.CommunityEventParticipant.findAll({
    where: { event_id: ids }, attributes: ['event_id', 'user_id'], order: [['created_at', 'ASC']],
  });
  const usuarios = presencas.length
    ? await db.User.findAll({ where: { id: [...new Set(presencas.map((p) => p.user_id))] }, attributes: PERFIL_ATTRS })
    : [];
  const porId = new Map(usuarios.map((u) => [String(u.id), perfilResumo(u)]));
  for (const p of presencas) {
    const perfil = porId.get(String(p.user_id));
    if (perfil) porEvento.get(p.event_id)?.push(perfil);
  }
  return porEvento;
}

async function eventosComPresenca(db, eventos, userId) {
  if (!eventos.length) return [];
  const confirmados = await confirmadosDosEventos(db, eventos.map((e) => e.id));
  return eventos.map((e) => {
    const lista = confirmados.get(e.id) || [];
    return serializarEvento(e, {
      goingCount: lista.length,
      euVou: lista.some((u) => String(u.id) === String(userId)),
      confirmados: lista,
    });
  });
}

async function listarEventos({ db, communityId, userId, agora = new Date() }) {
  await exigirMembro(db, communityId, userId);
  const [proximos, anteriores] = await Promise.all([
    db.CommunityEvent.findAll({ where: { community_id: communityId, event_date: { [Op.gte]: agora } }, order: [['event_date', 'ASC']] }),
    db.CommunityEvent.findAll({ where: { community_id: communityId, event_date: { [Op.lt]: agora } }, order: [['event_date', 'DESC']], limit: 50 }),
  ]);
  return {
    upcoming: await eventosComPresenca(db, proximos, userId),
    past: await eventosComPresenca(db, anteriores, userId),
  };
}

const formatarData = (data) => new Date(data).toLocaleString('pt-BR', {
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo',
});

async function criarEvento({ db, io, communityId, actorId, data = {}, agora = new Date() }) {
  const { comunidade } = await exigirMembro(db, communityId, actorId);
  const titulo = texto(data.title);
  if (titulo.length < 3 || titulo.length > 120) falha(400, 'O título precisa ter entre 3 e 120 caracteres.');
  const quando = new Date(data.event_date ?? data.eventDate);
  if (Number.isNaN(quando.getTime())) falha(400, 'Data do evento inválida.');
  if (quando.getTime() < agora.getTime() - 60 * 1000) falha(400, 'O evento precisa ser numa data futura.');
  const local = texto(data.location).slice(0, 200) || null;
  const descricao = texto(data.description).slice(0, 2000) || null;

  const { evento, aviso } = await db.sequelize.transaction(async (transaction) => {
    const novo = await db.CommunityEvent.create({
      community_id: comunidade.id, title: titulo, description: descricao, location: local, event_date: quando, created_by: actorId,
    }, { transaction });
    // Quem cria vai ao evento (e ele aparece nos Encontros dessa pessoa).
    await db.CommunityEventParticipant.create({ event_id: novo.id, user_id: actorId }, { transaction });
    const avisos = await db.CommunityGroup.findOne({ where: { community_id: comunidade.id, is_announcement: true }, transaction });
    const msg = avisos
      ? await mensagemDeSistema(db, avisos.id, `Novo evento: ${titulo} · ${formatarData(quando)}${local ? ` · ${local}` : ''}`, transaction)
      : null;
    return { evento: novo, aviso: msg };
  });
  if (io) {
    if (aviso) await avisarNovaMensagem({ db, io, mensagem: aviso, communityId: comunidade.id });
    io.to(communityRoom(comunidade.id)).emit('community_event_updated', { community_id: comunidade.id, event_id: evento.id });
  }
  const [criado] = await eventosComPresenca(db, [evento], actorId);
  return criado;
}

async function carregarEvento(db, communityId, eventId) {
  if (!isId(eventId)) falha(404, 'Evento não encontrado.');
  const evento = await db.CommunityEvent.findOne({ where: { id: eventId, community_id: communityId } });
  if (!evento) falha(404, 'Evento não encontrado.');
  return evento;
}

async function confirmarPresenca({ db, io, communityId, eventId, userId, going = true, agora = new Date() }) {
  const { comunidade } = await exigirMembro(db, communityId, userId);
  const evento = await carregarEvento(db, comunidade.id, eventId);
  const vai = going !== false && going !== 'false';
  if (vai && new Date(evento.event_date).getTime() < agora.getTime()) falha(400, 'Este evento já aconteceu.');
  if (vai) {
    await db.CommunityEventParticipant.findOrCreate({
      where: { event_id: evento.id, user_id: userId }, defaults: { event_id: evento.id, user_id: userId },
    });
  } else {
    await db.CommunityEventParticipant.destroy({ where: { event_id: evento.id, user_id: userId } });
  }
  const [atualizado] = await eventosComPresenca(db, [evento], userId);
  if (io) io.to(communityRoom(comunidade.id)).emit('community_event_updated', { community_id: comunidade.id, event_id: evento.id, going_count: atualizado.confirmedCount });
  return atualizado;
}

async function apagarEvento({ db, io, communityId, eventId, userId }) {
  const { comunidade, isAdmin } = await exigirMembro(db, communityId, userId);
  const evento = await carregarEvento(db, comunidade.id, eventId);
  if (!isAdmin && String(evento.created_by) !== String(userId)) falha(403, 'Só quem criou o evento ou um administrador pode apagá-lo.');
  await evento.destroy();
  if (io) io.to(communityRoom(comunidade.id)).emit('community_event_updated', { community_id: comunidade.id, event_id: evento.id, deleted: true });
  return { deleted: true };
}

// ── Leitura: lista e detalhes ──────────────────────────────────────────────
async function contagensDeMembros(db, ids) {
  if (!ids.length) return new Map();
  const linhas = await db.sequelize.query(
    "SELECT community_id, COUNT(*)::int AS total FROM community_members WHERE status = 'active' AND community_id IN (:ids) GROUP BY community_id",
    { replacements: { ids }, type: db.sequelize.QueryTypes.SELECT }
  );
  return new Map(linhas.map((l) => [l.community_id, l.total]));
}

function resumoComunidade(c, extra = {}) {
  const x = plain(c);
  return {
    id: x.id,
    name: x.name,
    description: x.description || null,
    avatar_url: x.avatar_url || null,
    category: x.category,
    privacy: x.privacy,
    created_at: x.created_at || x.createdAt || null,
    ...extra,
  };
}

async function listar({ db, userId, category, q }) {
  const minhas = await db.CommunityMember.findAll({ where: { user_id: userId } });
  const ativas = minhas.filter((m) => m.status === 'active').map((m) => m.community_id);
  const pendentes = minhas.filter((m) => m.status === 'pending').map((m) => m.community_id);
  const papel = new Map(minhas.map((m) => [m.community_id, m.role]));

  const filtroDescobrir = {
    privacy: ['open', 'approval'],
    ...(minhas.length ? { id: { [Op.notIn]: minhas.map((m) => m.community_id) } } : {}),
  };
  if (category && CATEGORIES.includes(category)) filtroDescobrir.category = category;
  const busca = texto(q);
  if (busca) filtroDescobrir.name = { [Op.iLike]: `%${busca.replace(/[%_]/g, '')}%` };

  const [comunidadesMinhas, comunidadesPendentes, descobrir] = await Promise.all([
    ativas.length ? db.Community.findAll({ where: { id: ativas } }) : [],
    pendentes.length ? db.Community.findAll({ where: { id: pendentes } }) : [],
    db.Community.findAll({ where: filtroDescobrir, order: [['created_at', 'DESC']], limit: 60 }),
  ]);

  const todas = [...comunidadesMinhas, ...comunidadesPendentes, ...descobrir].map((c) => c.id);
  const membros = await contagensDeMembros(db, todas);

  // Atividade e não lidas das minhas comunidades (somando os subgrupos em que estou).
  const atividade = new Map();
  if (ativas.length) {
    const [linhas, ultimas] = await Promise.all([
      db.sequelize.query(
        `SELECT g.community_id,
                COUNT(m.id) FILTER (WHERE m.created_at > COALESCE(gm.last_read_at, gm.created_at)
                                     AND (m.sender_id IS NULL OR m.sender_id <> :userId))::int AS unread,
                MAX(m.created_at) AS last_at
           FROM community_group_members gm
           JOIN community_groups g ON g.id = gm.group_id
           LEFT JOIN community_messages m ON m.group_id = g.id
          WHERE gm.user_id = :userId AND g.community_id IN (:ativas)
          GROUP BY g.community_id`,
        { replacements: { userId, ativas }, type: db.sequelize.QueryTypes.SELECT }
      ),
      db.sequelize.query(
        `SELECT DISTINCT ON (g.community_id) g.community_id, g.name AS group_name, m.id, m.content, m.media_url,
                m.caption, m.is_view_once, m.is_system, m.sender_id, m.created_at, u.name AS sender_name
           FROM community_group_members gm
           JOIN community_groups g ON g.id = gm.group_id
           JOIN community_messages m ON m.group_id = g.id
           LEFT JOIN "Users" u ON u.id = m.sender_id
          WHERE gm.user_id = :userId AND g.community_id IN (:ativas)
          ORDER BY g.community_id, m.id DESC`,
        { replacements: { userId, ativas }, type: db.sequelize.QueryTypes.SELECT }
      ),
    ]);
    linhas.forEach((l) => atividade.set(l.community_id, { unread: l.unread, last_at: l.last_at }));
    ultimas.forEach((u) => {
      const a = atividade.get(u.community_id) || {};
      atividade.set(u.community_id, {
        ...a,
        last_message: {
          group_name: u.group_name, type: tipoDaMensagem(u), text: previaTexto(u),
          sender_name: u.sender_name || null, created_at: u.created_at,
        },
      });
    });
  }

  const mine = comunidadesMinhas
    .map((c) => resumoComunidade(c, {
      member_count: membros.get(c.id) || 0,
      role: papel.get(c.id),
      unread: atividade.get(c.id)?.unread || 0,
      last_message: atividade.get(c.id)?.last_message || null,
      last_activity_at: atividade.get(c.id)?.last_at || c.created_at,
    }))
    .sort((a, b) => new Date(b.last_activity_at || 0) - new Date(a.last_activity_at || 0));

  return {
    mine,
    pending: comunidadesPendentes.map((c) => resumoComunidade(c, { member_count: membros.get(c.id) || 0, membership: 'pending' })),
    discover: descobrir
      .map((c) => resumoComunidade(c, { member_count: membros.get(c.id) || 0 }))
      .sort((a, b) => b.member_count - a.member_count),
    categories: CATEGORIES,
  };
}

async function detalhes({ db, communityId, userId, agora = new Date() }) {
  const comunidade = await carregarComunidade(db, communityId);
  const membro = await participacao(db, comunidade.id, userId);
  const ativo = membro?.status === 'active';
  if (!membro && comunidade.privacy === 'invite_only') falha(404, 'Comunidade não encontrada.');
  const memberCount = await contarMembros(db, comunidade.id);
  const base = resumoComunidade(comunidade, {
    creator_id: comunidade.creator_id || null,
    member_count: memberCount,
    membership: membro ? { role: membro.role, status: membro.status } : null,
  });
  if (!ativo) {
    // Prévia para quem ainda não participa (pedir para entrar / entrar).
    return { ...base, is_admin: false, can_join: comunidade.privacy !== 'invite_only' && !membro, requested: membro?.status === 'pending' };
  }

  const isAdmin = membro.role === 'admin';
  const [grupos, proximo, proximos, anteriores, pendentes] = await Promise.all([
    resumoDosGrupos(db, comunidade.id, userId),
    db.CommunityEvent.findOne({ where: { community_id: comunidade.id, event_date: { [Op.gte]: agora } }, order: [['event_date', 'ASC']] }),
    db.CommunityEvent.count({ where: { community_id: comunidade.id, event_date: { [Op.gte]: agora } } }),
    db.CommunityEvent.count({ where: { community_id: comunidade.id, event_date: { [Op.lt]: agora } } }),
    isAdmin ? db.CommunityMember.count({ where: { community_id: comunidade.id, status: 'pending' } }) : 0,
  ]);
  const [proximoSerializado] = proximo ? await eventosComPresenca(db, [proximo], userId) : [];
  const avisos = grupos.find((g) => g.is_announcement) || null;
  return {
    ...base,
    is_admin: isAdmin,
    can_add_members: podeAdicionar(comunidade, isAdmin),
    pending_requests: pendentes,
    announcements: avisos,
    groups: grupos.filter((g) => !g.is_announcement && g.joined),
    other_groups: grupos.filter((g) => !g.is_announcement && !g.joined),
    events: { next: proximoSerializado || null, upcoming_count: proximos, past_count: anteriores },
  };
}

async function listarMembros({ db, communityId, userId }) {
  const { comunidade } = await exigirMembro(db, communityId, userId);
  const membros = await db.CommunityMember.findAll({
    where: { community_id: comunidade.id, status: 'active' },
    include: [{ model: db.User, as: 'user', attributes: PERFIL_ATTRS }],
    order: [['role', 'ASC'], ['created_at', 'ASC']],
  });
  // (o atributo do Sequelize é createdAt; `created_at` vinha sempre undefined)
  return membros.filter((m) => m.user).map((m) => ({ ...perfilResumo(m.user), role: m.role, joined_at: m.createdAt }));
}

// Quem conta como membro de um subgrupo: está no grupo, ativo na comunidade e
// com a conta não excluída. A mesma regra vale para a lista "Membros do grupo"
// e para o "X membros" do cabeçalho do chat.
async function contarMembrosDoGrupo(db, grupo) {
  const [linha] = await db.sequelize.query(
    `SELECT COUNT(*)::int AS total
       FROM community_group_members gm
       JOIN community_members cm
         ON cm.user_id = gm.user_id AND cm.community_id = :communityId AND cm.status = 'active'
       JOIN "Users" u ON u.id = gm.user_id AND u.deleted_at IS NULL
      WHERE gm.group_id = :groupId`,
    { replacements: { communityId: grupo.community_id, groupId: grupo.id }, type: db.sequelize.QueryTypes.SELECT }
  );
  return linha ? linha.total : 0;
}

// Membros de um subgrupo (toque no nome do grupo, no chat). Só quem participa
// do grupo vê a lista. Cada membro sai com o resumo público (o mesmo da lista
// da comunidade), as fotos para os Stories e o papel na comunidade.
async function listarMembrosDoGrupo({ db, communityId, groupId, userId }) {
  const { comunidade, grupo } = await exigirGrupo(db, groupId, userId, communityId);
  const noGrupo = await db.CommunityGroupMember.findAll({
    where: { group_id: grupo.id },
    attributes: ['user_id', 'createdAt'],
    order: [['created_at', 'ASC'], ['id', 'ASC']],
  });
  const ids = noGrupo.map((g) => g.user_id);
  const [ativos, usuarios] = await Promise.all([
    db.CommunityMember.findAll({
      where: { community_id: comunidade.id, status: 'active', user_id: ids }, attributes: ['user_id', 'role'],
    }),
    db.User.findAll({ where: { id: ids }, attributes: [...PERFIL_ATTRS, 'photos'] }),
  ]);
  const papel = new Map(ativos.map((m) => [String(m.user_id), m.role]));
  const perfil = new Map(usuarios.map((u) => [String(u.id), u]));

  const membros = noGrupo
    .filter((g) => papel.has(String(g.user_id)) && perfil.has(String(g.user_id)))
    .map((g) => {
      const u = perfil.get(String(g.user_id));
      const resumo = perfilResumo(u);
      const photos = fotosDoPerfil(u.foto_url, u.photos);
      return {
        ...resumo,
        avatar: resumo.avatar || photos[0] || null,
        photos,
        role: papel.get(String(g.user_id)),
        // Não há vínculo de casal entre contas: um perfil "Casal" é uma conta só.
        partner: null,
        joined_at: g.createdAt,
      };
    })
    // Admins primeiro; dentro de cada papel, em ordem alfabética (como a
    // lista de participantes do WhatsApp).
    .sort((a, b) => {
      if (a.role !== b.role) return a.role === 'admin' ? -1 : 1;
      return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
    });

  return {
    community: { id: comunidade.id, name: comunidade.name },
    group: { id: grupo.id, name: grupo.name, is_announcement: grupo.is_announcement, member_count: membros.length },
    members: membros,
  };
}

async function listarPedidos({ db, communityId, userId }) {
  const { comunidade } = await exigirAdmin(db, communityId, userId);
  const pedidos = await db.CommunityMember.findAll({
    where: { community_id: comunidade.id, status: 'pending' },
    include: [{ model: db.User, as: 'user', attributes: PERFIL_ATTRS }],
    order: [['created_at', 'ASC']],
  });
  return pedidos.filter((p) => p.user).map((p) => ({ ...perfilResumo(p.user), requested_at: p.createdAt }));
}

async function matchesElegiveis({ db, communityId, userId }) {
  const { comunidade, isAdmin } = await exigirMembro(db, communityId, userId);
  const membros = await db.CommunityMember.findAll({ where: { community_id: comunidade.id, status: 'active' }, attributes: ['user_id'] });
  const perfis = await perfisDosMatches(db, userId, { excluir: new Set(membros.map((m) => String(m.user_id))) });
  return { can_add: podeAdicionar(comunidade, isAdmin), matches: perfis };
}

module.exports = {
  CommunityError,
  ONLY_ADMINS_MESSAGE,
  communityRoom,
  groupRoom,
  juntarNomes,
  fraseAdicionados,
  serializarMensagem,
  perfisDosMatches,
  criarComunidade,
  adicionarMatches,
  entrar,
  responderPedido,
  sair,
  atualizar,
  apagar,
  criarGrupo,
  entrarNoGrupo,
  sairDoGrupo,
  resumoDosGrupos,
  listarMensagens,
  exigirEnvio,
  exigirGrupo,
  enviarMensagem,
  marcarLido,
  abrirVisualizacaoUnica,
  listarEventos,
  criarEvento,
  confirmarPresenca,
  apagarEvento,
  listar,
  detalhes,
  listarMembros,
  listarMembrosDoGrupo,
  listarPedidos,
  matchesElegiveis,
  confirmadosDosEventos,
  perfilResumo,
  exigirMembro,
};
