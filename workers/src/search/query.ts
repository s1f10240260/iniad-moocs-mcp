/**
 * 検索 API 用の D1 クエリ。
 * FTS5 は bigram.ts の toBigramQuery() で組み立てる（ingest と共有）。
 */

/// <reference types="@cloudflare/workers-types" />
import { countTerms, queryTerms, toBigramQuery } from "./bigram.js";

export interface SearchHit {
  id: string;
  type: string;
  title: string;
  course: string;
  lecture: string;
  snippet: string;
  /** スライド本文でヒットしたとき、検索語が見つかったページ（1 始まり） */
  pages?: number[];
}

/**
 * bm25 のスコア付き（小さいほど関連が高い）。クイズ・課題とスライド本文の結果を混ぜて並べるのに使う。
 * 別の FTS 表どうしのスコアなので厳密には比べられないが、並べ替えの目安には十分
 */
type ScoredHit = SearchHit & { score: number };

function sqlLiteral(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

/** content_text から短いスニペットを作る（FTS snippet はバイグラム列を返すため使わない） */
export function makeSnippet(text: string, query: string, width = 120): string {
  const norm = text.normalize("NFKC").toLowerCase();
  const q = query.normalize("NFKC").toLowerCase().slice(0, 24);
  const idx = q ? norm.indexOf(q) : 0;
  const start = Math.max(0, idx < 0 ? 0 : idx - 20);
  const s = text.slice(start, start + width).replace(/\s+/g, " ").trim();
  return start > 0 ? `…${s}` : s;
}

function courseFilter(course: string | undefined): string[] {
  return course ? [`l.course_id LIKE ${sqlLiteral(`%/${course.toUpperCase()}`)}`] : [];
}

function idParts(id: string): { course: string; lecture: string } {
  const parts = id.split("/");
  return { course: parts[1] ?? "", lecture: parts[2] ?? "" };
}

interface ContentRow {
  id: string;
  type: string;
  title: string;
  content_text: string;
  score: number;
}

/** contents_fts（タイトルと、クイズ・課題の本文） */
async function searchContentRows(
  db: D1Database,
  match: string,
  query: string,
  opts: { type?: string; course?: string; limit: number },
): Promise<ScoredHit[]> {
  const where = [
    `contents_fts MATCH ${sqlLiteral(match)}`,
    ...(opts.type ? [`c.type = ${sqlLiteral(opts.type)}`] : []),
    ...courseFilter(opts.course),
  ];
  const sql = `
    SELECT c.id, c.type, c.title, c.content_text, bm25(contents_fts) AS score
    FROM contents_fts f
    JOIN contents c ON c.rid = f.rowid
    JOIN lectures l ON l.id = c.lecture_id
    WHERE ${where.join(" AND ")}
    ORDER BY score, c.id
    LIMIT ${opts.limit}
  `;
  const res = await db.prepare(sql).bind().all<ContentRow>();
  return (res.results ?? []).map((r: ContentRow) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    ...idParts(r.id),
    snippet: makeSnippet(r.content_text || r.title || "", query),
    score: r.score,
  }));
}

interface ChunkHitRow {
  id: string;
  title: string;
  page_from: number;
  pages_json: string;
  score: number;
}

/**
 * スライド本文（slide_chunks_fts）。1 行は数ページ分なので、ヒットした行の中で検索語を含むページを探して返す。
 * 語がすべて揃うページを優先し、無ければ（語が別々のページにあるとき）どれかを含むページを返す。
 * 同じスライドの複数チャンクがヒットしたら 1 件にまとめる
 */
async function searchSlideText(
  db: D1Database,
  match: string,
  query: string,
  opts: { course?: string; limit: number },
): Promise<ScoredHit[]> {
  const where = [`slide_chunks_fts MATCH ${sqlLiteral(match)}`, ...courseFilter(opts.course)];
  const sql = `
    SELECT c.id, c.title, s.page_from, s.pages_json, bm25(slide_chunks_fts) AS score
    FROM slide_chunks_fts f
    JOIN slide_chunks s ON s.rid = f.rowid
    JOIN contents c ON c.id = s.content_id
    JOIN lectures l ON l.id = c.lecture_id
    WHERE ${where.join(" AND ")}
    ORDER BY score, c.id, s.chunk
    LIMIT ${opts.limit * 3}
  `;
  const res = await db.prepare(sql).bind().all<ChunkHitRow>();
  const terms = queryTerms(query);
  const bySlide = new Map<string, { hit: ScoredHit; all: [number, string][]; some: [number, string][] }>();
  for (const r of res.results ?? []) {
    let entry = bySlide.get(r.id);
    if (!entry) {
      const hit = { id: r.id, type: "slide", title: r.title, ...idParts(r.id), snippet: "", score: r.score };
      entry = { hit, all: [], some: [] };
      bySlide.set(r.id, entry);
    }
    (JSON.parse(r.pages_json) as string[]).forEach((text, i) => {
      const n = countTerms(text, terms);
      if (n === terms.length) entry.all.push([r.page_from + i, text]);
      else if (n > 0) entry.some.push([r.page_from + i, text]);
    });
  }
  return [...bySlide.values()].slice(0, opts.limit).map(({ hit, all, some }) => {
    const found = (all.length > 0 ? all : some).sort((a, b) => a[0] - b[0]);
    return { ...hit, pages: found.map(([page]) => page), snippet: makeSnippet(found[0]?.[1] ?? "", query) };
  });
}

/**
 * クイズ・課題・スライドを検索する。スライドはタイトルと本文（ページ単位）の両方を引き、関連度順に混ぜる。
 * D1 へのクエリは type がクイズ・課題なら 1 回、スライドか省略なら 2 回
 */
export async function searchContents(
  db: D1Database,
  query: string,
  opts: { type?: string; course?: string; limit?: number } = {},
): Promise<SearchHit[]> {
  const match = toBigramQuery(query);
  if (!match) return [];
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);

  const searches = [searchContentRows(db, match, query, { type: opts.type, course: opts.course, limit })];
  if (!opts.type || opts.type === "slide") {
    searches.push(searchSlideText(db, match, query, { course: opts.course, limit }));
  }
  // タイトルと本文の両方でヒットしたスライドは 1 件にし、本文のページとスニペットを使う
  const byId = new Map<string, ScoredHit>();
  for (const hit of (await Promise.all(searches)).flat()) {
    const prev = byId.get(hit.id);
    if (!prev) byId.set(hit.id, hit);
    else byId.set(hit.id, { ...prev, ...(hit.pages ? hit : {}), score: Math.min(prev.score, hit.score) });
  }
  return [...byId.values()]
    .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(({ score: _score, ...hit }) => hit);
}

export async function listCourses(
  db: D1Database,
): Promise<{ id: string; year: number; code: string; name: string }[]> {
  const res = await db
    .prepare("SELECT id, year, code, name FROM courses ORDER BY id")
    .bind()
    .all<{ id: string; year: number; code: string; name: string }>();
  return (res.results ?? []) as never;
}
