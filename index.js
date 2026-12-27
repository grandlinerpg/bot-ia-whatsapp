const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { perguntarIA } = require('./ai');

const app = express();
const PORT = process.env.PORT || 3000;
let qrAtual = null;
let conectado = false;

app.get('/', (req, res) => res.send(conectado ? 'Bot IA Online e Conectado!' : 'Bot IA Online (acesse /qr)'));
app.get('/qr', async (req, res) => {
  if (conectado) return res.send('<h2>WhatsApp já conectado!</h2>');
  if (!qrAtual) return res.send('<h2>Gerando QR Code... atualize em 5s.</h2>');
  const img = await QRCode.toDataURL(qrAtual);
  res.send(`<html><body style="display:flex;justify-content:center;align-items:center;height:100vh;background:#111;"><img src="${img}" style="width:300px"/></body></html>`);
});
app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

async function iniciarBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }) });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) { qrAtual = qr; conectado = false; }
    if (connection === 'open') { qrAtual = null; conectado = true; console.log('WhatsApp conectado!'); }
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
