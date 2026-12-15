const express  = require('express');
const supabase = require('../lib/supabase');
const { processarAlertas } = require('../services/alertasNotifier');

const router = express.Router();

const WINDOW_MS = 60 * 60 * 1000;
const MAX_POR_JANELA = 5;
const hits = new Map();

function limitado(ip) {
  const agora = Date.now();
  const lista = (hits.get(ip) || []).filter(t => agora - t < WINDOW_MS);
  if (lista.length >= MAX_POR_JANELA) { hits.set(ip, lista); return true; }
  lista.push(agora);
  hits.set(ip, lista);
  return false;
}

// "(19) 98276-2277" ou "5519982762277" -> "+5519982762277"; null se inválido
function normalizarTelefone(raw) {
  let d = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length !== 11 && d.length !== 10) return null;
  const ddd = parseInt(d.slice(0, 2), 10);
  if (ddd < 11 || ddd > 99) return null;
  return `+55${d}`;
}

router.post('/', async (req, res) => {
  const { item, preco_max, whatsapp, origem, website } = req.body || {};

  if (website) return res.json({ ok: true });

  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
  if (limitado(ip)) return res.status(429).json({ ok: false, message: 'Muitas tentativas. Tente novamente mais tarde.' });

  const keyword = String(item || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 60);
  if (keyword.length < 3) return res.status(400).json({ ok: false, message: 'Diga o que você procura (ex.: carretilha Curado).' });

  const phone = normalizarTelefone(whatsapp);
  if (!phone) return res.status(400).json({ ok: false, message: 'Informe um WhatsApp válido com DDD.' });

  let maxPrice = null;
  if (preco_max !== undefined && preco_max !== null && String(preco_max).trim() !== '') {
    const n = parseInt(String(preco_max).replace(/\D/g, ''), 10);
    if (!Number.isFinite(n) || n <= 0 || n > 1000000) return res.status(400).json({ ok: false, message: 'Preço máximo inválido.' });
    maxPrice = n;
  }

  const origemLimpa = String(origem || 'site').toLowerCase().replace(/[^\w-]/g, '').slice(0, 30) || 'site';

  const { data: existente } = await supabase
    .from('price_alerts')
    .select('id')
    .eq('phone', phone)
    .eq('keyword', keyword)
    .eq('active', true)
    .maybeSingle();

  if (existente) {
    await supabase.from('price_alerts').update({ max_price: maxPrice }).eq('id', existente.id);
    return res.json({ ok: true, atualizado: true });
  }

  const { error } = await supabase
    .from('price_alerts')
    .insert({ phone, keyword, max_price: maxPrice, origem: origemLimpa });

  if (error) {
    console.error('[alertas] erro ao salvar:', error.message);
    return res.status(500).json({ ok: false, message: 'Não consegui criar o alerta. Tente novamente.' });
  }

  console.log(`[alertas] criado phone=${phone} keyword="${keyword}" max=${maxPrice} origem=${origemLimpa}`);
  res.json({ ok: true });
});

// chamado pelo pg_cron a cada 5 min; idempotente (cada alerta só notifica uma vez)
router.post('/processar', async (req, res) => {
  try {
    res.json(await processarAlertas());
  } catch (e) {
    console.error('[alertas] processar:', e.message);
    res.status(500).json({ ok: false });
  }
});

module.exports = router;
