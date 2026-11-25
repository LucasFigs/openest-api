// Perfil público do outro participante da conversa (painel do chat / stories).
//   node --test test/unit/publicProfile.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildPublicProfile, fotosDoPerfil, idadeDe, rotuloDoFormato, LOCATION_HIDDEN_LABEL,
} = require('../../src/services/publicProfile');

const HOJE = new Date(2026, 10, 25); // 25/11/2026 (mês 0-based)

test('fotos: principal primeiro, galeria depois, sem repetir nem lixo', () => {
  const fotos = fotosDoPerfil('https://cdn/a.jpg', [
    'https://cdn/a.jpg', ' https://cdn/b.jpg ', '', null, 42, 'https://cdn/b.jpg', 'https://cdn/c.jpg',
  ]);
  assert.deepEqual(fotos, ['https://cdn/a.jpg', 'https://cdn/b.jpg', 'https://cdn/c.jpg']);
});

test('fotos: avatar gerado (ui-avatars) não conta como foto da pessoa', () => {
  assert.deepEqual(fotosDoPerfil('https://ui-avatars.com/api/?name=A', []), []);
  assert.deepEqual(fotosDoPerfil(null, ['https://UI-AVATARS.com/x', 'https://cdn/a.jpg']), ['https://cdn/a.jpg']);
});

test('fotos: sem foto principal e sem galeria → lista vazia', () => {
  assert.deepEqual(fotosDoPerfil(null, null), []);
  assert.deepEqual(fotosDoPerfil(undefined, 'não é lista'), []);
});

test('idade: conta o aniversário pelo dia, sem erro de fuso', () => {
  assert.equal(idadeDe('2000-11-25', HOJE), 26); // aniversário hoje
  assert.equal(idadeDe('2000-11-26', HOJE), 25); // amanhã
  assert.equal(idadeDe('2000-12-01', HOJE), 25);
  assert.equal(idadeDe('2000-01-31', HOJE), 26);
  assert.equal(idadeDe(null, HOJE), null);
  assert.equal(idadeDe('lixo', HOJE), null);
  assert.equal(idadeDe('2999-01-01', HOJE), null); // data no futuro
});

test('formato de relacionamento: rótulo legível a partir da chave do banco', () => {
  assert.equal(rotuloDoFormato('individual'), 'Individual');
  assert.equal(rotuloDoFormato('casal'), 'Casal');
  assert.equal(rotuloDoFormato('GRUPO'), 'Grupo');
  assert.equal(rotuloDoFormato('nao_monogamico'), 'Nao monogamico');
  assert.equal(rotuloDoFormato('Não monogâmico'), 'Não monogâmico');
  assert.equal(rotuloDoFormato('  '), null);
  assert.equal(rotuloDoFormato(null), null);
});

const usuario = (extra = {}) => ({
  id: 'u-1',
  email: 'segredo@teste.local',
  password_hash: 'hash',
  is_admin: true,
  is_banned: false,
  username: 'apelido',
  name: '  Ana Clara ',
  birth_date: '1998-03-10',
  bio: ' Gosto de trilhas.\nE de café. ',
  status_relacionamento: 'casal',
  gender: 'Mulher',
  cityNeighborhood: 'São Paulo · Pinheiros',
  modo_discreto: false,
  foto_url: 'https://cdn/1.jpg',
  photos: ['https://cdn/1.jpg', 'https://cdn/2.jpg'],
  ...extra,
});

test('perfil público: campos completos e nada sensível', () => {
  const perfil = buildPublicProfile(usuario(), { hoje: HOJE });
  assert.deepEqual(perfil, {
    id: 'u-1',
    name: 'Ana Clara',
    age: 28,
    bio: 'Gosto de trilhas.\nE de café.',
    relationship_status: 'casal',
    relationship_label: 'Casal',
    gender: 'Mulher',
    photos: ['https://cdn/1.jpg', 'https://cdn/2.jpg'],
    foto_url: 'https://cdn/1.jpg',
    is_discreet: false,
    location: 'São Paulo · Pinheiros',
    location_label: 'São Paulo · Pinheiros',
  });
  for (const campo of ['email', 'password_hash', 'is_admin', 'is_banned', 'username', 'birth_date']) {
    assert.equal(campo in perfil, false, `${campo} não pode sair no perfil público`);
  }
});

test('Modo Discreto: a cidade nunca sai, só o aviso de localização oculta', () => {
  const perfil = buildPublicProfile(usuario({ modo_discreto: true }), { hoje: HOJE });
  assert.equal(perfil.is_discreet, true);
  assert.equal(perfil.location, null);
  assert.equal(perfil.location_label, LOCATION_HIDDEN_LABEL);
  assert.equal(LOCATION_HIDDEN_LABEL, 'Localização oculta · Perto de você');
});

test('perfil vazio: valores nulos em vez de strings vazias', () => {
  const perfil = buildPublicProfile({ id: 'u-2', name: '', bio: '   ', gender: '', photos: [] }, { hoje: HOJE });
  assert.equal(perfil.name, 'Usuário');
  assert.equal(perfil.bio, null);
  assert.equal(perfil.gender, null);
  assert.equal(perfil.age, null);
  assert.equal(perfil.relationship_label, null);
  assert.deepEqual(perfil.photos, []);
  assert.equal(perfil.foto_url, null);
  assert.equal(perfil.location_label, null);
});

test('aceita instância do Sequelize (usa get({ plain: true }))', () => {
  const instancia = { get: ({ plain }) => (plain ? usuario({ photos: [] }) : null) };
  const perfil = buildPublicProfile(instancia, { hoje: HOJE });
  assert.deepEqual(perfil.photos, ['https://cdn/1.jpg']);
  assert.equal(buildPublicProfile(null), null);
});
