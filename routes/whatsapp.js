'use strict';

const express  = require('express');
const crypto   = require('crypto');
const router   = express.Router();
const supabase = require('../lib/supabase');
const { generateListing }                        = require('../services/listingGenerator');
const { sendWhatsAppMessage }                    = require('../services/whatsappClient');
const { twilioSignature }                        = require('../middleware/twilioSignature');
const { sendDraftNotification, sendSellerReply } = require('../services/emailClient');
const { tratarResposta }                         = require('../services/vendeuRespostas');
const { enviarVendeu }                           = require('../services/vendeuEnvio');

// ── estado em memória (cache) — persiste no Supabase ─────────────────────────
// key: E.164 phone string → { step, imageUrls, produto, preco, listingId }
const conversations = new Map();

// key: listingId → { sellerPhone, titulo, preco, cidade }
const pendingApprovals = new Map();

const SITE_URL        = process.env.SITE_URL || 'https://takkofishing.com.br';
const OPERATOR_NUMBER = (process.env.OPERATOR_WHATSAPP || '').replace(/\D/g, '');

// ── persistência de sessão ────────────────────────────────────────────────────

async function setConv(phone, state) {
  conversations.set(phone, state);
  try {
    if (!state || state.step === 'new') {
      await supabase.from('bot_sessions').delete().eq('phone', phone);
    } else {
      const { step, ...rest } = state;
      await supabase.from('bot_sessions').upsert(
        { phone, step, state_json: rest, updated_at: new Date().toISOString() },
        { onConflict: 'phone' }
      );
    }
  } catch (e) {
    console.warn('[WA session] falha ao persistir sessão:', e.message);
  }
}

async function restoreState() {
  try {
    // Restaura pendingApprovals a partir dos drafts no banco
    const { data: drafts } = await supabase
      .from('anuncios')
      .select('id, titulo, preco, cidade, whatsapp')
      .eq('status', 'draft');

    if (drafts) {
      for (const d of drafts) {
        pendingApprovals.set(d.id, {
          sellerPhone: `+${d.whatsapp}`,
          titulo: d.titulo,
          preco:  d.preco,
          cidade: d.cidade,
        });
      }
    }

    // Restaura conversations a partir do bot_sessions
    const { data: sessions } = await supabase
      .from('bot_sessions')
      .select('phone, step, state_json');

    if (sessions) {
      for (const s of sessions) {
        conversations.set(s.phone, { step: s.step, ...(s.state_json || {}) });
      }
    }

    console.log(`[WA session] restaurado — ${pendingApprovals.size} drafts, ${conversations.size} sessões`);
  } catch (e) {
    console.warn('[WA session] falha ao restaurar estado:', e.message);
  }
}

// Restaura estado logo após o módulo ser carregado
setImmediate(restoreState);

// ── token de aprovação por email ──────────────────────────────────────────────
function approveToken(listingId) {
  return crypto
    .createHmac('sha256', process.env.ADMIN_PASSWORD || 'takko')
    .update(String(listingId))
    .digest('hex')
    .slice(0, 24);
}

function approveUrl(listingId) {
  const base = process.env.API_URL || 'https://takko-api.onrender.com';
  return `${base}/webhook/whatsapp/approve/${listingId}?token=${approveToken(listingId)}`;
}

// ── mensagens seller ──────────────────────────────────────────────────────────

const MSG_INTRO = `Olá! 👋 Aqui é a *Takko Fishing* 🎣

Posso anunciar seu equipamento de pesca de graça, sem cadastro!

É simples: me manda as fotos e eu cuido do resto.

📸 Comece mandando as *fotos* do produto!`;

const MSG_WAITING_PRODUCT = `Recebi as fotos! 📸

Qual é o produto?
(marca e modelo, ex: *Molinete Shimano Stradic 4000*)

💡 Mandou errado? Digite *cancelar* para recomeçar.`;

const MSG_PHOTO_ADDED = (n, step) => {
  const hint = step === 'waiting_price' ? 'qual é o preço? 💰'
             : step === 'waiting_city'  ? 'em qual cidade você está? 📍'
             : 'qual é o produto?';
  return `📸 Foto adicionada! (${n} no total)\nContinue — ${hint}`;
};

const MSG_WAITING_PRICE =
  `Qual o preço? 💰\n\n` +
  `Digite *só o valor* em reais, sem R$ e sem texto:\n` +
  `• Número inteiro → *200*\n` +
  `• Com centavos → *199,90*\n\n` +
  `(Vírgula ou ponto, os dois funcionam)`;

const MSG_PRICE_INVALID =
  `Não entendi o valor. ` +
  `Digite *só o número*, ex: *200* ou *199,90*`;

const MSG_PRICE_CONFIRM = (preco) =>
  `Confirmando: o preço é *R$ ${Number(preco).toLocaleString('pt-BR')}*?\n\n` +
  `Responda *sim* para confirmar ou mande o valor correto.`;

const MSG_WAITING_CITY =
  `Em qual cidade você está? 📍\n` +
  `(ex: *São Paulo - SP*)`;

const MSG_CITY_INVALID =
  `Não entendi a cidade. Mande só o nome, ex: *São Paulo - SP*`;

const MSG_RECEIVED =
  `✅ Recebi tudo! Estou preparando seu anúncio 🎣`;

const MSG_UNDER_REVIEW =
  `✅ Recebi tudo! Vamos conferir seu anúncio e, assim que estiver aprovado, te mando o link por aqui 🎣`;

const MSG_PUBLISHED = (titulo, preco, cidade, url) =>
  `🎉 *Seu anúncio está no ar!*\n\n` +
  `🎣 *${titulo}*\n` +
  `💰 R$ ${Number(preco).toLocaleString('pt-BR')}\n` +
  `📍 ${cidade || '—'}\n\n` +
  `Quando alguém se interessar, a pessoa fala direto com você pelo WhatsApp.\n\n` +
  `🔗 ${url}\n\n` +
  `Aproveite e nos siga no Instagram para acompanhar novidades: @takkofishing 🎣`;

const MSG_ERROR =
  `❌ Tive um problema ao criar seu anúncio. Pode tentar de novo?\n` +
  `É só mandar as fotos outra vez.`;

// ── webhook ───────────────────────────────────────────────────────────────────
router.use(express.urlencoded({ extended: false }));

router.get('/', (_req, res) => res.send('WhatsApp webhook ativo ✅'));

// ── aprovação via link do email ───────────────────────────────────────────────
router.get('/approve/:id', async (req, res) => {
  const listingId = parseInt(req.params.id, 10);
  const token     = req.query.token || '';

  if (token !== approveToken(listingId)) {
    return res.status(401).send('Link inválido ou expirado.');
  }

  // Busca dados do draft no banco (funciona mesmo após restart)
  let approval = pendingApprovals.get(listingId);
  if (!approval) {
    const { data } = await supabase
      .from('anuncios')
      .select('id, titulo, preco, cidade, whatsapp')
      .eq('id', listingId)
      .eq('status', 'draft')
      .single();

    if (!data) {
      return res.send(`<p>Anúncio #${listingId} não encontrado ou já publicado.</p>`);
    }
    approval = { sellerPhone: `+${data.whatsapp}`, titulo: data.titulo, preco: data.preco, cidade: data.cidade };
  }

  await publishListing(listingId, approval, {}, null);

  res.send(`
    <html><body style="font-family:sans-serif;max-width:400px;margin:60px auto;text-align:center">
      <h2 style="color:#0066cc">✅ Anúncio #${listingId} publicado!</h2>
      <p>${approval.titulo}</p>
      <a href="${SITE_URL}/anuncio/${listingId}" style="color:#0066cc">Ver anúncio →</a>
    </body></html>
  `);
});

router.post('/', twilioSignature, async (req, res) => {
  res.set('Content-Type', 'text/xml').send('<Response></Response>');

  try {
    const from = (req.body.From || '').replace('whatsapp:', '').trim();
    const text = (req.body.Body || '').trim();
    const numMedia = parseInt(req.body.NumMedia || '0', 10);

    const imageUrls = [];
    for (let i = 0; i < numMedia; i++) {
      const url  = req.body[`MediaUrl${i}`];
      const mime = req.body[`MediaContentType${i}`] || '';
      if (url && mime.startsWith('image/')) imageUrls.push(url);
    }

    if (!from) return;

    const fromDigits = from.replace(/\D/g, '');
    if (OPERATOR_NUMBER && isSamePhone(fromDigits, OPERATOR_NUMBER)) {
      await handleOperatorMessage(from, text);
      return;
    }

    // Respostas do Vendeu? (botões, 1/2/3) e PARAR: gravam no banco e não passam pelo robô de anúncios
    const state = conversations.get(from) || { step: 'new' };
    const acao = await tratarResposta(
      { supabase, send: sendWhatsAppMessage },
      { from, body: req.body, podeNumero: imageUrls.length === 0 && state.step === 'new' }
    );
    if (acao) {
      if (acao === 'parar' && IN_PROGRESS_STEPS.includes(state.step)) await setConv(from, { step: 'new' });
      return;
    }

    await registrarOrigem(from, text);
    await dispatch(from, text, imageUrls);
  } catch (err) {
    console.error('[WA webhook]', err.message);
  }
});

// ── origem do vendedor (teste A/B da landing) ─────────────────────────────────
// A landing /vender manda "(origem: codigo)" na mensagem inicial. Guardamos o código por telefone
// para gravá-lo no anúncio quando o rascunho for criado.
async function registrarOrigem(from, text) {
  const m = (text || '').match(/\(origem:\s*([A-Za-z0-9_-]{1,60})\)/i);
  if (!m) return;
  try {
    await supabase.from('bot_origens').upsert(
      { phone: from.replace(/\D/g, ''), origem: m[1].toLowerCase(), created_at: new Date().toISOString() },
      { onConflict: 'phone' }
    );
  } catch (e) {
    console.warn('[WA origem] falha ao gravar origem:', e.message);
  }
}

async function buscarOrigem(phoneDigits) {
  try {
    const { data } = await supabase.from('bot_origens').select('origem').eq('phone', phoneDigits).maybeSingle();
    return data?.origem || null;
  } catch (e) {
    return null;
  }
}

// ── fluxo do operador ─────────────────────────────────────────────────────────
// Formatos: "{id} ok" | "{id} titulo: X" | "{id} preço: X" | "{id} cidade: X"
async function handleOperatorMessage(operatorFrom, text) {
  const idMatch = text.trim().match(/^(\d+)\s+(.+)$/i);
  if (!idMatch) {
    await sendWhatsAppMessage(
      operatorFrom,
      `Formato aceito:\n` +
      `*{id} ok*\n` +
      `*{id} titulo: Novo Título*\n` +
      `*{id} preço: 500*\n` +
      `*{id} cidade: São Paulo*\n\n` +
      `Rascunhos pendentes: ${pendingApprovals.size}`
    );
    return;
  }

  const listingId = parseInt(idMatch[1], 10);
  const command   = idMatch[2].trim();
  const approval  = pendingApprovals.get(listingId);

  if (!approval) {
    await sendWhatsAppMessage(operatorFrom, `Rascunho #${listingId} não encontrado (pode já ter sido publicado).`);
    return;
  }

  const updates = {};
  const tituloMatch = command.match(/t[íi]tulo\s*:\s*(.+)/i);
  const precoMatch  = command.match(/pre[çc]o\s*:\s*([\d.,]+)/i);
  const cidadeMatch = command.match(/cidade\s*:\s*(.+)/i);

  if (tituloMatch) updates.titulo = tituloMatch[1].trim();
  if (precoMatch)  updates.preco  = Math.round(parseFloat(precoMatch[1].replace(/\./g, '').replace(',', '.')));
  if (cidadeMatch) updates.cidade = cidadeMatch[1].trim();

  const isOk = command.toLowerCase() === 'ok' || !!tituloMatch || !!precoMatch || !!cidadeMatch;
  if (!isOk) {
    await sendWhatsAppMessage(
      operatorFrom,
      `Comando não reconhecido. Use:\n` +
      `*${listingId} ok*\n` +
      `*${listingId} titulo: Novo Título*\n` +
      `*${listingId} preço: 500*\n` +
      `*${listingId} cidade: São Paulo*`
    );
    return;
  }

  await publishListing(listingId, approval, updates, operatorFrom);
}

// ── cancelamento pelo seller ──────────────────────────────────────────────────
const IN_PROGRESS_STEPS = ['waiting_product', 'waiting_price', 'waiting_city', 'generating', 'confirming_price'];

async function handleCancelCommand(from, state) {
  const whatsapp = from.replace(/\D/g, '');
  const inProgress = IN_PROGRESS_STEPS.includes(state.step);

  if (inProgress) {
    await setConv(from, { step: 'new' });
    await sendWhatsAppMessage(from, `Ok, descartei tudo. Quando quiser recomeçar, é só mandar as fotos! 📸`);
    return;
  }

  if (state.step === 'awaiting_approval' && state.listingId) {
    const { data, error } = await supabase
      .from('anuncios')
      .delete()
      .eq('id', state.listingId)
      .eq('whatsapp', whatsapp)
      .eq('status', 'draft')
      .select('id, titulo')
      .single();

    if (!error && data) {
      pendingApprovals.delete(state.listingId);
      await setConv(from, { step: 'new' });
      await sendWhatsAppMessage(from, `✅ Anúncio cancelado.\n\nQuer anunciar outro produto? É só mandar as fotos! 📸`);
      return;
    }
  }

  await setConv(from, { step: 'new' });
  await sendWhatsAppMessage(from, `Ok! Quando quiser anunciar, é só mandar as fotos. 📸`);
}

// ── máquina de estado ─────────────────────────────────────────────────────────
async function dispatch(from, text, imageUrls) {
  const state = conversations.get(from) || { step: 'new' };

  // Cancelar/reset — funciona em qualquer estado
  if (text) {
    const isCancel = /^cancelar(\s+\d+)?$/i.test(text.trim());
    const isReset  = /^(recomeçar|recomecar|errei|esquece)$/i.test(text.trim());
    if (isCancel || isReset) {
      await handleCancelCommand(from, state);
      return;
    }
  }

  // Sessões antigas do menu/alerta por WhatsApp (descontinuado: alerta só pelo site)
  if (state.step === 'choosing_flow' || state.step === 'awaiting_alert_price') {
    if (imageUrls.length > 0) {
      await setConv(from, { step: 'waiting_product', imageUrls });
      await sendWhatsAppMessage(from, MSG_INTRO);
      await sendWhatsAppMessage(from, MSG_WAITING_PRODUCT);
    } else {
      await setConv(from, { step: 'new' });
      await sendWhatsAppMessage(from, MSG_INTRO);
    }
    return;
  }

  // ── waiting_product: tem fotos, aguarda nome do produto ──
  if (state.step === 'waiting_product') {
    if (imageUrls.length > 0) {
      const accumulated = [...(state.imageUrls || []), ...imageUrls];
      await setConv(from, { ...state, imageUrls: accumulated });
      await sendWhatsAppMessage(from, MSG_PHOTO_ADDED(accumulated.length, 'waiting_product'));
      return;
    }
    if (text) {
      await setConv(from, { step: 'waiting_price', imageUrls: state.imageUrls || [], produto: text });
      await sendWhatsAppMessage(from, MSG_WAITING_PRICE);
      return;
    }
    await sendWhatsAppMessage(from, MSG_WAITING_PRODUCT);
    return;
  }

  // ── waiting_price: tem fotos + produto, aguarda preço ──
  if (state.step === 'waiting_price') {
    if (imageUrls.length > 0) {
      const accumulated = [...(state.imageUrls || []), ...imageUrls];
      await setConv(from, { ...state, imageUrls: accumulated });
      await sendWhatsAppMessage(from, MSG_PHOTO_ADDED(accumulated.length, 'waiting_price'));
      return;
    }
    if (text) {
      const preco = extractPrice(text);
      if (preco) {
        if (preco > 2500) {
          await setConv(from, { ...state, step: 'confirming_price', preco });
          await sendWhatsAppMessage(from, MSG_PRICE_CONFIRM(preco));
        } else {
          await setConv(from, { step: 'waiting_city', imageUrls: state.imageUrls || [], produto: state.produto, preco });
          await sendWhatsAppMessage(from, MSG_WAITING_CITY);
        }
      } else {
        await sendWhatsAppMessage(from, MSG_PRICE_INVALID);
      }
      return;
    }
    return;
  }

  // ── confirming_price: aguarda confirmação de preço alto ──
  if (state.step === 'confirming_price') {
    if (text) {
      if (/^sim$/i.test(text.trim())) {
        await setConv(from, { step: 'waiting_city', imageUrls: state.imageUrls || [], produto: state.produto, preco: state.preco });
        await sendWhatsAppMessage(from, MSG_WAITING_CITY);
      } else {
        const preco = extractPrice(text);
        if (preco) {
          if (preco > 2500) {
            await setConv(from, { ...state, preco });
            await sendWhatsAppMessage(from, MSG_PRICE_CONFIRM(preco));
          } else {
            await setConv(from, { step: 'waiting_city', imageUrls: state.imageUrls || [], produto: state.produto, preco });
            await sendWhatsAppMessage(from, MSG_WAITING_CITY);
          }
        } else {
          await sendWhatsAppMessage(from, MSG_PRICE_INVALID);
        }
      }
      return;
    }
    return;
  }

  // ── waiting_city: tem fotos + produto + preço, aguarda cidade ──
  if (state.step === 'waiting_city') {
    if (imageUrls.length > 0) {
      const accumulated = [...(state.imageUrls || []), ...imageUrls];
      await setConv(from, { ...state, imageUrls: accumulated });
      await sendWhatsAppMessage(from, MSG_PHOTO_ADDED(accumulated.length, 'waiting_city'));
      return;
    }
    if (text) {
      if (text.trim().split(/\s+/).length > 5) {
        await sendWhatsAppMessage(from, MSG_CITY_INVALID);
        return;
      }
      const { imageUrls: imgs, produto, preco } = state;
      await setConv(from, { step: 'generating' });
      await sendWhatsAppMessage(from, MSG_RECEIVED);
      await processSend(from, { imageUrls: imgs || [], produto, preco, cidade: text });
      return;
    }
    return;
  }

  // ── awaiting_approval: seller respondeu após o draft ser criado ──
  if (state.step === 'awaiting_approval') {
    const listingId = state.listingId;
    const approval  = pendingApprovals.get(listingId);
    const msg       = text || (imageUrls.length > 0 ? `[${imageUrls.length} foto(s)]` : null);
    if (msg) {
      try {
        await sendSellerReply({
          listingId,
          titulo:      approval?.titulo || `#${listingId}`,
          sellerPhone: from,
          message:     msg,
        });
      } catch (e) {
        console.warn('[WA concierge] falha ao encaminhar resposta do seller:', e.message);
      }
      await sendWhatsAppMessage(from,
        `✅ Recebemos sua resposta! O operador vai revisar e atualizar seu anúncio em breve.`
      );
      return;
    }
  }

  // ── new / qualquer outro estado: precisa de foto para começar ──
  if (imageUrls.length > 0) {
    await setConv(from, { step: 'waiting_product', imageUrls });
    await sendWhatsAppMessage(from, MSG_WAITING_PRODUCT);
    return;
  }

  // texto sem foto em estado 'new' → apresentação e pedido das fotos
  if (state.step === 'new' && text) {
    await sendWhatsAppMessage(from, MSG_INTRO);
    return;
  }

  // qualquer outro estado sem ação reconhecida
  await sendWhatsAppMessage(from, MSG_INTRO);
  await setConv(from, { step: 'new' });
}

async function processSend(from, { imageUrls, produto, preco, cidade }) {
  try {
    const listing = await generateListing({
      imageUrls,
      produto,
      preco,
      cidade,
      twilioAuth: {
        user: process.env.TWILIO_ACCOUNT_SID,
        pass: process.env.TWILIO_AUTH_TOKEN,
      },
    });

    await saveAndPublish(from, listing);
  } catch (err) {
    console.error('[WA processSend]', err.message);
    await sendWhatsAppMessage(from, MSG_ERROR);
    await setConv(from, { step: 'new' });
  }
}

async function saveAndPublish(from, listing) {
  const whatsapp = from.replace(/\D/g, '');
  const origem   = await buscarOrigem(whatsapp);

  const { data, error } = await supabase
    .from('anuncios')
    .insert({
      titulo:    listing.titulo,
      descricao: listing.descricao || null,
      preco:     listing.preco,
      cidade:    listing.cidade || 'Brasil',
      whatsapp,
      imagens:   listing.imagens || [],
      status:    'draft',
      utm_source:   'concierge_whatsapp',
      utm_medium:   'whatsapp',
      utm_campaign: 'concierge',
      utm_content:  origem,
    })
    .select('id')
    .single();

  if (error) throw error;

  const id = data.id;
  const sellerPhone = `+${whatsapp}`;
  pendingApprovals.set(id, {
    sellerPhone,
    titulo: listing.titulo,
    preco:  listing.preco,
    cidade: listing.cidade || 'Brasil',
  });

  await setConv(from, { step: 'awaiting_approval', listingId: id });
  await sendWhatsAppMessage(from, MSG_UNDER_REVIEW);

  // Avisa o operador (e-mail com botão "Publicar agora"); o anúncio só vai ao ar depois da aprovação
  try {
    await sendDraftNotification({
      id,
      titulo: listing.titulo,
      preco: listing.preco,
      cidade: listing.cidade || 'Brasil',
      sellerPhone,
      approveUrl: approveUrl(id),
    });
  } catch (e) {
    console.warn('[WA concierge] falha ao avisar o operador por e-mail:', e.message);
  }
  if (OPERATOR_NUMBER) {
    try {
      await sendWhatsAppMessage(
        `+${OPERATOR_NUMBER}`,
        `🔔 Novo rascunho #${id}: ${listing.titulo} — R$ ${Number(listing.preco).toLocaleString('pt-BR')} (${listing.cidade || 'Brasil'}).\nPara publicar, responda: *${id} ok*`
      );
    } catch (e) {
      console.warn('[WA concierge] falha ao avisar o operador no WhatsApp:', e.message);
    }
  }

  console.log(`[WA concierge] rascunho criado id=${id} from=${from} origem=${origem || '-'}`);
}

async function publishListing(listingId, approval, updates, operatorFrom) {
  const patch = { status: 'ativo', ...updates };

  const { error } = await supabase
    .from('anuncios')
    .update(patch)
    .eq('id', listingId);

  if (error) {
    await sendWhatsAppMessage(operatorFrom, `❌ Erro ao publicar #${listingId}: ${error.message}`);
    return;
  }

  const finalTitulo = updates.titulo ?? approval.titulo;
  const finalPreco  = updates.preco  ?? approval.preco;
  const finalCidade = updates.cidade ?? approval.cidade;
  const url = `${SITE_URL}/anuncio/${listingId}?utm_source=twilio-seller&utm_medium=whatsapp&utm_campaign=publicacao`;

  await sendWhatsAppMessage(approval.sellerPhone, MSG_PUBLISHED(finalTitulo, finalPreco, finalCidade, url));
  if (operatorFrom) await sendWhatsAppMessage(operatorFrom, `✅ #${listingId} publicado!\n🔗 ${url}`);

  pendingApprovals.delete(listingId);
  await setConv(approval.sellerPhone, { step: 'new' });

  // Notifica buyers com alertas que batem com o anúncio
  await notifyPriceAlerts({ id: listingId, titulo: finalTitulo, preco: finalPreco, cidade: finalCidade });

  console.log(`[WA concierge] anúncio publicado id=${listingId}`);
}

// Compara dois números BR ignorando o 9º dígito (Twilio às vezes omite)
function isSamePhone(a, b) {
  if (a === b) return true;
  const normalize = n => n.startsWith('55') && n.length === 13
    ? n.slice(0, 4) + n.slice(5)   // remove o 9º dígito após o DDD
    : n;
  return normalize(a) === normalize(b);
}

function extractPrice(text) {
  const m = text.match(/[\d.,]+/);
  if (!m) return null;
  const n = parseFloat(m[0].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

// ── price alerts ─────────────────────────────────────────────────────────────

// Notifica buyers com alertas que batem com o anúncio recém-publicado
async function notifyPriceAlerts() {
  // dispara em segundo plano para não segurar a resposta do webhook
  require('../services/alertasNotifier').processarAlertas()
    .catch(e => console.error('[WA price_alert] erro em notifyPriceAlerts:', e.message));
}

// endpoint admin para testar notificação de price alerts
router.post('/admin/test-notify', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  const { titulo, preco, cidade, id } = req.body;
  if (!titulo || preco === undefined || !id) {
    return res.status(400).json({ error: 'Campos obrigatórios: titulo, preco, id' });
  }
  await notifyPriceAlerts({ id, titulo, preco, cidade: cidade || 'Brasil' });
  res.json({ ok: true, msg: 'notifyPriceAlerts executado' });
});

// envia o Vendeu? (modelo takko_vendeu_status) de um anúncio e grava a pergunta.
// body: { anuncio_id, telefone? (troca o destino, para teste), motivo? }
router.post('/admin/vendeu', async (req, res) => {
  if (!process.env.ADMIN_PASSWORD || req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ ok: false, message: 'Não autorizado' });
  }
  const { anuncio_id, telefone, motivo } = req.body || {};
  if (!anuncio_id) return res.status(400).json({ ok: false, message: 'Campo obrigatório: anuncio_id' });
  try {
    const r = await enviarVendeu({ supabase }, { anuncioId: anuncio_id, telefone, motivo: motivo || 'manual' });
    res.status(r.ok ? 200 : r.status).json(r);
  } catch (e) {
    const detalhe = e.response?.data?.message || e.message;
    console.error('[vendeu] erro ao enviar:', detalhe);
    res.status(500).json({ ok: false, message: detalhe });
  }
});

// fila do Vendeu?: chamado pelo pg_cron a cada minuto; envia só o que foi aprovado em vendeu_envios
router.post('/vendeu/processar', async (req, res) => {
  try {
    res.json(await require('../services/vendeuFila').processarFilaVendeu({ supabase }));
  } catch (e) {
    console.error('[vendeu fila] processar:', e.message);
    res.status(500).json({ ok: false, message: e.message });
  }
});

// endpoint de reset — só ativo em NODE_ENV=test (não chega em produção)
if (process.env.NODE_ENV === 'test') {
  router.post('/_test/reset', (req, res) => {
    const { from } = req.body;
    if (from) { conversations.delete(from); }
    else { conversations.clear(); pendingApprovals.clear(); }
    res.json({ cleared: true, remaining: conversations.size });
  });
}

module.exports = router;
