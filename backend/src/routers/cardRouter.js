require('dotenv').config();
const { Router } = require('express');
const { getCards } = require('../controllers/cardController');
const { getExpansions } = require('../controllers/expansionController');
const cardRouter = Router();

cardRouter.get('/', getCards);
cardRouter.get('/expansions', getExpansions);

module.exports = { cardRouter };
