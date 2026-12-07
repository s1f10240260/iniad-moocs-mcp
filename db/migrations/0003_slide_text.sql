-- INIAD Moocs MCP — スライド本文（migration 0003）
-- 詳細: ../../docs/INGEST.md 「スライド本文」
--
-- 本文は collect-headless が書く slides.pages.json（ページごとの文字列）から入れる。
-- PDF には文字が入っていない（SVG → PDF 変換でフォントを使わないため）ので、PDF からは抽出しない。
--
-- 設計メモ
-- - 1 行 = 連続した数ページ（チャンク）。1 ページ 1 行にすると、全スライドで数万行 + FTS 更新になり、
--   D1 Free プランの書き込み上限（1 日 10 万行）に当たりうる。1 スライド全体を 1 行にすると、
--   1 文 100KB の上限を超えて入らないスライドが出る。
-- - pages_json は page_from 〜 page_to の本文（JSON の文字列配列）。get_slides はページ単位で切り出して返し、
--   検索はチャンク内のどのページに語があるかをアプリ側で調べる。
-- - text_bg は pages_json の各ページを toBigramText() したもの（ingest が担当）。FTS はこれだけを索引する。

CREATE TABLE IF NOT EXISTS slide_chunks (
    rid         INTEGER PRIMARY KEY,
    content_id  TEXT NOT NULL REFERENCES contents(id) ON DELETE CASCADE, -- 例: "2026/INI201/02/slide"
    chunk       INTEGER NOT NULL,          -- 0 始まり
    page_from   INTEGER NOT NULL,          -- 1 始まり
    page_to     INTEGER NOT NULL,
    pages_json  TEXT NOT NULL,
    text_bg     TEXT NOT NULL DEFAULT '',
    UNIQUE (content_id, chunk)
);

CREATE VIRTUAL TABLE IF NOT EXISTS slide_chunks_fts USING fts5(
    text_bg,
    content = 'slide_chunks',
    content_rowid = 'rid',
    tokenize = 'unicode61 remove_diacritics 0'
);

CREATE TRIGGER IF NOT EXISTS slide_chunks_fts_ai AFTER INSERT ON slide_chunks BEGIN
    INSERT INTO slide_chunks_fts (rowid, text_bg) VALUES (new.rid, new.text_bg);
END;

CREATE TRIGGER IF NOT EXISTS slide_chunks_fts_ad AFTER DELETE ON slide_chunks BEGIN
    INSERT INTO slide_chunks_fts (slide_chunks_fts, rowid, text_bg) VALUES ('delete', old.rid, old.text_bg);
END;

CREATE TRIGGER IF NOT EXISTS slide_chunks_fts_au AFTER UPDATE OF text_bg ON slide_chunks BEGIN
    INSERT INTO slide_chunks_fts (slide_chunks_fts, rowid, text_bg) VALUES ('delete', old.rid, old.text_bg);
    INSERT INTO slide_chunks_fts (rowid, text_bg) VALUES (new.rid, new.text_bg);
END;

-- スライド行（type = 'slide'）だけが使う
--   text_status: NULL = 本文をまだ取り込んでいない / 'ok' = 本文あり / 'no_text' = 全ページ文字なし（画像だけのスライド）
--   page_count:  slides.pages.json のページ数（= PDF のページ数）
ALTER TABLE contents ADD COLUMN text_status TEXT CHECK (text_status IN ('ok', 'no_text'));
ALTER TABLE contents ADD COLUMN page_count INTEGER;
