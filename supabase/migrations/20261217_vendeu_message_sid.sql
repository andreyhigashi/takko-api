-- Vendeu? pelo número da Takko: guarda o SID da mensagem do Twilio para ligar o toque no botão
-- (OriginalRepliedMessageSid) à pergunta certa. Coluna nova e opcional; nada existente muda.
alter table public.vendeu_perguntas add column if not exists message_sid text;
create index if not exists vendeu_perguntas_message_sid_idx on public.vendeu_perguntas (message_sid);
create index if not exists vendeu_perguntas_telefone_aberta_idx on public.vendeu_perguntas (telefone, enviado_em desc) where resposta is null;
