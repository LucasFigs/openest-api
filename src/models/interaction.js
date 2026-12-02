'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class Interaction extends Model {
    static associate(models) {
      // Associações: Uma interação pertence a um usuário que curtiu e a um que foi curtido
      this.belongsTo(models.User, { foreignKey: 'from_user_id', as: 'sender' });
      this.belongsTo(models.User, { foreignKey: 'to_user_id', as: 'receiver' });
      if (models.Community) this.belongsTo(models.Community, { foreignKey: 'community_id', as: 'community', constraints: false });
    }
  };

  Interaction.init({
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true
    },
    from_user_id: DataTypes.UUID,
    to_user_id: DataTypes.UUID,
    type: DataTypes.STRING, // 'like' ou 'pass'
    // De onde veio a curtida ('discovery' | 'community') e, se de uma comunidade, qual.
    source: { type: DataTypes.STRING(20), allowNull: true },
    community_id: { type: DataTypes.INTEGER, allowNull: true },
    // Super Match (★): cota de 2 a cada 24h e topo de "Quem curtiu você".
    is_super: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  }, {
    sequelize,
    modelName: 'Interaction',
    underscored: true, // Garante que use created_at no banco
  });

  return Interaction;
};