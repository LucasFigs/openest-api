const { Model, DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  class User extends Model {}
  User.init({
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true
    },
    email: {
      type: DataTypes.STRING,
      unique: true,
      allowNull: false
    },
    password_hash: {
      type: DataTypes.STRING,
      allowNull: false,
      field: 'password_hash'
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false
    },
    birth_date: DataTypes.DATEONLY,
    bio: DataTypes.TEXT,
    status_relacionamento: DataTypes.STRING,
    // Campos de perfil editáveis no mobile (underscored → colunas snake_case:
    // gender, username, language, education, city_neighborhood).
    gender: DataTypes.STRING,
    username: DataTypes.STRING,
    language: DataTypes.STRING,
    education: DataTypes.STRING,
    cityNeighborhood: DataTypes.STRING,
    modo_discreto: {
      type: DataTypes.BOOLEAN,
      defaultValue: false
    },
    is_admin: {
      type: DataTypes.BOOLEAN,
      defaultValue: false
    },
    foto_url: DataTypes.STRING,
    // T023 — verificação de selfie (selo "Verificado" no perfil e no card)
    verificado: {
      type: DataTypes.BOOLEAN,
      defaultValue: false
    },
    selfie_url: DataTypes.STRING,
    // T021 — galeria ordenada de fotos do perfil (posição 0 = foto principal).
    // O Card de Descoberta lê esta lista na ordem em que foi salva.
    photos: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: [],
    },
    is_banned: {
     type: DataTypes.BOOLEAN,
     defaultValue: false
    },   
  }, {
    sequelize,
    modelName: 'User',
    tableName: 'Users', // Nome igual ao da migration
    underscored: true,
    paranoid: true, // Soft delete
  }, 
);
  return User;
};