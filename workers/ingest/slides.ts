/**
 * スライド本文（collect-headless が slides.pdf の隣に書く slides.pages.json）を D1 の slide_chunks に入れる。
 *
 * - 1 行 = 連続した数ページ（チャンク）。理由は db/migrations/0003_slide_text.sql の設計メモ
 * - チャンクは pages_json と text_bg の合計が CHUNK_BYTES に収まるようにページを順に詰めて作る
 * - 変わったチャンクだけ書き換え、ページが減って余ったチャンクは消す（再実行で書き込みも FTS 更新も起きない）
 */

import { toBigramText } from "../src/search/bigram.js";
import { MAX_STATEMENT_BYTES, sqlLiteral } from "./sql.js";

export const SLIDE_PAGES_FILE = "slides.pages.json";

/**
 * 1 チャンクに入れる本文の目安（pages_json と text_bg のバイト数の合計）。
 * D1 の 1 文上限（MAX_STATEMENT_BYTES）から、他の列と SQL のエスケープぶんを空けておく
 */
export const CHUNK_BYTES = 75_000;

export type SlideTextStatus = "ok" | "no_text";

/** slides.pdf のパス（out/ からの相対）から、隣の本文ファイルのパスを作る */
export function pagesFileFor(pdfFile: string): string {
  return pdfFile.replace(/slides\.pdf$/, SLIDE_PAGES_FILE);
}

/** slides.pages.json の中身をページ本文の配列にする。形が違えば Error */
export function parseSlidePages(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  const pages = typeof parsed === "object" && parsed !== null ? (parsed as { pages?: unknown }).pages : undefined;
  if (!Array.isArray(pages) || !pages.every((p) => typeof p === "string")) {
    throw new Error('{"pages": ["1 ページ目の本文", ...]} の形ではありません');
  }
  return pages.map((p: string) =>
    p
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );
}

export function slideTextStatus(pages: string[]): SlideTextStatus {
  return pages.some((p) => p !== "") ? "ok" : "no_text";
}

/** チャンクの text_bg。ページごとにバイグラム化するので、ページをまたいだ語はできない */
export function pagesBigram(pages: string[]): string {
  return pages.map(toBigramText).filter(Boolean).join(" ");
}

function pageBytes(page: string): number {
  // JSON の区切り（,）と text_bg の区切り（空白）のぶん 1 バイトずつ足す
  return Buffer.byteLength(JSON.stringify(page)) + 1 + Buffer.byteLength(toBigramText(page)) + 1;
}

/** 1 ページだけで上限を超えるときは収まるまで切る（スライド 1 枚でここまで長いことはまずない） */
function fitPage(page: string): string {
  let p = page;
  while (pageBytes(p) > CHUNK_BYTES) p = p.slice(0, Math.floor(p.length * 0.9));
  return p;
}

export interface SlideChunk {
  /** 0 始まり */
  chunk: number;
  /** 1 始まり */
  pageFrom: number;
  pages: string[];
}

/** ページを先頭から順に詰めてチャンクにする */
export function chunkPages(pages: string[]): SlideChunk[] {
  const chunks: SlideChunk[] = [];
  let current: string[] = [];
  let bytes = 0;
  let pageFrom = 1;
  pages.forEach((raw, i) => {
    const page = fitPage(raw);
    const size = pageBytes(page);
    if (current.length > 0 && bytes + size > CHUNK_BYTES) {
      chunks.push({ chunk: chunks.length, pageFrom, pages: current });
      current = [];
      bytes = 0;
      pageFrom = i + 1;
    }
    current.push(page);
    bytes += size;
  });
  if (current.length > 0) chunks.push({ chunk: chunks.length, pageFrom, pages: current });
  return chunks;
}

/**
 * スライド 1 件分の slide_chunks を揃える SQL。
 * contents の行（text_status / page_count）は buildStatements が作る。外部キーがあるので、そちらを先に流すこと。
 * 全ページ文字なし（no_text）ならチャンクは持たない。
 */
export function buildSlideTextStatements(
  contentId: string,
  pages: string[],
): { statements: string[]; oversized: number[] } {
  const chunks = slideTextStatus(pages) === "ok" ? chunkPages(pages) : [];
  const statements: string[] = [];
  const oversized: number[] = [];
  const id = sqlLiteral(contentId);

  for (const c of chunks) {
    const values = [
      contentId,
      c.chunk,
      c.pageFrom,
      c.pageFrom + c.pages.length - 1,
      JSON.stringify(c.pages),
      pagesBigram(c.pages),
    ].map(sqlLiteral);
    const stmt =
      `INSERT INTO slide_chunks (content_id, chunk, page_from, page_to, pages_json, text_bg) VALUES (${values.join(", ")}) ` +
      "ON CONFLICT(content_id, chunk) DO UPDATE SET page_from = excluded.page_from, page_to = excluded.page_to, " +
      "pages_json = excluded.pages_json, text_bg = excluded.text_bg " +
      "WHERE slide_chunks.page_from IS NOT excluded.page_from OR slide_chunks.pages_json IS NOT excluded.pages_json " +
      "OR slide_chunks.text_bg IS NOT excluded.text_bg;";
    if (Buffer.byteLength(stmt, "utf8") > MAX_STATEMENT_BYTES) {
      // 古い内容を残さないよう、入れられなかったチャンクは消しておく
      oversized.push(c.chunk);
      statements.push(`DELETE FROM slide_chunks WHERE content_id = ${id} AND chunk = ${c.chunk};`);
      continue;
    }
    statements.push(stmt);
  }
  statements.push(`DELETE FROM slide_chunks WHERE content_id = ${id} AND chunk >= ${chunks.length};`);
  return { statements, oversized };
}

/** バイグラムの分割方法を変えたとき用: 既存チャンクの text_bg を pages_json から作り直す */
export function buildChunkReindexStatements(rows: { rid: number; pages_json: string }[]): string[] {
  return rows.map((r) => {
    const bg = sqlLiteral(pagesBigram(JSON.parse(r.pages_json) as string[]));
    return `UPDATE slide_chunks SET text_bg = ${bg} WHERE rid = ${r.rid} AND text_bg IS NOT ${bg};`;
  });
}
