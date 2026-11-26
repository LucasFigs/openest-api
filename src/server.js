const express = require("express"); // Framework para criar o servidor HTTP
const cors = require("cors"); // Middleware para habilitar CORS (Cross-Origin Resource Sharing)
const helmet = require("helmet"); // Middleware para segurança HTTP, adiciona cabeçalhos de segurança
const { rateLimit, ipKeyGenerator } = require("express-rate-limit"); // Middleware para limitar o número de requisições, prevenindo ataques de força bruta
const { errorHandler, naoEncontrado } = require("./middlewares/errorHandler"); // Erros sempre em JSON (sem stack trace)
const http = require("http");
const os = require("os"); // lista os IPs da rede local no log de inicialização // Módulo nativo do Node.js para criar um servidor HTTP, necessário para integrar com Socket.IO
const { Server } = require("socket.io"); // Biblioteca para WebSockets, permitindo comunicação em tempo real entre cliente e servidor
const db = require("./models"); // Importa o modelo do banco de dados, incluindo a conexão e os modelos definidos
const userRoutes = require("./routes/userRoutes"); // Importa as rotas relacionadas aos usuários, como registro e login
const healthRoutes = require("./routes/healthRoutes"); // Importa as rotas para verificação de saúde do servidor, útil para monitoramento e deploy
const interactionRoutes = require("./routes/interactionRoutes"); // Importa as rotas relacionadas às interações, como mensagens e conversas
const messageRoutes = require('./routes/messageRoutes'); // Importa as rotas relacionadas às mensagens, incluindo o envio de mensagens
const conversationRoutes = require('./routes/conversationRoutes'); // Importa as rotas relacionadas às conversas, como listar conversas do usuário
const reportRoutes = require('./routes/reportRoutes'); // Importa as rotas relacionadas às denúncias, permitindo que os usuários denunciem outros perfis
const adminRoutes = require('./routes/adminRoutes'); // Importa as rotas relacionadas ao painel de administração, incluindo o endpoint de monitoramento
const swaggerUi = require('swagger-ui-express'); // Biblioteca para servir a interface do Swagger, que é uma ferramenta de documentação de APIs
const swaggerJsdoc = require('swagger-jsdoc'); // Biblioteca para gerar a especificação do Swagger a partir de comentários JSDoc nas rotas, facilitando a documentação automática da API
const eventRoutes = require('./routes/eventroutes');
const communityRoutes = require('./routes/communityRoutes'); // Comunidades (Avisos, subgrupos, eventos)
const { setupSocket } = require("./socket"); // T045 — eventos de chat em tempo real


const { corsOptions, privateNetworkAccess } = require("./config/cors");

const app = express();

// Atrás de túnel reverso (Cloudflare Tunnel / ngrok): usa o IP real do
// cliente (X-Forwarded-For) no rate limit e o protocolo https do túnel.
// Só confia no X-Forwarded-For quando quem conecta é o PRÓPRIO notebook
// (cloudflared/ngrok rodam aqui). Com `1`, qualquer aparelho do mesmo Wi-Fi
// que acessasse a porta 3000 direto podia inventar um IP por tentativa e
// escapar do limite de força bruta do login.
app.set("trust proxy", "loopback");

// SEGURANÇA E CONFIGURAÇÕES
app.use(helmet());
// PNA antes do cors(): o preflight é respondido (e encerrado) pelo cors().
app.use(privateNetworkAccess);
app.use(cors(corsOptions));
app.use(express.json());
app.use('/api/events', eventRoutes);
app.use('/api/communities', communityRoutes);


// 👇 CONFIGURAÇÃO DO SWAGGER 👇
    const swaggerOptions = {
      definition: {
        openapi: '3.0.0',
        info: {
          title: 'Openest API',
          version: '1.0.0',
          description: 'Documentação das rotas do backend',
        },
        servers: [
          {
            url: 'http://localhost:3000', 
          },
        ],
        // 🔥 A MÁGICA DO CADEADO ENTRA AQUI:
        components: {
          securitySchemes: {
            bearerAuth: {
              type: 'http',
              scheme: 'bearer',
              bearerFormat: 'JWT',
            },
          },
        },
        security: [
          {
            bearerAuth: [],
          },
        ],
      },
      apis: ['./src/routes/*.js'], 
    };

    const swaggerSpec = swaggerJsdoc(swaggerOptions);
    app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));;
    // 👆 FIM DA CONFIGURAÇÃO DO SWAGGER 👆

// ROTAS
app.use('/api', conversationRoutes);
app.use('/api', messageRoutes);
app.use('/api', reportRoutes);
app.use('/api/admin', adminRoutes);

// Aplicando Rate Limit
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  message: { message: "Muitas requisições, tente mais tarde." },
});

// CONFIGURAÇÃO DO SOCKET.IO
const server = http.createServer(app); // Cria o servidor HTTP para o Socket
const io = new Server(server, {
  cors: {
    origin: corsOptions.origin,
    credentials: true,
    methods: ["GET", "POST"],
  },
});

// Configuração para acessar o Socket.IO a partir dos controllers
app.use(limiter);
app.set("socketio", io);

// Força bruta no login: o limite geral (5000/15 min) deixava testar milhares
// de senhas. Aqui só os ERROS contam (login certo não gasta), por IP + e-mail,
// para uma pessoa errando não travar as outras do mesmo Wi-Fi.
const normalizarEmail = (req) => String((req.body && req.body.email) || "").trim().toLowerCase();
const limiteDeAuth = (opcoes) => rateLimit({
  windowMs: 15 * 60 * 1000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  ...opcoes,
});
app.post("/api/users/login", limiteDeAuth({
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip || "")}|${normalizarEmail(req)}`,
  message: { message: "Muitas tentativas de login. Aguarde 15 minutos e tente de novo.", error: "Muitas tentativas de login. Aguarde 15 minutos e tente de novo." },
}));
app.post("/api/users/register", limiteDeAuth({
  limit: 30,
  message: { error: "Muitos cadastros a partir desta rede. Tente de novo em alguns minutos." },
}));
app.post(["/api/users/forgot-password", "/api/users/reset-password"], limiteDeAuth({
  limit: 20,
  message: { error: "Muitas tentativas de recuperação de senha. Tente de novo em alguns minutos." },
}));

// ROTAS
app.use("/api/users", userRoutes);
app.use("/health", healthRoutes);
app.use("/api", interactionRoutes);
// (messageRoutes já está montado acima, junto das conversas: o 2º app.use nunca era alcançado.)

// Rota inexistente e erros que escapam das rotas viram JSON (antes: HTML com
// stack trace). Tem de ficar DEPOIS de todas as rotas.
app.use(naoEncontrado);
app.use(errorHandler);

// Autenticação + eventos do Socket.IO (T045/T048) — ver src/socket.js
setupSocket(io);

// Rede de segurança: uma promise rejeitada sem .catch (ou uma exceção fora de
// uma rota) derrubava o processo inteiro — e o nodemon só sobe de novo quando
// algum arquivo muda. Agora o erro é registrado e a API continua no ar.
process.on("unhandledRejection", (reason) => {
  console.error("❌ Promise rejeitada sem tratamento:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("❌ Exceção não tratada (a API continua no ar):", error);
});

// Porta e host: 0.0.0.0 aceita conexões da rede local (celular Android no
// mesmo Wi-Fi), não só do próprio notebook.
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

// Endereços IPv4 da máquina na rede (ex.: 192.168.1.4) — é o que vai no
// EXPO_PUBLIC_API_URL do openest-mobile.
function getLanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === "IPv4" && !iface.internal)
    .map((iface) => iface.address);
}

// Porta ocupada ao reiniciar (nodemon no Windows): o processo anterior ainda
// está soltando a porta. Em vez de cair com EADDRINUSE, espera e tenta de novo.
const TENTATIVAS_PORTA = 20;
const ESPERA_PORTA_MS = 500;
function escutar(tentativa = 1) {
  const aoFalhar = (err) => {
    if (err.code === "EADDRINUSE" && tentativa < TENTATIVAS_PORTA) {
      if (tentativa === 1) console.warn(`⏳ Porta ${PORT} ainda ocupada (reinício anterior); tentando de novo…`);
      setTimeout(() => escutar(tentativa + 1), ESPERA_PORTA_MS);
      return;
    }
    if (err.code === "EADDRINUSE") {
      console.error(`❌ A porta ${PORT} continua em uso por outro processo. Feche a outra API (ou use PORT=outra) e rode de novo.`);
    } else {
      console.error("❌ Erro ao abrir a porta:", err);
    }
    process.exit(1);
  };
  server.once("error", aoFalhar);
  server.listen(PORT, HOST, () => {
    server.off("error", aoFalhar);
    console.log(`🚀 Openest API com WebSockets rodando em http://localhost:${PORT}`);
    getLanAddresses().forEach((ip) => {
      console.log(`📱 Na rede local (mobile): http://${ip}:${PORT}`);
    });
  });
}

// Encerramento limpo (Ctrl+C, nodemon reiniciando): solta a porta antes de sair.
let encerrando = false;
function encerrar(sinal) {
  if (encerrando) return;
  encerrando = true;
  console.log(`👋 Encerrando a API (${sinal})…`);
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
["SIGINT", "SIGTERM", "SIGUSR2"].forEach((sinal) => process.once(sinal, () => encerrar(sinal)));

// Sincronização e Início do Servidor
db.sequelize
  .authenticate()
  .then(() => {
    console.log("✅ Conexão com o Banco: OK");
    return db.sequelize.sync({});
  })
  .then(() => {
    console.log("✅ Tabelas sincronizadas: OK");
    escutar();
  })
  .catch((err) => {
    console.error("❌ Erro ao iniciar servidor:", err);
  });
