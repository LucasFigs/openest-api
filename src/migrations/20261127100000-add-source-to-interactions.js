'use strict';

// Curtidas com origem: de onde veio a curtida ('discovery' | 'community') e,
// quando veio de uma comunidade, qual. É o que a tela "Quem curtiu você" usa
// para mostrar o selo da comunidade. Idempotente (só cria o que falta).
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const tabela = await queryInterface.describeTable('interactions');
    if (!tabela.source) {
      await queryInterface.addColumn('interactions', 'source', {
        type: Sequelize.STRING(20),
        allowNull: true,
      });
    }
    if (!tabela.community_id) {
      const tabelas = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName));
      await queryInterface.addColumn('interactions', 'community_id', {
        type: Sequelize.INTEGER,
        allowNull: true,
        // Apagar a comunidade não apaga a curtida: só perde o selo.
        ...(tabelas.includes('communities')
          ? { references: { model: 'communities', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'SET NULL' }
          : {}),
      });
    }
    // "Quem curtiu você" busca por destinatário + tipo.
    const indices = await queryInterface.showIndex('interactions');
    if (!indices.some((i) => i.name === 'interactions_to_user_id_type')) {
      await queryInterface.addIndex('interactions', ['to_user_id', 'type'], { name: 'interactions_to_user_id_type' });
    }
  },

  down: async (queryInterface) => {
    const tabela = await queryInterface.describeTable('interactions');
    const indices = await queryInterface.showIndex('interactions');
    if (indices.some((i) => i.name === 'interactions_to_user_id_type')) {
      await queryInterface.removeIndex('interactions', 'interactions_to_user_id_type');
    }
    if (tabela.community_id) await queryInterface.removeColumn('interactions', 'community_id');
    if (tabela.source) await queryInterface.removeColumn('interactions', 'source');
  },
};
