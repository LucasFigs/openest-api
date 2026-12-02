'use strict';

// Comunidades: hub + Avisos + subgrupos + mensagens + eventos.
// Idempotente: o servidor também cria as tabelas pelo sync() ao iniciar, então
// cada tabela só é criada se ainda não existir.
const TABELAS = [
  'communities', 'community_members', 'community_groups', 'community_group_members',
  'community_messages', 'community_message_views', 'community_events', 'community_event_participants',
];

module.exports = {
  async up(queryInterface, Sequelize) {
    const existentes = new Set((await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName)));
    const ts = {
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') },
    };
    const id = { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false };
    const usuario = (onDelete, allowNull) => ({
      type: Sequelize.UUID, allowNull, references: { model: 'Users', key: 'id' }, onUpdate: 'CASCADE', onDelete,
    });
    const ref = (model, onDelete = 'CASCADE', allowNull = false) => ({
      type: Sequelize.INTEGER, allowNull, references: { model, key: 'id' }, onUpdate: 'CASCADE', onDelete,
    });
    const criar = async (nome, colunas, indices = []) => {
      if (existentes.has(nome)) return;
      await queryInterface.createTable(nome, colunas);
      for (const [campos, opcoes] of indices) await queryInterface.addIndex(nome, campos, opcoes);
    };

    await criar('communities', {
      id,
      name: { type: Sequelize.STRING(80), allowNull: false },
      description: { type: Sequelize.TEXT },
      avatar_url: { type: Sequelize.STRING(500) },
      category: { type: Sequelize.STRING(40), allowNull: false, defaultValue: 'Geral' },
      privacy: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'open' },
      creator_id: usuario('SET NULL', true),
      ...ts,
    }, [[['privacy']], [['category']]]);

    await criar('community_members', {
      id,
      community_id: ref('communities'),
      user_id: usuario('CASCADE', false),
      role: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'member' },
      status: { type: Sequelize.STRING(10), allowNull: false, defaultValue: 'active' },
      added_by: usuario('SET NULL', true),
      ...ts,
    }, [[['community_id', 'user_id'], { unique: true }], [['user_id']]]);

    await criar('community_groups', {
      id,
      community_id: ref('communities'),
      name: { type: Sequelize.STRING(60), allowNull: false },
      description: { type: Sequelize.TEXT },
      is_announcement: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      is_default: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      created_by: usuario('SET NULL', true),
      ...ts,
    }, [[['community_id']]]);

    await criar('community_group_members', {
      id,
      group_id: ref('community_groups'),
      user_id: usuario('CASCADE', false),
      last_read_at: { type: Sequelize.DATE },
      ...ts,
    }, [[['group_id', 'user_id'], { unique: true }], [['user_id']]]);

    await criar('community_messages', {
      id,
      group_id: ref('community_groups'),
      sender_id: usuario('SET NULL', true),
      content: { type: Sequelize.TEXT },
      media_url: { type: Sequelize.STRING(500) },
      caption: { type: Sequelize.TEXT },
      is_view_once: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      reply_to_id: ref('community_messages', 'SET NULL', true),
      is_system: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      created_at: ts.created_at,
    }, [[['group_id', 'id']]]);

    await criar('community_message_views', {
      id,
      message_id: ref('community_messages'),
      user_id: usuario('CASCADE', false),
      created_at: ts.created_at,
    }, [[['message_id', 'user_id'], { unique: true }]]);

    await criar('community_events', {
      id,
      community_id: ref('communities'),
      title: { type: Sequelize.STRING(120), allowNull: false },
      description: { type: Sequelize.TEXT },
      location: { type: Sequelize.STRING(200) },
      event_date: { type: Sequelize.DATE, allowNull: false },
      created_by: usuario('SET NULL', true),
      ...ts,
    }, [[['community_id', 'event_date']]]);

    await criar('community_event_participants', {
      id,
      event_id: ref('community_events'),
      user_id: usuario('CASCADE', false),
      created_at: ts.created_at,
    }, [[['event_id', 'user_id'], { unique: true }]]);
  },

  async down(queryInterface) {
    for (const tabela of [...TABELAS].reverse()) {
      await queryInterface.dropTable(tabela, { cascade: true }).catch(() => {});
    }
  },
};
