/**
 * MCP tools (JSON-RPC over HTTP).
 * DESIGN: list_courses / get_lecture_info / get_contents / get_slides / search_content
 */

import {
  getContentById,
  getContentsByLecture,
  getSlidesMeta,
  lectureExists,
  normalizeLectureId,
  resolveLecture,
  slidesR2Key,
} from "../search/lookup.js";
import { listCourses, searchContents } from "../search/query.js";
import { getSlidePages, parsePageRange, takePages } from "../search/slides.js";

export interface Env {
  DB: D1Database;
  SLIDES: R2Bucket;
  MOOCS_YEAR: string;
}

/** get_slides が 1 回で返す本文の上限（文字数）。超えたら next_page で続きを取らせる */
export const MAX_SLIDE_CHARS = 15_000;

const TOOLS = [
  {
    name: "search_content",
    description:
      "講義コンテンツ（クイズ・課題・スライド）を日本語部分一致で検索し、関連度順に返す。" +
      "スライド本文でヒットしたら pages に語のあるページ番号が入るので、get_slides の pages に渡して本文を読む",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "検索語（2文字以上の部分一致可）" },
        type: { type: "string", enum: ["quiz", "assignment", "slide"] },
        course: { type: "string", description: "コース CODE 例: INI201" },
        limit: { type: "number", description: "最大件数 1-50（範囲外はエラー）" },
      },
      required: ["q"],
    },
  },
  {
    name: "list_courses",
    description: "登録済みコースと講義 ID 一覧を返す（講義 ID は 2026/CODE/LL 形式）",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_lecture_info",
    description:
      "講義メタデータを取得する。lecture_id には講義 ID（2026/INI201/02）またはコース ID（2026/INI201）・コード（INI201）を渡せる。コース指定なら講義一覧を返す。",
    inputSchema: {
      type: "object",
      properties: {
        lecture_id: {
          type: "string",
          description: "例: 2026/INI201/02（講義） / 2026/INI201 または INI201（コース一覧）",
        },
      },
      required: ["lecture_id"],
    },
  },
  {
    name: "get_contents",
    description: "講義のクイズ・課題 HTML を取得する。id と lecture_id を両方渡す場合は一致必須",
    inputSchema: {
      type: "object",
      properties: {
        lecture_id: { type: "string", description: "例: 2026/INI201/02" },
        id: { type: "string", description: "例: 2026/INI201/02/assignment" },
      },
    },
  },
  {
    name: "get_slides",
    description:
      "講義スライドの本文（ページごとのテキスト）と PDF の情報を返す。" +
      `本文は 1 回に約 ${MAX_SLIDE_CHARS} 文字まで。続きがあれば next_page が入るので、pages にそのページから指定して呼び直す。` +
      "text_status が pending（本文の取り込み待ち）や no_text（文字のない画像だけのスライド）のときは pages が空。" +
      "講義が存在しない／R2 に PDF がない場合はエラー",
    inputSchema: {
      type: "object",
      properties: {
        lecture_id: { type: "string", description: "例: 2026/INI201/02" },
        pages: {
          type: "string",
          description: '読むページ。"3"（1 ページ）/ "3-10"（範囲）/ "11-"（最後まで）。省略で先頭から',
        },
      },
      required: ["lecture_id"],
    },
  },
] as const;

export function mcpToolList() {
  return { tools: TOOLS };
}

export async function mcpCallTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (name === "list_courses") {
    const courses = await listCourses(env.DB);
    const out: {
      id: string;
      year: number;
      code: string;
      name: string;
      lectures: { id: string; number: number; title: string }[];
    }[] = [];
    for (const c of courses) {
      const lec = await env.DB.prepare(
        "SELECT id, number, title FROM lectures WHERE course_id = ?1 ORDER BY number",
      )
        .bind(c.id)
        .all<{ id: string; number: number; title: string }>();
      out.push({ ...c, lectures: lec.results ?? [] });
    }
    return { courses: out };
  }
  if (name === "search_content") {
    const q = String(args.q ?? "");
    if (!q) throw new Error("q is required");
    if (q.trim().length < 1) throw new Error("q is required");
    let limit: number | undefined;
    if (args.limit !== undefined) {
      const n = Number(args.limit);
      if (!Number.isFinite(n)) throw new Error("limit must be a number");
      if (n < 1 || n > 50) throw new Error("limit must be 1-50");
      limit = Math.floor(n);
    }
    const hits = await searchContents(env.DB, q, {
      type: args.type ? String(args.type) : undefined,
      course: args.course ? String(args.course) : undefined,
      limit,
    });
    return { count: hits.length, hits };
  }
  if (name === "get_lecture_info") {
    const id = String(args.lecture_id ?? "");
    if (!id) throw new Error("lecture_id is required");
    const r = await resolveLecture(env.DB, id);
    if (r.kind === "missing") {
      throw new Error(
        `lecture not found: ${id}（講義 ID は 2026/CODE/LL 形式。list_courses で一覧を確認できます）`,
      );
    }
    if (r.kind === "course") {
      return {
        course: r.course,
        lecture_count: r.lectures.length,
        lectures: r.lectures,
        hint: "講義 1 件の詳細は lecture_id に 2026/CODE/LL を渡してください",
      };
    }
    return r.row;
  }
  if (name === "get_contents") {
    const id = args.id ? String(args.id) : undefined;
    const lectureId = args.lecture_id ? normalizeLectureId(String(args.lecture_id)) : undefined;
    if (id && lectureId) {
      const row = await getContentById(env.DB, id);
      if (!row) throw new Error(`content not found: ${id}`);
      if (row.lecture_id !== lectureId) {
        throw new Error(
          `id and lecture_id mismatch: ${id} belongs to ${row.lecture_id}, not ${lectureId}`,
        );
      }
      return row;
    }
    if (id) {
      const row = await getContentById(env.DB, id);
      if (!row) throw new Error(`content not found: ${id}`);
      return row;
    }
    if (!lectureId) throw new Error("id or lecture_id is required");
    return { items: await getContentsByLecture(env.DB, lectureId) };
  }
  if (name === "get_slides") {
    const id = normalizeLectureId(String(args.lecture_id ?? ""));
    if (!id) throw new Error("lecture_id is required");
    if (!(await lectureExists(env.DB, id))) {
      throw new Error(
        `lecture not found: ${id}（講義 ID は 2026/CODE/LL 形式。list_courses で一覧を確認できます）`,
      );
    }
    const meta = await getSlidesMeta(env.DB, id);
    const key = meta?.r2_key ?? slidesR2Key(id);
    const obj = await env.SLIDES.head(key);
    if (!obj) {
      throw new Error(`slides not found: ${id}（R2 に ${key} がありません。未アップロードの可能性）`);
    }
    const pdf = {
      lecture_id: id,
      title: meta?.title ?? "",
      r2_key: key,
      size: obj.size,
      uploaded: obj.uploaded.toISOString(),
      download_path: `/api/slides/${id}`,
    };
    if (!meta?.text_status) {
      return {
        ...pdf,
        text_status: "pending",
        page_count: meta?.page_count ?? null,
        pages: [],
        next_page: null,
        message: "このスライドの本文はまだ取り込まれていません（毎日の収集で順に入ります）。PDF は download_path から取得できます",
      };
    }
    if (meta.text_status === "no_text") {
      return {
        ...pdf,
        text_status: "no_text",
        page_count: meta.page_count,
        pages: [],
        next_page: null,
        message: "このスライドには文字が入っていません（画像だけのページ）。内容は PDF を見てください",
      };
    }
    const range = parsePageRange(args.pages, meta.page_count ?? 0);
    const taken = takePages(await getSlidePages(env.DB, meta.id, range), range, MAX_SLIDE_CHARS);
    return {
      ...pdf,
      text_status: "ok",
      page_count: meta.page_count,
      pages: taken.pages,
      next_page: taken.nextPage,
    };
  }
  throw new Error(`unknown tool: ${name}`);
}
