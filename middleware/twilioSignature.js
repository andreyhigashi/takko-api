'use strict';

const crypto = require('crypto');

// Valida o cabeçalho X-Twilio-Signature (HMAC-SHA1 do URL + parâmetros do POST
// ordenados, assinado com o Auth Token). Sem isso, qualquer pessoa pode simular
// mensagens do WhatsApp (criar anúncios ou se passar pelo operador).
//
// TWILIO_SIGNATURE_MODE:
//   enforce (padrão) — rejeita com 403 o que não tiver assinatura válida
//   log              — só registra falhas no log e deixa passar (diagnóstico)
//   off              — desliga a checagem (saída de emergência)

function computeSignature(authToken, url, params) {
  const data = Object.keys(params || {})
    .sort()
    .reduce((acc, key) => {
      const value = params[key];
      const joined = Array.isArray(value) ? [...value].sort().join('') : String(value);
      return acc + key + joined;
    }, url);
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function candidateUrls(req) {
  const base = (process.env.API_URL || 'https://takko-api.onrender.com').replace(/\/+$/, '');
  const path = req.originalUrl.split('?')[0];
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const urls = new Set([
    `${base}${path}`,
    `${base}${path.replace(/\/+$/, '')}`,
    `${base}${path.replace(/\/+$/, '')}/`,
  ]);
  if (host) urls.add(`${proto}://${host}${path}`);
  return [...urls];
}

function isValidTwilioRequest(req, authToken) {
  const signature = req.headers['x-twilio-signature'];
  if (!signature || !authToken) return false;
  return candidateUrls(req).some(url => safeEqual(computeSignature(authToken, url, req.body), signature));
}

function twilioSignature(req, res, next) {
  const mode = (process.env.TWILIO_SIGNATURE_MODE || 'enforce').toLowerCase();
  if (mode === 'off') return next();

  if (isValidTwilioRequest(req, process.env.TWILIO_AUTH_TOKEN)) return next();

  const motivo = !req.headers['x-twilio-signature'] ? 'sem assinatura' : 'assinatura inválida';
  console.warn(`[WA webhook] ${motivo} (modo ${mode}) ip=${req.ip} from=${(req.body && req.body.From) || '-'}`);
  if (mode === 'log') return next();
  return res.status(403).type('text/plain').send('Forbidden');
}

module.exports = { twilioSignature, computeSignature, isValidTwilioRequest };
