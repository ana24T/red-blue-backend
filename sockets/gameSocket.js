const crypto = require('crypto');
const Game = require('../models/Game');

const VALID_ROLES = ['player1', 'player2'];
const VALID_CHOICES = ['RED', 'BLUE'];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ABANDON_PENALTY = 24;
const RECONNECT_TIMEOUT_MS = 10 * 60 * 1000;

const activeConnections = new Map();
const disconnectTimers = new Map();
const rematchRequests = new Map();
const rematchCreatedGames = new Map();
const rematchInProgress = new Set();

function generateGameCode() {
  let code = '';
  for (let i = 0; i < 9; i += 1) {
    const randomIndex = crypto.randomInt(0, CODE_CHARS.length);
    code += CODE_CHARS[randomIndex];
  }
  return code;
}

async function generateUniqueCode() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = generateGameCode();
    const existing = await Game.exists({ code });
    if (!existing) {
      return code;
    }
  }
  throw new Error('Nu s-a putut genera un cod unic.');
}

function getPlayerKey(guid, role) {
  return `${guid}:${role}`;
}

function clearDisconnectTimer(guid, role) {
  const key = getPlayerKey(guid, role);
  const timer = disconnectTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(key);
  }
}

function clearGameTimers(guid) {
  clearDisconnectTimer(guid, 'player1');
  clearDisconnectTimer(guid, 'player2');
}

function hasActiveConnection(guid, role) {
  const key = getPlayerKey(guid, role);
  const sockets = activeConnections.get(key);
  return Boolean(sockets && sockets.size > 0);
}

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

  game.player1.disconnectedAt = null;
  game.player1.reconnectDeadline = null;
  game.player2.disconnectedAt = null;
  game.player2.reconnectDeadline = null;

  game.status = 'abandoned';
  game.abandonedBy = abandoningRole;
  game.abandonedAt = new Date();
}

async function checkExpiredDisconnects(game) {
  if (!game || game.status !== 'in_progress') {
    return false;
  }

  const now = Date.now();
  const p1Deadline = game.player1?.reconnectDeadline
    ? new Date(game.player1.reconnectDeadline).getTime()
    : null;
  const p2Deadline = game.player2?.reconnectDeadline
    ? new Date(game.player2.reconnectDeadline).getTime()
    : null;

  const p1Expired = p1Deadline !== null && p1Deadline <= now;
  const p2Expired = p2Deadline !== null && p2Deadline <= now;

  if (!p1Expired && !p2Expired) {
    return false;
  }

  let expiredRole = p1Expired ? 'player1' : 'player2';
  if (p1Expired && p2Expired) {
    expiredRole = p1Deadline <= p2Deadline ? 'player1' : 'player2';
  }

  applyAbandonPenalties(game, expiredRole);
  clearGameTimers(game.guid);
  await game.save();
  return true;
}

function scheduleAutoAbandon(io, guid, role, delayMs = RECONNECT_TIMEOUT_MS) {
  clearDisconnectTimer(guid, role);
  const key = getPlayerKey(guid, role);

  const timer = setTimeout(async () => {
    disconnectTimers.delete(key);

    if (hasActiveConnection(guid, role)) {
      return;
    }

    try {
      const game = await Game.findOne({ guid });
      if (!game || game.status !== 'in_progress') {
        return;
      }

      if (!game[role]?.disconnectedAt) {
        return;
      }

      applyAbandonPenalties(game, role);
      clearGameTimers(guid);
      await game.save();
      io.to(guid).emit('game_state', sanitizeGame(game));
    } catch {}
  }, Math.max(0, delayMs));

  disconnectTimers.set(key, timer);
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
    socket.on('join_game', async ({ guid, role }) => {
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

        await checkExpiredDisconnects(game);

        if (VALID_ROLES.includes(role)) {
          socket.data.gameGuid = guid;
          socket.data.playerRole = role;

          const key = getPlayerKey(guid, role);
          if (!activeConnections.has(key)) {
            activeConnections.set(key, new Set());
          }
          activeConnections.get(key).add(socket.id);

          clearDisconnectTimer(guid, role);

          if (
            game.status === 'in_progress' &&
            game[role] &&
            (game[role].disconnectedAt || game[role].reconnectDeadline)
          ) {
            game[role].disconnectedAt = null;
            game[role].reconnectDeadline = null;
            await game.save();
          }
        }

        socket.join(guid);
        io.to(guid).emit('game_state', sanitizeGame(game));

        const existingRematch = rematchRequests.get(guid);
        if (existingRematch && existingRematch.size > 0) {
          socket.emit('rematch_status', {
            requestedBy: Array.from(existingRematch),
          });
        }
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

        const wasExpired = await checkExpiredDisconnects(game);
        if (wasExpired) {
          io.to(guid).emit('game_state', sanitizeGame(game));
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
            clearGameTimers(guid);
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
        clearGameTimers(guid);
        await game.save();
        io.to(guid).emit('game_state', sanitizeGame(game));
      } catch {
        socket.emit('game_error', { error: 'Eroare la abandonarea jocului.' });
      }
    });

    socket.on('request_rematch', async ({ guid, role }) => {
      try {
        if (typeof guid !== 'string' || !VALID_ROLES.includes(role)) {
          socket.emit('game_error', { error: 'Date invalide pentru revansa.' });
          return;
        }

        const existingNewGame = rematchCreatedGames.get(guid);
        if (existingNewGame) {
          socket.emit('rematch_started', existingNewGame);
          return;
        }

        if (rematchInProgress.has(guid)) {
          return;
        }

        const game = await Game.findOne({ guid });
        if (!game) {
          socket.emit('game_error', { error: 'Jocul nu a fost gasit.' });
          return;
        }

        if (game.status !== 'finished' && game.status !== 'abandoned') {
          socket.emit('game_error', {
            error: 'Revansa este disponibila doar dupa incheierea meciului.',
          });
          return;
        }

        if (!game.player2?.name) {
          socket.emit('game_error', {
            error: 'Nu exista al doilea jucator pentru revansa.',
          });
          return;
        }

        if (!rematchRequests.has(guid)) {
          rematchRequests.set(guid, new Set());
        }

        const requestedRoles = rematchRequests.get(guid);
        requestedRoles.add(role);

        io.to(guid).emit('rematch_status', {
          requestedBy: Array.from(requestedRoles),
        });

        if (requestedRoles.has('player1') && requestedRoles.has('player2')) {
          rematchInProgress.add(guid);
          try {
            const newGuid = crypto.randomUUID();
            const newCode = await generateUniqueCode();

            const newGame = new Game({
              guid: newGuid,
              code: newCode,
              status: 'in_progress',
              currentRound: 1,
              player1: {
                name: game.player1.name,
                score: 0,
              },
              player2: {
                name: game.player2.name,
                score: 0,
              },
              rounds: [],
            });

            await newGame.save();

            const payload = {
              newGuid: newGame.guid,
              code: newGame.code,
              player1Name: newGame.player1.name,
              player2Name: newGame.player2.name,
            };

            rematchCreatedGames.set(guid, payload);
            rematchRequests.delete(guid);
            setTimeout(() => {
              rematchCreatedGames.delete(guid);
            }, RECONNECT_TIMEOUT_MS);

            io.to(guid).emit('rematch_started', payload);
          } finally {
            rematchInProgress.delete(guid);
          }
        }
      } catch {
        socket.emit('game_error', { error: 'Eroare la pornirea revansei.' });
      }
    });

    socket.on('disconnect', async () => {
      const { gameGuid, playerRole } = socket.data || {};
      if (!gameGuid || !VALID_ROLES.includes(playerRole)) {
        return;
      }

      const key = getPlayerKey(gameGuid, playerRole);
      const sockets = activeConnections.get(key);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size > 0) {
          return;
        }
        activeConnections.delete(key);
      }

      try {
        const game = await Game.findOne({ guid: gameGuid });
        if (!game || game.status !== 'in_progress') {
          return;
        }

        const now = new Date();
        const deadline = new Date(now.getTime() + RECONNECT_TIMEOUT_MS);

        game[playerRole].disconnectedAt = now;
        game[playerRole].reconnectDeadline = deadline;

        await game.save();
        scheduleAutoAbandon(io, gameGuid, playerRole, RECONNECT_TIMEOUT_MS);
        io.to(gameGuid).emit('game_state', sanitizeGame(game));
      } catch {}
    });
  });
}

module.exports = {
  registerGameSockets,
  sanitizeGame,
  applyAbandonPenalties,
  clearDisconnectTimer,
  checkExpiredDisconnects,
};