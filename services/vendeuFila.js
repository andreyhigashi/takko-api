'use strict';

// Fila do Vendeu?: o Andrey aprova o lote no chat, a sessão grava as linhas aprovadas em
// vendeu_envios, e o pg_cron chama /webhook/whatsapp/vendeu/processar a cada minuto.
// Sem senha: o envio só acontece para o que está aprovado no banco.

const { enviarVendeu } = require('./vendeuEnvio');

const MAX_TENTATIVAS = 3;
const LOTE = 20;
let rodando = false;

// deps: { supabase, enviar? } — enviar = enviarVendeu (injetável nos testes)
async function processarFilaVendeu(deps) {
  if (rodando) return { ok: true, pulado: true };
  rodando = true;
  const { supabase } = deps;
  const enviar = deps.enviar || enviarVendeu;
  const resumo = { ok: true, enviados: 0, recusados: 0, falhas: 0 };
  try {
    const { data: fila, error } = await supabase
      .from('vendeu_envios')
      .select('id, anuncio_id, telefone, motivo, tentativas')
      .is('enviado_em', null)
      .is('cancelado_em', null)
      .lt('tentativas', MAX_TENTATIVAS)
      .order('id', { ascending: true })
      .limit(LOTE);
    if (error) throw new Error(error.message);

    for (const item of fila || []) {
      const agora = new Date().toISOString();
      try {
        const r = await enviar({ supabase }, {
          anuncioId: item.anuncio_id,
          telefone: item.telefone || undefined,
          motivo: item.motivo || 'fila',
        });
        if (r.ok) {
          await supabase.from('vendeu_envios').update({
            enviado_em: agora, message_sid: r.messageSid, erro: null,
            tentativas: item.tentativas + 1, last_attempt_at: agora,
          }).eq('id', item.id);
          resumo.enviados++;
        } else {
          // recusa definitiva (PARAR, anúncio inexistente, telefone inválido, modelo não aprovado): não tenta de novo
          await supabase.from('vendeu_envios').update({
            erro: r.message, tentativas: MAX_TENTATIVAS, last_attempt_at: agora,
          }).eq('id', item.id);
          resumo.recusados++;
        }
      } catch (e) {
        const detalhe = (e.response && e.response.data && e.response.data.message) || e.message;
        await supabase.from('vendeu_envios').update({
          erro: detalhe, tentativas: item.tentativas + 1, last_attempt_at: agora,
        }).eq('id', item.id);
        resumo.falhas++;
        console.error(`[vendeu fila] erro no item ${item.id}:`, detalhe);
      }
    }
    if (resumo.enviados || resumo.recusados || resumo.falhas) console.log('[vendeu fila]', JSON.stringify(resumo));
    return resumo;
  } finally {
    rodando = false;
  }
}

module.exports = { processarFilaVendeu, MAX_TENTATIVAS };
