// Perfil PÚBLICO de quem está do outro lado da conversa: painel lateral do
// chat (web) e "Ver foto de perfil" (mobile). Só o que a própria pessoa pôs
// no perfil e que a Descoberta já mostra. Nunca sai daqui: e-mail, data de
// nascimento exata, usuário, flags internas (admin/banido) nem hash de senha.

// Galeria tem até 6 fotos; a folga cobre contas antigas cuja foto principal
// ficou fora da galeria.
const MAX_FOTOS = 10;

// Formato de relacionamento: o banco guarda a chave, o app mostra o rótulo.
const RELATIONSHIP_LABELS = {
  individual: 'Individual',
  casal: 'Casal',
  grupo: 'Grupo',
};

// Modo Discreto: a cidade nunca sai; o cliente mostra só este texto.
const LOCATION_HIDDEN_LABEL = 'Localização oculta · Perto de você';

// Colunas que o perfil público precisa (nomes de atributo do model User).
const PUBLIC_PROFILE_ATTRIBUTES = [
  'id', 'name', 'birth_date', 'bio', 'status_relacionamento', 'gender',
  'cityNeighborhood', 'modo_discreto', 'foto_url', 'photos',
];

const texto = (valor) => (typeof valor === 'string' && valor.trim() ? valor.trim() : null);

// Foto principal primeiro, depois a galeria, sem repetir. Avatares gerados
// (ui-avatars) não são fotos da pessoa: o cliente desenha as iniciais.
function fotosDoPerfil(fotoUrl, photos) {
  const vistas = new Set();
  const lista = [];
  for (const item of [fotoUrl, ...(Array.isArray(photos) ? photos : [])]) {
    const url = texto(item);
    if (!url || /ui-avatars\.com/i.test(url) || vistas.has(url)) continue;
    vistas.add(url);
    lista.push(url);
    if (lista.length >= MAX_FOTOS) break;
  }
  return lista;
}

// birth_date é DATEONLY ('AAAA-MM-DD'). Lido por partes: new Date('AAAA-MM-DD')
// é meia-noite UTC e, no fuso do Brasil, cairia no dia anterior.
function idadeDe(birthDate, hoje = new Date()) {
  const partes = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birthDate || ''));
  if (!partes) return null;
  const [ano, mes, dia] = partes.slice(1).map(Number);
  let idade = hoje.getFullYear() - ano;
  const mesAtual = hoje.getMonth() + 1;
  if (mesAtual < mes || (mesAtual === mes && hoje.getDate() < dia)) idade -= 1;
  return idade >= 0 && idade < 130 ? idade : null;
}

function rotuloDoFormato(valor) {
  const chave = texto(valor);
  if (!chave) return null;
  const conhecido = RELATIONSHIP_LABELS[chave.toLowerCase()];
  if (conhecido) return conhecido;
  // Valor livre (ex.: "nao_monogamico"): legível, com a 1ª letra maiúscula.
  const legivel = chave.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return legivel.charAt(0).toUpperCase() + legivel.slice(1);
}

function buildPublicProfile(user, { hoje } = {}) {
  if (!user) return null;
  const u = typeof user.get === 'function' ? user.get({ plain: true }) : user;
  const discreto = Boolean(u.modo_discreto);
  const photos = fotosDoPerfil(u.foto_url, u.photos);
  const cidade = texto(u.cityNeighborhood ?? u.city_neighborhood);

  return {
    id: u.id,
    name: texto(u.name) || 'Usuário',
    age: idadeDe(u.birth_date, hoje),
    bio: texto(u.bio),
    relationship_status: texto(u.status_relacionamento),
    relationship_label: rotuloDoFormato(u.status_relacionamento),
    gender: texto(u.gender),
    photos,
    foto_url: photos[0] || null,
    is_discreet: discreto,
    location: discreto ? null : cidade,
    location_label: discreto ? LOCATION_HIDDEN_LABEL : cidade,
  };
}

module.exports = {
  buildPublicProfile,
  fotosDoPerfil,
  idadeDe,
  rotuloDoFormato,
  PUBLIC_PROFILE_ATTRIBUTES,
  LOCATION_HIDDEN_LABEL,
};
