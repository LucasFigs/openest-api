// Origens que podem chamar a API (Express e Socket.IO usam a mesma regra).
//
// - Dev local: localhost / 127.0.0.1 / IPs de rede privada, em qualquer porta
//   (Vite 5173/5174, Expo web, celular no mesmo Wi-Fi).
// - Qualquer deploy da Vercel (*.vercel.app, inclusive previews).
// - URLs extras em FRONTEND_URL (e WEB_APP_URL), separadas por vírgula.
// - Requisições sem Origin (app mobile nativo, curl, health check) passam.

const LOCAL_ORIGIN_RE =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})(:\d+)?$/i;
const VERCEL_ORIGIN_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.vercel\.app$/i;

const normalizar = (url) => String(url || '').trim().replace(/\/+$/, '').toLowerCase();

function origensExtras(env = process.env) {
  return [env.FRONTEND_URL, env.WEB_APP_URL]
    .filter(Boolean)
    .flatMap((valor) => valor.split(','))
    .map(normalizar)
    .filter(Boolean);
}

function isOrigemPermitida(origin, env = process.env) {
  if (!origin) return true;
  const alvo = normalizar(origin);
  return (
    LOCAL_ORIGIN_RE.test(alvo) ||
    VERCEL_ORIGIN_RE.test(alvo) ||
    origensExtras(env).includes(alvo)
  );
}

// Callback no formato do pacote `cors` e do Socket.IO. Origem desconhecida:
// `false` só omite os headers CORS (o navegador bloqueia) — um Error viraria
// 500 em toda requisição dela.
function origin(origem, callback) {
  callback(null, isOrigemPermitida(origem));
}

const corsOptions = {
  origin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'ngrok-skip-browser-warning'],
  maxAge: 600,
};

// Private Network Access (Chrome/Edge): uma página HTTPS pública (Vercel)
// chamando http://localhost:3000 manda um preflight com
// `Access-Control-Request-Private-Network: true`; sem a resposta abaixo o
// navegador bloqueia antes mesmo do CORS. Tem de vir ANTES do `cors()`, que
// encerra o preflight.
function privateNetworkAccess(req, res, next) {
  if (
    req.headers['access-control-request-private-network'] &&
    isOrigemPermitida(req.headers.origin)
  ) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  next();
}

module.exports = { corsOptions, privateNetworkAccess, isOrigemPermitida };
