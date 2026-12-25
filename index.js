const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
const http = require('http');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
require('dotenv').config();

const gameRoutes = require('./routes/gameRoutes');
const { registerGameSockets } = require('./sockets/gameSocket');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 5000;

const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

app.set('io', io);
app.use(cors());
app.use(express.json());

mongoose
  .connect(process.env.MONGO_URI)
  .then(() => {
    console.log('Conectat la MongoDB cu succes!');
  })
  .catch((err) => {
    console.error('Eroare la conectarea cu MongoDB:', err.message);
  });

app.get('/', (req, res) => {
  res.json({ message: 'Serverul Red-Blue functioneaza!' });
});

app.use('/api/games', gameRoutes);

registerGameSockets(io);

server.listen(PORT, () => {
  console.log(`Serverul ruleaza pe http://localhost:${PORT}`);
});