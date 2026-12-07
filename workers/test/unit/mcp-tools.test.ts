import { describe, expect, it } from "vitest";

import { MAX_SLIDE_CHARS, mcpCallTool, mcpToolList } from "../../src/mcp/tools.js";

describe("mcp tools", () => {
  it("lists all five design tools", () => {
    const { tools } = mcpToolList();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "get_contents",
      "get_lecture_info",
      "get_slides",
      "list_courses",
      "search_content",
    ]);
  });
});

function fakeDb(rowsBySql: Record<string, Record<string, unknown>[]>) {
  return {
    prepare(sql: string) {
      return {
        bind(..._args: unknown[]) {
          return {
            async all() {
              for (const [needle, rows] of Object.entries(rowsBySql)) {
                if (sql.includes(needle)) return { results: rows };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  } as never;
}

describe("get_slides edge cases", () => {
  it("rejects missing lecture", async () => {
    const env = {
      DB: fakeDb({ "FROM lectures": [] }),
      SLIDES: { head: async () => null },
      MOOCS_YEAR: "2026",
    } as never;
    await expect(
      mcpCallTool(env, "get_slides", { lecture_id: "2026/INI201/99" }),
    ).rejects.toThrow(/lecture not found/);
  });

  it("rejects lecture without uploaded pdf", async () => {
    const env = {
      DB: fakeDb({
        "FROM lectures": [{ ok: 1 }],
        "type = 'slide'": [],
      }),
      SLIDES: { head: async () => null },
      MOOCS_YEAR: "2026",
    } as never;
    await expect(
      mcpCallTool(env, "get_slides", { lecture_id: "2026/INI201/01" }),
    ).rejects.toThrow(/slides not found/);
  });

  it("returns size and uploaded when r2 object exists", async () => {
    const uploaded = new Date("2026-10-01T00:00:00Z");
    const env = {
      DB: fakeDb({
        "FROM lectures": [{ ok: 1 }],
        "type = 'slide'": [{ id: "x", r2_key: "2026/INI201/01/slides.pdf", title: "s" }],
      }),
      SLIDES: { head: async () => ({ size: 123, uploaded }) },
      MOOCS_YEAR: "2026",
    } as never;
    const out = (await mcpCallTool(env, "get_slides", {
      lecture_id: "2026/INI201/01",
    })) as { size: number; r2_key: string };
    expect(out.r2_key).toBe("2026/INI201/01/slides.pdf");
    expect(out.size).toBe(123);
  });
});

describe("get_slides の本文", () => {
  const uploaded = new Date("2026-10-01T00:00:00Z");
  const slideRow = { id: "2026/INI201/01/slide", r2_key: "2026/INI201/01/slides.pdf", title: "第1回" };
  const envWith = (meta: Record<string, unknown>, chunks: Record<string, unknown>[] = []) =>
    ({
      DB: fakeDb({
        "FROM lectures": [{ ok: 1 }],
        "type = 'slide'": [{ ...slideRow, ...meta }],
        "FROM slide_chunks": chunks,
      }),
      SLIDES: { head: async () => ({ size: 123, uploaded }) },
      MOOCS_YEAR: "2026",
    }) as never;
  type Out = { text_status: string; page_count: number | null; pages: { page: number; text: string }[]; next_page: number | null; message?: string };
  const call = (env: never, args: Record<string, unknown> = {}) =>
    mcpCallTool(env, "get_slides", { lecture_id: "2026/INI201/01", ...args }) as Promise<Out>;

  it("本文をまだ取り込んでいなければ pending と案内を返す（PDF の情報は返す）", async () => {
    const out = (await call(envWith({ text_status: null, page_count: null }))) as Out & { size: number };
    expect(out).toMatchObject({ text_status: "pending", page_count: null, pages: [], next_page: null, size: 123 });
    expect(out.message).toMatch(/まだ取り込まれていません/);
  });

  it("文字の無いスライドは no_text と案内を返す", async () => {
    const out = await call(envWith({ text_status: "no_text", page_count: 3 }));
    expect(out).toMatchObject({ text_status: "no_text", page_count: 3, pages: [] });
    expect(out.message).toMatch(/文字が入っていません/);
  });

  it("pages で指定したページの本文を返す", async () => {
    const env = envWith({ text_status: "ok", page_count: 3 }, [{ page_from: 1, pages_json: '["p1","p2","p3"]' }]);
    expect(await call(env, { pages: "2-3" })).toMatchObject({
      text_status: "ok",
      page_count: 3,
      pages: [
        { page: 2, text: "p2" },
        { page: 3, text: "p3" },
      ],
      next_page: null,
    });
  });

  it(`1 回に返す本文は約 ${MAX_SLIDE_CHARS} 文字までで、続きは next_page`, async () => {
    const long = "あ".repeat(MAX_SLIDE_CHARS / 2);
    const env = envWith({ text_status: "ok", page_count: 3 }, [{ page_from: 1, pages_json: JSON.stringify([long, long, long]) }]);
    const out = await call(env);
    expect(out.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(out.next_page).toBe(3);
  });

  it("範囲外のページはエラー", async () => {
    await expect(call(envWith({ text_status: "ok", page_count: 3 }), { pages: "4" })).rejects.toThrow(/1-3 ページ/);
  });

  it("ツール定義に pages 引数とスライド検索がある", () => {
    const { tools } = mcpToolList();
    const slides = tools.find((t) => t.name === "get_slides")!;
    expect(Object.keys(slides.inputSchema.properties)).toContain("pages");
    const search = tools.find((t) => t.name === "search_content")!;
    expect(search.inputSchema.properties).toMatchObject({ type: { enum: ["quiz", "assignment", "slide"] } });
  });
});

describe("get_contents id mismatch", () => {
  it("rejects conflicting id and lecture_id", async () => {
    const env = {
      DB: fakeDb({
        "FROM contents": [
          {
            id: "2026/SOF202/01/quiz",
            lecture_id: "2026/SOF202/01",
            type: "quiz",
            title: "t",
            content_html: "",
            r2_key: null,
          },
        ],
      }),
      SLIDES: { head: async () => null },
      MOOCS_YEAR: "2026",
    } as never;
    await expect(
      mcpCallTool(env, "get_contents", {
        id: "2026/SOF202/01/quiz",
        lecture_id: "2026/SOF202/02",
      }),
    ).rejects.toThrow(/mismatch/);
  });
});

describe("search_content limit", () => {
  it("rejects out-of-range limit", async () => {
    const env = {
      DB: fakeDb({}),
      SLIDES: { head: async () => null },
      MOOCS_YEAR: "2026",
    } as never;
    await expect(
      mcpCallTool(env, "search_content", { q: "x", limit: 100 }),
    ).rejects.toThrow(/limit must be 1-50/);
    await expect(
      mcpCallTool(env, "search_content", { q: "x", limit: 0 }),
    ).rejects.toThrow(/limit must be 1-50/);
  });
});

