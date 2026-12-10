const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 5000;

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

app.listen(PORT, () => {
  console.log(`Serverul ruleaza pe http://localhost:${PORT}`);
});