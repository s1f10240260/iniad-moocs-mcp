import { describe, expect, it } from "vitest";

import { mcpCallTool, mcpToolList } from "../../src/mcp/tools.js";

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


describe("list_courses", () => {
  /** courses 件のコース（最後の 1 件は講義なし）を持ち、prepare の呼び出し回数を数える D1 の代わり */
  function countingEnv(courses: number) {
    let queries = 0;
    const courseRows = Array.from({ length: courses }, (_, i) => {
      const code = `C${String(i).padStart(3, "0")}`;
      return { id: `2026/${code}`, year: 2026, code, name: `course ${i}` };
    });
    const lectureRows = courseRows
      .slice(0, -1)
      .flatMap((c) => [1, 2].map((n) => ({ id: `${c.id}/0${n}`, course_id: c.id, number: n, title: `L${n}` })));
    const rowsFor = (sql: string) => {
      if (sql.includes("COUNT(l.id)")) {
        return courseRows.map((c) => ({
          ...c,
          lecture_count: lectureRows.filter((l) => l.course_id === c.id).length,
        }));
      }
      if (sql.includes("FROM lectures")) return lectureRows;
      if (sql.includes("FROM courses")) return courseRows;
      return [];
    };
    const db = {
      prepare(sql: string) {
        queries++;
        return { bind: () => ({ all: async () => ({ results: rowsFor(sql) }) }) };
      },
    };
    return {
      env: { DB: db, SLIDES: { head: async () => null }, MOOCS_YEAR: "2026" } as never,
      queries: () => queries,
    };
  }

  it.each([false, true])("コース数が増えてもクエリ回数は 2 回以下で変わらない（include_lectures: %s）", async (include) => {
    const counts: number[] = [];
    for (const n of [1, 200]) {
      const { env, queries } = countingEnv(n);
      await mcpCallTool(env, "list_courses", { include_lectures: include });
      counts.push(queries());
    }
    expect(counts[0]).toBe(counts[1]);
    expect(counts[1]).toBeLessThanOrEqual(2);
  });

  it("既定では講義一覧を返さず、講義数と取り方の案内を返す", async () => {
    const { env } = countingEnv(3);
    const out = (await mcpCallTool(env, "list_courses", {})) as {
      courses: Record<string, unknown>[];
      hint: string;
    };
    expect(out.courses.map((c) => [c.id, c.lecture_count])).toEqual([
      ["2026/C000", 2],
      ["2026/C001", 2],
      ["2026/C002", 0],
    ]);
    expect(out.courses.every((c) => !("lectures" in c))).toBe(true);
    expect(out.hint).toMatch(/get_lecture_info/);
  });

  it("include_lectures: true なら講義をコースごとに振り分け、講義のないコースは空配列", async () => {
    const { env } = countingEnv(3);
    const out = (await mcpCallTool(env, "list_courses", { include_lectures: true })) as {
      courses: { id: string; lecture_count: number; lectures: { id: string }[] }[];
    };
    expect(out.courses.map((c) => [c.id, c.lecture_count, c.lectures.map((l) => l.id)])).toEqual([
      ["2026/C000", 2, ["2026/C000/01", "2026/C000/02"]],
      ["2026/C001", 2, ["2026/C001/01", "2026/C001/02"]],
      ["2026/C002", 0, []],
    ]);
  });

  it("include_lectures が真偽値でなければエラー", async () => {
    const { env } = countingEnv(1);
    await expect(
      mcpCallTool(env, "list_courses", { include_lectures: "true" }),
    ).rejects.toThrow(/include_lectures must be a boolean/);
  });
});
