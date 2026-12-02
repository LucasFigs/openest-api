'use strict';

// Super Match (★): a curtida pode ser "super". Conta para a cota de 2 a cada
// 24h e coloca a pessoa no topo de "Quem curtiu você". Idempotente: não mexe
// nos dados existentes (todas as curtidas antigas ficam is_super = false).
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const tabela = await queryInterface.describeTable('interactions');
    if (!tabela.is_super) {
      await queryInterface.addColumn('interactions', 'is_super', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
    }
    // Cota: "quantos Super Matches EU mandei nas últimas 24h".
    const indices = await queryInterface.showIndex('interactions');
    if (!indices.some((i) => i.name === 'interactions_from_user_super')) {
      await queryInterface.addIndex('interactions', ['from_user_id', 'is_super', 'created_at'], { name: 'interactions_from_user_super' });
    }
  },

  down: async (queryInterface) => {
    const indices = await queryInterface.showIndex('interactions');
    if (indices.some((i) => i.name === 'interactions_from_user_super')) {
      await queryInterface.removeIndex('interactions', 'interactions_from_user_super');
    }
    const tabela = await queryInterface.describeTable('interactions');
    if (tabela.is_super) await queryInterface.removeColumn('interactions', 'is_super');
  },
};
