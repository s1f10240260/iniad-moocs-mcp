/// <reference types="@cloudflare/workers-types" />
/**
 * スライド本文をページ単位で読む（get_slides 用）。
 * 本文は slide_chunks に「連続した数ページ = 1 行」で入っている（db/migrations/0003_slide_text.sql）。
 */

export interface SlidePage {
  /** 1 始まり */
  page: number;
  text: string;
}

export interface PageRange {
  from: number;
  to: number;
}

/**
 * ページ指定を読む。"3" / "3-10" / "11-"（最後まで）。省略なら全ページ。
 * 範囲外・形が違うときは Error（AI が直せるよう、受け付ける形をメッセージに入れる）
 */
export function parsePageRange(raw: unknown, pageCount: number): PageRange {
  if (raw === undefined || raw === null || raw === "") return { from: 1, to: pageCount };
  const s = String(raw).trim();
  const m = s.match(/^(\d+)(?:\s*(-)\s*(\d*))?$/);
  if (!m) throw new Error(`pages の形が違います: ${s}（例: "3" / "3-10" / "11-"）`);
  const from = Number(m[1]);
  const to = m[2] ? (m[3] ? Number(m[3]) : pageCount) : from;
  if (from < 1 || from > pageCount || to < from) {
    throw new Error(`pages が範囲外です: ${s}（このスライドは 1-${pageCount} ページ）`);
  }
  return { from, to: Math.min(to, pageCount) };
}

/**
 * 先頭から maxChars 文字に収まるだけページを取る（1 ページ目は長くても必ず入れる）。
 * range の最後まで返せなかったら、続きのページ番号を nextPage で返す
 * （文字数で止めたときと、読んだチャンクが range の途中で終わっていたときの両方）
 */
export function takePages(
  pages: SlidePage[],
  range: PageRange,
  maxChars: number,
): { pages: SlidePage[]; nextPage: number | null } {
  const taken: SlidePage[] = [];
  let chars = 0;
  for (const p of pages) {
    if (p.page < range.from || p.page > range.to) continue;
    if (taken.length > 0 && chars + p.text.length > maxChars) return { pages: taken, nextPage: p.page };
    taken.push(p);
    chars += p.text.length;
  }
  const last = taken[taken.length - 1]?.page;
  return { pages: taken, nextPage: last !== undefined && last < range.to ? last + 1 : null };
}

/**
 * range にかかるチャンクを先頭から maxChunks 行まで読み、ページの配列にする。
 * 続きは takePages の nextPage で次の呼び出しに回す（1 回で読みすぎない）
 */
export async function getSlidePages(
  db: D1Database,
  contentId: string,
  range: PageRange,
  maxChunks = 4,
): Promise<SlidePage[]> {
  const res = await db
    .prepare(
      "SELECT page_from, pages_json FROM slide_chunks " +
        "WHERE content_id = ?1 AND page_to >= ?2 AND page_from <= ?3 ORDER BY chunk LIMIT ?4",
    )
    .bind(contentId, range.from, range.to, maxChunks)
    .all<{ page_from: number; pages_json: string }>();
  return (res.results ?? []).flatMap((r) =>
    (JSON.parse(r.pages_json) as string[]).map((text, i) => ({ page: r.page_from + i, text })),
  );
}
