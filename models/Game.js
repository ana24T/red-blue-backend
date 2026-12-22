const mongoose = require('mongoose');

const roundSchema = new mongoose.Schema(
  {
    roundNumber: {
      type: Number,
      required: true,
      min: 1,
      max: 10,
    },
    player1Choice: {
      type: String,
      enum: ['RED', 'BLUE', null],
      default: null,
    },
    player2Choice: {
      type: String,
      enum: ['RED', 'BLUE', null],
      default: null,
    },
    player1Points: {
      type: Number,
      default: 0,
    },
    player2Points: {
      type: Number,
      default: 0,
    },
    multiplier: {
      type: Number,
      default: 1,
    },
  },
  { _id: false }
);

const gameSchema = new mongoose.Schema(
  {
    guid: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    code: {
      type: String,
      index: true,
      sparse: true,
      uppercase: true,
      minlength: 9,
      maxlength: 9,
    },
    player1: {
      name: {
        type: String,
        required: true,
        trim: true,
      },
      score: {
        type: Number,
        default: 0,
      },
      disconnectedAt: {
        type: Date,
        default: null,
      },
      reconnectDeadline: {
        type: Date,
        default: null,
      },
    },
    player2: {
      name: {
        type: String,
        default: null,
        trim: true,
      },
      score: {
        type: Number,
        default: 0,
      },
      disconnectedAt: {
        type: Date,
        default: null,
      },
      reconnectDeadline: {
        type: Date,
        default: null,
      },
    },
    status: {
      type: String,
      enum: ['waiting', 'in_progress', 'finished', 'abandoned'],
      default: 'waiting',
    },
    currentRound: {
      type: Number,
      default: 1,
      min: 1,
      max: 10,
    },
    rounds: {
      type: [roundSchema],
      default: [],
    },
    abandonedBy: {
      type: String,
      enum: ['player1', 'player2', null],
      default: null,
    },
    abandonedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Game', gameSchema);