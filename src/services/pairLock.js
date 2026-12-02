// Serializa tudo o que acontece entre DOIS usuários (curtir, passar, criar e
// desfazer match) numa transação com trava do Postgres para o par. A chave é a
// mesma nos dois sentidos (A:B = B:A). Sem isso, toques duplos gravavam linhas
// repetidas e duas curtidas simultâneas criavam DOIS matches; e um "desfazer
// match" no meio de uma curtida podia recriar o match logo em seguida.
const db = require('../models');

const comTravaDoPar = (userA, userB, fn) =>
  db.sequelize.transaction(async (transaction) => {
    const chave = [String(userA), String(userB)].sort().join(':');
    await db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:chave))', {
      replacements: { chave },
      transaction,
    });
    return fn(transaction);
  });

module.exports = { comTravaDoPar };
