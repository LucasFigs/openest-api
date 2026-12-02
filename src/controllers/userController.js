const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../models');
const { fotosDoPerfil } = require('../services/publicProfile');
const { midiaEmUso } = require('../services/mediaRefs');

// T021 — limite da galeria de fotos de perfil (grid de até N no mobile/web).
const MAX_PROFILE_PHOTOS = 6;

// Remove do Cloudinary a foto tirada da galeria (só URLs do Cloudinary).
// Trocável nos testes via userController.__setDestroyMedia.
let destroyMedia = (url) => require('../services/viewOnce').defaultDestroyMedia(url);

/**
 * T021 — normaliza a lista ordenada de fotos do perfil.
 *
 * Mantém a ordem enviada pelo cliente (posição 0 = foto principal), remove
 * entradas que não sejam strings vazias/duplicadas e respeita o limite N.
 * Retorna null quando o valor nem é uma lista (para a API rejeitar com 400).
 */
const urlDeImagemValida = (url) => typeof url === 'string' && url.length <= 1000 && /^https?:\/\/\S+$/i.test(url.trim());

function normalizePhotos(list) {
  if (!Array.isArray(list)) return null;

  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const url = item.trim();
    // Só endereço http(s) de imagem (antes valia qualquer texto, ex.: "javascript:...").
    if (!url || !urlDeImagemValida(url) || seen.has(url)) continue;
    seen.add(url);
    normalized.push(url);
    if (normalized.length >= MAX_PROFILE_PHOTOS) break;
  }
  return normalized;
}

const register = async (req, res) => {
  try {
    const body = req.body || {};
    // Tipos conferidos: antes um e-mail/senha que não fosse texto (número,
    // objeto) passava daqui e estourava 500 no bcrypt/Sequelize.
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!name || !email || password.length < 6) {
      return res.status(400).json({ error: "Dados inválidos. Nome, e-mail e senha (mín. 6 caracteres) são obrigatórios." });
    }
    if (name.length > 100 || email.length > 254 || password.length > 128 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Confira o nome, o e-mail e a senha informados." });
    }
    const userExists = await db.User.findOne({ where: { email } });
    if (userExists) return res.status(409).json({ error: "Este e-mail já está cadastrado." });

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    const newUser = await db.User.create({ name, email, password_hash: hashedPassword });

    const token = jwt.sign(
      { id: newUser.id, email: newUser.email },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
    );

    return res.status(201).json({
      message: "Usuário cadastrado com sucesso!",
      user: { id: newUser.id, name: newUser.name, email: newUser.email },
      token
    });
  } catch (error) {
    console.error('Erro no cadastro:', error);
    return res.status(500).json({ error: "Erro interno ao processar cadastro." });
  }
};

const login = async (req, res) => {
  try {
    const { email, password } = req.body || {};
    // Formulário vazio/incompleto é erro do cliente (antes virava 500 no Sequelize).
    if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({ message: "Informe e-mail e senha." });
    }
    const user = await db.User.findOne({ where: { email } });
    if (!user) return res.status(401).json({ message: "E-mail ou senha incorretos." });
    if (user.is_banned) return res.status(403).json({ message: "Acesso negado. Sua conta foi banida por violação das nossas diretrizes." });

    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) return res.status(401).json({ message: "E-mail ou senha incorretos." });

    const token = jwt.sign(
      { id: user.id, email: user.email, is_admin: user.is_admin },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN }
    );

    return res.status(200).json({
      // Fotos já no login: sem elas a sessão do web/app ficava sem foto
      // (o "É um Match!" e a barra lateral caíam nas iniciais).
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        is_admin: user.is_admin,
        foto_url: fotosDoPerfil(user.foto_url, user.photos)[0] || null,
        photos: fotosDoPerfil(user.foto_url, user.photos),
        avatar: fotosDoPerfil(user.foto_url, user.photos)[0] || null,
        verificado: Boolean(user.verificado),
      },
      token
    });
  } catch (error) {
    console.error('Erro no login:', error);
    return res.status(500).json({ message: "Erro interno ao realizar login." });
  }
};

const forgotPassword = async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  // Sem e-mail: 400 (antes ia vazio ao banco e virava 500).
  if (!email) return res.status(400).json({ error: "Informe o e-mail da conta." });
  try {
    const [userCheck] = await db.sequelize.query(
      'SELECT id FROM "Users" WHERE email = $1',
      { bind: [email], type: db.sequelize.QueryTypes.SELECT }
    );
    if (!userCheck) return res.json({ message: "Se este e-mail estiver cadastrado, um link de recuperação foi enviado." });

    const token = crypto.randomBytes(20).toString('hex');
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 1);

    await db.sequelize.query(
      'INSERT INTO password_resets (email, token, expires_at) VALUES ($1, $2, $3)',
      { bind: [email, token, expiresAt] }
    );

    // O link abre a tela de recuperação do WEB (a API só responde JSON).
    // No app, a pessoa cola o token na tela "Redefinir senha".
    const webUrl = (process.env.WEB_APP_URL || 'http://localhost:5173').replace(/\/+$/, '');
    console.log(`--- ENVIO DE E-MAIL (MOCK) ---`);
    console.log(`Para: ${email}`);
    console.log(`Link (web): ${webUrl}/recovery?token=${token}`);
    console.log(`Token (app): ${token}`);
    console.log(`------------------------------`);

    res.json({ message: "Se este e-mail estiver cadastrado, um link de recuperação foi enviado." });
  } catch (error) {
    console.error("Erro no forgotPassword:", error);
    res.status(500).json({ error: "Erro interno no servidor." });
  }
};

const MIN_PASSWORD_LENGTH = 6;

const resetPassword = async (req, res) => {
  const { token, newPassword } = req.body || {};
  // Mesma regra do cadastro; antes a senha nova não era validada aqui.
  if (!token || typeof token !== 'string' || typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({
      error: `Informe o token e uma senha com pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`,
    });
  }
  try {
    const [resetRequest] = await db.sequelize.query(
      'SELECT email, expires_at FROM password_resets WHERE token = $1',
      { bind: [token], type: db.sequelize.QueryTypes.SELECT }
    );
    if (!resetRequest || new Date() > new Date(resetRequest.expires_at)) {
      return res.status(400).json({ error: "Token inválido ou expirado." });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await db.sequelize.query('UPDATE "Users" SET password_hash = $1 WHERE email = $2', { bind: [hashedPassword, resetRequest.email] });
    await db.sequelize.query('DELETE FROM password_resets WHERE token = $1', { bind: [token] });

    res.json({ message: "Senha atualizada com sucesso! Agora você já pode logar." });
  } catch (error) {
    console.error("Erro no resetPassword:", error);
    res.status(500).json({ error: "Erro interno ao redefinir senha." });
  }
};

const uploadPhoto = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "Nenhuma imagem enviada." });
    }

    const imageUrl = req.file.path || req.file.secure_url;

    if (!imageUrl) {
      return res.status(500).json({ error: "Cloudinary não retornou a URL da imagem." });
    }

    const userId = req.user.id;

    // T021: a foto enviada pelo upload passa a ser a principal (posição 0 da
    // galeria) e o foto_url acompanha — assim o Card de Descoberta sempre
    // mostra a primeira foto da ordem gerenciada pelo usuário.
    const usuario = await db.User.findByPk(userId, { attributes: ['photos'] });
    const fotosAtuais = normalizePhotos(usuario && usuario.photos) || [];
    const photos = [imageUrl, ...fotosAtuais.filter((url) => url !== imageUrl)];

    await db.User.update(
      { foto_url: imageUrl, photos },
      { where: { id: userId } }
    );

    return res.status(200).json({
      message: "Foto de perfil atualizada com sucesso!",
      url: imageUrl,
      photos
    });
  } catch (error) {
    console.error("Erro no upload:", error);
    return res.status(500).json({ error: "Erro ao salvar a foto no perfil." });
  }
};

// ---------------------------------------------------------------------------
// T023 — Verificação de selfie (selo "Verificado")
// ---------------------------------------------------------------------------
// POST /api/users/verify-photo — recebe a selfie tirada na câmera frontal.
// O upload roda pelo mesmo multer do Cloudinary do upload de foto
// (upload.single('image')). Nesta versão a checagem é aprovada no próprio
// envio (auto-approval, como definido no T023); uma fila de revisão manual
// pode substituir o update abaixo sem mudar o contrato da rota.
// Resposta: { message, verificado, selfie_url }
const verificarFoto = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "Nenhuma selfie enviada." });
    }
    const selfieUrl = req.file.path || req.file.secure_url;
    if (!selfieUrl) {
      return res.status(500).json({ error: "Cloudinary não retornou a URL da selfie." });
    }
    await db.User.update({ verificado: true, selfie_url: selfieUrl }, { where: { id: req.user.id } });
    return res.status(200).json({
      message: "Selfie recebida e aprovada! Seu perfil agora está verificado.",
      verificado: true,
      selfie_url: selfieUrl,
    });
  } catch (error) {
    console.error("Erro na T023 (verificacao de selfie):", error);
    return res.status(500).json({ error: "Erro ao processar a verificação de foto." });
  }
};

// PATCH /api/users/change-password { currentPassword, newPassword } — troca a
// senha de quem está logado (confere a senha atual; mesma regra do cadastro).
const alterarSenha = async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string') {
    return res.status(400).json({ error: "Informe a senha atual e a nova senha." });
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `A nova senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.` });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: "A nova senha precisa ser diferente da atual." });
  }
  try {
    const user = await db.User.findByPk(req.user.id, { attributes: ['id', 'password_hash'] });
    if (!user) return res.status(404).json({ error: "Usuário não encontrado." });
    const confere = user.password_hash ? await bcrypt.compare(currentPassword, user.password_hash) : false;
    // 400 (não 401): errar a senha atual não pode parecer "sessão expirada".
    if (!confere) return res.status(400).json({ error: "A senha atual está incorreta." });
    const hash = await bcrypt.hash(newPassword, await bcrypt.genSalt(10));
    await db.User.update({ password_hash: hash }, { where: { id: user.id } });
    return res.status(200).json({ message: "Senha alterada com sucesso!" });
  } catch (error) {
    console.error("Erro ao alterar senha:", error);
    return res.status(500).json({ error: "Erro interno ao alterar a senha." });
  }
};

const obterPerfil = async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await db.User.findByPk(userId, {
      attributes: { exclude: ['password_hash'] }
    });
    if (!user) return res.status(404).json({ error: "Usuário não encontrado." });
    return res.status(200).json(user);
  } catch (error) {
    console.error("Erro na T024:", error);
    return res.status(500).json({ error: "Erro interno ao obter dados do perfil." });
  }
};

const atualizarPerfil = async (req, res) => {
  try {
    const userId = req.user.id;
    
    // 🔥 AGORA INCLUÍMOS O foto_url NA DESESTRUTURAÇÃO
    const { name, birth_date, bio, status_relacionamento, modo_discreto, foto_url, photos,
      gender, username, language, education, cityNeighborhood } = req.body;

    const camposParaAtualizar = {};
    // Nome é obrigatório no banco: vazio/nulo vira 400 (antes estourava 500).
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: "O nome não pode ficar vazio." });
      }
      camposParaAtualizar.name = name.trim();
    }
    // Campos de perfil adicionais (mobile). Só atualiza o que veio no corpo.
    if (gender !== undefined) camposParaAtualizar.gender = gender;
    if (username !== undefined) camposParaAtualizar.username = username;
    if (language !== undefined) camposParaAtualizar.language = language;
    if (education !== undefined) camposParaAtualizar.education = education;
    if (cityNeighborhood !== undefined) camposParaAtualizar.cityNeighborhood = cityNeighborhood;
    
    if (birth_date !== undefined) {
      if (birth_date && birth_date !== 'Invalid date' && birth_date !== 'Invalid Date' && String(birth_date).trim() !== '') {
        // Data que o PostgreSQL não entende (ex.: "abc") vira 400, não 500.
        const valor = String(birth_date).trim();
        const data = new Date(/^\d{4}-\d{2}-\d{2}$/.test(valor) ? `${valor}T12:00:00` : valor);
        if (Number.isNaN(data.getTime()) || data.getFullYear() < 1900 || data > new Date()) {
          return res.status(400).json({ error: "Data de nascimento inválida." });
        }
        camposParaAtualizar.birth_date = valor;
      }
    }

    if (bio !== undefined) camposParaAtualizar.bio = bio;
    if (status_relacionamento !== undefined) camposParaAtualizar.status_relacionamento = status_relacionamento;

    // T021 — galeria ordenada de fotos: a lista enviada define a ordem exibida
    // no Card de Descoberta e a posição 0 é a foto principal (foto_url).
    // (Este bloco tinha sumido num merge: o web/mobile enviavam só
    // { photos, foto_url }, caíam no 400 abaixo e apagar/adicionar foto falhava.)
    let fotosRemovidas = [];
    if (photos !== undefined) {
      const fotos = normalizePhotos(photos);
      if (fotos === null) {
        return res.status(400).json({ error: "photos precisa ser uma lista de URLs de imagem." });
      }
      const usuario = await db.User.findByPk(userId, { attributes: ['photos', 'foto_url'] });
      const anteriores = normalizePhotos(usuario && usuario.photos) || [];
      fotosRemovidas = anteriores.filter((url) => !fotos.includes(url));
      camposParaAtualizar.photos = fotos;
      camposParaAtualizar.foto_url = fotos[0] || null;
    } else if (foto_url !== undefined) {
      // Compatibilidade com clientes antigos (T020) que só enviam foto_url:
      // a galeria acompanha, mantendo o invariante foto_url === photos[0].
      if (foto_url && !urlDeImagemValida(foto_url)) {
        return res.status(400).json({ error: "foto_url precisa ser o endereço (http/https) de uma imagem." });
      }
      camposParaAtualizar.foto_url = foto_url || null;
      const usuario = await db.User.findByPk(userId, { attributes: ['photos'] });
      const fotosAtuais = normalizePhotos(usuario && usuario.photos) || [];
      camposParaAtualizar.photos = foto_url
        ? [foto_url, ...fotosAtuais.filter((url) => url !== foto_url)]
        : [];
    }

    if (Object.keys(camposParaAtualizar).length === 0) {
      return res.status(400).json({ error: "Nenhum campo válido enviado para atualização." });
    }

    const [updated] = await db.User.update(camposParaAtualizar, { where: { id: userId } });
    if (!updated) return res.status(404).json({ error: "Usuário não encontrado." });

    // Foto tirada da galeria: apaga do Cloudinary em segundo plano. Se falhar
    // (ou não achar o public_id), o perfil já foi atualizado do mesmo jeito.
    // Só apaga se NINGUÉM mais usa a URL (outro perfil, chat, comunidade):
    // antes dava para apagar a foto de outra pessoa pondo a URL dela na própria
    // galeria e tirando em seguida (ver services/mediaRefs.js).
    fotosRemovidas.forEach((url) => {
      Promise.resolve()
        .then(async () => {
          if (await midiaEmUso(db, url, userId)) return { skipped: true };
          return destroyMedia(url);
        })
        .catch((err) => console.warn('[fotos] Não apagou do Cloudinary:', url, err && err.message));
    });

    const userAtualizado = await db.User.findByPk(userId, {
      attributes: { exclude: ['password_hash'] }
    });

    return res.status(200).json({ message: "Perfil atualizado com sucesso!", user: userAtualizado });
  } catch (error) {
    // Validação do banco (ex.: campo obrigatório, texto longo demais) é erro do pedido.
    if (error && /Sequelize(Validation|DatabaseError)/.test(error.name || '') && !/connect/i.test(error.message || '')) {
      return res.status(400).json({ error: "Dados inválidos para atualizar o perfil." });
    }
    console.error("Erro na T025:", error);
    return res.status(500).json({ error: "Erro interno ao atualizar perfil." });
  }
};

// ---------------------------------------------------------------------------
// T022 — Modo Discreto (privacidade principal do app)
// ---------------------------------------------------------------------------
// Texto de impacto devolvido junto da flag para o app avisar o usuário.
const IMPACTO_MODO_DISCRETO_ATIVADO =
  "Seu perfil deixa de aparecer no Discovery para todos os usuários. " +
  "Matches e conversas ativos continuam funcionando e seu nome fica oculto " +
  "nas notificações de mensagem.";
const IMPACTO_MODO_DISCRETO_DESATIVADO =
  "Seu perfil volta a aparecer no Discovery e seu nome volta a ser exibido " +
  "nas notificações de mensagem.";

/**
 * PATCH /api/users/perfil — altera apenas a flag modo_discreto.
 *
 * Validação estrita de booleano e retorno com o aviso de impacto, para o
 * cliente informar o usuário (critério de aceite da T022). A flag já é
 * respeitada por buscarPerfis (exclui discretos do Discovery) e pelo
 * messageController (anonimiza notificações de mensagem).
 */
const atualizarModoDiscreto = async (req, res) => {
  try {
    const { modo_discreto } = req.body;

    if (typeof modo_discreto !== 'boolean') {
      return res.status(400).json({ error: "modo_discreto deve ser true ou false." });
    }

    const userId = req.user.id;
    const [updated] = await db.User.update(
      { modo_discreto },
      { where: { id: userId } }
    );
    if (!updated) return res.status(404).json({ error: "Usuário não encontrado." });

    return res.status(200).json({
      message: modo_discreto
        ? "Modo Discreto ativado com sucesso!"
        : "Modo Discreto desativado com sucesso!",
      modo_discreto,
      impacto: modo_discreto
        ? IMPACTO_MODO_DISCRETO_ATIVADO
        : IMPACTO_MODO_DISCRETO_DESATIVADO
    });
  } catch (error) {
    console.error("Erro na T022 (modo_discreto):", error);
    return res.status(500).json({ error: "Erro interno ao atualizar o Modo Discreto." });
  }
};

// Teto do tamanho de página da Descoberta (web e mobile pedem 10).
const BUSCAR_LIMITE_MAX = 100;

// IDs que a Descoberta deve esconder de `userId`: ele mesmo, todo perfil com
// que já interagiu (qualquer tipo) e todo perfil com quem tem match.
const idsJaProcessados = async (userId) => {
  const { Op } = db.Sequelize;
  const [interagidos, matches] = await Promise.all([
    db.Interaction.findAll({ where: { from_user_id: userId }, attributes: ['to_user_id'] }),
    db.Match.findAll({
      where: { [Op.or]: [{ user1_id: userId }, { user2_id: userId }] },
      attributes: ['user1_id', 'user2_id'],
    }),
  ]);
  const ids = new Set([userId]);
  interagidos.forEach((i) => ids.add(i.to_user_id));
  matches.forEach((m) => ids.add(m.user1_id === userId ? m.user2_id : m.user1_id));
  return [...ids];
};

const buscarPerfis = async (req, res) => {
  try {
    const { Op } = db.Sequelize;
    const userId = req.user.id;

    // Paginação e idades saneadas: valores inválidos (ex.: limit=abc,
    // page=-1, idade_min=xyz) usam o padrão em vez de derrubar a query (500).
    const inteiro = (valor, padrao, min, max) => {
      const n = Number.parseInt(valor, 10);
      if (!Number.isFinite(n)) return padrao;
      return Math.min(Math.max(n, min), max);
    };
    const { status } = req.query;
    const page = inteiro(req.query.page, 1, 1, 10000);
    const limit = inteiro(req.query.limit, 10, 1, BUSCAR_LIMITE_MAX);
    const idade_min = inteiro(req.query.idade_min, null, 18, 120);
    const idade_max = inteiro(req.query.idade_max, null, 18, 120);
    const offset = (page - 1) * limit;

    // Nunca devolve quem eu já processei: qualquer interação minha (like,
    // pass — o bloqueio também é gravado como pass) e quem já é meu match
    // (mesmo que a curtida tenha sido desfeita e o match mantido).
    const idsParaExcluir = await idsJaProcessados(userId);

    let whereClause = {
      id: { [Op.notIn]: idsParaExcluir },
      modo_discreto: false,
      // Conta banida não aparece mais para ninguém (antes seguia no Descobrir).
      is_banned: { [Op.not]: true },
    };

    if (idade_min || idade_max) {
      const hoje = new Date();
      whereClause.birth_date = {};

      if (idade_min) {
        const dataLimiteMax = new Date(hoje.getFullYear() - idade_min, hoje.getMonth(), hoje.getDate());
        whereClause.birth_date[Op.lte] = dataLimiteMax;
      }

      if (idade_max) {
        const dataLimiteMin = new Date(hoje.getFullYear() - idade_max - 1, hoje.getMonth(), hoje.getDate());
        whereClause.birth_date[Op.gte] = dataLimiteMin;
      }
    }

    if (status) {
      whereClause.status_relacionamento = {
        [Op.in]: Array.isArray(status) ? status : [status]
      };
    }

    // (A coluna "interesses" não existe no model: o filtro virava 500.)
    if (req.query.interesses && db.User.rawAttributes.interesses) {
      const tags = Array.isArray(req.query.interesses) ? req.query.interesses : [req.query.interesses];
      whereClause.interesses = { [Op.overlap]: tags };
    }

    const fetchPerfis = async (where) => db.User.findAndCountAll({
      where,
      limit,
      offset,
      // T023 — verificado alimenta o selo "Verificado" do card no Discovery.
      attributes: ['id', 'name', 'birth_date', 'status_relacionamento', 'foto_url', 'photos', 'bio', 'verificado'],
      order: [['created_at', 'DESC']]
    });

    let { count, rows: perfis } = await fetchPerfis(whereClause);

    let fallback_aplicado = false;
    const THRESHOLD_MINIMO = 5;

    if (count < THRESHOLD_MINIMO) {
      console.log(`[LOG] Fallback acionado. Resultados: ${count}`);
      fallback_aplicado = true;
      const whereFallback = { ...whereClause };
      delete whereFallback.status_relacionamento;
      delete whereFallback.birth_date;
      delete whereFallback.interesses;

      const fallback = await fetchPerfis(whereFallback);
      perfis = fallback.rows;
      count  = fallback.count;
    }

    const perfisFormatados = perfis.map(u => {
      const dados = u.toJSON();
      let idade = null;
      if (dados.birth_date) {
        const nascimento = new Date(dados.birth_date);
        const hoje = new Date();
        idade = hoje.getFullYear() - nascimento.getFullYear();
        const mesPassou = hoje.getMonth() > nascimento.getMonth() ||
          (hoje.getMonth() === nascimento.getMonth() && hoje.getDate() >= nascimento.getDate());
        if (!mesPassou) idade--;
      }
      return { ...dados, idade, birth_date: undefined };
    });

    return res.status(200).json({
      total_resultados: count,
      total_paginas: Math.ceil(count / limit),
      pagina_atual: page,
      hasMore: page < Math.ceil(count / limit),
      fallback_aplicado,
      perfis: perfisFormatados
    });

  } catch (error) {
    console.error("Erro na busca T039:", error);
    return res.status(500).json({ error: "Erro interno ao buscar perfis." });
  }
};

const deleteAccount = async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await db.User.findByPk(userId);
    if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

    const emailAnonimizado = `excluido_${Date.now()}_${userId}@openest.com`;
    await user.update({
      name: 'Usuário Excluído',
      email: emailAnonimizado,
      foto_url: null,
      photos: [],
      bio: null,
      password_hash: 'deleted',
      status_relacionamento: 'individual'
    });

    // Sai de todas as comunidades (já com o nome anonimizado). Se era o único
    // admin, a administração passa adiante; sem ninguém, a comunidade some.
    if (db.CommunityMember) {
      const io = req.app && typeof req.app.get === 'function' ? req.app.get('socketio') : null;
      const participacoes = await db.CommunityMember.findAll({ where: { user_id: userId }, attributes: ['community_id'] });
      for (const p of participacoes) {
        await require('../services/communities')
          .sair({ db, io, communityId: p.community_id, userId })
          .catch((err) => console.error('Erro ao sair da comunidade na exclusão de conta:', err.message));
      }
    }
    // Encerra os Matches da pessoa (conversa, mensagens, encontros) e tira as
    // curtidas dela — sem isso quem ficava via um "Usuário" fantasma em
    // Conversas e o convite dela em Encontros.
    const io = req.app && typeof req.app.get === 'function' ? req.app.get('socketio') : null;
    await require('../services/accountCleanup').encerrarVinculosDaConta({ db, io, userId, destroyMedia });
    await user.destroy();

    return res.status(200).json({ message: 'Sua conta foi excluída e seus dados anonimizados com sucesso.' });
  } catch (error) {
    console.error("Erro ao excluir conta (LGPD):", error);
    return res.status(500).json({ error: 'Erro interno ao processar a exclusão da conta.' });
  }
};

const exportUserData = async (req, res) => {
  try {
    const userId = req.user.id;
    const { Op } = db.Sequelize;

    const user = await db.User.findByPk(userId, {
      attributes: { exclude: ['password_hash', 'deleted_at'] }
    });
    if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

    const Match       = db.Match || db.match || null;
    const Message     = db.Message || db.message || null;
    const Interaction = db.Interaction || db.interaction || null;

    const matches      = Match       ? await Match.findAll({ where: { [Op.or]: [{ user1_id: userId }, { user2_id: userId }] } }).catch(() => []) : [];
    // As mensagens que a pessoa ENVIOU. (Antes filtrava por receiver_id, que
    // não existe: a consulta falhava e a exportação saía sempre sem mensagens.
    // As recebidas ficam de fora: incluir o conteúdo bruto delas vazaria a URL
    // de fotos de visualização única ainda não abertas.)
    const messages     = Message     ? await Message.findAll({ where: { sender_id: userId }, order: [['id', 'ASC']] }).catch(() => []) : [];
    const interactions = Interaction ? await Interaction.findAll({ where: { [Op.or]: [{ from_user_id: userId }, { to_user_id: userId }] } }).catch(() => []) : [];

    const exportData = { perfil: user, matches, mensagens: messages, interacoes: interactions, exportado_em: new Date() };

    res.setHeader('Content-Disposition', `attachment; filename=dados_openest_${userId}.json`);
    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    console.error("Erro ao exportar dados (LGPD):", error);
    return res.status(500).json({ error: 'Erro interno ao processar a exportação.' });
  }
};

// GET /api/users/:id — perfil completo de outra pessoa (todas as fotos, sem
// repetir) + relationshipWithMe ('none' | 'liked_by_me' | 'liked_me' | 'matched')
// e conversationId quando já há match. Mesmos campos públicos do chat.
const perfilDeUsuario = async (req, res) => {
  const likes = require('../services/likes');
  try {
    return res.status(200).json(await likes.perfilComRelacao({ db, meId: req.user.id, userId: req.params.id }));
  } catch (error) {
    if (error instanceof likes.LikeError) return res.status(error.status).json({ message: error.message, error: error.message });
    console.error("Erro ao carregar perfil:", error);
    return res.status(500).json({ error: 'Erro ao carregar o perfil.' });
  }
};

module.exports = {
  perfilDeUsuario,
  verificarFoto,
  alterarSenha,
  register,
  login,
  forgotPassword,
  resetPassword,
  uploadPhoto,
  buscarPerfis,
  idsJaProcessados,
  obterPerfil,
  atualizarPerfil,
  atualizarModoDiscreto,
  deleteAccount,
  exportUserData,
  // Só para testes: troca a remoção no Cloudinary.
  __setDestroyMedia: (fn) => { destroyMedia = fn; },
};