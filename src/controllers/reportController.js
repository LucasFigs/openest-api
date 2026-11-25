const { Report, User } = require('../models');
const { Op } = require('sequelize');

// Ids de usuário são UUID (comparar com parseInt nunca batia).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REASON = 255;
const MAX_DESCRIPTION = 1000;

// O id da denúncia é inteiro; qualquer outra coisa é "não encontrada" (404),
// e não um erro do Postgres (500).
const reportPorId = (id) => (/^\d+$/.test(String(id)) ? Report.findByPk(id) : Promise.resolve(null));

exports.createReport = async (req, res) => {
  try {
    const body = req.body || {};
    const reported_id = String(body.reported_id || '').trim();
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, MAX_REASON) : '';
    const description = typeof body.description === 'string'
      ? body.description.trim().slice(0, MAX_DESCRIPTION) || null
      : null;
    const reporter_id = req.user.id; // ID do usuário logado vindo do middleware auth

    if (!UUID_RE.test(reported_id)) {
      return res.status(400).json({ error: "Perfil denunciado inválido." });
    }
    if (!reason) {
      return res.status(400).json({ error: "Selecione um motivo para a denúncia." });
    }

    // 1. Validar que não está denunciando a si mesmo
    if (String(reporter_id) === reported_id) {
      return res.status(400).json({ error: "Você não pode denunciar o seu próprio perfil." });
    }

    const denunciado = await User.findByPk(reported_id, { attributes: ['id'] });
    if (!denunciado) {
      return res.status(404).json({ error: "Perfil não encontrado." });
    }

    // 2. Validar que não é uma denúncia duplicada (ainda pendente)
    const existingReport = await Report.findOne({
      where: {
        reporter_id,
        reported_id,
        status: 'pending'
      }
    });

    if (existingReport) {
      return res.status(400).json({ error: "Você já possui uma denúncia pendente para este usuário." });
    }

    // 3. Salvar denúncia com status 'pending'
    const report = await Report.create({
      reporter_id,
      reported_id,
      reason,
      description,
      status: 'pending'
    });

    // 4. Retornar resposta (Garantindo anonimato: não enviamos dados do denunciante)
    return res.status(201).json({
      message: "Denúncia enviada com sucesso. Nossa equipe irá analisar em breve.",
      report_id: report.id
    });

  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

exports.listReports = async (req, res) => {
  try {
    const { status, reported_id, date, page = 1, limit = 10 } = req.query;
    const offset = (page - 1) * limit;

    // Construção dinâmica dos filtros
    const whereClause = {};
    if (status) whereClause.status = status;
    if (reported_id) whereClause.reported_id = reported_id;
    if (date) {
      whereClause.created_at = { [Op.gte]: new Date(date) };
    }

    const { count, rows } = await Report.findAndCountAll({
      where: whereClause,
      include: [{
        model: User,
        as: 'ReportedUser', // O alias que definimos no model Report
        attributes: ['id', 'name', 'foto_url', 'email']
      }],
      limit: parseInt(limit),
      offset: parseInt(offset),
      order: [['created_at', 'DESC']]
    });

    return res.status(200).json({
      totalItems: count,
      totalPages: Math.ceil(count / limit),
      currentPage: parseInt(page),
      reports: rows
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

// Ação: Banir Usuário
exports.banUser = async (req, res) => {
  try {
    const { id } = req.params;
    const report = await reportPorId(id);

    if (!report) return res.status(404).json({ error: "Denúncia não encontrada." });

    // Marca o usuário como banido
    await User.update({ is_banned: true }, { where: { id: report.reported_id } });

    // Atualiza a denúncia
    await report.update({
      status: 'banned',
      reviewed_by: req.user.id,
      reviewed_at: new Date()
    });

    return res.json({ message: "Usuário banido e denúncia encerrada." });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

// Ação: Ignorar Denúncia
exports.dismissReport = async (req, res) => {
  try {
    const { id } = req.params;
    const report = await reportPorId(id);

    if (!report) return res.status(404).json({ error: "Denúncia não encontrada." });

    await report.update({
      status: 'dismissed',
      reviewed_by: req.user.id,
      reviewed_at: new Date()
    });

    return res.json({ message: "Denúncia ignorada." });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

// Ação: Enviar Aviso ao Usuário (supabase eu acho)
exports.sendWarning = async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body; // O admin envia o texto do aviso
    const report = await reportPorId(id);

    if (!report) return res.status(404).json({ error: "Denúncia não encontrada." });

    // Aqui você implementaria o envio de e-mail ou notificação push
    console.log(`AVISO ENVIADO para o usuário ${report.reported_id}: ${message}`);

    await report.update({
      status: 'reviewed',
      reviewed_by: req.user.id,
      reviewed_at: new Date()
    });

    return res.json({ message: "Aviso enviado e denúncia marcada como revisada." });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};