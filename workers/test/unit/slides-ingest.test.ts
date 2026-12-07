import { describe, expect, it } from "vitest";

import {
  buildChunkReindexStatements,
  buildSlideTextStatements,
  CHUNK_BYTES,
  chunkPages,
  pagesBigram,
  pagesFileFor,
  parseSlidePages,
  slideTextStatus,
} from "../../ingest/slides.js";
import type { Manifest } from "../../ingest/manifest.js";
import { buildStatements, MAX_STATEMENT_BYTES } from "../../ingest/sql.js";

describe("pagesFileFor", () => {
  it("slides.pdf の隣の slides.pages.json を指す", () => {
    expect(pagesFileFor("2026/INI201/02/slides.pdf")).toBe("2026/INI201/02/slides.pages.json");
  });
});

describe("parseSlidePages", () => {
  it("改行をそろえ、行末の空白と 3 行以上の空行を詰める", () => {
    expect(parseSlidePages(JSON.stringify({ pages: ["  確率分布 \r\nKL\n\n\n\nJS  ", ""] }))).toEqual([
      "確率分布\nKL\n\nJS",
      "",
    ]);
  });

  it("形が違えば Error", () => {
    expect(() => parseSlidePages("{}")).toThrow(/pages/);
    expect(() => parseSlidePages('{"pages": [1]}')).toThrow(/pages/);
    expect(() => parseSlidePages("[]")).toThrow(/pages/);
    expect(() => parseSlidePages("not json")).toThrow();
  });
});

describe("slideTextStatus", () => {
  it("どれかのページに文字があれば ok、全ページ空なら no_text", () => {
    expect(slideTextStatus(["", "a"])).toBe("ok");
    expect(slideTextStatus(["", ""])).toBe("no_text");
    expect(slideTextStatus([])).toBe("no_text");
  });
});

describe("pagesBigram", () => {
  it("ページごとにバイグラム化し、ページをまたぐ語を作らない", () => {
    expect(pagesBigram(["データ", "", "基礎"])).toBe("デー ータ タ 基礎 礎");
    expect(pagesBigram(["データ", "基礎"])).not.toContain("タ基");
  });
});

describe("chunkPages", () => {
  // 1 ページ約 30KB（3,000 字 × JSON 3 バイト + バイグラム 7 バイト）→ 1 チャンク 2 ページ
  const big = (i: number) => `ページ${i}の目印` + "あ".repeat(3000);

  it("上限に収まるようにページを順に詰め、page_from を振る", () => {
    const chunks = chunkPages([big(1), big(2), big(3), big(4), big(5)]);
    expect(chunks.map((c) => [c.chunk, c.pageFrom, c.pages.length])).toEqual([
      [0, 1, 2],
      [1, 3, 2],
      [2, 5, 1],
    ]);
  });

  it("短いスライドは 1 チャンク", () => {
    expect(chunkPages(["a", "", "b"])).toEqual([{ chunk: 0, pageFrom: 1, pages: ["a", "", "b"] }]);
  });

  it("1 ページだけで上限を超えるときは切って入れる", () => {
    const [chunk] = chunkPages(["あ".repeat(50_000)]);
    const bytes = Buffer.byteLength(JSON.stringify(chunk.pages)) + Buffer.byteLength(pagesBigram(chunk.pages));
    expect(chunk.pages[0].length).toBeLessThan(50_000);
    expect(bytes).toBeLessThanOrEqual(CHUNK_BYTES);
  });
});

describe("buildSlideTextStatements", () => {
  const id = "2026/INI201/02/slide";

  it("チャンクごとの upsert と、余ったチャンクの削除を作る", () => {
    const { statements, oversized } = buildSlideTextStatements(id, ["確率分布", "", "KL"]);
    expect(oversized).toEqual([]);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("INSERT INTO slide_chunks");
    expect(statements[0]).toContain(`'${id}', 0, 1, 3, '["確率分布","","KL"]'`);
    expect(statements[0]).toContain("ON CONFLICT(content_id, chunk) DO UPDATE");
    expect(statements[0]).toContain("WHERE slide_chunks.page_from IS NOT excluded.page_from");
    expect(statements[1]).toBe(`DELETE FROM slide_chunks WHERE content_id = '${id}' AND chunk >= 1;`);
  });

  it("全ページ文字なしならチャンクを持たない（既存のチャンクは消す）", () => {
    expect(buildSlideTextStatements(id, ["", ""]).statements).toEqual([
      `DELETE FROM slide_chunks WHERE content_id = '${id}' AND chunk >= 0;`,
    ]);
  });

  it("エスケープで 1 文の上限を超えるチャンクは入れずに消す", () => {
    // ' は SQL で 2 倍になるが、バイグラムには入らないのでチャンクの見積もりには小さく出る
    const { statements, oversized } = buildSlideTextStatements(id, ["'".repeat(60_000)]);
    expect(oversized).toEqual([0]);
    expect(statements).toEqual([
      `DELETE FROM slide_chunks WHERE content_id = '${id}' AND chunk = 0;`,
      `DELETE FROM slide_chunks WHERE content_id = '${id}' AND chunk >= 1;`,
    ]);
    expect(statements.every((s) => Buffer.byteLength(s) < MAX_STATEMENT_BYTES)).toBe(true);
  });
});

describe("buildChunkReindexStatements", () => {
  it("pages_json から text_bg を作り直し、変わらない行は更新しない", () => {
    const [sql] = buildChunkReindexStatements([{ rid: 7, pages_json: '["データ","基礎"]' }]);
    expect(sql).toBe(
      "UPDATE slide_chunks SET text_bg = 'デー ータ タ 基礎 礎' WHERE rid = 7 AND text_bg IS NOT 'デー ータ タ 基礎 礎';",
    );
  });
});

describe("buildStatements とスライド本文の状態", () => {
  const manifest: Manifest = { courses: new Map(), lectures: new Map(), contents: new Map(), collectorErrors: 0, rejected: [] };
  const row = {
    id: "2026/INI201/02/slide",
    lectureId: "2026/INI201/02",
    type: "slide" as const,
    contentHtml: "",
    contentText: "",
    r2Key: "2026/INI201/02/slides.pdf",
    sha256: "abc",
  };

  it("本文ファイルを読めたら text_status と page_count を入れて更新する", () => {
    const [sql] = buildStatements(manifest, [{ ...row, slideText: { status: "ok", pageCount: 3 } }]).statements;
    expect(sql).toContain("text_status, page_count");
    expect(sql).toContain("'ok', 3");
    expect(sql).toContain("text_status = excluded.text_status");
    expect(sql).toContain("page_count = excluded.page_count");
  });

  it("本文ファイルが無ければ text_status / page_count に触らない", () => {
    const [sql] = buildStatements(manifest, [row]).statements;
    expect(sql).not.toContain("text_status");
    expect(sql).not.toContain("page_count");
  });
});
