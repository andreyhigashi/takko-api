'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('./fakeSupabase');
const { classificar, tratarResposta, variantesTelefone, MSG } = require('../services/vendeuRespostas');
const { enviarVendeu } = require('../services/vendeuEnvio');

const FROM = '+5543999990000';
const hoje = () => new Date().toISOString();
const diasAtras = d => new Date(Date.now() - d * 86400000).toISOString();

function setup(tables) {
  const supabase = fakeSupabase(tables);
  const enviados = [];
  const send = async (to, body) => enviados.push({ to, body });
  return { supabase, send, enviados };
}

const pergunta = (over = {}) => ({
  id: 1, anuncio_id: 224, telefone: '5543999990000', motivo: '30_dias',
  mensagem: 'm1', enviado_em: diasAtras(1), resposta: null, resultado: null, message_sid: 'MM1', ...over,
});

test('classificar: botões, números, PARAR e textos comuns', () => {
  assert.deepEqual(classificar({ ButtonPayload: 'vendi_takko', Body: 'Vendi pela Takko' }), { acao: 'vendi_takko', origem: 'botao' });
  assert.equal(classificar({ ButtonPayload: 'vendi_outro' }).acao, 'vendi_outro');
  assert.equal(classificar({ ButtonPayload: 'a_venda' }).acao, 'a_venda');
  assert.equal(classificar({ ButtonPayload: 'parar' }).acao, 'parar');
  assert.equal(classificar({ Body: 'Ainda está à venda' }).acao, 'a_venda');
  assert.deepEqual(classificar({ Body: '1' }), { acao: 'vendi_takko', origem: 'numero' });
  assert.equal(classificar({ Body: ' 2 ' }).acao, 'vendi_outro');
  assert.equal(classificar({ Body: '3.' }).acao, 'a_venda');
  for (const t of ['PARAR', 'parar', 'Pare', 'stop', 'Não quero mais', 'nao quero mais receber avisos', 'PARAR!']) {
    assert.equal(classificar({ Body: t }).acao, 'parar', t);
  }
  for (const t of ['', '4', '200', 'cancelar', 'oi', 'parar de pescar', 'Molinete Shimano 1000']) {
    assert.equal(classificar({ Body: t }), null, t);
  }
});

test('variantesTelefone cobre o 9º dígito', () => {
  assert.deepEqual(variantesTelefone('+5543999990000').sort(), ['554399990000', '5543999990000'].sort());
  assert.deepEqual(variantesTelefone('554399990000').sort(), ['554399990000', '5543999990000'].sort());
  assert.deepEqual(variantesTelefone('43999990000').sort(), ['554399990000', '5543999990000'].sort());
});

test('botão Vendi pela Takko grava resposta e resultado na pergunta do mesmo SID', async () => {
  const { supabase, send, enviados } = setup({
    vendeu_perguntas: [pergunta(), pergunta({ id: 2, anuncio_id: 225, mensagem: 'm2', message_sid: 'MM2', enviado_em: hoje() })],
  });
  const acao = await tratarResposta({ supabase, send }, {
    from: FROM, podeNumero: false,
    body: { ButtonPayload: 'vendi_takko', ButtonText: 'Vendi pela Takko', Body: 'Vendi pela Takko', OriginalRepliedMessageSid: 'MM1' },
  });
  assert.equal(acao, 'vendi_takko');
  const [p1, p2] = supabase.db.vendeu_perguntas;
  assert.equal(p1.resultado, 'vendeu_pela_takko');
  assert.equal(p1.resposta, 'Vendi pela Takko');
  assert.ok(p1.resposta_em);
  assert.equal(p2.resposta, null, 'a outra pergunta fica aberta');
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].body, MSG.vendi_takko);
  assert.ok(!('whatsapp_optout' in supabase.db) || supabase.db.whatsapp_optout.length === 0);
});

test('cada botão vira o resultado certo', async () => {
  const casos = { vendi_outro: 'vendeu_fora', a_venda: 'disponivel', parar: 'parar' };
  for (const [payload, resultado] of Object.entries(casos)) {
    const { supabase, send } = setup({ vendeu_perguntas: [pergunta()] });
    await tratarResposta({ supabase, send }, { from: FROM, podeNumero: false, body: { ButtonPayload: payload, OriginalRepliedMessageSid: 'MM1' } });
    assert.equal(supabase.db.vendeu_perguntas[0].resultado, resultado, payload);
  }
});

test('botão sem SID conhecido cai na pergunta aberta mais recente', async () => {
  const { supabase, send } = setup({
    vendeu_perguntas: [pergunta({ id: 1, mensagem: 'velha', enviado_em: diasAtras(5) }), pergunta({ id: 2, mensagem: 'nova', enviado_em: diasAtras(1), message_sid: 'MM2' })],
  });
  await tratarResposta({ supabase, send }, { from: FROM, podeNumero: false, body: { ButtonPayload: 'a_venda', OriginalRepliedMessageSid: 'MMX' } });
  assert.equal(supabase.db.vendeu_perguntas[0].resposta, null);
  assert.equal(supabase.db.vendeu_perguntas[1].resultado, 'disponivel');
});

test('PARAR grava opt-out (com e sem 9º dígito) mesmo sem pergunta aberta', async () => {
  const { supabase, send, enviados } = setup({ vendeu_perguntas: [] });
  const acao = await tratarResposta({ supabase, send }, { from: FROM, podeNumero: false, body: { Body: 'PARAR' } });
  assert.equal(acao, 'parar');
  const tels = supabase.db.whatsapp_optout.map(r => r.telefone).sort();
  assert.deepEqual(tels, ['554399990000', '5543999990000'].sort());
  assert.equal(supabase.db.whatsapp_optout[0].origem, 'robo whatsapp');
  assert.equal(enviados[0].body, MSG.parar);
});

test('PARAR repetido não muda a data do primeiro pedido', async () => {
  const antes = diasAtras(3);
  const { supabase, send } = setup({ whatsapp_optout: [{ telefone: '5543999990000', pediu_em: antes, origem: 'resposta vendeu?' }] });
  await tratarResposta({ supabase, send }, { from: FROM, podeNumero: false, body: { Body: 'parar' } });
  assert.equal(supabase.db.whatsapp_optout.find(r => r.telefone === '5543999990000').pediu_em, antes);
});

test('"1" com Vendeu? aberto grava; sem pergunta aberta segue para o robô', async () => {
  const comPergunta = setup({ vendeu_perguntas: [pergunta()] });
  assert.equal(await tratarResposta(comPergunta, { from: FROM, podeNumero: true, body: { Body: '1' } }), 'vendi_takko');
  assert.equal(comPergunta.supabase.db.vendeu_perguntas[0].resultado, 'vendeu_pela_takko');
  assert.equal(comPergunta.supabase.db.vendeu_perguntas[0].resposta, '1');

  const sem = setup({ vendeu_perguntas: [] });
  assert.equal(await tratarResposta(sem, { from: FROM, podeNumero: true, body: { Body: '1' } }), false);
  assert.equal(sem.enviados.length, 0);
});

test('"2" no meio de um anúncio é preço, não resposta', async () => {
  const { supabase, send, enviados } = setup({ vendeu_perguntas: [pergunta()] });
  assert.equal(await tratarResposta({ supabase, send }, { from: FROM, podeNumero: false, body: { Body: '2' } }), false);
  assert.equal(supabase.db.vendeu_perguntas[0].resposta, null);
  assert.equal(enviados.length, 0);
});

test('pergunta com mais de 30 dias não recebe resposta', async () => {
  const { supabase, send } = setup({ vendeu_perguntas: [pergunta({ enviado_em: diasAtras(31) })] });
  assert.equal(await tratarResposta({ supabase, send }, { from: FROM, podeNumero: true, body: { Body: '3' } }), false);
});

test('mensagem com vários anúncios: "vendi" grava a resposta sem cravar o resultado', async () => {
  const t = diasAtras(1);
  const { supabase, send } = setup({
    vendeu_perguntas: [pergunta({ id: 1, enviado_em: t, message_sid: null }), pergunta({ id: 2, anuncio_id: 225, enviado_em: t, message_sid: null })],
  });
  await tratarResposta({ supabase, send }, { from: FROM, podeNumero: true, body: { Body: '1' } });
  for (const p of supabase.db.vendeu_perguntas) {
    assert.equal(p.resposta, '1');
    assert.equal(p.resultado, null);
  }
});

test('enviarVendeu: manda com ContentSid e grava a pergunta com o SID', async () => {
  process.env.TWILIO_WHATSAPP_FROM = '+554388743902';
  process.env.SITE_URL = 'https://takkofishing.com.br';
  const { supabase } = setup({ anuncios: [{ id: 224, titulo: 'Shimano Curado DC 151', preco: 900, whatsapp: '5543988887777', status: 'ativo', vendido: false }] });
  const posts = [];
  const http = { post: async (url, body) => { posts.push({ url, body: new URLSearchParams(body) }); return { data: { sid: 'MMnovo' } }; } };
  const r = await enviarVendeu({ supabase, http, statusTemplate: async () => 'approved' }, { anuncioId: 224, telefone: '(43) 99999-0000', motivo: 'teste' });
  assert.equal(r.ok, true);
  assert.equal(r.telefone, '5543999990000');
  const p = posts[0].body;
  assert.equal(p.get('To'), 'whatsapp:+5543999990000');
  assert.equal(p.get('ContentSid'), 'HXf84543e2503ed0af763deb19dcf83b75');
  assert.equal(p.get('Body'), null);
  const vars = JSON.parse(p.get('ContentVariables'));
  assert.equal(vars[1], 'Shimano Curado DC 151');
  assert.equal(vars[2], '900');
  assert.match(vars[3], /^https:\/\/takkofishing\.com\.br\/anuncio\/224\?/);
  const pg = supabase.db.vendeu_perguntas[0];
  assert.equal(pg.message_sid, 'MMnovo');
  assert.equal(pg.anuncio_id, 224);
  assert.equal(pg.telefone, '5543999990000');
  assert.equal(pg.motivo, 'teste');
});

test('enviarVendeu: não manda sem aprovação da Meta nem para quem pediu PARAR', async () => {
  const anuncios = [{ id: 224, titulo: 'X', preco: 1, whatsapp: '5543999990000' }];
  const http = { post: async () => { throw new Error('não devia enviar'); } };

  const a = setup({ anuncios });
  const r1 = await enviarVendeu({ supabase: a.supabase, http, statusTemplate: async () => 'received' }, { anuncioId: 224 });
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 409);
  assert.match(r1.message, /received/);

  const b = setup({ anuncios, whatsapp_optout: [{ telefone: '554399990000' }] });
  const r2 = await enviarVendeu({ supabase: b.supabase, http, statusTemplate: async () => 'approved' }, { anuncioId: 224 });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /PARAR/);
});
