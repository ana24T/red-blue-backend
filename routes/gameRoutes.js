const crypto = require('crypto');
const express = require('express');
const Game = require('../models/Game');
const {
  sanitizeGame,
  clearDisconnectTimer,
  checkExpiredDisconnects,
} = require('../sockets/gameSocket');

const router = express.Router();

const VALID_STATUSES = ['waiting', 'in_progress', 'finished', 'abandoned'];

async function generateUniqueCode() {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  let exists = true;

  while (exists) {
    code = '';
    for (let i = 0; i < 9; i++) {
      code += characters[crypto.randomInt(0, characters.length)];
    }
    const existingActiveGame = await Game.findOne({
      code,
      status: { $in: ['waiting', 'in_progress'] },
    });
    if (!existingActiveGame) {
      exists = false;
    }
  }

  return code;
}

router.post('/', async (req, res) => {
  try {
    const { playerName } = req.body;

    if (typeof playerName !== 'string' || playerName.trim().length === 0) {
      return res.status(400).json({ error: 'Numele jucatorului este obligatoriu.' });
    }

    const guid = crypto.randomUUID();
    const code = await generateUniqueCode();

    const game = new Game({
      guid,
      code,
      player1: {
        name: playerName.trim(),
        score: 0,
      },
      status: 'waiting',
      currentRound: 1,
    });

    await game.save();

    return res.status(201).json(sanitizeGame(game));
  } catch (err) {
    return res.status(500).json({ error: 'Eroare la crearea jocului.' });
  }
});

router.post('/join', async (req, res) => {
  try {
    const { code, playerName } = req.body;

    if (typeof playerName !== 'string' || playerName.trim().length === 0) {
      return res.status(400).json({ error: 'Numele jucatorului este obligatoriu.' });
    }

    if (typeof code !== 'string' || code.trim().length !== 9) {
      return res.status(400).json({ error: 'Codul jocului trebuie sa aiba 9 caractere.' });
    }

    const normalizedCode = code.trim().toUpperCase();
    const normalizedName = playerName.trim();

    const game = await Game.findOne({
      code: normalizedCode,
      status: { $in: ['waiting', 'in_progress'] },
    });

    if (!game) {
      const closedGame = await Game.findOne({ code: normalizedCode });
      if (closedGame) {
        return res.status(400).json({ error: 'Acest joc s-a incheiat deja.' });
      }
      return res.status(404).json({ error: 'Nu a fost gasit niciun joc cu acest cod.' });
    }

    const wasExpired = await checkExpiredDisconnects(game);
    if (wasExpired) {
      const io = req.app.get('io');
      if (io) {
        io.to(game.guid).emit('game_state', sanitizeGame(game));
      }
      return res.status(400).json({
        error: 'Acest joc a fost abandonat deoarece timpul de reconectare a expirat.',
      });
    }

    if (game.status === 'in_progress') {
      let rejoinRole = null;

      if (game.player1.name.toLowerCase() === normalizedName.toLowerCase()) {
        rejoinRole = 'player1';
      } else if (
        game.player2 &&
        game.player2.name &&
        game.player2.name.toLowerCase() === normalizedName.toLowerCase()
      ) {
        rejoinRole = 'player2';
      }

      if (!rejoinRole) {
        return res.status(400).json({ error: 'Acest joc are deja doi jucatori.' });
      }

      game[rejoinRole].disconnectedAt = null;
      game[rejoinRole].reconnectDeadline = null;
      clearDisconnectTimer(game.guid, rejoinRole);
      await game.save();

      const sanitized = sanitizeGame(game);
      const io = req.app.get('io');
      if (io) {
        io.to(game.guid).emit('game_state', sanitized);
      }

      return res.status(200).json({
        ...sanitized,
        rejoined: true,
        role: rejoinRole,
      });
    }

    if (game.status !== 'waiting' || (game.player2 && game.player2.name)) {
      return res.status(400).json({ error: 'Acest joc are deja doi jucatori.' });
    }

    if (game.player1.name.toLowerCase() === normalizedName.toLowerCase()) {
      return res.status(400).json({ error: 'Numele nu poate fi identic cu al primului jucator.' });
    }

    game.player2 = {
      name: normalizedName,
      score: 0,
    };
    game.status = 'in_progress';

    await game.save();

    const sanitized = sanitizeGame(game);
    const io = req.app.get('io');
    if (io) {
      io.to(game.guid).emit('game_state', sanitized);
    }

    return res.status(200).json(sanitized);
  } catch (err) {
    return res.status(500).json({ error: 'Eroare la intrarea in joc.' });
  }
});

router.get('/', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const filter = {};

    if (req.query.status) {
      if (!VALID_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ error: 'Status invalid pentru filtrare.' });
      }
      filter.status = req.query.status;
    }

    if (typeof req.query.code === 'string' && req.query.code.trim().length > 0) {
      filter.code = req.query.code.trim().toUpperCase();
    }

    const [games, total] = await Promise.all([
      Game.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Game.countDocuments(filter),
    ]);

    return res.status(200).json({
      games: games.map(sanitizeGame),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Eroare la preluarea listei de jocuri.' });
  }
});

router.get('/leaderboard', async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const [leaderboard, totalCompletedGames] = await Promise.all([
      Game.aggregate([
        {
          $match: {
            status: { $in: ['finished', 'abandoned'] },
          },
        },
        {
          $project: {
            players: [
              { name: '$player1.name', score: '$player1.score' },
              { name: '$player2.name', score: '$player2.score' },
            ],
          },
        },
        { $unwind: '$players' },
        {
          $match: {
            'players.name': { $type: 'string', $ne: '' },
          },
        },
        {
          $project: {
            displayName: { $trim: { input: '$players.name' } },
            normalizedName: { $toLower: { $trim: { input: '$players.name' } } },
            score: { $ifNull: ['$players.score', 0] },
          },
        },
        {
          $match: {
            normalizedName: { $ne: '' },
          },
        },
        {
          $group: {
            _id: '$normalizedName',
            name: { $first: '$displayName' },
            gamesPlayed: { $sum: 1 },
            wins: {
              $sum: {
                $cond: [{ $gt: ['$score', 0] }, 1, 0],
              },
            },
            totalScore: { $sum: '$score' },
            bestScore: { $max: '$score' },
          },
        },
        {
          $project: {
            _id: 0,
            name: 1,
            gamesPlayed: 1,
            wins: 1,
            losses: { $subtract: ['$gamesPlayed', '$wins'] },
            winRate: {
              $round: [
                {
                  $multiply: [
                    { $divide: ['$wins', '$gamesPlayed'] },
                    100,
                  ],
                },
                0,
              ],
            },
            totalScore: 1,
            bestScore: 1,
            avgScore: {
              $round: [{ $divide: ['$totalScore', '$gamesPlayed'] }, 1],
            },
          },
        },
        {
          $sort: {
            wins: -1,
            totalScore: -1,
            bestScore: -1,
            name: 1,
          },
        },
        { $limit: limit },
      ]),
      Game.countDocuments({
        status: { $in: ['finished', 'abandoned'] },
      }),
    ]);

    return res.status(200).json({
      leaderboard,
      totalCompletedGames,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Eroare la preluarea clasamentului.' });
  }
});

router.get('/:guid', async (req, res) => {
  try {
    const game = await Game.findOne({ guid: req.params.guid });

    if (!game) {
      return res.status(404).json({ error: 'Jocul nu a fost gasit.' });
    }

    await checkExpiredDisconnects(game);

    return res.status(200).json(sanitizeGame(game));
  } catch (err) {
    return res.status(500).json({ error: 'Eroare la preluarea datelor jocului.' });
  }
});

router.delete('/:guid', async (req, res) => {
  try {
    const game = await Game.findOneAndDelete({ guid: req.params.guid });

    if (!game) {
      return res.status(404).json({ error: 'Jocul nu a fost gasit.' });
    }

    clearDisconnectTimer(game.guid, 'player1');
    clearDisconnectTimer(game.guid, 'player2');

    return res.status(200).json({
      message: 'Jocul a fost sters cu succes.',
      guid: game.guid,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Eroare la stergerea jocului.' });
  }
});

module.exports = router;