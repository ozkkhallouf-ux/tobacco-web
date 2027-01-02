// محرك توزيع نشرة الأسعار: ترتيب المبيعات + توزيع المساحات على ثلاثة أعمدة.
//
// منطق نقي بلا DOM ولا شبكة، يستعمله القالب المشترك (src/price-list-template.js) في
// كل المسارات: معاينة الموقع وتصديره، والنشرات المنشورة (scripts/generate-*.mjs).
// القياس يأتي من المستدعي (`measure`)، فالمحرك لا يخمّن ارتفاعاً.
(function initOzkBulletinLayout(root) {
  "use strict";

  const COLUMN_COUNT = 3;

  // ===== ترتيب المبيعات =====
  //
  // المقياس: صافي المبيع بالعبوة الكاملة = (بيع − مرتجع) ÷ عامل الوحدة الثانية.
  // الكروز والعلبة والقطعة والكف لا تُجمع مباشرة؛ العبوة الكاملة (كرتونة/شرحة/طرد)
  // هي القاسم المشترك الوحيد الذي يوفّره معامل التحويل الحقيقي لكل صنف.
  // صنف بلا معامل تحويل (1 أو أقل) لا يُعرف حجم عبوته فلا يُقارن بغيره: يُرتَّب بعد
  // الأصناف القابلة للمقارنة وقبل عديمة المبيع، ولا يدخل مجموع مجموعته.
  const NO_SALES = Object.freeze({ packs: 0, loose: 0 });

  function cleanGuid(value) {
    return String(value || "").trim().toLowerCase();
  }

  function salesScoreOfRow(row) {
    const net = (Number(row?.saleQty) || 0) - (Number(row?.returnQty) || 0);
    if (!(net > 0)) return NO_SALES;
    const factor = Number(row?.unit2Factor) || 0;
    return factor > 1 ? { packs: net / factor, loose: 0 } : { packs: 0, loose: net };
  }

  // فهرس {itemGuid → {packs, loose}} من تقرير ameen_item_sales (ناشر الإداري، آخر 30 يوماً).
  // تقرير غائب أو بلا بنود ⇒ null: «لا بيانات مبيعات» حالة صريحة، لا مبيعات صفرية.
  function buildSalesIndex(report) {
    const rows = Array.isArray(report?.items) ? report.items : null;
    if (!rows || !rows.length) return null;
    const byGuid = new Map();
    for (const row of rows) {
      const guid = cleanGuid(row?.itemGuid);
      if (guid) byGuid.set(guid, addScores(byGuid.get(guid), salesScoreOfRow(row)));
    }
    return byGuid.size ? { byGuid, summary: report.summary || {} } : null;
  }

  function addScores(a, b) {
    return { packs: (a?.packs || 0) + (b?.packs || 0), loose: (a?.loose || 0) + (b?.loose || 0) };
  }

  // السطر المدموج في النشرة («مزايا مشكل») يحمل مبيع كل أصنافه، كلٌّ مرة واحدة.
  function salesScoreForGuids(index, guids) {
    let total = NO_SALES;
    for (const guid of new Set((guids || []).map(cleanGuid).filter(Boolean))) {
      total = addScores(total, index?.byGuid.get(guid));
    }
    return total;
  }

  function salesTier(score) {
    if (score.packs > 0) return 0;
    return score.loose > 0 ? 1 : 2;
  }

  // المقارنة على ألف جزء من العبوة كي لا يقرّر غبار الفاصلة العائمة «تساوياً».
  function compareScores(a, b) {
    return salesTier(a) - salesTier(b)
      || Math.round(b.packs * 1000) - Math.round(a.packs * 1000)
      || Math.round(b.loose * 1000) - Math.round(a.loose * 1000);
  }

  const byArabicName = (a, b) => String(a || "").localeCompare(String(b || ""), "ar");

  // ترتيب فقط: لا يضيف ولا يحذف ولا يعدّل أي صنف. التعادل بالاسم ⇒ ناتج ثابت.
  function orderGroupsBySales(groups, scoreOfItem) {
    return (Array.isArray(groups) ? groups : [])
      .map((group) => {
        const rows = (group.items || []).map((item) => ({ item, score: scoreOfItem(item) || NO_SALES }));
        rows.sort((a, b) => compareScores(a.score, b.score) || byArabicName(a.item?.name, b.item?.name));
        return {
          group: { ...group, items: rows.map((row) => row.item) },
          score: rows.reduce((sum, row) => addScores(sum, row.score), NO_SALES)
        };
      })
      .sort((a, b) => compareScores(a.score, b.score) || byArabicName(a.group.name, b.group.name))
      .map((entry) => entry.group);
  }

  // رتب المبيعات بلا أي كمية: [guid, رتبة المجموعة, رتبة الصنف]. هذا ما يُحفظ كآخر
  // ترتيب موثوق في المتصفح، وهو نفس تعريف الرتب في bulletin_sales_rank_feed.
  function salesRanks(stockItems, index) {
    const byGroup = new Map();
    for (const item of stockItems || []) {
      const name = String(item?.groupName || "");
      if (!byGroup.has(name)) byGroup.set(name, { name, items: [] });
      byGroup.get(name).items.push(item);
    }
    const scoreOf = (item) => salesScoreForGuids(index, [item?.itemGuid]);
    const ordered = orderGroupsBySales([...byGroup.values()], scoreOf);
    const groupRank = new Map(ordered.map((group, i) => [group.name, i + 1]));
    return orderGroupsBySales([{ name: "", items: stockItems || [] }], scoreOf)[0].items
      .filter((item) => cleanGuid(item?.itemGuid) && salesTier(scoreOf(item)) < 2)
      .map((item, i) => [cleanGuid(item.itemGuid), groupRank.get(String(item?.groupName || "")), i + 1]);
  }

  // السطر المدموج يأخذ أفضل رتبة بين أصنافه؛ لا رتبة لأيٍّ منها ⇒ null (بلا مبيع).
  function bestRank(rankByKey, keys) {
    let best = null;
    for (const key of keys || []) {
      const rank = rankByKey.get(key);
      if (!rank) continue;
      best = best
        ? { groupRank: Math.min(best.groupRank, rank.groupRank), itemRank: Math.min(best.itemRank, rank.itemRank) }
        : rank;
    }
    return best;
  }

  // المولّد العام لا يرى كميات المبيع، بل رتباً جاهزة فقط (bulletin_sales_rank_feed).
  // رتبة المجموعة = أفضل رتبة مجموعة بين أصنافها، لأن أسماء مجموعات المولّد قد تختلف.
  function orderGroupsByRank(groups, rankOfItem) {
    const LAST = Number.MAX_SAFE_INTEGER;
    const rank = (item) => rankOfItem(item) || { groupRank: LAST, itemRank: LAST };
    return (Array.isArray(groups) ? groups : [])
      .map((group) => {
        const items = [...(group.items || [])].sort((a, b) =>
          rank(a).itemRank - rank(b).itemRank || byArabicName(a?.name, b?.name));
        return {
          group: { ...group, items },
          groupRank: Math.min(LAST, ...items.map((item) => rank(item).groupRank)),
          itemRank: Math.min(LAST, ...items.map((item) => rank(item).itemRank))
        };
      })
      .sort((a, b) => a.groupRank - b.groupRank || a.itemRank - b.itemRank
        || byArabicName(a.group.name, b.group.name))
      .map((entry) => entry.group);
  }

  // ===== توزيع المساحات =====

  const DEFAULTS = Object.freeze({
    minFontPx: 8,      // 6pt على الورق: أدنى حجم مقبول، ودونه تُفتح ورقة إضافية
    maxFontPx: 15,
    fontStepPx: 0.05,
    // تنازلٌ عن بعض الحجم مقابل ألا تلتفّ الأسماء: سطران لاسم واحد يشوّهان انتظام العمود.
    noWrapFontRatio: 0.86,
    // النشرة القصيرة لا تحتاج المساحة أصلاً، فتتنازل عن حجم أكبر كي لا يلتفّ اسم.
    noWrapFontRatioSparse: 0.7,
    // أقصى تمديد لارتفاع السطر عند ملء الباقي، نسبةً إلى حجم الخط.
    maxStretchEm: 0.42,
    // فرق أعمدة يستحق تقسيم مجموعة كبيرة لإزالته، نسبةً إلى ارتفاع العمود.
    splitImbalanceRatio: 0.05,
    // ورقة قليلة الأصناف: الفرق هنا ليس فراغاً يُعالَج بالتقسيم إلا إن كان فادحاً.
    sparseFill: 0.6,
    sparseImbalanceRatio: 0.3,
    minSplitRows: 3,
    maxPages: 60
  });

  // المقاسات عند حجم خط معيّن. `measure(fontPx)` يُرجع لكل مجموعة:
  // { head, rows:[ارتفاع كل صف], wrapped } — و`head` كل ما ليس صفوفاً (العنوان
  // والحدود والمسافة السفلية).
  function fragmentHeight(measured, fragment) {
    const rows = measured[fragment.g].rows;
    let height = measured[fragment.g].head;
    for (let i = fragment.start; i < fragment.end; i += 1) height += rows[i];
    return height;
  }

  // يختار من `queue` (بترتيب المبيعات) مجموعةً جزئية يقع مجموعها داخل [low, high]،
  // بأقلّ إخلال بالترتيب: الكلفة = Σ الارتفاع × الموقع، وأدناها هو البادئة نفسها.
  // حساب ديناميكي (subset-sum) فيجد التعبئة المناسبة إن وُجدت بدل أول ما يتّسع.
  function pickColumn(queue, low, high, mustTakeFirst) {
    const SCALE = 2; // نصف بكسل
    const cap = Math.floor(high * SCALE);
    if (cap <= 0) return null;
    const weights = queue.map((entry) => Math.max(1, Math.ceil(entry.h * SCALE)));
    const from = mustTakeFirst ? 1 : 0;
    const start = mustTakeFirst ? weights[0] : 0;
    if (start > cap) return null;
    let cost = new Float64Array(cap + 1).fill(Infinity);
    cost[start] = 0;
    const taken = [];
    for (let i = from; i < queue.length; i += 1) {
      const next = Float64Array.from(cost);
      const row = new Uint8Array(cap + 1);
      const w = weights[i];
      for (let sum = w; sum <= cap; sum += 1) {
        const candidate = cost[sum - w] + w * i;
        if (candidate < next[sum]) {
          next[sum] = candidate;
          row[sum] = 1;
        }
      }
      taken[i] = row;
      cost = next;
    }
    let best = -1;
    // مجال الهدف كله مقبول بصرياً (الباقي يمتصّه تمديد السطر)، فالترتيب هو الحكم.
    for (let sum = Math.max(start, Math.ceil(low * SCALE)); sum <= cap; sum += 1) {
      if (cost[sum] < Infinity && (best < 0 || cost[sum] / sum < cost[best] / best)) best = sum;
    }
    if (best < 0) return null;
    const picked = new Set(mustTakeFirst ? [0] : []);
    for (let i = queue.length - 1, sum = best; i >= from; i -= 1) {
      if (taken[i][sum]) {
        picked.add(i);
        sum -= weights[i];
      }
    }
    return picked;
  }

  // يوزّع الأجزاء على أعمدة بسعات `capacities` بنسبة امتلاء متساوية، أو null إن لم تتّسع.
  //
  // هامش الانحراف عن الهدف يُجرَّب من الأنسب للترتيب إلى الأضيق ثم الأوسع: 2% تمتصّها
  // السطور بلا أثر مرئي وتترك للترتيب حرية؛ وحين تكون الورقة شبه ممتلئة لا ينجح إلا
  // الأضيق؛ والأوسع لمجموعات قليلة كبيرة لا تقبل التوازن أصلاً.
  const PACK_TOLERANCES = [0.02, 0.006, 0.002, 0.06, 0.2, 1];
  function packColumns(fragments, measured, capacities) {
    let best = null;
    for (const tolerance of PACK_TOLERANCES) {
      const columns = packWithTolerance(fragments, measured, capacities, tolerance);
      if (!columns) continue;
      if (!best || imbalance(columns) < imbalance(best)) best = columns;
      if (imbalance(best) <= 0.045) break;
    }
    return best;
  }

  function packWithTolerance(fragments, measured, capacities, tolerance) {
    let queue = fragments.map((fragment, rank) => ({ fragment, rank, h: fragmentHeight(measured, fragment) }));
    const columns = [];
    let remaining = queue.reduce((sum, entry) => sum + entry.h, 0);
    let room = capacities.reduce((sum, capacity) => sum + capacity, 0);
    if (remaining > room) return null;
    for (let c = 0; c < capacities.length; c += 1) {
      const capacity = capacities[c];
      const target = remaining * (capacity / room);
      let picked = null;
      if (queue.length) {
        if (c === capacities.length - 1) {
          if (remaining > capacity) return null;
          picked = new Set(queue.keys());
        } else {
          // ما يزيد عن سعة الأعمدة الباقية يجب أن يُؤخذ الآن وإلا لن يتّسع لاحقاً.
          const mustTake = remaining - (room - capacity);
          const low = Math.max(0, mustTake, target - capacity * tolerance);
          const high = Math.min(capacity, target + capacity * tolerance);
          picked = pickColumn(queue, low, high, true) || pickColumn(queue, low, high, false);
          if (!picked) return null;
        }
      }
      const entries = queue.filter((_, index) => picked?.has(index));
      queue = queue.filter((_, index) => !picked?.has(index));
      const height = entries.reduce((sum, entry) => sum + entry.h, 0);
      columns.push({ fragments: entries.map((entry) => entry.fragment), height, capacity });
      remaining -= height;
      room -= capacity;
    }
    return columns;
  }

  // أجزاء المجموعة المقسومة تُوزَّع كقطع مستقلة، ثم يُعاد إسناد صفوفها بترتيب
  // القراءة: القطعة الأولى تحمل العنوان الأصلي والصفوف الأولى، وما بعدها «متابعة».
  function relabelSplitFragments(columns) {
    const cursor = new Map();
    return columns.map((column) => ({
      ...column,
      fragments: column.fragments.map((fragment) => {
        const start = cursor.get(fragment.g) || 0;
        const end = start + (fragment.end - fragment.start);
        cursor.set(fragment.g, end);
        return { g: fragment.g, start, end };
      })
    })).map((column) => ({ ...column, fragments: mergeAdjacent(column.fragments) }));
  }

  // جزآن متتاليان للمجموعة نفسها في العمود نفسه = جزء واحد، بلا عنوان مكرر.
  function mergeAdjacent(fragments) {
    const merged = [];
    for (const fragment of fragments) {
      const last = merged[merged.length - 1];
      if (last && last.g === fragment.g && last.end === fragment.start) last.end = fragment.end;
      else merged.push({ ...fragment });
    }
    return merged;
  }

  function splitEvenly(fragment, parts) {
    const count = fragment.end - fragment.start;
    const pieces = [];
    for (let k = 0, at = fragment.start; k < parts; k += 1) {
      const end = fragment.start + Math.round((count * (k + 1)) / parts);
      if (end > at) pieces.push({ g: fragment.g, start: at, end });
      at = end;
    }
    return pieces;
  }

  // مجموعة أطول من عمود كامل: التقسيم هنا ضرورة لا خيار.
  function splitOversized(fragments, measured, capacity) {
    return fragments.flatMap((fragment) => {
      const height = fragmentHeight(measured, fragment);
      const rows = fragment.end - fragment.start;
      if (height <= capacity || rows < 2) return [fragment];
      const body = Math.max(1, capacity - measured[fragment.g].head);
      const parts = Math.min(rows, Math.ceil((height - measured[fragment.g].head) / (body * 0.96)));
      return splitEvenly(fragment, Math.max(2, parts));
    });
  }

  function imbalance(columns) {
    const fills = columns.map((column) => column.height / column.capacity);
    return Math.max(...fills) - Math.min(...fills);
  }

  function columnHeight(measured, column) {
    return column.fragments.reduce((sum, fragment) => sum + fragmentHeight(measured, fragment), 0);
  }

  // توزيعة كاملة عند حجم خط واحد، أو null. المجموعات تبقى كاملة ما دامت النتيجة
  // متوازنة؛ وإلا تُقسم أكبرها مرة بعد مرة فقط إن حسّن ذلك التوازن فعلاً.
  function arrange(measured, capacities, options) {
    const whole = measured.map((entry, g) => ({ g, start: 0, end: entry.rows.length }));
    let fragments = splitOversized(whole, measured, Math.min(...capacities));
    const settle = (candidate) => {
      const packed = packColumns(candidate, measured, capacities);
      if (!packed) return null;
      const columns = relabelSplitFragments(packed)
        .map((column) => ({ ...column, height: columnHeight(measured, column) }));
      return columns.every((column) => column.height <= column.capacity + 1e-6) ? columns : null;
    };
    let columns = settle(fragments);
    const sparse = whole.reduce((sum, fragment) => sum + fragmentHeight(measured, fragment), 0)
      < options.sparseFill * capacities.reduce((sum, capacity) => sum + capacity, 0);
    const tolerated = sparse ? options.sparseImbalanceRatio : options.splitImbalanceRatio;
    for (let round = 0; round < capacities.length; round += 1) {
      if (columns && imbalance(columns) <= tolerated) break;
      const target = fragments
        .filter((fragment) => fragment.end - fragment.start >= options.minSplitRows * 2)
        .sort((a, b) => fragmentHeight(measured, b) - fragmentHeight(measured, a))[0];
      if (!target) break;
      let next = null;
      for (const parts of [2, 3]) {
        if (target.end - target.start < options.minSplitRows * parts) continue;
        const pieces = fragments.flatMap((fragment) => (fragment === target ? splitEvenly(fragment, parts) : [fragment]));
        const candidate = settle(pieces);
        next = next || pieces;
        if (candidate && (!columns || imbalance(candidate) < imbalance(columns) - 0.01)) {
          columns = candidate;
          next = pieces;
        }
      }
      fragments = next;
    }
    return columns;
  }

  function wrappedRows(measured) {
    return measured.reduce((sum, entry) => sum + (entry.wrapped || 0), 0);
  }

  // الارتفاع الذي يضيفه تمديد السطر كي تنتهي الأعمدة معاً عند الهامش السفلي الآمن.
  // لا فراغ بين المجموعات: الزيادة تتوزّع على كل صفوف العمود بالتساوي وبسقف ثابت.
  function stretchColumns(columns, fontPx, options) {
    const cap = fontPx * options.maxStretchEm;
    const rowsIn = (column) => column.fragments.reduce((sum, f) => sum + f.end - f.start, 0);
    const pages = [];
    for (let i = 0; i < columns.length; i += COLUMN_COUNT) {
      const page = columns.slice(i, i + COLUMN_COUNT).map((column) => ({ ...column, rows: rowsIn(column) }));
      const reach = Math.min(...page.filter((column) => column.rows)
        .map((column) => Math.min(column.capacity, column.height + column.rows * cap)));
      // إن لم يبلغ عمودٌ القاع ضمن السقف تتوقف كلها عند الارتفاع نفسه بدل قاعٍ متفاوت.
      const goal = Math.max(reach, ...page.map((column) => column.height));
      pages.push({
        columns: page.map((column) => {
          const stretchPx = column.rows ? Math.min(cap, Math.max(0, (goal - column.height) / column.rows)) : 0;
          return {
            fragments: column.fragments,
            height: column.height + stretchPx * column.rows,
            capacity: column.capacity,
            stretchPx
          };
        })
      });
    }
    return pages;
  }

  // يبحث عن أقل عدد صفحات، ثم أكبر خط يتّسع فيها، ثم يمدّد السطور لملء الباقي.
  //
  //   measure(fontPx) → قياس كل المجموعات بذلك الحجم (DOM حقيقي أو تقدير Node).
  //   firstCapacityPx / capacityPx → ارتفاع العمود في الصفحة الأولى / بقية الصفحات.
  function planLayout({ groupCount, measure, firstCapacityPx, capacityPx, ...overrides }) {
    const options = { ...DEFAULTS, ...overrides };
    if (!groupCount) {
      return { pages: [], fontPx: options.minFontPx, wrapped: 0 };
    }
    const cache = new Map();
    const measuredAt = (step) => {
      if (!cache.has(step)) cache.set(step, measure(options.minFontPx + step * options.fontStepPx));
      return cache.get(step);
    };
    const maxStep = Math.max(0, Math.round((options.maxFontPx - options.minFontPx) / options.fontStepPx));
    const capacitiesFor = (pages) => Array.from({ length: pages * COLUMN_COUNT },
      (_, i) => (i < COLUMN_COUNT ? firstCapacityPx : capacityPx));

    for (let pages = 1; pages <= options.maxPages; pages += 1) {
      const capacities = capacitiesFor(pages);
      const at = (step) => arrange(measuredAt(step), capacities, options);
      const smallest = at(0);
      if (!smallest) continue;

      // أكبر خطوة تحقّق الشرط. الارتفاع يزداد مع الحجم فالبحث الثنائي صحيح، وأي شذوذ
      // موضعي (التفاف اسم) لا يضرّ: الناتج دائماً خطوة تحقّقت فعلاً.
      const largest = (accepts) => {
        let low = 0;
        let high = maxStep;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (accepts(mid)) low = mid;
          else high = mid - 1;
        }
        return low;
      };
      const fits = largest((step) => Boolean(at(step)));
      const baseWrapped = wrappedRows(measuredAt(0));
      const tidy = largest((step) => step <= fits && wrappedRows(measuredAt(step)) <= baseWrapped);
      const sizeOf = (step) => options.minFontPx + step * options.fontStepPx;
      const ratio = fits === maxStep ? options.noWrapFontRatioSparse : options.noWrapFontRatio;
      let step = sizeOf(tidy) >= sizeOf(fits) * ratio ? tidy : fits;
      let columns = at(step);
      while (!columns && step > 0) {
        step -= 1;
        columns = at(step);
      }
      columns = columns || smallest;
      const fontPx = Math.round(sizeOf(step) * 100) / 100;
      return {
        pages: stretchColumns(columns, fontPx, options),
        fontPx,
        wrapped: wrappedRows(measuredAt(step))
      };
    }
    throw new Error("تعذّر توزيع النشرة: صف واحد أطول من ورقة كاملة.");
  }

  // نسب الامتلاء كما ستُرسم: ارتفاع كل عمود ÷ سعته حتى الهامش السفلي الآمن.
  function layoutMetrics(layout) {
    return (layout?.pages || []).map((page) => page.columns.map((column) =>
      Math.round((column.height / column.capacity) * 1000) / 10));
  }

  // عبوات الفاخر الخاصة (1 كيلو، ربع) لها سعر مستقل بقرار المالك 2026-12-27: سطر وبطاقة
  // تسعير باسمها، ولا تُدمج مع «فاخر نكهات» ولا يصلها السعر المحفوظ من بطاقتها.
  function isFakherSpecialPack(name) {
    return /فاخر/u.test(name) && /كيلو|(^|\s)ربع(\s|$)/u.test(name);
  }

  // الفيبات تحمل اسم «فاخر» لكنها ليست معسلاً (طلب المالك 2027-01-02): لكل صنف بطاقة تسعير
  // وسطر باسمه، فحفظ سعر نكهات المعسل لا يصلها.
  function isVapeItem(name) {
    return /(^|\s)فيب(ات)?(\s|$)/u.test(name);
  }

  // أصناف القيمة الأكثر تكراراً. التكرار يُعدّ في pool، والاختيار من items وحدها.
  function mostFrequent(items, pool, keyOf, breakTie) {
    const counts = new Map(items.map((item) => [keyOf(item), 0]));
    pool.forEach((item) => {
      const key = keyOf(item);
      if (counts.has(key)) counts.set(key, counts.get(key) + 1);
    });
    const [winner] = [...counts].sort((a, b) => b[1] - a[1] || breakTie(a[0], b[0]))[0];
    return items.filter((item) => keyOf(item) === winner);
  }

  // ممثّل السطر المدموج («فاخر نكهات»...): السعر الأكثر تكراراً، ثم الوحدة الأكثر
  // تكراراً ضمنه. الوحدة شرط لأن سعر الكروز = سعر الشرحة ÷ عاملها: عبوة 1 كيلو
  // (6 بالشرحة) بنفس سعر الشرحة تضاعف سعر الكروز المعروض لكل النكهات (12 بالشرحة).
  // pool: كل أصناف المجموعة المتوفرة، ومنها ما دون شرحة كاملة. بها يُعدّ التكرار كي
  // لا يصير سعر العبوات الخاصة هو الغالب لأن مخزون أغلب النكهات أقل من شرحة.
  // بلا أي سعر صالح يبقى أول صنف كما هو.
  function pickRepresentative(items, { priceOf, unitKeyOf, pool = items }) {
    const priced = items.filter((item) => priceOf(item) > 0);
    if (!priced.length) return items[0];
    const samePrice = mostFrequent(priced, pool, priceOf, (a, b) => b - a);
    const samePricePool = pool.filter((item) => priceOf(item) === priceOf(samePrice[0]));
    return mostFrequent(samePrice, samePricePool, unitKeyOf, (a, b) => a.localeCompare(b, "ar"))[0];
  }

  root.ozkBulletinLayout = Object.freeze({
    COLUMN_COUNT,
    DEFAULTS,
    buildSalesIndex,
    salesScoreForGuids,
    orderGroupsBySales,
    orderGroupsByRank,
    salesRanks,
    bestRank,
    pickRepresentative,
    isFakherSpecialPack,
    isVapeItem,
    planLayout,
    layoutMetrics
  });
})(globalThis);
