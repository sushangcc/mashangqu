/*
 * 码上取 —— 短信解析器（浏览器版）
 *
 * 由 lib/parser.js 自动生成，请勿直接编辑。
 * 转换脚本：tools/build-parser-web.mjs
 *
 * 与原版的唯一差别：
 *   去掉了 export，改为挂载到 window.MSQParser。
 *   原因：App 走 file:// 加载，普通 script 里的 import() 会被 CORS 拦。
 */
(function () {
'use strict';

/**
 * 中文快递短信解析器
 *
 * 设计目标：从任意快递 / 社区团购短信里稳定抽出四样东西
 *   取件码 code、门店 store、快递单号 tracking、快递公司 carrier
 *
 * 相比早期版本的关键改进：
 *   门店识别不再只依赖「动词 + 门店」这一种语序。
 *   实际短信里有两种常见写法：
 *     A. 包裹已到阳光花园驿站，取件码 1234      （动词在前）
 *     B. 幸福路12号快递驿站 幸福路12号 取件码 4-3-7520   （门店在前）
 *   早期只处理 A，B 会得到空门店。现在两条路都走。
 */

/* ---------- 词表 ---------- */

const CARRIERS = [
  ['中通', /中通/],
  ['圆通', /圆通/],
  ['申通', /申通/],
  ['韵达', /韵达/],
  ['顺丰', /顺丰/],
  ['京东', /京东/],
  ['邮政EMS', /邮政|EMS/i],
  ['极兔', /极兔/],
  ['德邦', /德邦/],
  ['丹鸟', /丹鸟/],
  ['菜鸟', /菜鸟/],
  ['丰巢', /丰巢/],
  ['天猫', /天猫/],
  ['盒马', /盒马/],
  ['苏宁', /苏宁/],
  ['多多买菜', /多多买菜/],
  ['多多代收点', /多多代收点/],
  ['美团优选', /美团优选/],
  ['淘菜菜', /淘菜菜/],
  ['拼多多', /拼多多/],
];

const PREFIX_CARRIER = {
  YT: '圆通',
  SF: '顺丰',
  JD: '京东',
  ST: '申通',
  ZT: '中通',
  JT: '极兔',
  YD: '韵达',
  DB: '德邦',
  DP: '德邦',
  HT: '百世',
};

/*
 * 门店类型词。长词在前，保证「快递超市」不被「超市」抢先，
 * 「快递柜」不被「快递」抢先。
 */
const STORE_KINDS = [
  '快递超市', '快递站', '快递柜', '丰巢柜', '自提点', '服务点',
  '便利店', '营业部', '驿站', '门店', '超市', '快递',
];
const STORE_KIND_ALT = STORE_KINDS.join('|');

/*
 * 门店前的动词。
 * 长的在前（已到达 要先于 已到 命中，否则「已到达XX」只能吃到「达」之后）。
 * 单字「到 / 在 / 至」放最后，用来覆盖「凭1-7-3351到阳光花园菜鸟驿站」这种写法。
 */
const STORE_VERBS = [
  '已到达', '已送达', '已入柜', '已放入', '已到', '到达', '入柜', '到货',
  '投放至', '投放', '放在', '放至', '送至', '送往', '派送至', '派送',
  '寄存在', '暂存于', '暂存', '到', '在', '至',
];
const STORE_VERB_ALT = STORE_VERBS.join('|');

/* 段内分隔：遇到这些字符就不再向前 / 向后扩 */
const SEG_SPLIT_RE = /[\s，。；;！!？?、\n\r]/;

/*
 * 纯品牌名。这类词单独出现时说明是短信签名，不是取件地点。
 * 不含「菜鸟驿站」「丰巢快递柜」—— 那些是真实门店类型，要保留。
 */
const BRAND_ONLY_RE = /^(?:菜鸟|丰巢|中通|圆通|申通|韵达|顺丰|邮政|EMS|京东|极兔|德邦|天天|百世|宅急送|苏宁|丹鸟|优速|速尔|全峰|国通|中通快递|圆通快递|申通快递|韵达快递|顺丰速运)$/i;

/*
 * 短信签名 → 驿站类型。
 * 签名只说「谁发的」，但能推断去哪儿取：菜鸟发的多半是菜鸟驿站。
 * 纯快递公司（中通、顺丰）发的说明不了取件点，不映射，留空让用户补。
 */
const SIGNATURE_STORE_MAP = {
  '菜鸟': '菜鸟驿站',
  '菜鸟驿站': '菜鸟驿站',
  '丰巢': '丰巢快递柜',
  '丰巢柜': '丰巢快递柜',
  '丰巢快递柜': '丰巢快递柜',
  '多多代收点': '多多代收点',
  '多多买菜': '多多代收点',
};

/* ---------- 取件码 ---------- */

/*
 * 取件码按可信度依次尝试：
 *   1. 带明确关键词（取件码 / 提货码 …）
 *   2. 「凭 X 到 / 去 / 取件」—— 新式短信把货架码放在「凭」后面
 *   3. 「取尾号 N」—— 最后兜底
 */
const CODE_PATTERNS = [
  /(?:取件码|取货码|提货码|取件密码|取件编号|取件码为)[:：为是]?\s*([0-9A-Za-z][0-9A-Za-z\-]{2,11})/,
  /凭\s*([0-9A-Za-z][0-9A-Za-z\-]{2,11})\s*(?=到|去|至|取件)/,
  /取尾号\s*([0-9A-Za-z]{2,8})/,
];

/* 判断某行是否带取件码信号（切块用） */
function hasCodeSignal(line) {
  const s = String(line || '');
  return CODE_PATTERNS.some((re) => re.test(s));
}

/* ---------- 单号 ---------- */

const TRACKING_LABELED_RE = /(?:快递单号|运单号|单号)[:：为]?\s*([A-Za-z0-9]{10,22})/;
/* 裸单号：两字母 + 9~16 位数字，或 12~15 位纯数字 */
const TRACKING_BARE_RE = /(?<![A-Za-z0-9])([A-Za-z]{2}\d{9,16}|\d{12,15})(?![A-Za-z0-9])/;

/* ---------- 工具 ---------- */

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 门店名清洗。
 * 括号连同符号一起去掉但保留内部文字：
 *   「菜鸟驿站(北门店)」→「菜鸟驿站北门店」
 * 末尾的「快递」去掉：「到xx快递取尾号」里的「快递」不是门店名的一部分。
 */
function cleanStore(s) {
  if (!s) return '';
  return String(s)
    .replace(/[【】\[\]（）()]/g, '')
    .replace(/\s/g, '')
    .replace(/[，。；;！!、]+$/g, '')
    .replace(/快递$/g, '')
    .trim();
}

/**
 * 候选门店名是否明显不是门店。
 * 用来挡掉「您的圆通快递」「韵达快递465822191757520」这类误匹配。
 */
function isBadStore(s) {
  if (!s || s.length < 2) return true;
  if (/\d{8,}/.test(s)) return true;                        // 长数字串 = 单号
  if (BRAND_ONLY_RE.test(s)) return true;                   // 纯品牌名
  if (/^(?:您|我|他|她|它|这|那|该|本|其|请|已|将|把|你)/.test(s)) return true;
  return false;
}

function parseTime(v) {
  if (!v) return new Date();
  if (typeof v === 'number') return new Date(v);
  const s = String(v).trim();
  if (/^\d{10,13}$/.test(s)) return new Date(Number(s) * (/^\d{10}$/.test(s) ? 1000 : 1));
  const d = new Date(s);
  return isNaN(d.getTime()) ? new Date() : d;
}

/* ---------- 门店识别 ---------- */

/**
 * 策略 1：方括号里的门店。
 * 「已到达【阳光花园5栋菜鸟驿站】」—— 括号内是完整门店名，最干净。
 * 签名已在前面剥掉，这里见到的都是正文里的括号。
 */
function storeFromBrackets(body) {
  let best = '';
  const re = /[【\[]([^】\]]{1,30})[】\]]/g;
  let m;
  while ((m = re.exec(body))) {
    const inner = m[1];
    if (!new RegExp(STORE_KIND_ALT).test(inner)) continue;
    const c = cleanStore(inner);
    if (c && !isBadStore(c) && c.length > best.length) best = c;
  }
  return best;
}

/**
 * 策略 2：动词 + 门店。
 * 「已到阳光花园驿站」「已到达 城东快递超市」「凭1-7-3351到阳光花园菜鸟驿站」
 * 非贪婪匹配，遇到第一个门店类型词就收，这样「蓝湾天猫超市自提点」
 * 会得到「蓝湾天猫超市」而不是整串。
 */
function storeAfterVerb(body) {
  const re = new RegExp(
    '(?:' + STORE_VERB_ALT + ')(?:了|至|在)?\\s*[【\\[]?([^，。；;！!\\n【\\]\\[]{1,26}?)(' + STORE_KIND_ALT + ')'
  );
  const m = body.match(re);
  if (!m) return '';
  const c = cleanStore(m[1] + m[2]);
  return isBadStore(c) ? '' : c;
}

/** 策略 3：整行就是一个门店名（订单详情页常见） */
const STORE_LINE_RE = new RegExp(
  '^[【\\[]?(?:[\\u4e00-\\u9fa5A-Za-z0-9·・\\-]{1,20})?(?:' + STORE_KIND_ALT + ')(?:[（(][^）)]{1,20}[）)])?$'
);

function storeFromLine(body) {
  for (const line of body.split(/\r?\n/)) {
    const ln = line.trim();
    if (!ln) continue;
    if (!STORE_LINE_RE.test(ln)) continue;
    const c = cleanStore(ln);
    if (c && !isBadStore(c)) return c;
  }
  return '';
}

/**
 * 策略 4：门店在前。
 * 「幸福路12号快递驿站 幸福路12号 电话 取件码4-3-7520」
 * 做法：按标点/空白切段，每段里找门店类型词，
 * 从它向前回溯到段首或动词，得到门店名。
 *
 * 这条是早期版本缺失的，也是「门店识别不到」的主因。
 */
function storeByExpand(body) {
  const found = [];

  for (const seg of body.split(SEG_SPLIT_RE)) {
    const s = seg.trim();
    if (!s) continue;

    const kindRe = new RegExp(STORE_KIND_ALT, 'g');
    let m;
    while ((m = kindRe.exec(s))) {
      // 向前回溯到段首或「动词/分隔」处
      let start = m.index;
      while (start > 0) {
        const prev = s.slice(start - 1, start);
        if (SEG_SPLIT_RE.test(prev)) break;
        // 遇到动词单字就停，避免把「凭1-7-3351到」吃进门店名
        if (/[到在至放送投派已请凭为是有把将]/.test(prev)) break;
        start -= 1;
      }
      const raw = s.slice(start, m.index + m[0].length);
      const c = cleanStore(raw);
      if (c && !isBadStore(c)) found.push(c);
    }
  }

  if (!found.length) return '';
  // 取最长的：通常是信息最完整的那个门店名
  found.sort((a, b) => b.length - a.length);
  return found[0];
}

/** 汇总门店识别：按可信度依次尝试，最后退回签名映射 */
function extractStore(body, platform) {
  const s1 = storeFromBrackets(body);
  if (s1) return s1;

  const s2 = storeAfterVerb(body);
  if (s2) return s2;

  const s3 = storeFromLine(body);
  if (s3) return s3;

  const s4 = storeByExpand(body);
  if (s4) return s4;

  /*
   * 退回签名：
   *   签名本身带门店类型词（【幸福路12号快递驿站】）→ 直接当门店用，
   *   这比映射成「快递」这种泛称有用。
   *   纯品牌签名（【菜鸟】）→ 走映射表得到「菜鸟驿站」。
   */
  if (platform && new RegExp(STORE_KIND_ALT).test(platform)) {
    const c = cleanStore(platform);
    if (c && !isBadStore(c) && c.length > 2) return c;
  }

  return SIGNATURE_STORE_MAP[platform] || '';
}

/* ---------- 自定义规则（教学） ---------- */

const CODE_CHAR = '[0-9A-Za-z][0-9A-Za-z\\-]{1,14}';

/**
 * 从教学样本生成一条识别规则。
 *
 * 取件码：记录它前后的 1 个锚点字符，用来在同类短信里定位。
 * 门店：
 *   门店名出现在原文里 → 记录前后锚点，下次按锚点夹逼提取
 *   门店名不在原文里   → 记为固定值（用户手动补的店名）
 *
 * @param {string} sample 原始短信
 * @param {string} code 用户标注的取件码
 * @param {string} [store] 用户标注的门店
 * @returns {{codeBefore,codeAfter,storeBefore,storeAfter,storeValue}|null}
 */
function buildCustomRule(sample, code, store) {
  if (!sample || !code) return null;
  const s = String(sample);
  const c = String(code).trim();
  const idx = s.indexOf(c);
  if (idx < 0) return null;

  const before = s.slice(0, idx);
  const after = s.slice(idx + c.length);
  const codeBefore = (before.match(/(\S)$/) || [])[1] || '';
  const codeAfter = (after.match(/^(\S)/) || [])[1] || '';
  if (!codeBefore && !codeAfter) return null;

  let storeBefore = '';
  let storeAfter = '';
  let storeValue = '';

  if (store) {
    const sv = String(store).trim();
    if (sv) {
      const sidx = s.indexOf(sv);
      if (sidx >= 0) {
        const sb = s.slice(0, sidx);
        const sa = s.slice(sidx + sv.length);
        storeBefore = (sb.match(/(\S)$/) || [])[1] || '';
        storeAfter = (sa.match(/^(\S)/) || [])[1] || '';
      } else {
        // 门店是用户补的，原文没有 → 按固定值记住
        storeValue = sv;
      }
    }
  }

  return { codeBefore, codeAfter, storeBefore, storeAfter, storeValue };
}

/**
 * 用自定义规则从文本里提取取件码与门店。
 * 取件码：前后锚点夹逼；单锚点也支持（门店/码在句首句尾时只有一个锚点）。
 */
function applyCustomRules(text, rules) {
  if (!text || !Array.isArray(rules) || rules.length === 0) return null;
  const t = String(text);

  for (const rule of rules) {
    let code = '';
    if (rule.codeBefore || rule.codeAfter) {
      const pat =
        (rule.codeBefore ? escapeRegExp(rule.codeBefore) : '') +
        '(' + CODE_CHAR + ')' +
        (rule.codeAfter ? escapeRegExp(rule.codeAfter) : '');
      const m = t.match(new RegExp(pat));
      if (m) code = m[1];
    }
    if (!code) continue;

    let store = rule.storeValue || '';
    if (!store && (rule.storeBefore || rule.storeAfter)) {
      const body = '([^，。；;！!\\n]{1,24}?)';
      let pat;
      if (rule.storeBefore && rule.storeAfter) {
        pat = escapeRegExp(rule.storeBefore) + body + escapeRegExp(rule.storeAfter);
      } else if (rule.storeBefore) {
        pat = escapeRegExp(rule.storeBefore) + '([^，。；;！!\\n]{1,24})';
      } else {
        pat = body + escapeRegExp(rule.storeAfter);
      }
      const sm = t.match(new RegExp(pat));
      if (sm) {
        let cand = sm[1].trim();
        // 只有后锚点：捕获的是锚点前的一整段，取最后一段更像门店名
        if (!rule.storeBefore && rule.storeAfter) {
          const parts = cand.split(/\s+/);
          if (parts.length > 1) cand = parts[parts.length - 1];
        }
        store = cleanStore(cand);
      }
    }

    return { code, store, ruleId: rule.id };
  }
  return null;
}

/* ---------- 主解析 ---------- */

/**
 * 解析一条快递短信。
 *
 * @param {string} text 短信正文
 * @param {{from?:string,time?:string|number}} [meta] 发送方 / 时间
 * @param {Array} [rules] 自定义识别规则
 * @returns {{ok:boolean,raw:string,reason?:string,platform?:string,code?:string,
 *            store?:string,carrier?:string,tracking?:string,arrivedAt?:string,ruleId?:string}}
 */
function parseSms(text, meta = {}, rules = null) {
  const result = { ok: false, raw: text || '' };
  if (!text || typeof text !== 'string' || !text.trim()) {
    result.reason = '短信内容为空';
    return result;
  }

  const full = text.trim();

  /*
   * 签名与正文分开。
   * 签名（【菜鸟驿站】）是发送方，不是取件地点；
   * 剥掉它再找门店，能避免把签名误认成门店。
   */
  const tag = full.match(/^【([^】]{1,20})】/);
  const platform = tag ? tag[1] : (meta.from ? String(meta.from).trim().slice(0, 20) : '');
  const body = tag ? full.slice(tag[0].length).trim() : full;
  result.platform = platform;

  /* ---- 取件码 ---- */
  let code = '';
  for (const re of CODE_PATTERNS) {
    const m = full.match(re);
    if (m) { code = m[1]; break; }
  }

  /* 自定义规则：内置认不出码时兜底，认得出时只补门店 */
  let customHit = null;
  if (rules && rules.length) {
    customHit = applyCustomRules(full, rules);
    if (customHit && !code) {
      code = customHit.code;
      result.ruleId = customHit.ruleId;
    }
  }

  if (!code) {
    result.reason = '未识别到取件码';
    return result;
  }
  result.code = code.replace(/-+$/, '');

  /* ---- 单号 ---- */
  let tracking = '';
  const tl = full.match(TRACKING_LABELED_RE);
  if (tl) tracking = tl[1];
  if (!tracking) {
    const tb = full.match(TRACKING_BARE_RE);
    if (tb) tracking = tb[1];
  }
  result.tracking = tracking;

  /* ---- 门店 ---- */
  let store = extractStore(body, platform);
  if (!store && customHit && customHit.store) store = customHit.store;
  result.store = store;

  /*
   * ---- 快递公司 ----
   * 顺序：正文明确声明 > 单号前缀。
   * 匹配前先剔除门店名：「云栖丰巢柜」含「丰巢」，
   * 不剔除的话顺丰件会被判成丰巢。
   */
  let carrier = '';
  const textNoStore = store ? full.split(store).join(' ') : full;
  for (const [name, re] of CARRIERS) {
    if (re.test(textNoStore)) { carrier = name; break; }
  }
  if (!carrier && tracking) {
    const p = tracking.match(/^([A-Za-z]{2})/);
    if (p && PREFIX_CARRIER[p[1].toUpperCase()]) carrier = PREFIX_CARRIER[p[1].toUpperCase()];
  }
  result.carrier = carrier;

  result.arrivedAt = parseTime(meta.time).toISOString();
  result.ok = true;
  return result;
}

/* ---------- 多行切块 ---------- */

/** 辅助行：单号 / 门店 / 提示语，属于某个包裹但不含取件码 */
function isHelperLine(line) {
  const t = String(line || '').trim();
  if (!t) return false;
  if (/(?:快递单号|运单号|单号)/.test(t)) return true;
  if (STORE_LINE_RE.test(t)) return true;
  if (/(?:驿站|快递柜|丰巢|自提点|服务点|便利店|营业部|快递超市)/.test(t) && t.length <= 30) return true;
  if (/(?:请及时|请尽快|尽快取|逾期|超时|已送达|已到达|待取件|派送中|已签收)/.test(t)) return true;
  return false;
}

/**
 * 把粘贴的文本切成「包裹条目」。
 *
 * 三种输入形态：
 *   每行一条短信            → 一行一条
 *   一个包裹跨多行          → 按块聚合
 *   整段只有一个取件码      → 整体一条
 */
function splitBlocks(text) {
  if (!text) return [];
  const raw = String(text).replace(/\r\n?/g, '\n').trim();
  if (!raw) return [];

  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  if (lines.length === 1) return [lines[0]];

  const hasCode = lines.map((l) => hasCodeSignal(l));
  const codeLineCount = hasCode.filter(Boolean).length;

  // 每行都能独立识别 → 多条短信
  if (codeLineCount === lines.length) return lines;
  // 只有一个取件码 → 一个包裹的多行描述
  if (codeLineCount === 1) return [raw];

  // 部分行带码 → 以带码行为锚点，向上下吸收辅助行
  const blocks = [];
  let cur = [];
  let curHasCode = false;
  let curHasStore = false;
  let curHasTracking = false;

  const flush = () => {
    if (cur.length) blocks.push(cur.join('\n'));
    cur = [];
    curHasCode = false;
    curHasStore = false;
    curHasTracking = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];

    // 已拿到码又遇到新的门店行 → 下一组开始
    if (cur.length && curHasCode && curHasStore && STORE_LINE_RE.test(ln)) flush();

    // 码之前的辅助行（门店名）只有当前块还没码时才吸收
    if (!curHasCode && isHelperLine(ln)) {
      if (STORE_LINE_RE.test(ln)) {
        if (curHasStore) flush();
        curHasStore = true;
      }
      cur.push(ln);
      continue;
    }

    cur.push(ln);
    if (hasCodeSignal(ln)) curHasCode = true;
    if (/(?:快递单号|运单号|单号)/.test(ln)) curHasTracking = true;

    // 码之后吸收紧邻的辅助行
    if (curHasCode) {
      while (i + 1 < lines.length && !hasCodeSignal(lines[i + 1])) {
        const nxt = lines[i + 1];
        const isStore = STORE_LINE_RE.test(nxt);
        if (isStore && curHasStore) break;
        if (curHasTracking && isStore) break;
        if (!isHelperLine(nxt)) break;
        i += 1;
        cur.push(nxt);
        if (isStore) curHasStore = true;
        if (/(?:快递单号|运单号|单号)/.test(nxt)) curHasTracking = true;
        if (curHasStore && curHasTracking) break;
      }
      flush();
    }
  }
  flush();

  return blocks.length ? blocks : lines;
}

/**
 * 批量解析。
 * @param {string} text 一条或多条短信，或订单详情页的多行文本
 * @param {Array} [rules] 自定义识别规则
 */
function parseTextLines(text, rules = null) {
  if (!text) return [];
  const blocks = splitBlocks(text);
  return blocks.map((block, i) => ({ ...parseSms(block, {}, rules), line: block, index: i }));
}

// 暴露给 app.js 使用
window.MSQParser = {
  buildCustomRule,
  applyCustomRules,
  parseSms,
  splitBlocks,
  parseTextLines,
};
})();
