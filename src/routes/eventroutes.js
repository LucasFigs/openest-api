const express = require('express');
const router  = express.Router();
// O arquivo é "eventcontroller.js" (minúsculo): com "eventController" a API
// só subia no Windows — num servidor Linux o require falhava e nada abria.
const eventController = require('../controllers/eventcontroller');
const authMiddleware  = require('../middlewares/auth');

// GET  /api/events/meus-encontros?mes=6&ano=2026
router.get('/meus-encontros', authMiddleware, eventController.meusEncontros);

// POST /api/events/agendar  ← novo endpoint chamado pelo Chat
router.post('/agendar', authMiddleware, eventController.criarEncontro);

router.delete('/cancelar/:id', authMiddleware, eventController.cancelarEvento);

module.exports = router;