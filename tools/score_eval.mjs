// 打分规则回归评估：直接从油猴脚本抽取真实打分代码，跑本地 951 条真实评论样本
// 用法：node tools/score_eval.mjs [--cases] [--top N] [--save 文件.json] [--diff 基线.json]
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(import.meta.dirname, "..");
const US = path.join(ROOT, "xueqiu-radar", "userscript", "xueqiu-radar-auto.user.js");
const src = fs.readFileSync(US, "utf8");
const START = src.indexOf("  const STOCK_NAMES = {");
const ENDMARK = "  // ══════════════════════════════════════════════════════════════\n  //  持久化";
const END = src.indexOf(ENDMARK);
if (START < 0 || END < 0 || END <= START) throw new Error("无法从脚本中定位打分代码段");
const code = src.slice(START, END) + "\n;globalThis.__score = scoreComment;";
// 评估时注入空的信源作者表（脚本运行期由 GM 存储填充，离线评估不带历史作者）
const ctx = vm.createContext({ console, AUTHOR_HITS: new Map() });
vm.runInContext(code, ctx, { filename: "score-rules.js" });
const scoreComment = ctx.__score;

function loadSamples() {
  const out = [];
  const files = [
    ["data/hashtag_comments.db", "select text,like_count from comments"],
    ["data/xueqiu.db", "select text,like_count from comments"],
  ];
  for (const [f, q] of files) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    const db = new DatabaseSync(p, { readOnly: true });
    for (const r of db.prepare(q).all()) {
      if (r.text) out.push({ text: String(r.text), like: Number(r.like_count) || 0, reply: 0 });
    }
    db.close();
  }
  return out;
}

// 人工构造的「未公开 / 一线信息」样本，用于验证新规则的召回能力
const CASES = [
  ["一手·渠道", "跟华东的经销商聊了下，三季度动销比表观好很多，渠道库存已经降到 20 天，终端没有降价", 0, 0],
  ["一手·供应链", "问了做封装的朋友，某存储厂 8 月开始拉货，交期从 6 周拉到 12 周，报价涨了 15%", 2, 1],
  ["一手·调研", "上周去公司调研，管理层说在手订单已经排到明年 Q2，产能利用率满产，良率爬到 92%", 1, 0],
  ["一手·纪要", "拿到一份小范围交流纪要，明年资本开支指引 40 亿以上，主要用于扩产，市场还没反应", 0, 0],
  ["一手·定点", "产业链确认：新车型二供定点落地，份额 30%，下月量产，尚未公告", 3, 1],
  ["一手·草根", "实地看了下门店，周末客流比上月翻倍，客单价涨了 10 块，店员说下月还要提价", 0, 0],
  ["一手·内部", "内部朋友说这次审厂过了，样品已送样验证，年底前大概率进 B 点", 1, 2],
  ["一手·未披露", "公司还没披露，但招标网已经能看到预中标公示，金额 3.2 亿，占去年营收 12%", 0, 0],
  ["一手·专家", "专家交流提到，四季度排产环比 +20%，稼动率 95%，ASP 还在涨", 0, 0],
  ["一手·验证", "我去核实过了，所谓停产是谣言，产线正常开着，只是切换型号停了两天", 0, 1],
  ["公开·公告", "公司公告：2025 年年度报告，营收 120 亿，同比增长 20%，拟每 10 股派 5 元", 5, 0],
  ["公开·新闻", "看新闻说昨晚降准了，券商研报都在喊利好，估计明天高开", 12, 3],
  ["口水·情绪", "这个票我拿了一年，天天阴跌，真是服了，谁能告诉我什么时候反弹啊", 8, 2],
  ["口水·段子", "必须割，价值投资一般以秒计算，你拿了30分钟太久了", 70, 1],
  ["口水·回复", "回复@某某: 那你说什么逻辑，别跟我说因为最近涨了", 0, 0],
  ["口水·短", "顶", 0, 0],
  ["观点·有结构", "中际旭创明年 800G 出货量预计 300 万只，光模块份额稳居第一，估值只有 20 倍", 4, 1],
  ["观点·无结构", "长期看好这个方向，确定性很高，龙头优势明显，性价比不错", 3, 0],
];

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const THR = Number(arg("--thr", "5"));

function run() {
  const samples = loadSamples();
  const rescueOf = (s) => s.score < THR && s.insight >= 6 && s.tags.includes("insight:lead");
  const scored = samples.map((s) => {
    const r = scoreComment(s.text, s.like, s.reply);
    const x = { ...s, ...r };
    x.eff = rescueOf(x) ? THR : x.score;
    return x;
  });
  const pass = scored.filter((s) => s.eff >= THR);
  const rescued = scored.filter(rescueOf);
  const hist = {};
  for (const s of scored) hist[s.score] = (hist[s.score] || 0) + 1;
  const tagCount = {};
  for (const s of pass) for (const t of s.tags) tagCount[t.split(":")[0]] = (tagCount[t.split(":")[0]] || 0) + 1;

  console.log(`样本 ${scored.length} 条 | 阈值 ${THR} | 通过 ${pass.length} (${(pass.length / scored.length * 100).toFixed(1)}%) | 其中保底捞回 ${rescued.length}`);
  console.log("分数分布 (>=2):", Object.entries(hist).filter(([k]) => +k >= 2).sort((a, b) => +b[0] - +a[0]).map(([k, v]) => `${k}:${v}`).join(" "));
  console.log("命中的标签维:", JSON.stringify(tagCount));

  const topN = Number(arg("--top", "0"));
  if (topN) {
    console.log("\n=== 分数最高的 " + topN + " 条 ===");
    for (const s of [...scored].sort((a, b) => b.score - a.score).slice(0, topN))
      console.log(`[${s.score}] ${s.text.replace(/\n/g, " ").slice(0, 130)} | ${s.tags.join(";")}`);
  }

  const save = arg("--save");
  if (save) {
    fs.writeFileSync(save, JSON.stringify({
      threshold: THR,
      scores: Object.fromEntries(scored.map((s, i) => [i, s.score])),
      tags: Object.fromEntries(scored.map((s, i) => [i, s.tags])),
      texts: scored.map((s) => s.text),
    }), "utf8");
    console.log("已保存基线快照:", save);
  }

  const diff = arg("--diff");
  if (diff && fs.existsSync(diff)) {
    const b = JSON.parse(fs.readFileSync(diff, "utf8"));
    const up = scored.map((s, i) => ({ s, old: b.scores[i] ?? -100 }))
      .filter((x) => x.old < b.threshold && x.s.score >= THR);
    const down = scored.map((s, i) => ({ s, old: b.scores[i] ?? -100 }))
      .filter((x) => x.old >= b.threshold && x.s.score < THR);
    console.log(`\n=== 对比基线 (${diff}) ===\n新捞回 ${up.length} 条 | 新落选 ${down.length} 条`);
    const show = (arr, label) => {
      const n = Number(arg("--show", "12"));
      console.log(`--- ${label}（最多 ${n} 条）---`);
      for (const { s, old } of arr.slice(0, n))
        console.log(`[${old}→${s.score}] ${s.text.replace(/\n/g, " ").slice(0, 150)} | ${s.tags.join(";")}`);
    };
    show(up.sort((a, b) => b.s.score - a.s.score), "新捞回");
    show(down.sort((a, b) => a.s.score - b.s.score), "新落选");
  }

  if (argv.includes("--cases")) {
    console.log("\n=== 构造用例 ===");
    for (const [name, text, like, reply] of CASES) {
      const r = scoreComment(text, like, reply);
      const rescued = rescueOf(r);
      const eff = rescued ? THR : r.score;
      console.log(`[${String(r.score).padStart(3)}] ${name.padEnd(12)} ${eff >= THR ? "✓" : "·"}${rescued ? "(保底)" : "     "} insight=${r.insight} ${r.tags.join(";")}`);
    }
  }
}
run();
