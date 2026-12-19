const Game = require('../models/Game');

const VALID_ROLES = ['player1', 'player2'];
const VALID_CHOICES = ['RED', 'BLUE'];
const ABANDON_PENALTY = 24;

function calculateRoundScores(player1Choice, player2Choice, roundNumber) {
  const multiplier = roundNumber >= 9 ? 2 : 1;
  let baseP1 = 0;
  let baseP2 = 0;

  if (player1Choice === 'RED' && player2Choice === 'RED') {
    baseP1 = 3;
    baseP2 = 3;
  } else if (player1Choice === 'RED' && player2Choice === 'BLUE') {
    baseP1 = -6;
    baseP2 = 6;
  } else if (player1Choice === 'BLUE' && player2Choice === 'RED') {
    baseP1 = 6;
    baseP2 = -6;
  } else if (player1Choice === 'BLUE' && player2Choice === 'BLUE') {
    baseP1 = -3;
    baseP2 = -3;
  }

  return {
    player1Points: baseP1 * multiplier,
    player2Points: baseP2 * multiplier,
    multiplier,
  };
}

function applyAbandonPenalties(game, abandoningRole) {
  for (let r = game.currentRound; r <= 10; r += 1) {
    const multiplier = r >= 9 ? 2 : 1;
    const points = 6 * multiplier;
    const player1Points = abandoningRole === 'player1' ? -points : points;
    const player2Points = abandoningRole === 'player2' ? -points : points;

    const existingRound = game.rounds.find((item) => item.roundNumber === r);
    if (!existingRound) {
      game.rounds.push({
        roundNumber: r,
        player1Choice: null,
        player2Choice: null,
        player1Points,
        player2Points,
        multiplier,
      });
    } else {
      existingRound.player1Choice = null;
      existingRound.player2Choice = null;
      existingRound.player1Points = player1Points;
      existingRound.player2Points = player2Points;
      existingRound.multiplier = multiplier;
    }

    game.player1.score += player1Points;
    game.player2.score += player2Points;
  }

  if (abandoningRole === 'player1') {
    game.player1.score -= ABANDON_PENALTY;
  } else {
    game.player2.score -= ABANDON_PENALTY;
  }

  game.status = 'abandoned';
  game.abandonedBy = abandoningRole;
  game.abandonedAt = new Date();
}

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
            multiplier: game.currentRound >= 9 ? 2 : 1,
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

        if (currentRound.player1Choice && currentRound.player2Choice) {
          const result = calculateRoundScores(
            currentRound.player1Choice,
            currentRound.player2Choice,
            game.currentRound
          );

          currentRound.player1Points = result.player1Points;
          currentRound.player2Points = result.player2Points;
          currentRound.multiplier = result.multiplier;

          game.player1.score += result.player1Points;
          game.player2.score += result.player2Points;

          if (game.currentRound >= 10) {
            game.status = 'finished';
          } else {
            game.currentRound += 1;
          }
        }

        await game.save();
        io.to(guid).emit('game_state', sanitizeGame(game));
      } catch {
        socket.emit('game_error', { error: 'Eroare la salvarea alegerii.' });
      }
    });

    socket.on('abandon_game', async ({ guid, role }) => {
      try {
        if (typeof guid !== 'string' || !VALID_ROLES.includes(role)) {
          socket.emit('game_error', { error: 'Date invalide pentru abandonarea jocului.' });
          return;
        }

        const game = await Game.findOne({ guid });
        if (!game) {
          socket.emit('game_error', { error: 'Jocul nu a fost gasit.' });
          return;
        }

        if (game.status !== 'in_progress') {
          socket.emit('game_error', { error: 'Doar jocurile in desfasurare pot fi abandonate.' });
          return;
        }

        applyAbandonPenalties(game, role);
        await game.save();
        io.to(guid).emit('game_state', sanitizeGame(game));
      } catch {
        socket.emit('game_error', { error: 'Eroare la abandonarea jocului.' });
      }
    });
  });
}

module.exports = {
  registerGameSockets,
  sanitizeGame,
  applyAbandonPenalties,
};