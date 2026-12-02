'use strict';

// T023 — Verificação de selfie: selo "Verificado" no perfil e no Card.
// A coluna verificado alimenta o badge do app (obterPerfil) e do Discovery
// (user.verificado); selfie_url guarda a última selfie enviada.
// Idempotente: só cria o que falta (bancos que já rodaram a branch T023).
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const tabela = await queryInterface.describeTable('Users');
    if (!tabela.verificado) {
      await queryInterface.addColumn('Users', 'verificado', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
    }
    if (!tabela.selfie_url) {
      await queryInterface.addColumn('Users', 'selfie_url', {
        type: Sequelize.STRING,
        allowNull: true,
      });
    }
  },

  down: async (queryInterface) => {
    const tabela = await queryInterface.describeTable('Users');
    if (tabela.selfie_url) await queryInterface.removeColumn('Users', 'selfie_url');
    if (tabela.verificado) await queryInterface.removeColumn('Users', 'verificado');
  },
};
