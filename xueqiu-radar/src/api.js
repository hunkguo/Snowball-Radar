// 与 Worker 后端交互的轻量封装

// 统一超时：网络挂起时不能让前端 loading 一直转或让标记请求无限等待。
// 20 秒足够 D1 全表类操作（清空已读/收藏）；超时后抛错，调用方按失败处理。
const REQ_TIMEOUT_MS = 20000;

// 所有请求走这一条路径：超时控制 + 统一错误文案 + JSON 编解码
async function request(url, method = "GET", body = null) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  let r;
  try {
    r = await fetch(url, {
      method,
      headers: body != null ? { "content-type": "application/json" } : undefined,
      body: body != null ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error(`请求失败 ${r.status}: ${await r.text()}`);
  return r.json();
}

export async function fetchRounds() {
  const data = await request("/api/rounds?limit=200");
  return data.rounds || [];
}

// 拉取一批线索（滚动加载：offset/limit 追加 + 服务端筛选 + 排序）
// params: { stock, q, min, order, sort, section, favorite, unread, limit, offset }
//   sort: "ts"(默认，按时间) | "jev"(按 Jev 价值分降序)
//   section: ""(全部) | "recommend"(推荐) | "hot"(热门) | "follow"(关注) | "topic"(热点话题)
//   favorite:true = 只看收藏（服务端按 favorites 表过滤，此时自动忽略 unread）
//   unread:true   = 只看未读（服务端按 reads 表过滤；默认阅读模式开启）
// 注意 offset 语义随 unread 变化：
//   unread=false：数据集稳定（全部线索），offset = 已加载条数。
//   unread=true ：数据集是「当前未读集」，用户标已读会让它缩小；调用方须传
//                 「已加载条目中仍为未读的数量」作 offset，才不会错位漏条。
// 返回: { clues, total, unread_total, read_total, fav_total, has_more, limit, offset }
export async function fetchCluesPage(params = {}) {
  const p = new URLSearchParams();
  if (params.stock) p.set("stock", params.stock);
  if (params.q) p.set("q", params.q);
  if (params.min != null) p.set("min", String(params.min));
  if (params.order) p.set("order", params.order);
  if (params.sort) p.set("sort", params.sort);
  if (params.section) p.set("section", params.section);
  if (params.favorite) p.set("favorite", "1");
  if (params.unread) p.set("unread", "1");
  if (params.round) p.set("round", params.round);
  if (params.limit != null) p.set("limit", String(params.limit));
  if (params.offset != null) p.set("offset", String(params.offset));
  const data = await request("/api/clues?" + p.toString());
  return {
    clues: data.clues || [],
    total: data.total || 0,
    unread_total: data.unread_total || 0,
    read_total: data.read_total || 0,
    fav_total: data.fav_total || 0,
    last_update: data.last_update || 0,
    has_more: !!data.has_more,
    limit: data.limit || 50,
    offset: data.offset || 0,
  };
}

// 已读状态（跨设备共享，存服务端）
export async function fetchReadIds() {
  const data = await request("/api/reads");
  return { ids: data.ids || [], total: data.total || 0 };
}

// ids: 字符串数组；method=POST 标记，DELETE 取消
function postReads(ids, method) {
  return request("/api/reads", method, { ids: ids.map(String) });
}
export function markRead(ids) { return postReads(ids, "POST"); }
export function unmarkRead(ids) { return postReads(ids, "DELETE"); }

// 清除全部已读（保留兼容入口）
export function clearAllReads() {
  return request("/api/reads", "DELETE", { all: true });
}

// 收藏状态（跨设备共享，存服务端 D1，与已读同构）
export async function fetchFavoriteIds() {
  const data = await request("/api/favorites");
  return { ids: data.ids || [], total: data.total || 0 };
}

function postFavorites(ids, method) {
  return request("/api/favorites", method, { ids: ids.map(String) });
}
export function markFavorite(ids) { return postFavorites(ids, "POST"); }
export function unmarkFavorite(ids) { return postFavorites(ids, "DELETE"); }

export function clearAllFavorites() {
  return request("/api/favorites", "DELETE", { all: true });
}

// 按资讯日期清除近 days 天的已读标记（恢复为未读），返回 { cleared }
export function clearReadsSince(days) {
  return request("/api/reads", "DELETE", { days });
}
