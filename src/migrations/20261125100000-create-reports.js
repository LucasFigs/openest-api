'use strict';

// Tabela de denúncias de perfil (model src/models/report.js). Nunca tinha sido
// criada: o model não estava registrado e toda denúncia respondia 500.
// Idempotente: o `sync()` da API também cria a tabela ao iniciar.
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const tabelas = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName));
    if (tabelas.includes('reports')) return;

    await queryInterface.createTable('reports', {
      id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      reporter_id: {
        type: Sequelize.UUID,
        allowNull: true,
        references: { model: 'Users', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL',
      },
      reported_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'Users', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      reason: { type: Sequelize.STRING, allowNull: false },
      description: { type: Sequelize.TEXT, allowNull: true },
      status: {
        type: Sequelize.ENUM('pending', 'reviewed', 'dismissed', 'banned'),
        allowNull: false,
        defaultValue: 'pending',
      },
      reviewed_at: { type: Sequelize.DATE, allowNull: true },
      reviewed_by: {
        type: Sequelize.UUID,
        allowNull: true,
        references: { model: 'Users', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL',
      },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') },
    });
    await queryInterface.addIndex('reports', ['reported_id']);
    await queryInterface.addIndex('reports', ['status']);
  },

  down: async (queryInterface) => {
    const tabelas = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName));
    if (!tabelas.includes('reports')) return;
    await queryInterface.dropTable('reports');
    await queryInterface.sequelize.query('DROP TYPE IF EXISTS "enum_reports_status";');
  },
};
