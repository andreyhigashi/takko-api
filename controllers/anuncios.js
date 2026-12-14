const supabase = require('../lib/supabase');

// Anexa o selo "abaixo da média" (view v_anuncios_selo). Se a consulta falhar, o anúncio sai sem selo.
async function anexarSelo(anuncios) {
  const lista = Array.isArray(anuncios) ? anuncios : [anuncios];
  const ids = lista.map((a) => a.id).filter((id) => id != null);
  if (!ids.length) return anuncios;
  try {
    const { data, error } = await supabase
      .from('v_anuncios_selo')
      .select('anuncio_id, abaixo_da_media, pct_abaixo, referencia_p50, familia')
      .in('anuncio_id', ids);
    if (error || !data) return anuncios;
    const porId = new Map(data.map((r) => [r.anuncio_id, r]));
    lista.forEach((a) => {
      const r = porId.get(a.id);
      a.abaixo_da_media = !!(r && r.abaixo_da_media);
      a.pct_abaixo = r && r.abaixo_da_media ? r.pct_abaixo : null;
      a.referencia_p50 = r && r.abaixo_da_media ? r.referencia_p50 : null;
      a.familia_preco = r && r.abaixo_da_media ? r.familia : null;
    });
  } catch (e) {
    console.error('[anexarSelo]', e.message);
  }
  return anuncios;
}

async function listarAnuncios(req, res) {
  const { busca, cidade, preco_min, preco_max, user_id } = req.query;

  let query = supabase
    .from('anuncios')
    .select('*')
    .order('id', { ascending: false });

  // feed público mostra ativos/aprovados (inclusive os vendidos, que ficam com a marca vendido=true); esconde draft e pausado
  if (!user_id) query = query.in('status', ['ativo', 'active', 'aprovado']);

  if (busca) query = query.ilike('titulo', `%${busca}%`);
  if (cidade) query = query.ilike('cidade', `%${cidade}%`);
  if (preco_min) query = query.gte('preco', Number(preco_min));
  if (preco_max) query = query.lte('preco', Number(preco_max));
  if (user_id) query = query.eq('user_id', user_id);

  const { data, error } = await query;

  if (error) return res.status(500).json({ error: error.message });
  res.json(await anexarSelo(data));
}

async function buscarAnuncio(req, res) {
  const { id } = req.params;

  const { data, error } = await supabase
    .from('anuncios')
    .select('*')
    .eq('id', id)
    .single();

  if (error) return res.status(404).json({ error: 'Anúncio não encontrado' });
  res.json(await anexarSelo(data));
}

async function criarAnuncio(req, res) {
  const { titulo, preco, cidade, whatsapp, imagens, descricao } = req.body;

  console.log('[criarAnuncio] body:', JSON.stringify({ titulo, preco, cidade, whatsapp, descricao, imagens_count: Array.isArray(imagens) ? imagens.length : imagens }), '| user:', req.user?.id);

  if (!titulo || !preco || !cidade) {
    return res.status(400).json({ error: 'titulo, preco e cidade são obrigatórios' });
  }

  const imagensArray = Array.isArray(imagens) ? imagens : [];

  const meta = req.user.user_metadata || {};
  const { utm_source, utm_medium, utm_campaign, utm_content, utm_term } = meta;

  const { data, error } = await supabase
    .from('anuncios')
    .insert([{
      titulo, preco, cidade, whatsapp, imagens: imagensArray, descricao, user_id: req.user.id,
      utm_source: utm_source || null,
      utm_medium: utm_medium || null,
      utm_campaign: utm_campaign || null,
      utm_content: utm_content || null,
      utm_term: utm_term || null,
    }])
    .select()
    .single();

  if (error) {
    console.error('[criarAnuncio] db error:', error.message, '| user:', req.user?.id);
    return res.status(500).json({ error: error.message });
  }
  console.log('[criarAnuncio] created id:', data.id, '| user:', req.user?.id);
  res.status(201).json(data);
}

async function deletarAnuncio(req, res) {
  const { id } = req.params;

  const { data: anuncio, error: fetchError } = await supabase
    .from('anuncios')
    .select('user_id')
    .eq('id', id)
    .single();

  if (fetchError) return res.status(404).json({ error: 'Anúncio não encontrado' });
  if (anuncio.user_id !== req.user.id) return res.status(403).json({ error: 'Sem permissão' });

  const { error } = await supabase.from('anuncios').delete().eq('id', id);
  if (error) return res.status(500).json({ error: error.message });

  res.status(204).send();
}

async function editarAnuncio(req, res) {
  const { id } = req.params;
  const { titulo, preco, cidade, whatsapp, imagens, descricao } = req.body;

  const { data: anuncio, error: fetchError } = await supabase
    .from('anuncios')
    .select('user_id')
    .eq('id', id)
    .single();

  if (fetchError) return res.status(404).json({ error: 'Anúncio não encontrado' });
  if (anuncio.user_id !== req.user.id) return res.status(403).json({ error: 'Sem permissão' });

  const updates = {};
  if (titulo !== undefined) updates.titulo = titulo;
  if (preco !== undefined) updates.preco = preco;
  if (cidade !== undefined) updates.cidade = cidade;
  if (whatsapp !== undefined) updates.whatsapp = whatsapp;
  if (imagens !== undefined) updates.imagens = Array.isArray(imagens) ? imagens : [];
  if (descricao !== undefined) updates.descricao = descricao;

  const { data, error } = await supabase
    .from('anuncios')
    .update(updates)
    .eq('id', id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
}

async function marcarVendido(req, res) {
  const { id } = req.params;

  const { data: anuncio, error: fetchError } = await supabase
    .from('anuncios')
    .select('user_id')
    .eq('id', id)
    .single();

  if (fetchError) return res.status(404).json({ error: 'Anúncio não encontrado' });
  if (anuncio.user_id !== req.user.id) return res.status(403).json({ error: 'Sem permissão' });

  const { error } = await supabase
    .from('anuncios')
    .update({ vendido: true }) // o anúncio continua no site, com a marca de vendido
    .eq('id', id);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}

module.exports = { listarAnuncios, buscarAnuncio, criarAnuncio, editarAnuncio, deletarAnuncio, marcarVendido };
