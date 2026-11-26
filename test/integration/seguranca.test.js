// Integração REAL (PostgreSQL): auditoria de segurança.
//   • IDOR de fotos: pôr a foto de OUTRA pessoa na própria galeria e tirar
//     não apaga a foto dela do Cloudinary;
//   • galeria só aceita endereço http(s);
//   • encontro (/events/agendar) só com Match, na conversa dos dois;
//   • conta banida perde o acesso na hora (REST e socket) e é desconectada;
//   • Descobrir não mostra conta banida;
//   • sair do subgrupo/comunidade tira o socket das salas;
//   • chat: texto vazio/longo → 400; foto para conversa alheia é apagada da nuvem;
//   • exportação LGPD traz as mensagens enviadas;
//   • cadastro e Encontros com dados inválidos → 400 (antes 500).
//   node --test test/integration/seguranca.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const db = require('../../src/models');
const userController = require('../../src/controllers/userController');
const eventController = require('../../src/controllers/eventcontroller');
const messageController = require('../../src/controllers/messageController');
const reportController = require('../../src/controllers/reportController');
const auth = require('../../src/middlewares/auth');
const svc = require('../../src/services/communities');
const viewOnce = require('../../src/services/viewOnce');
const { setupSocket } = require('../../src/socket');

const { Op } = db.Sequelize;
const FOTO = (nome) => `https://res.cloudinary.com/demo/image/upload/v1/openest_uploads/seg-${nome}.jpg`;

const mockRes = () => ({
  statusCode: 200, body: null, headers: {},
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  send(payload) { this.body = payload; return this; },
  setHeader(k, v) { this.headers[k] = v; },
});
const ioFalso = () => {
  const saidas = [];
  const desconectados = [];
  return {
    saidas,
    desconectados,
    to: () => ({ emit() {} }),
    in: (sala) => ({
      socketsLeave: (salas) => saidas.push({ sala, salas: [].concat(salas) }),
      disconnectSockets: () => desconectados.push(sala),
    }),
  };
};
const chamar = async (fn, userId, { body = {}, params = {}, query = {}, file, io = ioFalso() } = {}) => {
  const res = mockRes();
  await fn({ user: { id: userId, name: 'Teste' }, params, body, query, file, app: { get: (k) => (k === 'socketio' ? io : null) } }, res);
  return res;
};
const esperar = (ms = 300) => new Promise((r) => setTimeout(r, ms));

const criados = [];
const comunidades = [];
async function usuario(tag, extra = {}) {
  const sufixo = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const u = await db.User.create({ email: `seg-${tag}-${sufixo}@teste.local`, password_hash: 'x', name: tag, ...extra });
  criados.push(u.id);
  return u;
}
async function matchComConversa(a, b) {
  const match = await db.Match.create({ user1_id: a.id, user2_id: b.id });
  const conversa = await db.Conversation.create({ match_id: match.id });
  return { match, conversa };
}

test.after(async () => {
  if (comunidades.length) await db.Community.destroy({ where: { id: comunidades } });
  if (criados.length) {
    const matches = await db.Match.findAll({ where: { [Op.or]: [{ user1_id: criados }, { user2_id: criados }] }, attributes: ['id'] });
    const conversas = matches.length ? await db.Conversation.findAll({ where: { match_id: matches.map((m) => m.id) }, attributes: ['id'] }) : [];
    if (conversas.length) await db.Message.destroy({ where: { conversation_id: conversas.map((c) => c.id) } });
    if (conversas.length) await db.Conversation.destroy({ where: { id: conversas.map((c) => c.id) } });
    await db.sequelize.query('DELETE FROM scheduled_events WHERE created_by IN (:ids) OR other_user_id IN (:ids)', { replacements: { ids: criados } }).catch(() => {});
    await db.Report.destroy({ where: { [Op.or]: [{ reporter_id: criados }, { reported_id: criados }] } });
    await db.Interaction.destroy({ where: { [Op.or]: [{ from_user_id: criados }, { to_user_id: criados }] } });
    if (matches.length) await db.Match.destroy({ where: { id: matches.map((m) => m.id) } });
    await db.User.destroy({ where: { id: criados }, force: true });
  }
  await db.sequelize.close();
});

// ── Fotos ──────────────────────────────────────────────────────────────────
test('IDOR de fotos: pôr a foto de outra pessoa na galeria e tirar NÃO apaga a dela', async () => {
  const destruidas = [];
  userController.__setDestroyMedia(async (url) => { destruidas.push(url); });
  const vitima = await usuario('Vitima', { photos: [FOTO('vitima')], foto_url: FOTO('vitima') });
  const atacante = await usuario('Atacante', { photos: [FOTO('atacante'), FOTO('minha-2')], foto_url: FOTO('atacante') });
  // Foto que a vítima mandou num chat (também não pode sumir).
  const outro = await usuario('Outro');
  const { conversa } = await matchComConversa(vitima, outro);
  await db.Message.create({ conversation_id: conversa.id, sender_id: vitima.id, content: FOTO('chat-vitima') });

  let res = await chamar(userController.atualizarPerfil, atacante.id, {
    body: { photos: [FOTO('atacante'), FOTO('minha-2'), FOTO('vitima'), FOTO('chat-vitima')] },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  // Tira as duas da vítima E uma foto própria (essa sim pode ir embora).
  res = await chamar(userController.atualizarPerfil, atacante.id, { body: { photos: [FOTO('atacante')] } });
  assert.equal(res.statusCode, 200);
  await esperar();

  assert.ok(!destruidas.includes(FOTO('vitima')), 'a foto de perfil da vítima ficou');
  assert.ok(!destruidas.includes(FOTO('chat-vitima')), 'a foto do chat da vítima ficou');
  assert.deepEqual(destruidas, [FOTO('minha-2')], 'a foto exclusiva de quem removeu é apagada normalmente');
});

test('galeria só aceita endereço http(s): "javascript:" é descartado e foto_url inválido → 400', async () => {
  userController.__setDestroyMedia(async () => {});
  const u = await usuario('Galeria');
  let res = await chamar(userController.atualizarPerfil, u.id, { body: { photos: ['javascript:alert(1)', 'nada', FOTO('ok')] } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.user.photos, [FOTO('ok')]);
  res = await chamar(userController.atualizarPerfil, u.id, { body: { foto_url: 'javascript:alert(1)' } });
  assert.equal(res.statusCode, 400);
});

// ── Encontros (double opt-in) ──────────────────────────────────────────────
test('marcar encontro exige Match, na conversa dos dois (antes: qualquer pessoa na agenda de qualquer um)', async () => {
  const ana = await usuario('AnaEnc');
  const bia = await usuario('BiaEnc');
  const estranha = await usuario('Estranha');
  const { conversa } = await matchComConversa(ana, bia);
  const amanha = new Date(Date.now() + 86400000).toISOString();

  // Sem Match com a estranha: nem com a conversa de outra pessoa, nem inventando id.
  let res = await chamar(eventController.criarEncontro, ana.id, { body: { conversation_id: conversa.id, other_user_id: estranha.id, scheduled_at: amanha } });
  assert.equal(res.statusCode, 403);
  res = await chamar(eventController.criarEncontro, estranha.id, { body: { conversation_id: conversa.id, other_user_id: ana.id, scheduled_at: amanha } });
  assert.equal(res.statusCode, 403, 'quem não participa da conversa não marca encontro nela');
  res = await chamar(eventController.criarEncontro, ana.id, { body: { conversation_id: 999999999, other_user_id: estranha.id, scheduled_at: amanha } });
  assert.equal(res.statusCode, 403);
  // Dados inválidos.
  res = await chamar(eventController.criarEncontro, ana.id, { body: { conversation_id: conversa.id, other_user_id: bia.id, scheduled_at: 'amanhã cedo' } });
  assert.equal(res.statusCode, 400);
  res = await chamar(eventController.criarEncontro, ana.id, { body: { conversation_id: conversa.id, other_user_id: ana.id, scheduled_at: amanha } });
  assert.equal(res.statusCode, 400);
  res = await chamar(eventController.criarEncontro, ana.id, { body: { conversation_id: 'abc', other_user_id: 'xyz', scheduled_at: amanha } });
  assert.equal(res.statusCode, 400);

  const agendaDaEstranha = await chamar(eventController.meusEncontros, estranha.id);
  assert.equal(agendaDaEstranha.body.length, 0, 'nada apareceu na agenda de quem não é Match');

  // Com Match, pela conversa dos dois: funciona como antes.
  res = await chamar(eventController.criarEncontro, bia.id, { body: { conversation_id: String(conversa.id), other_user_id: ana.id, titulo: 'Café', scheduled_at: amanha } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const agendaDaAna = await chamar(eventController.meusEncontros, ana.id);
  assert.ok(agendaDaAna.body.some((e) => e.tipo === 'agendado' && e.otherUserId === bia.id));
});

test('Encontros com mês/ano inválidos → 400 (antes: 500)', async () => {
  const u = await usuario('Calendario');
  assert.equal((await chamar(eventController.meusEncontros, u.id, { query: { mes: 'abc', ano: '2026' } })).statusCode, 400);
  assert.equal((await chamar(eventController.meusEncontros, u.id, { query: { mes: '13', ano: '2026' } })).statusCode, 400);
  assert.equal((await chamar(eventController.meusEncontros, u.id, { query: { mes: '6', ano: '2026' } })).statusCode, 200);
});

// ── Banimento ──────────────────────────────────────────────────────────────
test('conta banida perde o acesso NA HORA no REST (token antigo não vale mais)', async () => {
  const u = await usuario('Banivel');
  const token = jwt.sign({ id: u.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const passar = async () => {
    const res = mockRes();
    let liberou = false;
    await new Promise((resolve) => {
      auth({ headers: { authorization: `Bearer ${token}` } }, Object.assign(res, {
        json(p) { this.body = p; resolve(); return this; },
      }), () => { liberou = true; resolve(); });
    });
    return { liberou, res };
  };
  assert.equal((await passar()).liberou, true, 'antes do banimento o token vale');
  await db.User.update({ is_banned: true }, { where: { id: u.id } });
  const depois = await passar();
  assert.equal(depois.liberou, false);
  assert.equal(depois.res.statusCode, 401);
  assert.equal(depois.res.body.code, 'account_banned');
});

test('banir derruba as conexões em tempo real da pessoa', async () => {
  const admin = await usuario('AdminSeg', { is_admin: true });
  const alvo = await usuario('AlvoBan');
  const report = await db.Report.create({ reporter_id: admin.id, reported_id: alvo.id, reason: 'spam', status: 'pending' });
  const io = ioFalso();
  const res = await chamar(reportController.banUser, admin.id, { params: { id: String(report.id) }, io });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(io.desconectados, [`user:${alvo.id}`]);
  assert.equal((await db.User.findByPk(alvo.id)).is_banned, true);
});

test('socket: token de conta banida ou excluída é recusado no handshake (banco real)', async () => {
  const ativa = await usuario('SockAtiva');
  const banida = await usuario('SockBanida', { is_banned: true });
  const excluida = await usuario('SockExcluida');
  await excluida.destroy(); // soft delete, como na exclusão de conta
  const io = { middleware: null, use(fn) { this.middleware = fn; }, on() {} };
  setupSocket(io, { db, verifyToken: async (t) => ({ id: t }), logger: { log() {}, error() {} }, communities: false });
  const conectar = (id) => new Promise((resolve) => {
    const socket = { handshake: { auth: { token: id } } };
    io.middleware(socket, (err) => resolve({ err, socket }));
  });
  const ok = await conectar(ativa.id);
  assert.equal(ok.err, undefined);
  assert.equal(ok.socket.user.id, ativa.id);
  assert.ok((await conectar(banida.id)).err instanceof Error, 'banida');
  assert.ok((await conectar(excluida.id)).err instanceof Error, 'excluída');
});

test('Descobrir não mostra conta banida', async () => {
  const quemBusca = await usuario('Buscador');
  const visivel = await usuario('VisivelDescobrir', { photos: [FOTO('visivel')], foto_url: FOTO('visivel') });
  const banida = await usuario('BanidaDescobrir', { is_banned: true, photos: [FOTO('banida')], foto_url: FOTO('banida') });
  const res = await chamar(userController.buscarPerfis, quemBusca.id, { query: { limit: '100' } });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.perfis.some((p) => p.id === visivel.id), 'controle: a conta normal aparece');
  assert.ok(!res.body.perfis.some((p) => p.id === banida.id), 'a banida não aparece');
});

// ── Comunidades: salas do socket ───────────────────────────────────────────
test('sair do subgrupo e da comunidade tira o socket das salas (sem receber mensagens novas)', async () => {
  const ana = await usuario('AnaCom');
  const bia = await usuario('BiaCom');
  await matchComConversa(ana, bia);
  const c = await svc.criarComunidade({ db, actorId: ana.id, data: { name: 'Segurança Salas', initialMemberIds: [bia.id] } });
  comunidades.push(c.id);
  const grupo = await svc.criarGrupo({ db, communityId: c.id, actorId: ana.id, data: { name: 'Trilhas' } });
  await svc.entrarNoGrupo({ db, communityId: c.id, groupId: grupo.id, userId: bia.id });

  const io = ioFalso();
  await svc.sairDoGrupo({ db, io, communityId: c.id, groupId: grupo.id, userId: bia.id });
  assert.deepEqual(io.saidas, [{ sala: `user:${bia.id}`, salas: [`community_group_${grupo.id}`] }]);

  io.saidas.length = 0;
  await svc.sair({ db, io, communityId: c.id, userId: bia.id });
  assert.equal(io.saidas.length, 1);
  assert.equal(io.saidas[0].sala, `user:${bia.id}`);
  assert.ok(io.saidas[0].salas.includes(`community_${c.id}`));
  const grupos = await db.CommunityGroup.findAll({ where: { community_id: c.id }, attributes: ['id'] });
  for (const g of grupos) assert.ok(io.saidas[0].salas.includes(`community_group_${g.id}`));
});

// ── Chat 1:1 ───────────────────────────────────────────────────────────────
test('chat: texto vazio ou acima de 4000 caracteres → 400; conversa alheia → 403', async () => {
  const ana = await usuario('AnaChat');
  const bia = await usuario('BiaChat');
  const intrusa = await usuario('Intrusa');
  const { conversa } = await matchComConversa(ana, bia);
  assert.equal((await chamar(messageController.sendMessage, ana.id, { body: { conversation_id: conversa.id, content: '   ' } })).statusCode, 400);
  assert.equal((await chamar(messageController.sendMessage, ana.id, { body: { conversation_id: conversa.id, content: 'a'.repeat(4001) } })).statusCode, 400);
  assert.equal((await chamar(messageController.sendMessage, ana.id, { body: { conversation_id: 'abc', content: 'oi' } })).statusCode, 404);
  assert.equal((await chamar(messageController.sendMessage, intrusa.id, { body: { conversation_id: conversa.id, content: 'oi' } })).statusCode, 403);
  const ok = await chamar(messageController.sendMessage, ana.id, { body: { conversation_id: conversa.id, content: 'Oi, Bia!' } });
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.body.content, 'Oi, Bia!');
});

test('foto enviada para conversa alheia é recusada E apagada da nuvem (sem arquivo órfão)', async () => {
  const ana = await usuario('AnaFoto');
  const bia = await usuario('BiaFoto');
  const intrusa = await usuario('IntrusaFoto');
  const { conversa } = await matchComConversa(ana, bia);
  const original = viewOnce.defaultDestroyMedia;
  const apagadas = [];
  viewOnce.defaultDestroyMedia = async (url) => { apagadas.push(url); return { result: 'ok' }; };
  try {
    const res = await chamar(messageController.sendImageMessage, intrusa.id, {
      body: { conversation_id: String(conversa.id) }, file: { path: FOTO('intrusa') },
    });
    assert.equal(res.statusCode, 403);
    await esperar(50);
    assert.deepEqual(apagadas, [FOTO('intrusa')]);
    assert.equal(await db.Message.count({ where: { conversation_id: conversa.id } }), 0);
  } finally {
    viewOnce.defaultDestroyMedia = original;
  }
});

// ── LGPD e cadastro ────────────────────────────────────────────────────────
test('exportação de dados traz as mensagens que a pessoa enviou (antes: sempre vazia)', async () => {
  const ana = await usuario('AnaExport');
  const bia = await usuario('BiaExport');
  const { conversa } = await matchComConversa(ana, bia);
  await db.Message.create({ conversation_id: conversa.id, sender_id: ana.id, content: 'mensagem da Ana' });
  await db.Message.create({ conversation_id: conversa.id, sender_id: bia.id, content: 'mensagem da Bia' });
  const res = await chamar(userController.exportUserData, ana.id);
  assert.equal(res.statusCode, 200);
  const dados = JSON.parse(res.body);
  assert.deepEqual(dados.mensagens.map((m) => m.content), ['mensagem da Ana']);
  assert.equal(dados.perfil.password_hash, undefined);
});

test('cadastro com tipos errados ou e-mail sem @ → 400 (antes: 500)', async () => {
  const casos = [
    { name: 'X', email: { $ne: '' }, password: '123456' },
    { name: 'X', email: 'x@teste.local', password: 123456 },
    { name: ['X'], email: 'x@teste.local', password: '123456' },
    { name: 'X', email: 'sem-arroba', password: '123456' },
  ];
  for (const body of casos) {
    const res = await chamar(userController.register, null, { body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
});
