const express = require('express');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { perguntarIA } = require('./ai');

const NUMERO = '5511918448331';
const APP_URL = 'https://bot-ia-whatsapp-swmr.onrender.com';
const PORT = process.env.PORT || 3000;

const app = express();
let codigoAtual = null;
let conectado = false;

app.get('/', (req, res) => {
  if (conectado) return res.send('<h2>WhatsApp Conectado e Bot IA Online!</h2>');
  if (codigoAtual) return res.send(`<h2 style="font-family:sans-serif">Código de Pareamento: <span style="letter-spacing:3px">${codigoAtual}</span></h2>`);
  res.send('<h2 style="font-family:sans-serif">Gerando código de acesso... atualize a página em 5 segundos.</h2>');
});

app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

setInterval(() => fetch(APP_URL).catch(() => {}), 10 * 60 * 1000);

async function iniciarBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    printQRInTerminal: false
  });

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(NUMERO);
        codigoAtual = code?.match(/.{1,4}/g)?.join('-') || code;
        console.log(`CÓDIGO DE PAREAMENTO: ${codigoAtual}`);
      } catch (err) {
        console.error('Erro ao gerar código:', err.message);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      conectado = true;
      codigoAtual = null;
      console.log('WhatsApp conectado!');
    }
    if (connection === 'close') {
      conectado = false;
      if (lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) iniciarBot();
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      if (!m.message) continue;
      const texto = (m.message.conversation || m.message.extendedTextMessage?.text || '').trim();
      if (!texto.toLowerCase().startsWith('!bot ')) continue;
      const pergunta = texto.slice(5).trim();
      if (!pergunta) continue;
      try {
        const resposta = await perguntarIA(pergunta);
        await sock.sendMessage(m.key.remoteJid, { text: resposta }, { quoted: m });
      } catch (err) {
        console.error(err);
        await sock.sendMessage(m.key.remoteJid, { text: 'Erro ao consultar a IA.' }, { quoted: m });
      }
    }
  });
}

iniciarBot();
