// Uma URL de mídia só pode ser apagada do Cloudinary quando NINGUÉM mais a usa.
//
// Brecha fechada: o PUT /api/users/perfil aceita a lista `photos` do cliente
// e apaga da nuvem as fotos que saíram da galeria. Bastava pôr a URL da foto
// de OUTRA pessoa na própria galeria e tirá-la em seguida para o servidor
// apagar a foto da vítima (perfil, chat ou comunidade). Agora, antes de
// apagar, conferimos se a URL aparece em qualquer outro lugar.
async function midiaEmUso(db, url, donoId) {
  if (!url) return true;
  try {
    const [linha] = await db.sequelize.query(
      `SELECT (
          EXISTS (SELECT 1 FROM "Users" u
                   WHERE u.id <> :donoId
                     AND (u.foto_url = :url OR u.selfie_url = :url OR u.photos @> CAST(:lista AS jsonb)))
       OR EXISTS (SELECT 1 FROM "Users" u WHERE u.id = :donoId AND u.selfie_url = :url)
       OR EXISTS (SELECT 1 FROM messages m WHERE m.content = :url)
       OR EXISTS (SELECT 1 FROM community_messages cm WHERE cm.media_url = :url)
       OR EXISTS (SELECT 1 FROM communities c WHERE c.avatar_url = :url)
       ) AS em_uso`,
      {
        replacements: { url: String(url), donoId: String(donoId), lista: JSON.stringify([String(url)]) },
        type: db.sequelize.QueryTypes.SELECT,
      }
    );
    return Boolean(linha && linha.em_uso);
  } catch (error) {
    // Na dúvida, NÃO apaga (um arquivo a mais na nuvem é melhor que apagar o de alguém).
    console.warn('[mídia] Não deu para conferir se a foto está em uso; ela não será apagada:', error.message);
    return true;
  }
}

module.exports = { midiaEmUso };
