'use strict';

// Passa mensagens pelo webhook real (routes/whatsapp.js) com Supabase e Twilio falsos.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const querystring = require('node:querystring');
const { fakeSupabase } = require('./fakeSupabase');

process.env.TWILIO_SIGNATURE_MODE = 'off';
process.env.NODE_ENV = 'test';
process.env.OPERATOR_WHATSAPP = '';

const supabase = fakeSupabase({
  vendeu_perguntas: [{
    id: 1, anuncio_id: 224, telefone: '5543999990001', motivo: 'teste', mensagem: 'm',
    enviado_em: new Date().toISOString(), resposta: null, resultado: null, message_sid: 'MMvendeu',
  }],
  bot_sessions: [], anuncios: [], whatsapp_optout: [],
});
supabase.storage = { from: () => ({}) };
const enviados = [];

function mock(rel, exports) {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
mock('lib/supabase', supabase);
mock('services/whatsappClient', { sendWhatsAppMessage: async (to, body) => enviados.push({ to, body }) });
mock('services/emailClient', { sendDraftNotification: async () => {}, sendSellerReply: async () => {} });
mock('services/listingGenerator', { generateListing: async () => ({}) });

const express = require('express');
const router = require('../routes/whatsapp');
const app = express();
app.use(express.json());
app.use('/wh', router);

let server, port;
test.before(async () => { server = http.createServer(app); await new Promise(r => server.listen(0, r)); port = server.address().port; });
test.after(() => server.close());

function post(body) {
  return new Promise((resolve, reject) => {
    const data = querystring.stringify(body);
    const req = http.request({ hostname: 'localhost', port, path: '/wh', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) } },
      res => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(data);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ultima = to => (enviados.filter(m => m.to === to).pop() || {}).body || '';

test('toque no botão grava a resposta e não manda a boas-vindas', async () => {
  const from = '+5543999990001';
  await post({ From: `whatsapp:${from}`, Body: 'Ainda está à venda', ButtonText: 'Ainda está à venda',
    ButtonPayload: 'a_venda', OriginalRepliedMessageSid: 'MMvendeu', NumMedia: '0' });
  await sleep(150);
  const p = supabase.db.vendeu_perguntas[0];
  assert.equal(p.resultado, 'disponivel');
  assert.match(ultima(from), /continua no ar/);
  assert.ok(!enviados.some(m => m.to === from && /me manda as fotos|Comece mandando/.test(m.body)));
});

test('PARAR sem conversa grava opt-out', async () => {
  const from = '+5511988880002';
  await post({ From: `whatsapp:${from}`, Body: 'PARAR', NumMedia: '0' });
  await sleep(150);
  assert.ok(supabase.db.whatsapp_optout.some(r => r.telefone === '5511988880002'));
  assert.match(ultima(from), /não vai mais receber avisos/);
});

test('"1" sem Vendeu? aberto continua recebendo a boas-vindas do robô', async () => {
  const from = '+5511988880003';
  await post({ From: `whatsapp:${from}`, Body: '1', NumMedia: '0' });
  await sleep(150);
  assert.match(ultima(from), /Comece mandando as \*fotos\*/);
});

test('fluxo de anúncio segue igual: "2" no preço é preço', async () => {
  const from = '+5543999990001'; // tem Vendeu? respondido, sessão nova
  await post({ From: `whatsapp:${from}`, Body: '', NumMedia: '1', MediaUrl0: 'https://x/f.jpg', MediaContentType0: 'image/jpeg' });
  await sleep(100);
  await post({ From: `whatsapp:${from}`, Body: 'Molinete Shimano', NumMedia: '0' });
  await sleep(100);
  await post({ From: `whatsapp:${from}`, Body: '2', NumMedia: '0' });
  await sleep(150);
  assert.match(ultima(from), /Em qual cidade/);
});

test('PARAR no meio do anúncio grava opt-out e encerra o fluxo', async () => {
  const from = '+5511988880004';
  await post({ From: `whatsapp:${from}`, Body: '', NumMedia: '1', MediaUrl0: 'https://x/f.jpg', MediaContentType0: 'image/jpeg' });
  await sleep(100);
  await post({ From: `whatsapp:${from}`, Body: 'parar', NumMedia: '0' });
  await sleep(150);
  assert.ok(supabase.db.whatsapp_optout.some(r => r.telefone === '5511988880004'));
  await post({ From: `whatsapp:${from}`, Body: 'Molinete', NumMedia: '0' });
  await sleep(150);
  assert.match(ultima(from), /Comece mandando as \*fotos\*/, 'volta ao início, não trata "Molinete" como produto');
});
