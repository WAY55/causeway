/**
 * 更新公告：从 GitHub Releases 拉取并整理成「新功能 / 修复 / 优化」三段。
 *
 * 约定每份 release 正文只写这三段，每点一行列表：
 *
 *   ## 新功能
 *   - ...
 *   ## 修复
 *   - ...
 *   ## 优化
 *   - ...
 *
 * 其它小节（安装、说明、已知限制…）不进公告；旧版本 release 里的
 * 「新增功能 / 变更」等标题做兼容映射，折行的长条目合并成一行。
 */

export interface AnnouncementSections {
  added: string[];
  fixed: string[];
  improved: string[];
}

export interface Announcement {
  version: string;
  name: string;
  url: string;
  publishedAt: string;
  sections: AnnouncementSections;
}

export const RELEASES_API =
  "https://api.github.com/repos/WAY55/causeway/releases?per_page=30";

const CACHE_KEY = "causeway.announcements.v1";
/** 缓存多久内不再请求 GitHub（未认证接口限 60 次/小时，启动时不必每次都打） */
const CACHE_TTL = 10 * 60 * 1000;

type SectionKey = keyof AnnouncementSections;

interface Cache {
  fetchedAt: number;
  releases: Announcement[];
}

let memory: Cache | null = null;

export function normalizeVersion(value: string): string {
  return value.trim().replace(/^[vV]/, "");
}

function versionParts(version: string): number[] {
  return version.split(".").map((part) => {
    const match = /^\d+/.exec(part.trim());
    return match ? Number(match[0]) : 0;
  });
}

export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/** 二级标题 → 公告分段；返回 null 表示这一节不进公告 */
function headingSection(title: string): SectionKey | null {
  const text = title.replace(/[*_`]/g, "").trim();
  if (/^(新功能|新增功能|新增|功能)/.test(text)) return "added";
  if (/^(修复|问题修复|Bug\s*修复)/i.test(text)) return "fixed";
  if (/^(优化|改进|变更|调整|性能)/.test(text)) return "improved";
  return null;
}

/** 去掉行内 Markdown 标记，并把多行折行压成一行 */
function plainText(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** 把一份 release 正文解析成三段条目 */
export function parseSections(body: string): AnnouncementSections {
  const result: AnnouncementSections = { added: [], fixed: [], improved: [] };
  const lines = (body ?? "").replace(/\r\n?/g, "\n").split("\n");
  let current: SectionKey | null = null;
  let item: string | null = null;

  const flush = () => {
    if (!current || !item) {
      item = null;
      return;
    }
    const text = plainText(item);
    if (text) result[current].push(text);
    item = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      const mapped = headingSection(heading[2]);
      if (mapped) current = mapped;
      else if (level <= 2) current = null; // 其它二级小节（安装/说明…）整节跳过
      // 三级子标题属于当前小节（旧公告里的「### 主机导出」），不打断
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    if (/^(-{3,}|\*{3,}|>)/.test(line)) {
      flush();
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      if (current) item = bullet[1];
      continue;
    }
    // 普通段落 / 续行：只拼进当前条目，不单独成条
    if (item !== null && current) item += ` ${line}`;
  }
  flush();
  return result;
}

function hasItems(sections: AnnouncementSections): boolean {
  return sections.added.length + sections.fixed.length + sections.improved.length > 0;
}

function sanitizeSections(value: unknown): AnnouncementSections {
  const empty: AnnouncementSections = { added: [], fixed: [], improved: [] };
  if (!value || typeof value !== "object") return empty;
  const source = value as Partial<Record<SectionKey, unknown>>;
  const list = (input: unknown): string[] =>
    Array.isArray(input)
      ? input.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  return {
    added: list(source.added),
    fixed: list(source.fixed),
    improved: list(source.improved),
  };
}

/** 解析 GitHub releases 接口返回值（也用于恢复缓存） */
export function parseReleases(raw: unknown): Announcement[] {
  if (!Array.isArray(raw)) return [];
  const releases: Announcement[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const source = item as Record<string, unknown>;
    if (source.draft === true || source.prerelease === true) continue;
    // 缓存里直接是 Announcement 形状；接口返回里有 tag_name/body
    if (typeof source.version === "string" && source.sections) {
      const version = normalizeVersion(source.version);
      const sections = sanitizeSections(source.sections);
      if (!version || !hasItems(sections)) continue;
      releases.push({
        version,
        name: typeof source.name === "string" ? source.name : `Causeway ${version}`,
        url: typeof source.url === "string" ? source.url : "",
        publishedAt: typeof source.publishedAt === "string" ? source.publishedAt : "",
        sections,
      });
      continue;
    }
    if (typeof source.tag_name !== "string") continue;
    const version = normalizeVersion(source.tag_name);
    if (!version) continue;
    const sections = parseSections(typeof source.body === "string" ? source.body : "");
    if (!hasItems(sections)) continue;
    releases.push({
      version,
      name: typeof source.name === "string" && source.name.trim() ? source.name.trim() : `Causeway ${version}`,
      url: typeof source.html_url === "string" ? source.html_url : "",
      publishedAt: typeof source.published_at === "string" ? source.published_at : "",
      sections,
    });
  }
  releases.sort((a, b) => compareVersions(b.version, a.version));
  return releases;
}

function readCache(): Cache | null {
  if (memory) return memory;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Cache>;
    const releases = parseReleases(parsed.releases);
    if (!Array.isArray(parsed.releases) || releases.length === 0) return null;
    memory = {
      fetchedAt: typeof parsed.fetchedAt === "number" && Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : 0,
      releases,
    };
    return memory;
  } catch {
    return null;
  }
}

function writeCache(releases: Announcement[]): void {
  memory = { fetchedAt: Date.now(), releases };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(memory));
  } catch {
    /* localStorage 不可用时就只放内存 */
  }
}

/** 已缓存的上一次结果；没有缓存返回 null（用于帮助窗口先秒开展示） */
export function cachedAnnouncements(): Announcement[] | null {
  return readCache()?.releases ?? null;
}

/**
 * 拉取更新公告。有未过期缓存直接返回；网络失败时退回旧缓存，
 * 连缓存都没有才抛错（自动弹窗会静默忽略，帮助窗口显示重试）。
 */
export async function fetchAnnouncements(
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<Announcement[]> {
  const { force = false, timeoutMs = 8000 } = options;
  const cache = readCache();
  if (!force && cache && Date.now() - cache.fetchedAt < CACHE_TTL) return cache.releases;

  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(RELEASES_API, {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
        cache: "no-store",
      });
    } finally {
      window.clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`GitHub 返回 HTTP ${response.status}`);
    const raw: unknown = await response.json();
    const releases = parseReleases(raw);
    writeCache(releases);
    return releases;
  } catch (error) {
    if (cache) return cache.releases;
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("请求 GitHub 超时");
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}
