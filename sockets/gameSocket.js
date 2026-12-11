const Game = require('../models/Game');

const VALID_ROLES = ['player1', 'player2'];
const VALID_CHOICES = ['RED', 'BLUE'];

function sanitizeGame(gameDoc) {
  const game = gameDoc.toObject ? gameDoc.toObject() : { ...gameDoc };

  game.rounds = (game.rounds || []).map((round) => {
    const player1Submitted = Boolean(round.player1Choice);
    const player2Submitted = Boolean(round.player2Choice);
    const bothSubmitted = player1Submitted && player2Submitted;

    return {
      roundNumber: round.roundNumber,
      player1Choice: bothSubmitted ? round.player1Choice : null,
      player2Choice: bothSubmitted ? round.player2Choice : null,
      player1Submitted,
      player2Submitted,
      player1Points: round.player1Points,
      player2Points: round.player2Points,
      multiplier: round.multiplier,
    };
  });

  return game;
}

function registerGameSockets(io) {
  io.on('connection', (socket) => {
    socket.on('join_game', async ({ guid }) => {
      try {
        if (typeof guid !== 'string' || guid.trim().length === 0) {
          socket.emit('game_error', { error: 'ID-ul sesiunii este invalid.' });
          return;
        }

        const game = await Game.findOne({ guid });
        if (!game) {
          socket.emit('game_error', { error: 'Jocul nu a fost gasit.' });
          return;
        }

        socket.join(guid);
        io.to(guid).emit('game_state', sanitizeGame(game));
      } catch {
        socket.emit('game_error', { error: 'Eroare la conectarea in camera de joc.' });
      }
    });

    socket.on('submit_choice', async ({ guid, role, choice }) => {
      try {
        if (
          typeof guid !== 'string' ||
          !VALID_ROLES.includes(role) ||
          !VALID_CHOICES.includes(choice)
        ) {
          socket.emit('game_error', { error: 'Date invalide pentru alegerea rundei.' });
          return;
        }

        const game = await Game.findOne({ guid });
        if (!game) {
          socket.emit('game_error', { error: 'Jocul nu a fost gasit.' });
          return;
        }

        if (game.status !== 'in_progress') {
          socket.emit('game_error', { error: 'Jocul nu este in desfasurare.' });
          return;
        }

        let currentRound = game.rounds.find((r) => r.roundNumber === game.currentRound);
        if (!currentRound) {
          game.rounds.push({
            roundNumber: game.currentRound,
            player1Choice: null,
            player2Choice: null,
            player1Points: 0,
            player2Points: 0,
            multiplier: 1,
          });
          currentRound = game.rounds[game.rounds.length - 1];
        }

        if (role === 'player1') {
          if (currentRound.player1Choice) {
            return;
          }
          currentRound.player1Choice = choice;
        } else {
          if (currentRound.player2Choice) {
            return;
          }
          currentRound.player2Choice = choice;
        }

        await game.save();
        io.to(guid).emit('game_state', sanitizeGame(game));
      } catch {
        socket.emit('game_error', { error: 'Eroare la salvarea alegerii.' });
      }
    });
  });
}

module.exports = {
  registerGameSockets,
  sanitizeGame,
};