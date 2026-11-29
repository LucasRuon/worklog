-- Projeção incremental de sessões: só as sessões tocadas por eventos novos são relidas (antes, todo o histórico da
-- fonte a cada evento). O índice de expressão precisa usar exatamente a mesma expressão da consulta em sessions.ts.
CREATE INDEX events_session ON events(source_id, json_extract(document, '$.nativeSessionId'));
