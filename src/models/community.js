// Comunidades (estilo WhatsApp): um "hub" com canal de Avisos, subgrupos
// temáticos e eventos. Todos os models da funcionalidade ficam neste arquivo
// para as associações ficarem juntas e fáceis de ler.
//
//   communities                    a comunidade (nome, foto, categoria, privacidade)
//   community_members              quem participa (admin/member · active/pending)
//   community_groups               subgrupos; "Avisos" (só admins escrevem) e "Geral" nascem juntos
//   community_group_members        quem está em cada subgrupo (+ até onde leu)
//   community_messages             mensagens dos subgrupos (texto, foto, visualização única, citação, sistema)
//   community_message_views        quem já abriu cada foto de visualização única
//   community_events               eventos da comunidade
//   community_event_participants   presenças confirmadas (aparecem em Encontros)
const { Model, DataTypes } = require('sequelize');

const CATEGORIES = ['Geral', 'Liberal', 'Casais', 'Não-Monogamia'];
const PRIVACIES = ['open', 'approval', 'invite_only'];
const ROLES = ['admin', 'member'];
const MEMBER_STATUS = ['active', 'pending'];

const userRef = (onDelete) => ({
  type: DataTypes.UUID,
  references: { model: 'Users', key: 'id' },
  onDelete,
  onUpdate: 'CASCADE',
});

module.exports = (sequelize) => {
  class Community extends Model {
    static associate(models) {
      this.belongsTo(models.User, { foreignKey: 'creator_id', as: 'creator', constraints: false });
      this.hasMany(models.CommunityMember, { foreignKey: 'community_id', as: 'members' });
      this.hasMany(models.CommunityGroup, { foreignKey: 'community_id', as: 'groups' });
      this.hasMany(models.CommunityEvent, { foreignKey: 'community_id', as: 'events' });
    }
  }
  Community.init({
    name: { type: DataTypes.STRING(80), allowNull: false },
    description: { type: DataTypes.TEXT },
    avatar_url: { type: DataTypes.STRING(500) },
    category: {
      type: DataTypes.STRING(40), allowNull: false, defaultValue: 'Geral',
      validate: { isIn: [CATEGORIES] },
    },
    privacy: {
      type: DataTypes.STRING(20), allowNull: false, defaultValue: 'open',
      validate: { isIn: [PRIVACIES] },
    },
    creator_id: { ...userRef('SET NULL'), allowNull: true },
  }, {
    sequelize, modelName: 'Community', tableName: 'communities', underscored: true,
    indexes: [{ fields: ['privacy'] }, { fields: ['category'] }],
  });

  class CommunityMember extends Model {
    static associate(models) {
      this.belongsTo(models.Community, { foreignKey: 'community_id', as: 'community' });
      this.belongsTo(models.User, { foreignKey: 'user_id', as: 'user', constraints: false });
    }
  }
  CommunityMember.init({
    community_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'communities', key: 'id' }, onDelete: 'CASCADE',
    },
    user_id: { ...userRef('CASCADE'), allowNull: false },
    role: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'member', validate: { isIn: [ROLES] } },
    status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'active', validate: { isIn: [MEMBER_STATUS] } },
    added_by: { ...userRef('SET NULL'), allowNull: true },
  }, {
    sequelize, modelName: 'CommunityMember', tableName: 'community_members', underscored: true,
    indexes: [{ unique: true, fields: ['community_id', 'user_id'] }, { fields: ['user_id'] }],
  });

  class CommunityGroup extends Model {
    static associate(models) {
      this.belongsTo(models.Community, { foreignKey: 'community_id', as: 'community' });
      this.hasMany(models.CommunityGroupMember, { foreignKey: 'group_id', as: 'memberships' });
      this.hasMany(models.CommunityMessage, { foreignKey: 'group_id', as: 'messages' });
    }
  }
  CommunityGroup.init({
    community_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'communities', key: 'id' }, onDelete: 'CASCADE',
    },
    name: { type: DataTypes.STRING(60), allowNull: false },
    description: { type: DataTypes.TEXT },
    // Avisos: só administradores enviam; os demais só leem.
    is_announcement: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    // Avisos e Geral nascem com a comunidade e não podem ser apagados.
    is_default: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    created_by: { ...userRef('SET NULL'), allowNull: true },
  }, {
    sequelize, modelName: 'CommunityGroup', tableName: 'community_groups', underscored: true,
    indexes: [{ fields: ['community_id'] }],
  });

  class CommunityGroupMember extends Model {
    static associate(models) {
      this.belongsTo(models.CommunityGroup, { foreignKey: 'group_id', as: 'group' });
    }
  }
  CommunityGroupMember.init({
    group_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'community_groups', key: 'id' }, onDelete: 'CASCADE',
    },
    user_id: { ...userRef('CASCADE'), allowNull: false },
    last_read_at: { type: DataTypes.DATE },
  }, {
    sequelize, modelName: 'CommunityGroupMember', tableName: 'community_group_members', underscored: true,
    indexes: [{ unique: true, fields: ['group_id', 'user_id'] }, { fields: ['user_id'] }],
  });

  class CommunityMessage extends Model {
    static associate(models) {
      this.belongsTo(models.CommunityGroup, { foreignKey: 'group_id', as: 'group' });
      this.belongsTo(models.User, { foreignKey: 'sender_id', as: 'sender', constraints: false });
      this.belongsTo(models.CommunityMessage, { foreignKey: 'reply_to_id', as: 'replyTo', constraints: false });
    }
  }
  CommunityMessage.init({
    group_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'community_groups', key: 'id' }, onDelete: 'CASCADE',
    },
    // null nas mensagens de sistema ("Maria foi adicionada à comunidade").
    sender_id: { ...userRef('SET NULL'), allowNull: true },
    content: { type: DataTypes.TEXT },
    media_url: { type: DataTypes.STRING(500) },
    caption: { type: DataTypes.TEXT },
    is_view_once: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    reply_to_id: {
      type: DataTypes.INTEGER, allowNull: true,
      references: { model: 'community_messages', key: 'id' }, onDelete: 'SET NULL',
    },
    is_system: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  }, {
    sequelize, modelName: 'CommunityMessage', tableName: 'community_messages', underscored: true,
    updatedAt: false,
    indexes: [{ fields: ['group_id', 'id'] }],
  });

  class CommunityMessageView extends Model {}
  CommunityMessageView.init({
    message_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'community_messages', key: 'id' }, onDelete: 'CASCADE',
    },
    user_id: { ...userRef('CASCADE'), allowNull: false },
  }, {
    sequelize, modelName: 'CommunityMessageView', tableName: 'community_message_views', underscored: true,
    updatedAt: false,
    indexes: [{ unique: true, fields: ['message_id', 'user_id'] }],
  });

  class CommunityEvent extends Model {
    static associate(models) {
      this.belongsTo(models.Community, { foreignKey: 'community_id', as: 'community' });
      this.hasMany(models.CommunityEventParticipant, { foreignKey: 'event_id', as: 'participants' });
    }
  }
  CommunityEvent.init({
    community_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'communities', key: 'id' }, onDelete: 'CASCADE',
    },
    title: { type: DataTypes.STRING(120), allowNull: false },
    description: { type: DataTypes.TEXT },
    location: { type: DataTypes.STRING(200) },
    event_date: { type: DataTypes.DATE, allowNull: false },
    created_by: { ...userRef('SET NULL'), allowNull: true },
  }, {
    sequelize, modelName: 'CommunityEvent', tableName: 'community_events', underscored: true,
    indexes: [{ fields: ['community_id', 'event_date'] }],
  });

  class CommunityEventParticipant extends Model {
    static associate(models) {
      this.belongsTo(models.CommunityEvent, { foreignKey: 'event_id', as: 'event' });
    }
  }
  CommunityEventParticipant.init({
    event_id: {
      type: DataTypes.INTEGER, allowNull: false,
      references: { model: 'community_events', key: 'id' }, onDelete: 'CASCADE',
    },
    user_id: { ...userRef('CASCADE'), allowNull: false },
  }, {
    sequelize, modelName: 'CommunityEventParticipant', tableName: 'community_event_participants', underscored: true,
    updatedAt: false,
    indexes: [{ unique: true, fields: ['event_id', 'user_id'] }],
  });

  return {
    Community,
    CommunityMember,
    CommunityGroup,
    CommunityGroupMember,
    CommunityMessage,
    CommunityMessageView,
    CommunityEvent,
    CommunityEventParticipant,
  };
};

module.exports.CATEGORIES = CATEGORIES;
module.exports.PRIVACIES = PRIVACIES;
