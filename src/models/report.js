'use strict';
const { Model } = require('sequelize');

// Denúncia de perfil (moderação). Os ids de usuário são UUID, como em Users
// (antes eram INTEGER e o model nem estava registrado em models/index.js:
// toda denúncia respondia 500).
module.exports = (sequelize, DataTypes) => {
  class Report extends Model {
    static associate(models) {
      // Associações com a tabela de Usuários. Apagar um usuário de vez apaga
      // as denúncias contra ele; quem denunciou/revisou vira anônimo (NULL).
      Report.belongsTo(models.User, { foreignKey: 'reporter_id', as: 'Reporter', onDelete: 'SET NULL' });
      Report.belongsTo(models.User, { foreignKey: 'reported_id', as: 'ReportedUser', onDelete: 'CASCADE' });
      Report.belongsTo(models.User, { foreignKey: 'reviewed_by', as: 'ReviewerAdmin', onDelete: 'SET NULL' });
    }
  }

  Report.init({
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    reporter_id: {
      type: DataTypes.UUID,
      allowNull: true, // true para permitir denúncias 100% anônimas (sem usuário logado)
    },
    reported_id: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    reason: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    description: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    status: {
      type: DataTypes.ENUM('pending', 'reviewed', 'dismissed', 'banned'),
      defaultValue: 'pending',
      allowNull: false,
    },
    reviewed_at: {
      type: DataTypes.DATE, // Timestamp
      allowNull: true,
    },
    reviewed_by: {
      type: DataTypes.UUID,
      allowNull: true,
    }
  }, {
    sequelize,
    modelName: 'Report',
    tableName: 'reports',
    underscored: true,
    timestamps: true, // Já cria created_at e updated_at automaticamente
    createdAt: 'created_at',
    updatedAt: false, // Desabilitamos o updatedAt padrão pois temos o reviewed_at
    indexes: [
      {
        fields: ['reported_id'] // Índice exigido na Task
      },
      {
        fields: ['status'] // Índice exigido na Task
      }
    ]
  });

  return Report;
};
