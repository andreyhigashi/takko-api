'use strict';

// Respostas do "Vendeu?" e pedidos de PARAR que chegam no robô do WhatsApp.
//
// O modelo takko_vendeu_status (Quick reply) manda 4 botões. Quando a pessoa toca num botão,
// o Twilio entrega o ID em ButtonPayload e o título em Body/ButtonText. Também aceitamos as
// respostas digitadas 1, 2, 3 e PARAR (formato antigo, enviado pelo WhatsApp Web).
//
// Gravamos a resposta em vendeu_perguntas (pergunta aberta mais recente desse telefone) e o
// PARAR em whatsapp_optout. O site NÃO é alterado aqui: marcar o anúncio como vendido continua
// sendo decisão do operador.

const PAYLOADS = {
  vendi_takko: 'vendi_takko',
  vendi_outro: 'vendi_outro',
  a_venda:     'a_venda',
  parar:       'parar',
};

const RESULTADO = {
  vendi_takko: 'vendeu_pela_takko',
  vendi_outro: 'vendeu_fora',
  a_venda:     'disponivel',
  parar:       'parar',
};

const ROTULO = {
  vendi_takko: 'Vendi pela Takko',
  vendi_outro: 'Vendi em outro lugar',
  a_venda:     'Ainda está à venda',
  parar:       'Parar avisos',
};

const MSG = {
  vendi_takko:
    `Que ótimo, parabéns pela venda! 🎉 Obrigado por avisar a Takko.\n\n` +
    `Quando tiver outro equipamento para vender, é só mandar as fotos aqui. 🎣`,
  vendi_outro:
    `Parabéns pela venda! 🎉 Obrigado por avisar a Takko.\n\n` +
    `Quando tiver outro equipamento para vender, é só mandar as fotos aqui. 🎣`,
  a_venda:
    `Beleza, seu anúncio continua no ar na Takko! 🎣`,
  parar:
    `Pronto, você não vai mais receber avisos da Takko por aqui.\n\n` +
    `Se um dia quiser anunciar de novo, é só mandar as fotos. 🎣`,
};

// Prazo em que uma pergunta do Vendeu? ainda aceita resposta.
const JANELA_RESPOSTA_MS = 30 * 24 * 60 * 60 * 1000;

const RE_PARAR = /^(parar|pare|para|stop|sair|parar avisos|cancelar avisos|n[aã]o quero mais( receber)?( avisos| mensagens)?)$/i;

function limpar(texto) {
  return String(texto || '')
    .trim()
    .replace(/[.!*_~"']+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Lê o que a pessoa respondeu.
// Retorna { acao, origem: 'botao'|'numero'|'texto' } ou null quando não é resposta do Vendeu?/PARAR.
function classificar(body) {
  const payload = String((body && body.ButtonPayload) || '').trim().toLowerCase();
  if (payload && PAYLOADS[payload]) return { acao: PAYLOADS[payload], origem: 'botao' };

  const texto = limpar(body && body.Body);
  if (!texto) return null;

  if (RE_PARAR.test(texto)) return { acao: 'parar', origem: 'texto' };

  const porTitulo = Object.keys(ROTULO).find(k => ROTULO[k].toLowerCase() === texto.toLowerCase());
  if (porTitulo) return { acao: porTitulo, origem: 'botao' };

  if (texto === '1') return { acao: 'vendi_takko', origem: 'numero' };
  if (texto === '2') return { acao: 'vendi_outro', origem: 'numero' };
  if (texto === '3') return { acao: 'a_venda', origem: 'numero' };
  return null;
}

// Só dígitos, com 55 na frente quando vier sem DDI (mesma regra do lote do Vendeu?).
function normalizarTelefone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) return `55${d}`;
  return d;
}

// O Twilio às vezes entrega celular BR sem o 9º dígito. Devolve as duas formas.
function variantesTelefone(raw) {
  const d = normalizarTelefone(raw);
  const set = new Set([d]);
  if (d.startsWith('55') && d.length === 13 && d[4] === '9') set.add(d.slice(0, 4) + d.slice(5));
  if (d.startsWith('55') && d.length === 12) set.add(d.slice(0, 4) + '9' + d.slice(4));
  return [...set];
}

async function perguntasAbertas(supabase, telefones, messageSid) {
  const desde = new Date(Date.now() - JANELA_RESPOSTA_MS).toISOString();
  const base = () => supabase
    .from('vendeu_perguntas')
    .select('id, anuncio_id, telefone, mensagem, enviado_em')
    .in('telefone', telefones)
    .is('resposta', null)
    .gt('enviado_em', desde)
    .order('enviado_em', { ascending: false });

  if (messageSid) {
    const { data, error } = await base().eq('message_sid', messageSid);
    if (!error && data && data.length) return data;
  }
  const { data, error } = await base();
  if (error) throw error;
  if (!data || !data.length) return [];

  // Uma mensagem pode cobrir vários anúncios (uma linha por anúncio, mesmo texto).
  const ultima = data[0];
  return data.filter(p => p.telefone === ultima.telefone && (p.mensagem || '') === (ultima.mensagem || '')
    && Math.abs(new Date(p.enviado_em) - new Date(ultima.enviado_em)) < 10 * 60 * 1000);
}

async function registrarOptout(supabase, telefones, obs) {
  const agora = new Date().toISOString();
  const linhas = telefones.map(telefone => ({ telefone, pediu_em: agora, origem: 'robo whatsapp', obs }));
  const { error } = await supabase.from('whatsapp_optout').upsert(linhas, { onConflict: 'telefone', ignoreDuplicates: true });
  if (error) throw error;
}

// Trata a resposta. Retorna a ação tratada ('vendi_takko', 'parar', ...) quando consumiu a mensagem
// (o robô de anúncios não deve responder) ou false quando a mensagem segue para o robô.
//   deps: { supabase, send(to, body) }
//   podeNumero: false quando há um fluxo de anúncio em andamento (ex.: "2" pode ser um preço)
async function tratarResposta(deps, { from, body, podeNumero }) {
  const { supabase, send } = deps;
  const r = classificar(body);
  if (!r) return false;
  if (r.origem === 'numero' && !podeNumero) return false;

  const telefones = variantesTelefone(from);
  const textoResposta = limpar(body.ButtonText || body.Body) || ROTULO[r.acao];
  const agora = new Date().toISOString();

  let abertas = [];
  try {
    abertas = await perguntasAbertas(supabase, telefones, body.OriginalRepliedMessageSid);
  } catch (e) {
    console.warn('[vendeu] falha ao buscar perguntas abertas:', e.message);
  }

  // "1", "2" e "3" soltos só valem como resposta quando existe um Vendeu? aberto para esse número.
  if (r.origem === 'numero' && abertas.length === 0) return false;

  if (r.acao === 'parar') {
    await registrarOptout(supabase, telefones, `respondeu "${textoResposta}"`);
  }

  if (abertas.length) {
    const varios = abertas.length > 1 && (r.acao === 'vendi_takko' || r.acao === 'vendi_outro');
    const { error } = await supabase
      .from('vendeu_perguntas')
      .update({ resposta: textoResposta, resposta_em: agora, resultado: varios ? null : RESULTADO[r.acao] })
      .in('id', abertas.map(p => p.id));
    if (error) console.warn('[vendeu] falha ao gravar resposta:', error.message);
  }

  await send(from, MSG[r.acao]);
  console.log(`[vendeu] ${from} respondeu ${r.acao} (${r.origem}) perguntas=${abertas.map(p => p.id).join(',') || '-'}`);
  return r.acao;
}

module.exports = {
  classificar,
  tratarResposta,
  normalizarTelefone,
  variantesTelefone,
  RESULTADO,
  MSG,
};
