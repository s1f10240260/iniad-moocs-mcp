import { describe, expect, it } from "vitest";

import { countTerms, queryTerms } from "../../src/search/bigram.js";
import { searchContents } from "../../src/search/query.js";
import { getSlidePages, parsePageRange, takePages } from "../../src/search/slides.js";

/** SQL に needle を含むクエリへ rows を返す D1 の代わり。呼ばれた SQL とバインド値を記録する */
function fakeDb(rowsBySql: Record<string, Record<string, unknown>[]>) {
  const calls: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async all() {
              calls.push({ sql, args });
              for (const [needle, rows] of Object.entries(rowsBySql)) {
                if (sql.includes(needle)) return { results: rows };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  } as never as D1Database;
  return { db, calls };
}

describe("queryTerms / countTerms", () => {
  it("索引と同じ正規化で語に分け、本文に含まれる語を数える", () => {
    const terms = queryTerms("ＫＬ　ダイバージェンス");
    expect(terms).toEqual(["kl", "ダイバージェンス"]);
    expect(countTerms("KL ダイバージェンスの定義", terms)).toBe(2);
    expect(countTerms("KL 情報量", terms)).toBe(1);
    expect(countTerms("", terms)).toBe(0);
  });
});

describe("parsePageRange", () => {
  it('"3" / "3-10" / "11-" / 省略 を受け付ける', () => {
    expect(parsePageRange(undefined, 20)).toEqual({ from: 1, to: 20 });
    expect(parsePageRange("3", 20)).toEqual({ from: 3, to: 3 });
    expect(parsePageRange(3, 20)).toEqual({ from: 3, to: 3 });
    expect(parsePageRange(" 3 - 10 ", 20)).toEqual({ from: 3, to: 10 });
    expect(parsePageRange("11-", 20)).toEqual({ from: 11, to: 20 });
    expect(parsePageRange("15-99", 20)).toEqual({ from: 15, to: 20 });
  });

  it("形が違う・範囲外なら、受け付ける形とページ数を返す", () => {
    expect(() => parsePageRange("a-b", 20)).toThrow(/例: "3"/);
    expect(() => parsePageRange("0", 20)).toThrow(/1-20 ページ/);
    expect(() => parsePageRange("21", 20)).toThrow(/1-20 ページ/);
    expect(() => parsePageRange("10-3", 20)).toThrow(/範囲外/);
  });
});

describe("takePages", () => {
  const pages = [1, 2, 3, 4, 5].map((page) => ({ page, text: "x".repeat(10) }));

  it("文字数の上限で止め、続きのページを返す", () => {
    expect(takePages(pages, { from: 2, to: 5 }, 25)).toEqual({ pages: pages.slice(1, 3), nextPage: 4 });
  });

  it("最後まで返せたら nextPage は null", () => {
    expect(takePages(pages, { from: 4, to: 5 }, 100)).toEqual({ pages: pages.slice(3), nextPage: null });
  });

  it("1 ページ目は上限を超えても返す", () => {
    expect(takePages(pages, { from: 1, to: 5 }, 3).pages).toEqual([pages[0]]);
  });

  it("読んだチャンクが範囲の途中で終わっていたら、その次のページを返す", () => {
    expect(takePages(pages.slice(0, 2), { from: 1, to: 5 }, 100)).toEqual({ pages: pages.slice(0, 2), nextPage: 3 });
  });
});

describe("getSlidePages", () => {
  it("範囲にかかるチャンクを読み、通しのページ番号を付ける", async () => {
    const { db, calls } = fakeDb({
      "FROM slide_chunks": [
        { page_from: 1, pages_json: '["p1","p2"]' },
        { page_from: 3, pages_json: '["p3"]' },
      ],
    });
    expect(await getSlidePages(db, "2026/INI201/02/slide", { from: 2, to: 3 })).toEqual([
      { page: 1, text: "p1" },
      { page: 2, text: "p2" },
      { page: 3, text: "p3" },
    ]);
    expect(calls[0].args).toEqual(["2026/INI201/02/slide", 2, 3, 4]);
  });
});

describe("searchContents（スライド本文）", () => {
  const slideChunk = {
    id: "2026/INI201/02/slide",
    title: "第2回",
    page_from: 4,
    pages_json: JSON.stringify(["KL の定義", "ダイバージェンス", "KL ダイバージェンスの性質"]),
    score: -3,
  };

  it("語がすべて揃うページを返し、スニペットはそのページから作る", async () => {
    const { db } = fakeDb({ slide_chunks_fts: [slideChunk] });
    const hits = await searchContents(db, "KL ダイバージェンス", { type: "slide" });
    expect(hits).toEqual([
      {
        id: "2026/INI201/02/slide",
        type: "slide",
        title: "第2回",
        course: "INI201",
        lecture: "02",
        pages: [6],
        snippet: "KL ダイバージェンスの性質",
      },
    ]);
  });

  it("語が別々のページにしか無ければ、どれかを含むページを返す", async () => {
    const { db } = fakeDb({ slide_chunks_fts: [{ ...slideChunk, pages_json: '["KL の定義","ダイバージェンス"]' }] });
    const [hit] = await searchContents(db, "KL ダイバージェンス", { type: "slide" });
    expect(hit.pages).toEqual([4, 5]);
  });

  it("同じスライドの複数チャンクは 1 件にまとめ、ページを通しで並べる", async () => {
    const { db } = fakeDb({
      slide_chunks_fts: [
        { ...slideChunk, page_from: 10, pages_json: '["KL"]', score: -5 },
        { ...slideChunk, page_from: 1, pages_json: '["KL", "x"]', score: -2 },
      ],
    });
    const hits = await searchContents(db, "KL", { type: "slide" });
    expect(hits).toHaveLength(1);
    expect(hits[0].pages).toEqual([1, 10]);
  });

  it("タイトルと本文の両方でヒットしたスライドは 1 件にし、本文のページを使う", async () => {
    const { db } = fakeDb({
      "FROM contents_fts": [{ id: "2026/INI201/02/slide", type: "slide", title: "第2回", content_text: "", score: -1 }],
      slide_chunks_fts: [slideChunk],
    });
    const hits = await searchContents(db, "ダイバージェンス");
    expect(hits).toHaveLength(1);
    expect(hits[0].pages).toEqual([5, 6]);
  });

  it("クイズ・課題とスライドを bm25 の値（小さいほど関連が高い）で混ぜて並べる", async () => {
    const { db } = fakeDb({
      "FROM contents_fts": [
        { id: "2026/INI201/01/quiz", type: "quiz", title: "q", content_text: "KL", score: -5 },
        { id: "2026/INI201/03/assignment", type: "assignment", title: "a", content_text: "KL", score: -1 },
      ],
      slide_chunks_fts: [slideChunk],
    });
    const hits = await searchContents(db, "KL", { limit: 2 });
    expect(hits.map((h) => h.id)).toEqual(["2026/INI201/01/quiz", "2026/INI201/02/slide"]);
  });

  it("type がクイズ・課題ならスライド本文は引かない（クエリ 1 回）", async () => {
    const { db, calls } = fakeDb({});
    await searchContents(db, "KL", { type: "quiz" });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("c.type = 'quiz'");
    expect(calls[0].sql).not.toContain("slide_chunks");
  });

  it("コースで絞り込むと両方のクエリに条件が付く", async () => {
    const { db, calls } = fakeDb({});
    await searchContents(db, "KL", { course: "ini201" });
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c.sql).toContain("l.course_id LIKE '%/INI201'");
  });
});
