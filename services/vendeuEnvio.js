'use strict';

// Envio do "Vendeu?" pelo número da Takko, com o modelo aprovado pela Meta (ContentSid).
// Fora da janela de 24h o WhatsApp só entrega modelo aprovado, então não há texto livre aqui.

const axios = require('axios');
const { normalizarTelefone, variantesTelefone } = require('./vendeuRespostas');

const SID  = () => process.env.TWILIO_ACCOUNT_SID;
const AUTH = () => process.env.TWILIO_AUTH_TOKEN;
const FROM = () => process.env.TWILIO_WHATSAPP_FROM;
const SITE = () => process.env.SITE_URL || 'https://takkofishing.com.br';
const auth = () => ({ username: SID(), password: AUTH() });

// takko_vendeu_status: pt-BR, Quick reply, botões vendi_takko / vendi_outro / a_venda / parar.
// Variáveis: {{1}} item, {{2}} preço, {{3}} link do anúncio.
const TEMPLATE_SID_PADRAO = 'HXf84543e2503ed0af763deb19dcf83b75';
const templateSid = () => process.env.TWILIO_VENDEU_CONTENT_SID || TEMPLATE_SID_PADRAO;

async function statusTemplate(sid = templateSid()) {
  const r = await axios.get(`https://content.twilio.com/v1/Content/${sid}/ApprovalRequests`, { auth: auth() });
  return (r.data && r.data.whatsapp && r.data.whatsapp.status) || 'desconhecido';
}

function variaveis(anuncio) {
  return {
    1: anuncio.titulo,
    2: Number(anuncio.preco).toLocaleString('pt-BR'),
    3: `${SITE()}/anuncio/${anuncio.id}?utm_source=twilio-seller&utm_medium=whatsapp&utm_campaign=vendeu`,
  };
}

// deps: { supabase, http? } — http = axios (injetável nos testes)
// Envia o Vendeu? de um anúncio e grava a pergunta. `telefone` troca o destino (teste com outro número).
async function enviarVendeu(deps, { anuncioId, telefone, motivo = 'manual' }) {
  const { supabase } = deps;
  const http = deps.http || axios;

  const { data: anuncio, error } = await supabase
    .from('anuncios')
    .select('id, titulo, preco, whatsapp, status, vendido')
    .eq('id', anuncioId)
    .single();
  if (error || !anuncio) return { ok: false, status: 404, message: `Anúncio ${anuncioId} não encontrado` };

  const destino = normalizarTelefone(telefone || anuncio.whatsapp);
  if (!destino || destino.length < 12) return { ok: false, status: 400, message: 'Telefone inválido' };

  const { data: optout } = await supabase
    .from('whatsapp_optout')
    .select('telefone')
    .in('telefone', variantesTelefone(destino));
  if (optout && optout.length) return { ok: false, status: 409, message: `${destino} pediu para não receber avisos (PARAR)` };

  const sid = templateSid();
  const status = await (deps.statusTemplate || statusTemplate)(sid);
  if (status !== 'approved') {
    return { ok: false, status: 409, message: `Modelo ${sid} ainda não aprovado pela Meta (status: ${status})` };
  }

  const params = new URLSearchParams({
    From: `whatsapp:${FROM()}`,
    To:   `whatsapp:+${destino}`,
    ContentSid: sid,
    ContentVariables: JSON.stringify(variaveis(anuncio)),
  });
  const r = await http.post(
    `https://api.twilio.com/2010-04-01/Accounts/${SID()}/Messages.json`,
    params.toString(),
    { auth: auth(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  const messageSid = r.data && r.data.sid;

  const { error: errIns } = await supabase.from('vendeu_perguntas').insert({
    anuncio_id: anuncio.id,
    telefone:   destino,
    motivo,
    mensagem:   `modelo ${sid} ${JSON.stringify(variaveis(anuncio))}`,
    message_sid: messageSid,
  });
  if (errIns) console.warn('[vendeu] enviado, mas falhou ao gravar a pergunta:', errIns.message);

  console.log(`[vendeu] enviado anuncio=${anuncio.id} para=${destino} sid=${messageSid} motivo=${motivo}`);
  return { ok: true, messageSid, telefone: destino, anuncioId: anuncio.id, gravado: !errIns };
}

module.exports = { enviarVendeu, statusTemplate, variaveis, TEMPLATE_SID_PADRAO };
