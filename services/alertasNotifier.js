'use strict';

const axios    = require('axios');
const supabase = require('../lib/supabase');

const SID  = () => process.env.TWILIO_ACCOUNT_SID;
const AUTH = () => process.env.TWILIO_AUTH_TOKEN;
const FROM = () => process.env.TWILIO_WHATSAPP_FROM;
const SITE = () => process.env.SITE_URL || 'https://takko-catch-clean.lovable.app';

const MAX_TENTATIVAS = 5;
const INTERVALO_RETRY_MS = 6 * 60 * 60 * 1000;
const STATUS_OK     = new Set(['delivered', 'read']);
const STATUS_FALHA  = new Set(['undelivered', 'failed']);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const auth = () => ({ username: SID(), password: AUTH() });
const baseUrl = () => `https://api.twilio.com/2010-04-01/Accounts/${SID()}/Messages`;

// Usa template aprovado (obrigatório fora da janela de 24h) quando TWILIO_ALERT_CONTENT_SID existir;
// sem ele, cai em texto livre (só entrega para quem falou com o robô nas últimas 24h).
async function enviar(to, anuncio, url) {
  const params = new URLSearchParams({ From: `whatsapp:${FROM()}`, To: `whatsapp:${to}` });
  const contentSid = process.env.TWILIO_ALERT_CONTENT_SID;
  const preco = Number(anuncio.preco).toLocaleString('pt-BR');
  if (contentSid) {
    params.set('ContentSid', contentSid);
    params.set('ContentVariables', JSON.stringify({ 1: anuncio.titulo, 2: preco, 3: anuncio.cidade || 'Brasil', 4: url }));
  } else {
    params.set('Body',
      `🔔 Apareceu um anúncio que combina com o seu alerta!\n\n🎣 *${anuncio.titulo}*\n💰 R$ ${preco}\n📍 ${anuncio.cidade || 'Brasil'}\n\n🔗 ${url}\n\nFale direto com o dono pelo link.`);
  }
  const r = await axios.post(`${baseUrl()}.json`, params.toString(), {
    auth: auth(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  return { sid: r.data.sid, template: !!contentSid };
}

async function statusFinal(sid) {
  let ultimo = { status: 'queued', error_code: null };
  for (let i = 0; i < 6; i++) {
    await sleep(2000);
    const r = await axios.get(`${baseUrl()}/${sid}.json`, { auth: auth() });
    ultimo = r.data;
    if (STATUS_OK.has(ultimo.status) || STATUS_FALHA.has(ultimo.status)) break;
  }
  return ultimo;
}

function casa(alerta, a) {
  if (!a.titulo || !a.titulo.toLowerCase().includes(alerta.keyword.toLowerCase())) return false;
  const preco = Number(a.preco);
  if (alerta.max_price !== null && Number.isFinite(preco) && preco > alerta.max_price) return false;
  return new Date(a.created_at) > new Date(alerta.created_at);
}

let rodando = false;

// Varre alertas pendentes contra anúncios ativos de qualquer origem (site, robô, garimpo).
async function processarAlertas() {
  if (rodando) return { ok: true, pulado: true };
  rodando = true;
  const resumo = { verificados: 0, notificados: 0, falhas: 0 };
  try {
    const limite = new Date(Date.now() - INTERVALO_RETRY_MS).toISOString();
    const { data: alertas, error } = await supabase
      .from('price_alerts')
      .select('id, phone, keyword, max_price, created_at, tentativas, last_attempt_at')
      .eq('active', true)
      .is('notified_at', null)
      .lt('tentativas', MAX_TENTATIVAS)
      .or(`last_attempt_at.is.null,last_attempt_at.lt.${limite}`);
    if (error || !alertas || alertas.length === 0) return { ok: !error, ...resumo };

    const desde = alertas.reduce((m, a) => (a.created_at < m ? a.created_at : m), alertas[0].created_at);
    const { data: anuncios } = await supabase
      .from('anuncios')
      .select('id, titulo, preco, cidade, created_at, status, vendido')
      .in('status', ['ativo', 'aprovado', 'active'])
      .gt('created_at', desde)
      .order('created_at', { ascending: false })
      .limit(300);
    const ativos = (anuncios || []).filter(a => !a.vendido);

    for (const alerta of alertas) {
      resumo.verificados++;
      const anuncio = ativos.find(a => casa(alerta, a));
      if (!anuncio) continue;

      const url = `${SITE()}/anuncio/${anuncio.id}?utm_source=twilio-buyer&utm_medium=whatsapp&utm_campaign=price_alert`;
      const agora = new Date().toISOString();
      try {
        const { sid, template } = await enviar(alerta.phone, anuncio, url);
        const st = await statusFinal(sid);
        if (STATUS_FALHA.has(st.status)) {
          resumo.falhas++;
          await supabase.from('price_alerts').update({
            tentativas: alerta.tentativas + 1, last_attempt_at: agora, message_sid: sid,
            erro: `${st.status} codigo=${st.error_code || '?'} template=${template}`,
          }).eq('id', alerta.id);
          console.error(`[alertas] falha entrega alerta=${alerta.id} status=${st.status} codigo=${st.error_code}`);
        } else {
          resumo.notificados++;
          await supabase.from('price_alerts').update({
            notified_at: agora, tentativas: alerta.tentativas + 1, last_attempt_at: agora,
            message_sid: sid, erro: null, anuncio_notificado_id: anuncio.id,
          }).eq('id', alerta.id);
          console.log(`[alertas] notificado alerta=${alerta.id} anuncio=${anuncio.id} status=${st.status}`);
        }
      } catch (e) {
        resumo.falhas++;
        const detalhe = e.response?.data?.message || e.message;
        await supabase.from('price_alerts').update({
          tentativas: alerta.tentativas + 1, last_attempt_at: agora, erro: String(detalhe).slice(0, 300),
        }).eq('id', alerta.id);
        console.error(`[alertas] erro ao enviar alerta=${alerta.id}:`, detalhe);
      }
    }
    return { ok: true, ...resumo };
  } finally {
    rodando = false;
  }
}

module.exports = { processarAlertas };
