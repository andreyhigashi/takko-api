'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('./fakeSupabase');
const { processarFilaVendeu, MAX_TENTATIVAS } = require('../services/vendeuFila');

const item = (over = {}) => ({ id: 1, anuncio_id: 234, telefone: null, motivo: '30_dias', enviado_em: null, cancelado_em: null, tentativas: 0, ...over });

test('fila: envia só os aprovados pendentes e marca enviado com o SID', async () => {
  const supabase = fakeSupabase({ vendeu_envios: [
    item(),
    item({ id: 2, anuncio_id: 235, enviado_em: '2026-12-01T00:00:00Z' }),
    item({ id: 3, anuncio_id: 236, cancelado_em: '2026-12-01T00:00:00Z' }),
    item({ id: 4, anuncio_id: 237, tentativas: MAX_TENTATIVAS }),
    item({ id: 5, anuncio_id: 238, telefone: '5519999990000' }),
  ] });
  const chamadas = [];
  const enviar = async (_d, a) => { chamadas.push(a); return { ok: true, messageSid: `MM${a.anuncioId}` }; };
  const r = await processarFilaVendeu({ supabase, enviar });
  assert.equal(r.enviados, 2);
  assert.deepEqual(chamadas.map(c => c.anuncioId), [234, 238]);
  assert.equal(chamadas[0].telefone, undefined);
  assert.equal(chamadas[1].telefone, '5519999990000');
  const [e1, , , , e5] = supabase.db.vendeu_envios;
  assert.equal(e1.message_sid, 'MM234'); assert.ok(e1.enviado_em);
  assert.equal(e5.message_sid, 'MM238');
});

test('fila: recusa (PARAR) não tenta de novo; erro de rede tenta de novo', async () => {
  const supabase = fakeSupabase({ vendeu_envios: [item(), item({ id: 2, anuncio_id: 235 })] });
  const enviar = async (_d, a) => {
    if (a.anuncioId === 234) return { ok: false, status: 409, message: 'pediu PARAR' };
    throw new Error('timeout');
  };
  const r = await processarFilaVendeu({ supabase, enviar });
  assert.equal(r.recusados, 1); assert.equal(r.falhas, 1);
  const [a, b] = supabase.db.vendeu_envios;
  assert.equal(a.tentativas, MAX_TENTATIVAS); assert.equal(a.erro, 'pediu PARAR'); assert.equal(a.enviado_em, null);
  assert.equal(b.tentativas, 1); assert.equal(b.erro, 'timeout');
  const chamadas = [];
  await processarFilaVendeu({ supabase, enviar: async (_d, x) => { chamadas.push(x.anuncioId); return { ok: true, messageSid: 'MMx' }; } });
  assert.deepEqual(chamadas, [235]);
});
