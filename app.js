(() => {
  "use strict";

  const state = {
    traces: {},          // key -> { title, file, data, parsed }
    profiles: {},        // key -> { title, file, data }
    kernels: {},         // key -> { title, file, data }  (kind === "kernel_isa")
    story: null,         // optional perf_story JSON mapping code changes -> profile evidence
    storyIdx: 0,
    storyCollapsed: false,
    pairs: [],           // [{ id, name, baseKey, optKey, shareQuery? }]
    mode: "single",      // "profiles" | "single" | "compare" | "isa"
    currentKey: null,
    currentPair: null,
    currentKernelKey: null,
    searchQuery: "",
    selectedOp: "",
    showGaps: true,
    showDeps: true,
    splitSubsystems: false,
    showUtil: true,
    selectedIntrinsic: "",   // Intrinsic Mix row key picked: "<intrinsic>|<dtype>" or "<intrinsic>" (see intrinsicByDtype)
    intrinsicByDtype: true,
    lockSync: true,
    // Selected timeline event for dependency arrows + Bubble Inspector
    // { pane: "single"|"a"|"b", traceKey, eventId }
    selectedEvent: null,
    bubbleCursor: -1,
    // Single-trace viewport (relative us from parsed.minT)
    singleView: { start: 0, end: 1, rects: [] },
    // Compare viewports (relative offset in us from each trace's minT)
    cmpViewA: { start: 0, end: 1, rects: [] },
    cmpViewB: { start: 0, end: 1, rects: [] },
    // Kernel ISA viewport (cycles) + pipelining simulation controls
    isaBlockIdx: 0,
    isaLoopIters: 1,
    isaNumWarps: 1,
    isaSchedule: null,
    isaSelectedInstId: null,
    isaShowDeps: true,
    isaShowCp: true,
    isaView: { start: 0, end: 100, rects: [] },
  };

  // DOM references
  const cv = document.getElementById("cv");
  const cvA = document.getElementById("cv-a");
  const cvB = document.getElementById("cv-b");
  const cvIsa = document.getElementById("cv-isa");
  const tip = document.getElementById("tooltip");
  const tabsEl = document.getElementById("tabs");
  const timelineSection = document.getElementById("timeline-section");
  const isaSection = document.getElementById("isa-section");
  const statsBar = document.getElementById("stats-bar");
  const compareKpis = document.getElementById("compare-kpis");
  const emptyState = document.getElementById("empty-state");
  const timelineWrap = document.getElementById("timeline-wrap");
  const compareWrap = document.getElementById("compare-wrap");
  const compareTableCard = document.getElementById("compare-table-card");
  const singleGrid = document.getElementById("single-grid");
  const searchInput = document.getElementById("search-input");
  const viewInfo = document.getElementById("view-info");
  const btnZoomMtp = document.getElementById("btn-zoom-mtp");
  const btnNextBubble = document.getElementById("btn-next-bubble");
  const lblLockSync = document.getElementById("lbl-lock-sync");
  const chkGaps = document.getElementById("chk-gaps");
  const chkDeps = document.getElementById("chk-deps");
  const chkSubsystems = document.getElementById("chk-subsystems");
  const chkLock = document.getElementById("chk-lock");
  const chkUtil = document.getElementById("chk-util");
  const storySection = document.getElementById("story-section");
  const storyBody = document.getElementById("story-body");
  const storyPills = document.getElementById("story-pills");
  const evidenceBanner = document.getElementById("evidence-banner");
  const inspectorPanel = document.getElementById("inspector-panel");
  const isaBlockSelect = document.getElementById("isa-block-select");
  const isaItersSelect = document.getElementById("isa-iters-select");
  const isaWarpsSelect = document.getElementById("isa-warps-select");
  const isaPipeUtil = document.getElementById("isa-pipe-util");
  const isaArgsDrawer = document.getElementById("isa-args-drawer");
  const isaArgsSummary = document.getElementById("isa-args-summary");
  const isaArgsEl = document.getElementById("isa-args");
  const chkIsaDeps = document.getElementById("chk-isa-deps");
  const chkIsaCp = document.getElementById("chk-isa-cp");
  const isaInspector = document.getElementById("isa-inspector");

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function escHtml(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function opColor(name, cat) {
    if (cat === "ane-e5rt-exec") return "#859900";
    if (cat === "ane-sync-wait") return "#93a1a1";
    if (cat === "metal-mtlevent-wait") return "#d33682";
    if (cat === "metal-driver-intervals") return "#2aa198";
    if (cat === "metal-application-command-buffer-submissions") return "#b58900";
    if (cat === "metal-application-intervals") return "#268bd2";
    const s = ((name || "") + " " + (cat || "")).toUpperCase();
    if (s.includes("ANE_")) return "#859900";
    if (s.includes("GDN")) return "#268bd2";
    if (s.includes("MOE")) return "#cb4b16";
    if (s.includes("ATT")) return "#2aa198";
    if (s.includes("HC_") || s.includes("FIN_") || s.includes("HCUP")) return "#859900";
    if (s.includes("LM") || s.includes("PLE") || s.includes("ARGMAX")) return "#d33682";
    if (s.includes("MTP_")) return "#b58900";
    if (cat === "metal-gpu-intervals" || s.includes("BSTEP") || s.includes("TARGET_BSTEP")) return "#6c71c4";
    return "#586e75";
  }

  function depEdgeColor(kind, isCritical) {
    if (isCritical || kind === "bubble_host_wait" || kind === "gpu_bubble") return "#dc322f";
    if (kind === "gpu_to_ane" || kind === "ane_to_gpu" || kind === "ane_ready") return "#859900";
    if (kind === "mtlevent_wait" || kind === "mtlevent_release") return "#d33682";
    if (kind === "buf_raw" || kind === "mem_raw") return "#cb4b16";
    if (kind === "barrier") return "#859900";
    if (kind === "cpu_encode" || kind === "cpu_to_driver" || kind === "driver_to_gpu" || kind === "submit_to_gpu") return "#268bd2";
    return "#6c71c4";
  }

  function baseOpName(name) {
    return (name || "").replace(/:L\d+$/, "");
  }

  function normalizeCbTag(name) {
    const head = (name || "").split(":")[0].trim();
    return head.replace(/_n\d+/g, "");
  }

  function matchesFilter(e) {
    const q = state.searchQuery.trim().toLowerCase();
    const sel = state.selectedOp;
    const selI = state.selectedIntrinsic;
    if (!q && !sel && !selI) return true;
    const base = baseOpName(e.name);
    if (sel && base !== sel) return false;
    if (selI && intrinsicKey(e) !== selI) return false;
    if (q && !(e.name || "").toLowerCase().includes(q) && !(e.cat || "").toLowerCase().includes(q)) {
      return false;
    }
    return true;
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  }

  // ---- Generic per-event cost model (model-agnostic) ----
  // Any trace can opt in by giving events args.{kernel, intrinsic, dtype, peak, flops, bytes, cost_basis}
  // and the trace metadata.hw = {name, compute: {peakKey: FLOP/s}, dram_Bps}. See tools/annotate_cost.py.
  const NOT_ANNOTATED = "(not annotated)";

  function intrinsicKey(e) {
    const a = e.args || {};
    if (!a.intrinsic && a.flops == null && a.bytes == null) return NOT_ANNOTATED;
    return state.intrinsicByDtype ? `${a.intrinsic || "?"}|${a.dtype || "?"}` : `${a.intrinsic || "?"}`;
  }

  function fmtSI(v, unit, digits = 2) {
    if (v == null || !isFinite(v)) return "—";
    const units = [[1e15, "P"], [1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"]];
    for (const [m, p] of units) if (Math.abs(v) >= m) return `${(v / m).toFixed(digits)} ${p}${unit}`;
    return `${v.toFixed(digits)} ${unit}`;
  }

  function fmtPct(frac, digits = 1) {
    return frac == null || !isFinite(frac) ? "—" : `${(100 * frac).toFixed(digits)}%`;
  }

  // Modeled memory traffic as % of the DRAM peak. Above 100% the excess must have been served by on-chip caches (the GPU
  // last-level cache or the SoC SLC; DRAM itself cannot exceed its peak); flagged, and the tooltip says how much at least.
  function fmtTraffic(bw, dramBps, { short = false } = {}) {
    if (bw == null || !isFinite(bw)) return { text: "—", title: "", over: false };
    const rate = fmtSI(bw, "B/s", 1);
    if (!dramBps) return { text: rate, title: rate, over: false };
    const peak = fmtSI(dramBps, "B/s", 0);
    const pct = `${((100 * bw) / dramBps).toFixed(0)}%`;
    const over = bw > dramBps;
    const slc = over ? ` — above the DRAM peak: ≥ ${fmtSI(bw - dramBps, "B/s", 0)} served by caches` : "";
    return {
      text: short ? pct : `${pct} of DRAM peak (${rate})${slc}`,
      title: `${rate} = ${pct} of the ${peak} DRAM peak${slc}`,
      over,
    };
  }

  // ---- Sampled hardware counters (args.hw_counters from ./viewer import-gpu-counters; units in metadata.hw_counters) ----
  // Table columns for counters a trace carries, by Apple's counter name; "dram" shows GB/s as % of the DRAM peak.
  const HW_COUNTER_COLUMNS = [
    { name: "Buffer L1 Miss Rate", short: "L1 miss" },
    { name: "Last Level Cache Utilization", short: "LLC util" },
    { name: "GPU Bandwidth", short: "Ext BW", dram: true },
  ];

  function hwCounterInfo(traceKey) {
    return state.traces[traceKey]?.data?.metadata?.hw_counters || null;
  }

  function fmtHwCounter(name, v, info, dramBps, { dram = false } = {}) {
    if (v == null || !isFinite(v)) return "—";
    const u = info?.[name]?.unit || "";
    if (dram && dramBps && /GB\/s/.test(u)) return `${((100 * v * 1e9) / dramBps).toFixed(0)}%`;
    if (u === "%") return `${v.toFixed(1)}%`;
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(2)} ${u}`.trim();
  }

  function bsearchLE(arr, x) {
    let lo = 0, hi = arr.length - 1, r = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (arr[m] <= x) { r = m; lo = m + 1; } else hi = m - 1;
    }
    return r;
  }

  // Attach e._cost to annotated events and build the instantaneous utilization step function:
  // at any time t, compute = sum over running events of (achieved FLOP/s / that event's own peak),
  // bw = sum of (bytes/s / DRAM peak). Steps hold from util.t[i] to util.t[i+1].
  function computeCosts(xs, lanes, hw) {
    let any = false;
    for (const e of xs) {
      const a = e.args || {};
      if (a.flops == null && a.bytes == null && !a.intrinsic) continue;
      any = true;
      const s = (e.dur || 0) * 1e-6;
      const peakVal = hw && hw.compute && a.peak ? hw.compute[a.peak] || null : null;
      const rate = a.flops != null && s > 0 ? a.flops / s : null;
      const bw = a.bytes != null && s > 0 ? a.bytes / s : null;
      e._cost = {
        flops: a.flops ?? null, bytes: a.bytes ?? null, rate, bw, peakKey: a.peak || null, peakVal,
        cFrac: rate != null && peakVal ? rate / peakVal : null,
        bFrac: bw != null && hw && hw.dram_Bps ? bw / hw.dram_Bps : null,
        dramBps: hw && hw.dram_Bps ? hw.dram_Bps : null,
        kernel: a.kernel || null, intrinsic: a.intrinsic || null, dtype: a.dtype || null,
        basis: a.cost_basis || null, note: a.note || null,
        flopsExec: a.flops_exec ?? null,
      };
    }
    if (!any) return null;
    const gpuLanes = lanes.filter((l) => l.isGpu);
    const pool = gpuLanes.length ? gpuLanes.flatMap((l) => l.events) : xs;
    const pts = [];
    let flops = 0, bytes = 0, busyUs = 0;
    for (const e of pool) {
      if (!e._cost) continue;
      const c = e._cost.cFrac || 0, b = e._cost.bFrac || 0;
      pts.push([e.ts, 1, c, b, e], [e.ts + (e.dur || 0), -1, c, b, e]);
      flops += e._cost.flops || 0;
      bytes += e._cost.bytes || 0;
    }
    pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const t = [], cv = [], bv = [], top = [];
    let c = 0, b = 0, lastBusyStart = null;
    const active = new Set();
    for (let i = 0; i < pts.length; ) {
      const ti = pts[i][0];
      while (i < pts.length && pts[i][0] === ti) {
        const p = pts[i++];
        if (p[1] > 0) { c += p[2]; b += p[3]; active.add(p[4]); }
        else { c -= p[2]; b -= p[3]; active.delete(p[4]); }
      }
      if (!active.size) { c = 0; b = 0; }
      if (active.size && lastBusyStart == null) lastBusyStart = ti;
      if (!active.size && lastBusyStart != null) { busyUs += ti - lastBusyStart; lastBusyStart = null; }
      let dom = null;
      for (const e of active) if (!dom || (e.dur || 0) > (dom.dur || 0)) dom = e;
      t.push(ti); cv.push(Math.max(0, c)); bv.push(Math.max(0, b)); top.push(dom);
    }
    return { t, c: cv, b: bv, top, flops, bytes, busyUs, hw: hw || null };
  }

  // ---- Trace Parser + Causal Dependency Graph + Legacy Bubble Fallback ----
  function parseTraceData(data) {
    const evs = data.traceEvents || [];
    const pNames = {};
    const tNames = {};
    for (const e of evs) {
      if (e.ph === "M" && e.name === "process_name") pNames[e.pid] = e.args?.name || `pid ${e.pid}`;
      if (e.ph === "M" && e.name === "thread_name") tNames[`${e.pid}:${e.tid}`] = e.args?.name || `tid ${e.tid}`;
    }
    const xs = evs.filter((e) => e.ph === "X" && (e.dur || 0) > 0);
    if (!xs.length) {
      return {
        xs: [], lanes: [], minT: 0, maxT: 1, spanUs: 1, gpuSummary: null,
        evById: new Map(), incoming: new Map(), outgoing: new Map(), hasExactDeps: false,
      };
    }

    const evById = new Map();
    let minT = Infinity;
    let maxT = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      const e = xs[i];
      e._id = e.id || `ev_${i}`;
      evById.set(e._id, e);
      if (e.ts < minT) minT = e.ts;
      const en = e.ts + (e.dur || 0);
      if (en > maxT) maxT = en;
    }

    const laneMap = new Map();
    const gpuEvents = [];
    const cpuEncodeEvents = [];
    const cpuSubmitEvents = [];
    for (const e of xs) {
      const lid = `${e.pid}:${e.tid}:${e.cat || ""}`;
      if (!laneMap.has(lid)) {
        const p = pNames[e.pid] || `pid ${e.pid}`;
        const t = tNames[`${e.pid}:${e.tid}`] || e.cat || `tid ${e.tid}`;
        const isGpu =
          e.cat === "metal-gpu-intervals" ||
          e.cat === "TurboServe GPU op" ||
          (p.toLowerCase().includes("gpu") && !p.toLowerCase().includes("shader"));
        const isDriver = e.cat === "metal-driver-intervals" || e.cat === "metal-mtlevent-wait";
        laneMap.set(lid, { id: lid, label: `${p} — ${t}`, isGpu, isDriver, cat: e.cat || "", events: [] });
      }
      const lane = laneMap.get(lid);
      lane.events.push(e);
      if (lane.isGpu) gpuEvents.push(e);
      if (e.cat === "metal-application-intervals") cpuEncodeEvents.push(e);
      if (e.cat === "metal-application-command-buffer-submissions") cpuSubmitEvents.push(e);
    }

    // Order lanes: GPU first -> ANE -> MTLEvent -> Driver -> CPU Encode -> CPU Commit -> Shaders
    const laneRank = (l) => {
      if (l.isGpu) return 0;
      if (l.cat === "ane-e5rt-exec") return 1;
      if (l.cat === "ane-sync-wait") return 2;
      if (l.cat === "metal-mtlevent-wait") return 3;
      if (l.cat === "metal-driver-intervals") return 4;
      if (l.cat === "metal-application-intervals") return 5;
      if (l.cat === "metal-application-command-buffer-submissions") return 6;
      return 7;
    };
    const lanes = Array.from(laneMap.values()).sort((a, b) => laneRank(a) - laneRank(b));
    lanes.forEach((l, li) => {
      for (const e of l.events) {
        e._laneIdx = li;
        e._laneLabel = l.label;
      }
    });

    // Build dependency adjacency maps
    const incoming = new Map();
    const outgoing = new Map();
    const addEdge = (ed) => {
      if (!evById.has(ed.from) || !evById.has(ed.to) || ed.from === ed.to) return;
      if (!incoming.has(ed.to)) incoming.set(ed.to, []);
      if (!outgoing.has(ed.from)) outgoing.set(ed.from, []);
      incoming.get(ed.to).push(ed);
      outgoing.get(ed.from).push(ed);
    };

    const rawDeps = Array.isArray(data.dependencies) ? data.dependencies : [];
    const hasExactDeps = rawDeps.length > 0;
    for (const d of rawDeps) addEdge(d);

    // Analyze GPU busy/idle and consecutive transition gaps (recording exact prevEvent/nextEvent!)
    let gpuSummary = null;
    if (gpuEvents.length) {
      const sorted = gpuEvents
        .map((e) => ({ s: e.ts, e: e.ts + (e.dur || 0), tag: normalizeCbTag(e.name), ev: e }))
        .sort((a, b) => a.s - b.s);
      const merged = [];
      for (const iv of sorted) {
        if (!merged.length || iv.s > merged[merged.length - 1].e) {
          merged.push({ s: iv.s, e: iv.e, startTag: iv.tag, endTag: iv.tag, startEv: iv.ev, endEv: iv.ev });
        } else if (iv.e > merged[merged.length - 1].e) {
          merged[merged.length - 1].e = iv.e;
          merged[merged.length - 1].endTag = iv.tag;
          merged[merged.length - 1].endEv = iv.ev;
        }
      }
      const gMin = merged[0].s;
      const gMax = merged[merged.length - 1].e;
      const gSpanUs = Math.max(1, gMax - gMin);
      const busyUs = merged.reduce((acc, m) => acc + (m.e - m.s), 0);
      const idleUs = Math.max(0, gSpanUs - busyUs);
      const gaps = [];
      const byTrans = new Map();

      cpuEncodeEvents.sort((a, b) => a.ts - b.ts);
      cpuSubmitEvents.sort((a, b) => a.ts - b.ts);

      for (let i = 1; i < merged.length; i++) {
        const gs = merged[i - 1].e;
        const ge = merged[i].s;
        const durUs = ge - gs;
        if (durUs <= 0) continue;
        const prevEv = merged[i - 1].endEv;
        const nextEv = merged[i].startEv;
        const trans = `${merged[i - 1].endTag} → ${merged[i].startTag}`;
        const gObj = {
          s: gs,
          e: ge,
          durUs,
          trans,
          prev: merged[i - 1].endTag,
          next: merged[i].startTag,
          prevEventId: prevEv._id,
          nextEventId: nextEv._id,
        };
        gaps.push(gObj);
        if (!byTrans.has(trans)) byTrans.set(trans, []);
        byTrans.get(trans).push(gObj);

        // Heuristic fallback for legacy Chrome/Perfetto JSONs without precomputed bubble_analysis
        if (!nextEv.args?.bubble_analysis && durUs >= 50) {
          // Look for CPU encode/submit ending right before nextEv starts
          const tagNorm = normalizeCbTag(nextEv.name).toLowerCase();
          let bestEnc = null;
          let bestScore = Infinity;
          for (const ce of cpuEncodeEvents) {
            const cEnd = ce.ts + ce.dur;
            if (cEnd > ge + 20) break;
            if (cEnd < gs - 2000) continue;
            const nameMatch = tagNorm && (ce.name || "").toLowerCase().includes(tagNorm);
            const score = (ge - cEnd) - (nameMatch ? 1500 : 0);
            if (score < bestScore) {
              bestScore = score;
              bestEnc = ce;
            }
          }
          const breakdown = [];
          const chain = [{ id: prevEv._id, role: "Prev GPU", label: prevEv.name, ts_us: prevEv.ts, dur_us: prevEv.dur }];
          let cur = gs;
          if (bestEnc && bestEnc.ts + bestEnc.dur > gs) {
            if (bestEnc.ts > cur + 1) {
              breakdown.push({ stage: "CPU Host / Wait Gap", key: "cpu_host_gap", us: +(bestEnc.ts - cur).toFixed(2), color: "#dc322f" });
              cur = bestEnc.ts;
            }
            const encEnd = Math.min(ge, bestEnc.ts + bestEnc.dur);
            if (encEnd > cur + 1) {
              breakdown.push({ stage: "CPU Metal Encode (heuristic)", key: "cpu_encode", us: +(encEnd - cur).toFixed(2), color: "#b58900" });
              cur = encEnd;
            }
            chain.push({ id: bestEnc._id, role: "CPU Encode", label: bestEnc.name, ts_us: bestEnc.ts, dur_us: bestEnc.dur });
            if (!hasExactDeps) {
              addEdge({ from: prevEv._id, to: bestEnc._id, kind: "bubble_host_wait", label: `Host wait (${Math.max(0, bestEnc.ts - gs).toFixed(1)} µs)`, dur_us: +(Math.max(0, bestEnc.ts - gs)).toFixed(1), critical: true });
              addEdge({ from: bestEnc._id, to: nextEv._id, kind: "submit_to_gpu", label: `Encode → GPU (${Math.max(0, ge - (bestEnc.ts + bestEnc.dur)).toFixed(1)} µs)`, dur_us: +(Math.max(0, ge - (bestEnc.ts + bestEnc.dur))).toFixed(1), critical: false });
            }
          } else if (!hasExactDeps) {
            addEdge({ from: prevEv._id, to: nextEv._id, kind: "gpu_bubble", label: `GPU idle bubble (${durUs.toFixed(1)} µs)`, dur_us: +durUs.toFixed(1), critical: true });
          }
          if (ge - cur >= 1 || !breakdown.length) {
            breakdown.push({
              stage: bestEnc ? "Driver / GPU Schedule" : "GPU Idle Bubble (re-export with import-xctrace for exact CB join)",
              key: bestEnc ? "gpu_schedule" : "unattributed",
              us: +(breakdown.length ? ge - cur : durUs).toFixed(2),
              color: bestEnc ? "#268bd2" : "#dc322f",
            });
          }
          const tot = breakdown.reduce((a, b) => a + b.us, 0) || durUs;
          for (const b of breakdown) b.pct = +((100 * b.us) / tot).toFixed(1);
          chain.push({ id: nextEv._id, role: "This GPU Op", label: nextEv.name, ts_us: nextEv.ts, dur_us: nextEv.dur });
          const dom = breakdown.reduce((a, b) => (b.us > a.us ? b : a), breakdown[0]);
          nextEv._computed_bubble = {
            gap_us: +durUs.toFixed(2),
            prev_gpu_id: prevEv._id,
            prev_gpu_name: prevEv.name,
            transition: trans,
            exact_cb_join: false,
            root_cause: dom.stage,
            category: dom.key,
            breakdown,
            chain,
            diagnosis: `GPU waited ${(durUs / 1000).toFixed(3)} ms after ${prevEv.name} before ${nextEv.name} started. Dominant segment: ${dom.stage} (${dom.us.toFixed(1)} µs, ${dom.pct}%).`,
          };
        }
      }

      const transStats = {};
      for (const [k, list] of byTrans.entries()) {
        const durs = list.map((g) => g.durUs);
        const sumUs = durs.reduce((a, b) => a + b, 0);
        const medUs = median(durs);
        let rep = list[0];
        let bestDiff = Infinity;
        for (const g of list) {
          const diff = Math.abs(g.durUs - medUs);
          if (diff < bestDiff) {
            bestDiff = diff;
            rep = g;
          }
        }
        transStats[k] = {
          count: list.length,
          sumMs: sumUs / 1000,
          meanMs: sumUs / list.length / 1000,
          medMs: medUs / 1000,
          maxMs: Math.max(...durs) / 1000,
          rep,
        };
      }
      const bigGaps = gaps.filter((g) => g.durUs >= 500);
      gpuSummary = {
        spanMs: gSpanUs / 1000,
        busyMs: busyUs / 1000,
        idleMs: idleUs / 1000,
        busyPct: (100 * busyUs) / gSpanUs,
        gaps,
        bigGapCount: bigGaps.length,
        bigGapMs: bigGaps.reduce((a, g) => a + g.durUs, 0) / 1000,
        transStats,
      };
    }

    const util = computeCosts(xs, lanes, data.metadata?.hw || null);
    return {
      xs, lanes, minT, maxT, spanUs: Math.max(1, maxT - minT),
      gpuSummary, evById, incoming, outgoing, hasExactDeps, util,
    };
  }

  function registerJson(fileName, data) {
    const key = fileName.replace(/\.json$/i, "");
    if (data && data.kind === "perf_story" && Array.isArray(data.steps)) {
      state.story = data;
      state.storyIdx = 0;
      return { kind: "story", key };
    }
    if (data && data.kind === "kernel_isa" && Array.isArray(data.blocks)) {
      const shortName = (data.kernel_name || key).slice(0, 38);
      state.kernels[key] = { title: `ISA: ${shortName}`, file: fileName, data };
      return { kind: "kernel", key };
    }
    if (data && Array.isArray(data.traceEvents)) {
      const meta = data.metadata || {};
      const parsed = parseTraceData(data);
      const title = meta.operation
        ? `${fileName} (${meta.operation})`
        : `${key} (${parsed.xs.length} ev)`;
      state.traces[key] = { title, file: fileName, data, parsed };
      return { kind: "trace", key };
    }
    if (data && (data.gpu_command_buffer_totals_ms || data.target_verifier_bprof_block5 || data.summary)) {
      state.profiles[key] = { title: fileName, file: fileName, data };
      return { kind: "profile", key };
    }
    return null;
  }

  function detectPairs() {
    const keys = Object.keys(state.traces);
    const byNorm = {};
    for (const k of keys) {
      let m = k.match(/^(baseline|before)[_-](.+)$/i);
      if (m) {
        const nm = m[2].replace(/(_perfetto|_causal)$/i, "");
        (byNorm[nm] = byNorm[nm] || {}).baseKey = k;
        continue;
      }
      m = k.match(/^(optimized|after|opt)[_-](.+)$/i);
      if (m) {
        const nm = m[2].replace(/(_perfetto|_causal)$/i, "");
        (byNorm[nm] = byNorm[nm] || {}).optKey = k;
      }
    }
    const pairs = [];
    for (const [name, p] of Object.entries(byNorm)) {
      if (p.baseKey && p.optKey) {
        pairs.push({ id: `cmp:${name}`, name, baseKey: p.baseKey, optKey: p.optKey });
      }
    }
    state.pairs = pairs;
  }

  function closeTab(kind, key) {
    let wasActive = false;
    if (kind === "pair") {
      wasActive = state.mode === "compare" && state.currentPair?.id === key;
      state.pairs = state.pairs.filter((p) => p.id !== key);
      if (wasActive) state.currentPair = null;
    } else if (kind === "trace") {
      wasActive = state.mode === "single" && state.currentKey === key;
      const pid = state.traces[key]?.profileId;
      delete state.traces[key];
      if (pid) remote.loadedIds.delete(pid);
      state.pairs = state.pairs.filter((p) => p.baseKey !== key && p.optKey !== key);
      if (wasActive) state.currentKey = null;
    } else if (kind === "kernel") {
      wasActive = state.mode === "isa" && state.currentKernelKey === key;
      const pid = state.kernels[key]?.profileId;
      delete state.kernels[key];
      if (pid) remote.loadedIds.delete(pid);
      if (wasActive) state.currentKernelKey = null;
    }

    if (wasActive) {
      if (state.pairs.length) {
        selectPair(state.pairs[0].id);
      } else if (Object.keys(state.traces).length) {
        selectTrace(Object.keys(state.traces)[0]);
      } else if (Object.keys(state.kernels).length) {
        selectKernel(Object.keys(state.kernels)[0]);
      } else if (remote.manifest) {
        selectProfilesPage({ updateUrl: true });
      } else {
        state.mode = "single";
        isaSection.hidden = true;
        timelineSection.hidden = false;
        emptyState.hidden = false;
        cv.hidden = true;
        rebuildTabs();
      }
    } else {
      rebuildTabs();
      if (remote.manifest) renderBrowserTable();
    }
  }

  function rebuildTabs() {
    tabsEl.innerHTML = "";
    const traceKeys = Object.keys(state.traces);
    const kernelKeys = Object.keys(state.kernels);
    const openCount = state.pairs.length + traceKeys.length + kernelKeys.length;
    const allowClose = Boolean(remote.manifest) || openCount > 1;

    if (remote.manifest) {
      const count = (remote.manifest.profiles || []).length;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab tab-profiles" + (state.mode === "profiles" ? " active" : "");
      btn.innerHTML = `<span>Profiles</span><span class="tab-count">${count}</span>`;
      btn.title = "Browse all team profiles stored in Git LFS";
      btn.onclick = () => selectProfilesPage({ updateUrl: true });
      tabsEl.appendChild(btn);
      if (openCount > 0) {
        const sep = document.createElement("span");
        sep.className = "tab-sep";
        tabsEl.appendChild(sep);
      }
    }

    const addCloseBtn = (btn, kind, key) => {
      if (!allowClose) return;
      const x = document.createElement("span");
      x.className = "tab-close";
      x.textContent = "×";
      x.title = "Close tab";
      x.onclick = (ev) => {
        ev.stopPropagation();
        closeTab(kind, key);
      };
      btn.appendChild(x);
    };

    for (const pair of state.pairs) {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = state.mode === "compare" && state.currentPair?.id === pair.id;
      btn.className = "tab tab-cmp" + (active ? " active" : "");
      btn.innerHTML = `<span class="tab-kind">CMP</span><span>${escHtml(pair.name)}</span>`;
      btn.onclick = () => selectPair(pair.id);
      addCloseBtn(btn, "pair", pair.id);
      tabsEl.appendChild(btn);
    }
    if (state.pairs.length && traceKeys.length) {
      const sep = document.createElement("span");
      sep.className = "tab-sep";
      tabsEl.appendChild(sep);
    }
    for (const k of traceKeys) {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = state.mode === "single" && state.currentKey === k;
      btn.className = "tab" + (active ? " active" : "");
      btn.innerHTML = `<span>${escHtml(state.traces[k].title)}</span>`;
      btn.onclick = () => selectTrace(k);
      addCloseBtn(btn, "trace", k);
      tabsEl.appendChild(btn);
    }
    if (kernelKeys.length && (state.pairs.length || traceKeys.length)) {
      const sep = document.createElement("span");
      sep.className = "tab-sep";
      tabsEl.appendChild(sep);
    }
    for (const k of kernelKeys) {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = state.mode === "isa" && state.currentKernelKey === k;
      btn.className = "tab tab-isa" + (active ? " active" : "");
      const label = state.kernels[k].title.replace(/^ISA:\s*/i, "");
      btn.innerHTML = `<span class="tab-kind">ISA</span><span>${escHtml(label)}</span>`;
      btn.title = state.kernels[k].data.kernel_name || k;
      btn.onclick = () => selectKernel(k);
      addCloseBtn(btn, "kernel", k);
      tabsEl.appendChild(btn);
    }
  }

  // ---- Shared Bezier Arrow Drawer ----
  function drawArrow(ctx, x1, y1, x2, y2, color, width = 1.8, dashed = false) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    if (dashed) ctx.setLineDash([5, 3]);
    const dx = Math.max(24, Math.abs(x2 - x1) * 0.42);
    const cp1x = x1 + (x2 >= x1 ? dx : -dx * 0.4);
    const cp2x = x2 - (x2 >= x1 ? dx : -dx * 0.4);
    const sameRow = Math.abs(y2 - y1) < 6;
    const arcLift = sameRow ? -14 : 0;

    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.bezierCurveTo(cp1x, y1 + arcLift, cp2x, y2 + arcLift, x2, y2);
    ctx.stroke();

    // Compute tangent at endpoint for arrowhead
    const tx = x2 - cp2x;
    const ty = y2 - (y2 + arcLift);
    const ang = Math.atan2(ty, tx || 1);
    const hs = 5.5 + width * 0.6;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - hs * Math.cos(ang - 0.42), y2 - hs * Math.sin(ang - 0.42));
    ctx.lineTo(x2 - hs * Math.cos(ang + 0.42), y2 - hs * Math.sin(ang + 0.42));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // ---- Subsystem Pipeline Lane Classifier & Overlap Sub-Row Packer ----
  const SUBSYSTEM_LANES = [
    { key: "hc",   label: "GPU · HC / Norm",         rx: /hc_down|hc_up|hcd_simt|hcup_simt|hcmix|hc_zred|fin_down|fin_up|br_fin|rms_norm|mmt8_mix|mmth/i },
    { key: "pack", label: "GPU · Pack / Quant",      rx: /^pack:|q8rows|moe_q8|quant/i },
    { key: "mm",   label: "GPU · Dense MatMul / NAX",rx: /^mmt8|^mm:|^simt|^out_sg|qmm|qmv|gemm/i },
    { key: "gdn",  label: "GPU · GDN (Linear Attn)", rx: /gdn|pconv/i },
    { key: "att",  label: "GPU · Attention (SDPA)",  rx: /att|sdpa|rope/i },
    { key: "moe",  label: "GPU · MoE (Route + Exp)", rx: /moe|router|mmq8_rtr/i },
    { key: "ple",  label: "GPU · PLE / LM / Sample", rx: /ple|argmax|sample|lm_head|^k$|spec_commit|mtp_/i },
  ];

  function classifyGpuSubsystem(name) {
    const nm = baseOpName(name || "");
    for (const s of SUBSYSTEM_LANES) {
      if (s.rx.test(nm)) return s;
    }
    return { key: "other", label: "GPU · Other", rx: null };
  }

  function assignSubRows(items, getStart, getEnd, maxRows = 6) {
    const sorted = items.slice().sort((a, b) => getStart(a) - getStart(b) || (getEnd(b) - getStart(b)) - (getEnd(a) - getStart(a)));
    const rowEnds = [];
    const rowMap = new Map();
    for (const it of sorted) {
      const s = getStart(it);
      const e = getEnd(it);
      let chosen = -1;
      for (let r = 0; r < rowEnds.length; r++) {
        if (s >= rowEnds[r] - 1e-6) {
          chosen = r;
          break;
        }
      }
      if (chosen === -1) {
        if (rowEnds.length < maxRows) {
          chosen = rowEnds.length;
          rowEnds.push(e);
        } else {
          // Put into earliest-ending row if saturated
          let best = 0;
          for (let r = 1; r < rowEnds.length; r++) if (rowEnds[r] < rowEnds[best]) best = r;
          chosen = best;
          rowEnds[best] = Math.max(rowEnds[best], e);
        }
      } else {
        rowEnds[chosen] = e;
      }
      rowMap.set(it, chosen);
    }
    return { numRows: Math.max(1, rowEnds.length), rowMap };
  }

  function buildDisplayLanes(parsed) {
    const out = [];
    for (const lane of parsed.lanes) {
      if (state.splitSubsystems && lane.isGpu && lane.events.length > 4) {
        const buckets = new Map();
        for (const e of lane.events) {
          const sub = classifyGpuSubsystem(e.name);
          if (!buckets.has(sub.key)) buckets.set(sub.key, { id: `${lane.id}:${sub.key}`, label: sub.label, isGpu: true, isSubGpu: true, cat: lane.cat, events: [] });
          buckets.get(sub.key).events.push(e);
        }
        // Only split if events actually span >= 2 subsystems
        if (buckets.size >= 2) {
          const ordered = [];
          for (const s of SUBSYSTEM_LANES) {
            if (buckets.has(s.key)) ordered.push(buckets.get(s.key));
          }
          if (buckets.has("other")) ordered.push(buckets.get("other"));
          for (const b of ordered) out.push(b);
          continue;
        }
      }
      out.push(lane);
    }
    return out;
  }

  // ---- Instantaneous GPU utilization rows (compute % of each op's own peak; DRAM BW % in a separate row) ----
  const UTIL_ROWS = [
    { key: "c", label: "GPU compute", sub: "% of each op's peak", stroke: "#859900", fill: "rgba(133, 153, 0, 0.45)" },
    { key: "b", label: "Memory traffic", sub: "GB/s (modeled)", sub2: "orange = cache-served", stroke: "#268bd2", fill: "rgba(38, 139, 210, 0.35)" },
  ];

  function utilRowHeight() {
    return state.mode === "compare" ? 44 : 64;
  }

  function drawUtilBand(ctx, parsed, { W, leftPad, plotW, y, absStart, span, outRects, gap }) {
    const u = parsed.util;
    const npx = Math.max(1, Math.floor(plotW));
    const cols = { c: new Float64Array(npx), b: new Float64Array(npx) };
    // Time-weighted average of the step functions over each pixel column (exact when zoomed in)
    let k = bsearchLE(u.t, absStart);
    for (let px = 0; px < npx; px++) {
      const tA = absStart + (px * span) / npx;
      const tB = absStart + ((px + 1) * span) / npx;
      let cur = tA, aC = 0, aB = 0;
      while (cur < tB) {
        while (k + 1 < u.t.length && u.t[k + 1] <= cur) k++;
        const nxt = k + 1 < u.t.length ? Math.min(tB, u.t[k + 1]) : tB;
        if (k >= 0) { aC += u.c[k] * (nxt - cur); aB += u.b[k] * (nxt - cur); }
        cur = nxt;
      }
      cols.c[px] = aC / (tB - tA);
      cols.b[px] = aB / (tB - tA);
    }
    const rowH = utilRowHeight();
    UTIL_ROWS.forEach((row, ri) => {
      const ry = y + ri * (rowH + gap);
      const col = cols[row.key];
      let maxV = 0;
      for (let px = 0; px < npx; px++) maxV = Math.max(maxV, col[px]);
      const top = Math.max(1, Math.min(2, Math.ceil(maxV * 4) / 4));   // 100% scale; up to 200% when cache-resident traffic exceeds DRAM peak
      const plotTop = ry + 8, plotBot = ry + rowH - 4;
      const yOf = (v) => plotBot - (Math.min(v, top) / top) * (plotBot - plotTop);

      ctx.fillStyle = cssVar("--lane-odd");
      ctx.fillRect(0, ry, W, rowH);
      ctx.fillStyle = row.stroke;
      ctx.fillRect(8, ry + 8, 10, 8);
      ctx.fillStyle = cssVar("--fg-strong");
      ctx.font = "bold 11px ui-monospace, monospace";
      ctx.fillText(row.label, 22, ry + 16);
      ctx.font = "10px ui-monospace, monospace";
      ctx.fillStyle = cssVar("--muted");
      if (rowH >= 40) ctx.fillText(row.sub, 22, ry + 29);
      if (ri === 0 && u.hw?.name && rowH >= 56) ctx.fillText(u.hw.name.slice(0, 30), 22, ry + 42);
      if (row.sub2 && rowH >= 56) { ctx.fillStyle = "#cb4b16"; ctx.fillText(row.sub2, 22, ry + 42); }

      ctx.font = "9.5px ui-monospace, monospace";
      for (const v of [0.5, 1, 1.5, 2]) {
        if (v > top) break;
        const yy = yOf(v);
        if (v < top) {   // the top of the scale is implied; no line there
          ctx.strokeStyle = cssVar("--grid-line");
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(leftPad, yy); ctx.lineTo(leftPad + plotW, yy); ctx.stroke();
        }
        ctx.fillStyle = cssVar("--muted");
        const dram = u.hw?.dram_Bps;
        const lbl = row.key === "b" && dram ? fmtSI(v * dram, "B/s", 0) : `${Math.round(v * 100)}%`;
        ctx.fillText(lbl, leftPad - 6 - ctx.measureText(lbl).width, yy + 3);
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(leftPad, ry, plotW, rowH);
      ctx.clip();
      ctx.beginPath();
      ctx.moveTo(leftPad, plotBot);
      for (let px = 0; px < npx; px++) {
        const yy = yOf(col[px]);
        ctx.lineTo(leftPad + px, yy);
        ctx.lineTo(leftPad + px + 1, yy);
      }
      ctx.lineTo(leftPad + npx, plotBot);
      ctx.closePath();
      ctx.fillStyle = row.fill;
      ctx.fill();
      ctx.strokeStyle = row.stroke;
      ctx.lineWidth = 1;
      ctx.stroke();
      if (row.key === "b") {
        // DRAM cannot exceed its peak: modeled traffic above the DRAM-peak level must have been served by caches
        ctx.fillStyle = "rgba(203, 75, 22, 0.75)";
        const y1 = yOf(1);
        for (let px = 0; px < npx; px++) if (col[px] > 1) { const yy = yOf(col[px]); ctx.fillRect(leftPad + px, yy, 1, y1 - yy); }
      }
      ctx.restore();

      outRects.push({
        x: leftPad, y: ry, w: plotW, h: rowH,
        probe: (mx) => {
          const t = absStart + ((mx - leftPad) / plotW) * span;
          const i = bsearchLE(u.t, t);
          const px = Math.max(0, Math.min(npx - 1, Math.floor(mx - leftPad)));
          return {
            util: true, row: row.key, t, minT: parsed.minT,
            c: i >= 0 ? u.c[i] : 0, b: i >= 0 ? u.b[i] : 0,
            avgC: cols.c[px], avgB: cols.b[px], pxUs: span / npx, dram: u.hw?.dram_Bps || 0,
            e: i >= 0 ? u.top[i] : null,
          };
        },
      });
    });
    return UTIL_ROWS.length * (rowH + gap);
  }

  // ---- Generic Canvas Timeline Renderer (shared by single + compare panes) ----
  function drawPane(canvas, parsed, relStartUs, relEndUs, outRects, selectedEvId) {
    outRects.length = 0;
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.parentElement.clientWidth;
    if (W <= 0 || !parsed.lanes.length) return;
    const leftPad = 248;
    const rightPad = 14;
    const topPad = 26;
    const baseLaneH = state.mode === "compare" ? 32 : 36;
    const subRowH = state.mode === "compare" ? 20 : 22;
    const gap = 6;

    const dispLanes = buildDisplayLanes(parsed);
    const evAnchorY = new Map();
    const laneLayout = [];
    const utilOn = Boolean(state.showUtil && parsed.util && parsed.util.t.length);
    const utilH = utilOn ? UTIL_ROWS.length * (utilRowHeight() + gap) : 0;
    let curY = topPad + utilH;
    for (const lane of dispLanes) {
      const packed = assignSubRows(lane.events, (e) => e.ts, (e) => e.ts + (e.dur || 0), 5);
      const h = packed.numRows === 1 ? baseLaneH : Math.max(baseLaneH, packed.numRows * subRowH + 8);
      laneLayout.push({ lane, y: curY, h, packed });
      for (const e of lane.events) {
        const r = packed.rowMap.get(e) || 0;
        const barH = packed.numRows === 1 ? h - 10 : subRowH - 4;
        const barY = packed.numRows === 1 ? curY + 5 : curY + 4 + r * subRowH;
        evAnchorY.set(e._id, barY + barH / 2);
      }
      curY += h + gap;
    }
    const H = Math.max(130, curY + 8);

    canvas.style.height = H + "px";
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = cssVar("--canvas-bg");
    ctx.fillRect(0, 0, W, H);

    const plotW = Math.max(100, W - leftPad - rightPad);
    const span = Math.max(1, relEndUs - relStartUs);
    const absStart = parsed.minT + relStartUs;
    const absEnd = parsed.minT + relEndUs;

    const toX = (absT) => leftPad + ((absT - absStart) / span) * plotW;

    // Collect upstream/downstream node IDs for the selected event
    const selUpEdges = [];
    const selDownEdges = [];
    const highlightIds = new Set();
    if (selectedEvId && parsed.evById.has(selectedEvId)) {
      highlightIds.add(selectedEvId);
      const q = [{ id: selectedEvId, depth: 0 }];
      const seen = new Set([selectedEvId]);
      while (q.length && selUpEdges.length < 24) {
        const { id, depth } = q.shift();
        if (depth >= 6) continue;
        const inc = parsed.incoming.get(id) || [];
        for (const ed of inc) {
          selUpEdges.push(ed);
          highlightIds.add(ed.from);
          if (!seen.has(ed.from)) {
            seen.add(ed.from);
            q.push({ id: ed.from, depth: depth + 1 });
          }
        }
      }
      const out = parsed.outgoing.get(selectedEvId) || [];
      for (const ed of out.slice(0, 10)) {
        selDownEdges.push(ed);
        highlightIds.add(ed.to);
      }
    }

    // Time grid (relative ms from 0)
    ctx.strokeStyle = cssVar("--grid-line");
    ctx.fillStyle = cssVar("--fg");
    ctx.font = "10.5px ui-monospace, monospace";
    const ticks = 8;
    for (let i = 0; i <= ticks; i++) {
      const x = leftPad + (plotW * i) / ticks;
      const tMs = (relStartUs + (span * i) / ticks) / 1000;
      ctx.beginPath();
      ctx.moveTo(x, 16);
      ctx.lineTo(x, H);
      ctx.stroke();
      if (i === ticks) {
        ctx.textAlign = "right";
        ctx.fillText(tMs.toFixed(2) + " ms", x - 3, 13);
        ctx.textAlign = "left";
      } else {
        ctx.fillText(tMs.toFixed(2) + " ms", x + 3, 13);
      }
    }

    const filtering = Boolean(state.searchQuery.trim() || state.selectedOp || state.selectedIntrinsic);
    if (utilOn) drawUtilBand(ctx, parsed, { W, leftPad, plotW, y: topPad, absStart, span, outRects, gap });
    const gpuGaps = parsed.gpuSummary?.gaps || [];
    let drewGpuGaps = false;

    laneLayout.forEach(({ lane, y, h, packed }, li) => {
      ctx.fillStyle = li % 2 === 0 ? cssVar("--lane-even") : cssVar("--lane-odd");
      ctx.fillRect(0, y, W, h);
      ctx.fillStyle = cssVar("--fg-strong");
      ctx.font = "11px ui-monospace, monospace";
      const lblBase = packed.numRows > 1 ? `${lane.label} (×${packed.numRows})` : lane.label;
      const lbl = lblBase.length > 32 ? lblBase.slice(0, 31) + "…" : lblBase;
      ctx.fillText(lbl, 8, y + h / 2 + 4);

      // Draw GPU idle gap highlights across GPU lanes (once on primary GPU lane, or light band across split GPU lanes)
      if (state.showGaps && lane.isGpu && gpuGaps.length && (!lane.isSubGpu || !drewGpuGaps)) {
        const bandH = lane.isSubGpu
          ? laneLayout.filter((x) => x.lane.isSubGpu).reduce((acc, x) => Math.max(acc, x.y + x.h - y), h)
          : h;
        drewGpuGaps = true;
        for (const g of gpuGaps) {
          if (g.durUs < 150) continue;
          if (g.e < absStart || g.s > absEnd) continue;
          const x1 = toX(Math.max(g.s, absStart));
          const x2 = toX(Math.min(g.e, absEnd));
          const w = Math.max(1.5, x2 - x1);
          const isSelectedGap = selectedEvId && g.nextEventId === selectedEvId;
          ctx.fillStyle = isSelectedGap ? "rgba(220, 50, 47, 0.36)" : (lane.isSubGpu ? "rgba(220, 50, 47, 0.14)" : "rgba(220, 50, 47, 0.25)");
          ctx.fillRect(x1, y + 2, w, bandH - 4);
          ctx.fillStyle = "#dc322f";
          ctx.fillRect(x1, y + 2, w, isSelectedGap ? 3.5 : 2.5);
          ctx.fillRect(x1, y + bandH - (isSelectedGap ? 5.5 : 4.5), w, isSelectedGap ? 3.5 : 2.5);
          if (w >= 34) {
            ctx.fillStyle = "#dc322f";
            ctx.font = "bold 9.5px ui-monospace, monospace";
            ctx.fillText(`${(g.durUs / 1000).toFixed(2)}ms`, x1 + 2, y + 14);
          }
          outRects.push({ x: x1, y: y + 2, w: Math.max(w, 6), h: bandH - 4, gap: g, minT: parsed.minT });
        }
      }

      const barH = packed.numRows === 1 ? h - 10 : subRowH - 4;
      for (const e of lane.events) {
        const s = e.ts;
        const d = Math.max(e.dur || 0, span / plotW);
        if (s + d < absStart || s > absEnd) continue;
        const x1 = toX(Math.max(s, absStart));
        const x2 = toX(Math.min(s + d, absEnd));
        const w = Math.max(1.4, x2 - x1);
        const r = packed.rowMap.get(e) || 0;
        const barY = packed.numRows === 1 ? y + 5 : y + 4 + r * subRowH;
        const matched = matchesFilter(e);
        const isSel = e._id === selectedEvId;
        const isRel = highlightIds.has(e._id);
        let alpha = 1.0;
        if (filtering && !matched) alpha = 0.15;
        else if (selectedEvId && state.showDeps && !isRel) alpha = 0.45;

        ctx.globalAlpha = alpha;
        ctx.fillStyle = opColor(e.name, e.cat);
        ctx.fillRect(x1, barY, w, barH);

        if (isSel) {
          ctx.globalAlpha = 1.0;
          ctx.strokeStyle = "#dc322f";
          ctx.lineWidth = 2.4;
          ctx.strokeRect(x1 - 0.5, barY - 1, w + 1, barH + 2);
          ctx.strokeStyle = "#fdf6e3";
          ctx.lineWidth = 1.0;
          ctx.strokeRect(x1 + 1, barY + 0.5, Math.max(0, w - 2), Math.max(0, barH - 1));
        } else if (isRel && state.showDeps) {
          ctx.globalAlpha = 1.0;
          ctx.strokeStyle = "#073642";
          ctx.lineWidth = 1.4;
          ctx.strokeRect(x1, barY, w, barH);
        }

        if (w > 42 && (!filtering || matched)) {
          ctx.globalAlpha = 1.0;
          ctx.fillStyle = "#fdf6e3";
          ctx.font = (isSel ? "bold " : "") + "10px ui-monospace, monospace";
          const maxCh = Math.floor((w - 6) / 6.2);
          const nm = e.name.length > maxCh ? e.name.slice(0, Math.max(1, maxCh - 1)) + "…" : e.name;
          ctx.fillText(nm, x1 + 3, barY + barH / 2 + 3.5);
        }
        ctx.globalAlpha = 1.0;
        outRects.push({ x: x1, y: barY, w: Math.max(w, 4), h: barH, e, minT: parsed.minT });
      }
    });

    // Draw causal dependency arrows overlay!
    if (state.showDeps && selectedEvId && (selUpEdges.length || selDownEdges.length)) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(leftPad, topPad - 6, plotW, H - topPad + 6);
      ctx.clip();

      const drawEdgeList = (list, isDown) => {
        for (const ed of list) {
          const src = parsed.evById.get(ed.from);
          const dst = parsed.evById.get(ed.to);
          if (!src || !dst) continue;
          const sx = Math.max(leftPad + 1, Math.min(leftPad + plotW - 1, toX(src.ts + (src.dur || 0))));
          const sy = evAnchorY.get(src._id) ?? topPad + 16;
          const dx = Math.max(leftPad + 1, Math.min(leftPad + plotW - 1, toX(dst.ts)));
          const dy = evAnchorY.get(dst._id) ?? topPad + 16;
          if ((src.ts + (src.dur || 0) < absStart && dst.ts < absStart) || (src.ts > absEnd && dst.ts > absEnd)) {
            continue;
          }
          const col = isDown ? "#2aa198" : depEdgeColor(ed.kind, ed.critical);
          const lw = ed.critical && !isDown ? 2.3 : 1.5;
          drawArrow(ctx, sx, sy, dx, dy, col, lw, isDown);
        }
      };

      drawEdgeList(selDownEdges, true);
      drawEdgeList(selUpEdges, false);
      ctx.restore();
    }
  }

  function renderAll() {
    if (state.mode === "profiles") {
      return;
    }
    if (state.mode === "isa") {
      renderIsaCanvas();
      return;
    }
    if (state.mode === "compare" && state.currentPair) {
      const pA = state.traces[state.currentPair.baseKey].parsed;
      const pB = state.traces[state.currentPair.optKey].parsed;
      const selA = state.selectedEvent?.pane === "a" ? state.selectedEvent.eventId : null;
      const selB = state.selectedEvent?.pane === "b" ? state.selectedEvent.eventId : null;
      drawPane(cvA, pA, state.cmpViewA.start, state.cmpViewA.end, state.cmpViewA.rects, selA);
      drawPane(cvB, pB, state.cmpViewB.start, state.cmpViewB.end, state.cmpViewB.rects, selB);
      const wA = (state.cmpViewA.end - state.cmpViewA.start) / 1000;
      const wB = (state.cmpViewB.end - state.cmpViewB.start) / 1000;
      viewInfo.textContent =
        `Base: ${(state.cmpViewA.start / 1000).toFixed(2)}–${(state.cmpViewA.end / 1000).toFixed(2)} ms (${wA.toFixed(2)} ms)  |  ` +
        `Opt: ${(state.cmpViewB.start / 1000).toFixed(2)}–${(state.cmpViewB.end / 1000).toFixed(2)} ms (${wB.toFixed(2)} ms)`;
    } else if (state.currentKey && state.traces[state.currentKey]) {
      const p = state.traces[state.currentKey].parsed;
      const selS = state.selectedEvent?.pane === "single" ? state.selectedEvent.eventId : null;
      drawPane(cv, p, state.singleView.start, state.singleView.end, state.singleView.rects, selS);
      const w = (state.singleView.end - state.singleView.start) / 1000;
      viewInfo.textContent =
        `Window: ${(state.singleView.start / 1000).toFixed(3)} – ${(state.singleView.end / 1000).toFixed(3)} ms  (width: ${w.toFixed(3)} ms)`;
    }
  }

  // ---- Selected Event & Bubble Root-Cause Inspector ----
  function selectTimelineEvent(pane, traceKey, eventId, { centerIfOffscreen = false, zoomToFit = false } = {}) {
    const tr = state.traces[traceKey];
    if (!tr || !tr.parsed.evById.has(eventId)) {
      state.selectedEvent = null;
      inspectorPanel.hidden = true;
      renderAll();
      return;
    }
    state.selectedEvent = { pane, traceKey, eventId };
    const parsed = tr.parsed;
    const ev = parsed.evById.get(eventId);
    const view = pane === "single" ? state.singleView : pane === "a" ? state.cmpViewA : state.cmpViewB;
    const evStartRel = ev.ts - parsed.minT;
    const evEndRel = evStartRel + (ev.dur || 0);
    const bubble = ev.args?.bubble_analysis || ev._computed_bubble || null;

    if (zoomToFit) {
      const focusStart = bubble ? Math.max(0, evStartRel - bubble.gap_us * 1.4) : evStartRel;
      const spanNeed = Math.max(bubble ? bubble.gap_us * 4 : (ev.dur || 50) * 6, 4000);
      const width = Math.min(parsed.spanUs, spanNeed);
      const mid = (focusStart + evEndRel) / 2;
      view.start = Math.max(0, Math.min(parsed.spanUs - width, mid - width / 2));
      view.end = Math.min(parsed.spanUs, view.start + width);
    } else if (centerIfOffscreen && (evEndRel < view.start || evStartRel > view.end)) {
      const width = view.end - view.start;
      const mid = (evStartRel + evEndRel) / 2;
      view.start = Math.max(0, Math.min(Math.max(0, parsed.spanUs - width), mid - width / 2));
      view.end = Math.min(parsed.spanUs, view.start + width);
    }

    renderEventInspector();
    renderAll();
  }

  function renderEventInspector() {
    if (!state.selectedEvent) {
      inspectorPanel.hidden = true;
      return;
    }
    const { pane, traceKey, eventId } = state.selectedEvent;
    const tr = state.traces[traceKey];
    if (!tr || !tr.parsed.evById.has(eventId)) {
      inspectorPanel.hidden = true;
      return;
    }
    const parsed = tr.parsed;
    const ev = parsed.evById.get(eventId);
    const bubble = ev.args?.bubble_analysis || ev._computed_bubble || null;
    const upEdges = parsed.incoming.get(eventId) || [];
    const downEdges = parsed.outgoing.get(eventId) || [];

    inspectorPanel.hidden = false;
    const paneTag = pane === "a" ? "BASELINE · " : pane === "b" ? "OPTIMIZED · " : "";
    document.getElementById("insp-kicker").textContent =
      bubble ? `${paneTag}BUBBLE ROOT-CAUSE & CAUSAL DEPENDENCIES` : `${paneTag}SELECTED EVENT & CAUSAL DEPENDENCIES`;
    document.getElementById("insp-title").textContent = ev.name;

    const metaParts = [
      `Lane: ${ev._laneLabel || ev.cat || "—"}`,
      `Start: ${((ev.ts - parsed.minT) / 1000).toFixed(3)} ms`,
      `Dur: ${((ev.dur || 0) / 1000).toFixed(3)} ms (${(ev.dur || 0).toFixed(1)} µs)`,
    ];
    if (ev.args?.cmdbuffer_id) metaParts.push(`CB: ${ev.args.cmdbuffer_id}`);
    if (ev.args?.start_latency_us != null) metaParts.push(`GPU start-latency: ${ev.args.start_latency_us} µs`);
    if (ev.args?.reads?.length) metaParts.push(`Reads: ${ev.args.reads.join(", ")}`);
    if (ev.args?.writes?.length) metaParts.push(`Writes: ${ev.args.writes.join(", ")}`);
    document.getElementById("insp-meta").textContent = metaParts.join("  ·  ");
    renderCostBox(ev, parsed);
    renderHwCounters(ev, parsed, traceKey);

    // Primary blocker jump button
    const primaryUp = upEdges.find((e) => e.critical) || upEdges[0] || null;
    const btnBlocker = document.getElementById("btn-insp-blocker");
    if (primaryUp) {
      btnBlocker.hidden = false;
      btnBlocker.onclick = () => selectTimelineEvent(pane, traceKey, primaryUp.from, { centerIfOffscreen: true });
    } else {
      btnBlocker.hidden = true;
    }
    document.getElementById("btn-insp-focus").onclick = () =>
      selectTimelineEvent(pane, traceKey, eventId, { zoomToFit: true });
    document.getElementById("btn-insp-close").onclick = () => {
      state.selectedEvent = null;
      inspectorPanel.hidden = true;
      renderAll();
    };

    // Bubble Breakdown Box
    const bubbleBox = document.getElementById("insp-bubble-box");
    if (bubble) {
      bubbleBox.hidden = false;
      document.getElementById("insp-cause-badge").textContent = bubble.root_cause || "GPU Idle Bubble";
      document.getElementById("insp-gap-pill").textContent =
        `Preceding GPU idle gap: ${(bubble.gap_us / 1000).toFixed(3)} ms (${bubble.gap_us.toFixed(1)} µs) · ${bubble.transition || ""}`;
      const exPill = document.getElementById("insp-exact-pill");
      exPill.textContent = bubble.exact_cb_join ? "Exact Metal cmdbuffer_id join" : "Inferred / per-op linkage";
      document.getElementById("insp-diag").textContent = bubble.diagnosis || "";

      const barEl = document.getElementById("insp-breakdown-bar");
      const legEl = document.getElementById("insp-breakdown-legend");
      barEl.innerHTML = (bubble.breakdown || [])
        .map(
          (b) => `<div class="breakdown-seg" style="width:${Math.max(1.5, b.pct)}%;background:${b.color}" title="${escHtml(b.stage)}: ${b.us.toFixed(1)} µs (${b.pct}%)"></div>`
        )
        .join("");
      legEl.innerHTML = (bubble.breakdown || [])
        .map(
          (b) => `<span class="bd-item"><span class="swatch" style="background:${b.color}"></span><b>${escHtml(b.stage)}:</b> ${b.us.toFixed(1)} µs (${b.pct}%)</span>`
        )
        .join("");
    } else {
      bubbleBox.hidden = true;
    }

    // Causal Wait Chain Stepper
    const chainWrap = document.getElementById("insp-chain-wrap");
    const chainEl = document.getElementById("insp-chain");
    if (bubble?.chain?.length) {
      chainWrap.hidden = false;
      chainEl.innerHTML = "";
      bubble.chain.forEach((node, idx) => {
        if (idx > 0) {
          const arr = document.createElement("span");
          arr.className = "chain-arrow";
          arr.textContent = "→";
          chainEl.appendChild(arr);
        }
        const chip = document.createElement("button");
        chip.className = "chain-chip" + (node.id === eventId ? " current" : "");
        chip.innerHTML = `<span class="cc-role">${escHtml(node.role)}</span><span>${escHtml(node.label)}</span>`;
        chip.onclick = () => selectTimelineEvent(pane, traceKey, node.id, { centerIfOffscreen: true });
        chainEl.appendChild(chip);
      });
    } else {
      chainWrap.hidden = true;
    }

    // Upstream & Downstream Edge Lists
    const renderDepList = (el, edges, isUp) => {
      el.innerHTML = "";
      if (!edges.length) {
        el.innerHTML = `<div class="dep-empty">None recorded</div>`;
        return;
      }
      for (const ed of edges.slice(0, 16)) {
        const peerId = isUp ? ed.from : ed.to;
        const peer = parsed.evById.get(peerId);
        if (!peer) continue;
        const btn = document.createElement("button");
        btn.className = "dep-item" + (ed.critical ? " dep-crit" : "");
        btn.innerHTML =
          `<span><b>${escHtml(peer.name)}</b> <span style="color:var(--muted)">(${escHtml(ed.label || ed.kind)})</span></span>` +
          `<span class="dep-badge">${escHtml(ed.kind)}</span>`;
        btn.onclick = () => selectTimelineEvent(pane, traceKey, peerId, { centerIfOffscreen: true });
        el.appendChild(btn);
      }
    };
    renderDepList(document.getElementById("insp-up-list"), upEdges, true);
    renderDepList(document.getElementById("insp-down-list"), downEdges, false);
  }

  // Kernel / intrinsic / dtype / FLOPs / bytes / roofline readout for the selected event
  function renderCostBox(ev, parsed) {
    const box = document.getElementById("insp-cost");
    const c = ev._cost;
    if (!c) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const hw = parsed.util?.hw || null;
    const ai = c.flops != null && c.bytes ? c.flops / c.bytes : null;
    let bound = "—", roofEff = null;
    if (ai != null && c.peakVal && hw?.dram_Bps) {
      const ridge = c.peakVal / hw.dram_Bps;
      const attainable = Math.min(c.peakVal, ai * hw.dram_Bps);
      roofEff = c.rate != null ? c.rate / attainable : null;
      bound = ai < ridge ? `memory (AI ${ai.toFixed(1)} < ridge ${ridge.toFixed(0)})` : `compute (AI ${ai.toFixed(0)} ≥ ridge ${ridge.toFixed(0)})`;
    }
    const chips = [
      ["Kernel", c.kernel || "—"],
      ["Intrinsic", c.intrinsic || "—"],
      ["dtype", c.dtype || "—"],
      ["FLOPs", fmtSI(c.flops, "FLOP")],
      ...(c.flopsExec != null ? [["Executed FLOPs (tiles)", `${fmtSI(c.flopsExec, "FLOP")} · ${fmtPct(c.flops / c.flopsExec)} useful`]] : []),
      ["Achieved", `${fmtSI(c.rate, "FLOP/s")} · ${fmtPct(c.cFrac)} of ${c.peakKey || "peak"}${c.peakVal ? ` (${fmtSI(c.peakVal, "FLOP/s", 1)})` : ""}`],
      ["Memory traffic", fmtSI(c.bytes, "B")],
      ["Traffic rate", fmtTraffic(c.bw, hw?.dram_Bps).text],
      ["Roofline bound", bound],
      ["% of roofline", fmtPct(roofEff)],
      ["Cost basis", c.basis || "—"],
    ];
    box.innerHTML =
      chips.map(([k, v]) => `<div class="cost-chip"><span class="cost-k">${escHtml(k)}</span><span class="cost-v">${escHtml(v)}</span></div>`).join("") +
      (c.note ? `<div class="cost-note">${escHtml(c.note)}</div>` : "");
  }

  // Sampled hardware counters of the selected op, cache / memory first
  function renderHwCounters(ev, parsed, traceKey) {
    const box = document.getElementById("insp-hwc");
    const hc = ev.args?.hw_counters;
    if (!hc || !Object.keys(hc).length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const info = hwCounterInfo(traceKey) || {};
    const dram = parsed.util?.hw?.dram_Bps || null;
    const rank = (n) => (/L1/.test(n) ? 0 : /Last Level Cache/.test(n) ? 1 : /MMU/.test(n) ? 2 : /Bandwidth/.test(n) ? 3 : 4);
    const names = Object.keys(hc).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const cov = ev.args?.hw_counter_coverage;
    box.innerHTML =
      `<div class="hwc-head">Hardware counters <span class="hwc-sub">sampled by Instruments over this op` +
      (cov != null ? ` · ${(100 * cov).toFixed(0)}% of its time covered` : "") + `</span></div>` +
      names
        .map((n) => {
          const u = info[n]?.unit || "";
          const extra = dram && /GB\/s/.test(u) && /^GPU (Read |Write )?Bandwidth$/.test(n) ? ` · ${fmtHwCounter(n, hc[n], info, dram, { dram: true })} of DRAM peak` : "";
          return `<div class="cost-chip" title="${escHtml(info[n]?.description || n)}"><span class="cost-k">${escHtml(n)}</span>` +
            `<span class="cost-v">${escHtml(fmtHwCounter(n, hc[n], info, dram) + extra)}</span></div>`;
        })
        .join("");
  }

  function jumpToNextBubble() {
    let pane = "single";
    let traceKey = state.currentKey;
    if (state.mode === "compare" && state.currentPair) {
      pane = "a";
      traceKey = state.currentPair.baseKey;
    }
    const tr = traceKey ? state.traces[traceKey] : null;
    if (!tr || !tr.parsed.gpuSummary?.gaps?.length) return;
    const big = tr.parsed.gpuSummary.gaps.filter((g) => g.durUs >= 150);
    const list = big.length ? big : tr.parsed.gpuSummary.gaps;
    state.bubbleCursor = (state.bubbleCursor + 1) % list.length;
    const g = list[state.bubbleCursor];
    if (g.nextEventId) {
      selectTimelineEvent(pane, traceKey, g.nextEventId, { zoomToFit: true });
    }
  }

  // ---- Compare Mode KPIs & Transition Table ----
  function findPrimaryMtpTrans(gA, gB) {
    const cands = ["mtp_draft_multi → bstep", "mtp_draft → bstep"];
    for (const c of cands) {
      if (gA?.transStats[c] && gB?.transStats[c]) return c;
    }
    return null;
  }

  function renderCompareDetails(pair) {
    const trA = state.traces[pair.baseKey];
    const trB = state.traces[pair.optKey];
    const gA = trA.parsed.gpuSummary;
    const gB = trB.parsed.gpuSummary;

    document.getElementById("cmp-title-a").textContent = trA.file;
    document.getElementById("cmp-title-b").textContent = trB.file;
    document.getElementById("cmp-stats-a").innerHTML = gA
      ? `<span>GPU busy: <b>${gA.busyPct.toFixed(2)}%</b></span><span>Idle: <b>${gA.idleMs.toFixed(1)} ms</b> / ${gA.spanMs.toFixed(0)} ms</span><span>Gaps ≥0.5ms: <b>${gA.bigGapCount}</b> (${gA.bigGapMs.toFixed(1)} ms)</span>`
      : "";
    document.getElementById("cmp-stats-b").innerHTML = gB
      ? `<span>GPU busy: <b>${gB.busyPct.toFixed(2)}%</b></span><span>Idle: <b>${gB.idleMs.toFixed(1)} ms</b> / ${gB.spanMs.toFixed(0)} ms</span><span>Gaps ≥0.5ms: <b>${gB.bigGapCount}</b> (${gB.bigGapMs.toFixed(1)} ms)</span>`
      : "";

    const cards = [];
    if (gA && gB) {
      const mtpKey = findPrimaryMtpTrans(gA, gB);
      if (mtpKey) {
        const mA = gA.transStats[mtpKey];
        const mB = gB.transStats[mtpKey];
        const pct = ((mB.meanMs - mA.meanMs) / mA.meanMs) * 100;
        const mult = mA.meanMs / Math.max(mB.meanMs, 1e-6);
        cards.push({
          label: `Dominant Bubble (${mtpKey})`,
          before: `${mA.meanMs.toFixed(3)} ms`,
          after: `${mB.meanMs.toFixed(3)} ms`,
          delta: `${pct.toFixed(1)}% (${mult.toFixed(1)}× smaller)`,
          good: pct < 0,
          sub: `Median: ${mA.medMs.toFixed(3)} → ${mB.medMs.toFixed(3)} ms · Total: ${mA.sumMs.toFixed(1)} → ${mB.sumMs.toFixed(1)} ms`,
        });
      }

      const dBusy = gB.busyPct - gA.busyPct;
      cards.push({
        label: "GPU Duty Cycle (Busy %)",
        before: `${gA.busyPct.toFixed(2)}%`,
        after: `${gB.busyPct.toFixed(2)}%`,
        delta: `${dBusy >= 0 ? "+" : ""}${dBusy.toFixed(2)} pp`,
        good: dBusy > 0,
        sub: `Active GPU time over steady-state capture`,
      });

      const idlePctA = (100 * gA.idleMs) / gA.spanMs;
      const idlePctB = (100 * gB.idleMs) / gB.spanMs;
      const dIdlePct = ((idlePctB - idlePctA) / Math.max(idlePctA, 1e-6)) * 100;
      cards.push({
        label: "Total GPU Idle Fraction",
        before: `${idlePctA.toFixed(2)}%`,
        after: `${idlePctB.toFixed(2)}%`,
        delta: `${dIdlePct.toFixed(1)}% idle`,
        good: dIdlePct < 0,
        sub: `Raw idle: ${gA.idleMs.toFixed(1)} ms → ${gB.idleMs.toFixed(1)} ms`,
      });

      const dBig = gA.bigGapMs > 0 ? ((gB.bigGapMs - gA.bigGapMs) / gA.bigGapMs) * 100 : 0;
      cards.push({
        label: "Large GPU Bubbles (≥ 0.5 ms)",
        before: `${gA.bigGapCount} (${gA.bigGapMs.toFixed(1)} ms)`,
        after: `${gB.bigGapCount} (${gB.bigGapMs.toFixed(1)} ms)`,
        delta: `${dBig.toFixed(1)}%`,
        good: dBig < 0,
        sub: `Click any red gap or post-gap bar to inspect exact root cause`,
      });
    }

    compareKpis.innerHTML = cards
      .map(
        (c) => `<div class="kpi-card">
        <div class="kpi-label">${escHtml(c.label)}</div>
        <div class="kpi-vals">
          <span>${escHtml(c.before)}</span>
          <span class="kpi-arrow">→</span>
          <span class="kpi-after">${escHtml(c.after)}</span>
          <span class="delta-pill ${c.good ? "delta-good" : "delta-bad"}">${escHtml(c.delta)}</span>
        </div>
        <div class="kpi-sub">${escHtml(c.sub)}</div>
      </div>`
      )
      .join("");

    const tbl = document.getElementById("cmp-gap-table");
    document.getElementById("cmp-table-title").textContent =
      `GPU Idle Transition Gaps (${pair.name}) — Baseline vs Optimized`;
    const allKeys = new Set([
      ...Object.keys(gA?.transStats || {}),
      ...Object.keys(gB?.transStats || {}),
    ]);
    const rows = Array.from(allKeys)
      .map((k) => {
        const a = gA?.transStats[k] || null;
        const b = gB?.transStats[k] || null;
        return { k, a, b, score: (a?.sumMs || 0) + (b?.sumMs || 0) };
      })
      .sort((x, y) => y.score - x.score)
      .slice(0, 14);

    const fmt = (v, d = 3) => (v == null ? "—" : v.toFixed(d));
    tbl.innerHTML =
      `<thead><tr>
        <th>GPU Transition</th>
        <th class="num">Base n</th><th class="num">Base mean</th><th class="num">Base med</th><th class="num">Base sum</th>
        <th class="num">Opt n</th><th class="num">Opt mean</th><th class="num">Opt med</th><th class="num">Opt sum</th>
        <th class="num">Δ mean</th>
      </tr></thead><tbody>` +
      rows
        .map(({ k, a, b }) => {
          let deltaCell = `<span class="delta-pill delta-flat">—</span>`;
          if (a && b) {
            const pct = ((b.meanMs - a.meanMs) / Math.max(a.meanMs, 1e-6)) * 100;
            const cls = pct < -5 ? "delta-good" : pct > 5 ? "delta-bad" : "delta-flat";
            deltaCell = `<span class="delta-pill ${cls}">${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%</span>`;
          } else if (!a && b && k === "bstep → bstep_t") {
            deltaCell = `<span class="delta-pill delta-good">2-CB split (${(b.medMs * 1000).toFixed(0)} µs med)</span>`;
          }
          return `<tr class="clickable" data-trans="${escHtml(k)}">
            <td><b>${escHtml(k)}</b></td>
            <td class="num">${a ? a.count : "—"}</td>
            <td class="num">${a ? fmt(a.meanMs) + " ms" : "—"}</td>
            <td class="num">${a ? fmt(a.medMs) + " ms" : "—"}</td>
            <td class="num">${a ? fmt(a.sumMs, 1) + " ms" : "—"}</td>
            <td class="num">${b ? b.count : "—"}</td>
            <td class="num">${b ? fmt(b.meanMs) + " ms" : "—"}</td>
            <td class="num">${b ? fmt(b.medMs) + " ms" : "—"}</td>
            <td class="num">${b ? fmt(b.sumMs, 1) + " ms" : "—"}</td>
            <td class="num">${deltaCell}</td>
          </tr>`;
        })
        .join("") +
      `</tbody>`;

    tbl.querySelectorAll("tbody tr").forEach((tr) => {
      tr.onclick = () => zoomCompareToTransition(tr.dataset.trans, 80000);
    });
  }

  // ---- Code <-> Profile Attribution Story ----
  function formatDiffHtml(diffText) {
    return String(diffText || "")
      .split("\n")
      .map((line) => {
        const safe = escHtml(line);
        let cls = "diff-ctx";
        if (line.startsWith("+") && !line.startsWith("+++")) cls = "diff-add";
        else if (line.startsWith("-") && !line.startsWith("---")) cls = "diff-del";
        else if (line.startsWith("@@")) cls = "diff-hunk";
        return `<span class="diff-line ${cls}">${safe || " "}</span>`;
      })
      .join("");
  }

  function focusStoryStepInProfile(step, scrollToTimeline = false) {
    const ev = step?.profile_evidence;
    if (!ev) return;
    if (ev.pair) {
      const pair = state.pairs.find((p) => p.name.toLowerCase() === ev.pair.toLowerCase());
      if (pair) {
        if (state.mode !== "compare" || state.currentPair?.id !== pair.id) {
          selectPair(pair.id, false);
        }
        const widthUs = (ev.width_ms || 80) * 1000;
        if (ev.transition) {
          zoomCompareToTransition(ev.transition, widthUs, ev.opt_transition || null);
        }
      }
    }
    if (ev.callout) {
      evidenceBanner.hidden = false;
      evidenceBanner.innerHTML =
        `<b>Inspecting Change ${state.storyIdx + 1}/${state.story.steps.length} (${escHtml(step.short_title || step.title)}):</b> ` +
        `${escHtml(ev.callout)}`;
    }
    if (scrollToTimeline && !compareWrap.hidden) {
      compareWrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  function renderStory(focusProfile = false) {
    const st = state.story;
    if (!st || !st.steps?.length || state.mode === "isa") {
      storySection.hidden = true;
      evidenceBanner.hidden = true;
      return;
    }
    storySection.hidden = false;
    document.getElementById("story-title").textContent = st.title || "Performance PR Code ↔ Profile Map";
    const metaParts = [st.branch && `Branch: ${st.branch}`, st.commit && `Commit: ${st.commit}`, st.hardware].filter(Boolean);
    document.getElementById("story-meta").textContent = metaParts.join("  ·  ");

    const idx = Math.max(0, Math.min(st.steps.length - 1, state.storyIdx));
    state.storyIdx = idx;
    const step = st.steps[idx];
    document.getElementById("story-counter").textContent = `${idx + 1} / ${st.steps.length}`;
    document.getElementById("btn-story-prev").disabled = idx === 0;
    document.getElementById("btn-story-next").disabled = idx === st.steps.length - 1;
    document.getElementById("btn-story-toggle").textContent = state.storyCollapsed ? "Show code map" : "Hide code map";
    storyBody.hidden = state.storyCollapsed;

    storyPills.innerHTML = "";
    st.steps.forEach((s, i) => {
      const btn = document.createElement("button");
      btn.className = "story-pill" + (i === idx ? " active" : "");
      btn.textContent = `${i + 1}. ${s.short_title || s.title}`;
      btn.onclick = () => {
        state.storyIdx = i;
        state.storyCollapsed = false;
        renderStory(true);
      };
      storyPills.appendChild(btn);
    });

    document.getElementById("story-file").textContent = `${step.file}${step.symbol ? " · " + step.symbol : ""}`;
    document.getElementById("story-switch").textContent = step.switch || "";
    document.getElementById("story-switch").hidden = !step.switch;
    document.getElementById("story-diff").innerHTML = formatDiffHtml(step.diff);
    document.getElementById("story-why").textContent = step.why || "";

    const abEl = document.getElementById("story-ablation");
    abEl.innerHTML = (step.ablation || [])
      .map(
        (a) => `<div class="ablation-chip">
          <span class="ab-metric">${escHtml(a.metric)}</span>
          <span class="ab-val">${escHtml(a.before)} → ${escHtml(a.after)} <span class="delta-pill delta-good">${escHtml(a.delta)}</span></span>
        </div>`
      )
      .join("");

    document.getElementById("story-lookfor").textContent = step.profile_evidence?.callout || "";
    document.getElementById("btn-story-jump").onclick = () => focusStoryStepInProfile(step, true);

    if (focusProfile) focusStoryStepInProfile(step, false);
  }

  function zoomCompareToTransition(transKey, widthUs = 80000, optTransKey = null) {
    if (state.mode !== "compare" || !state.currentPair) return;
    const pA = state.traces[state.currentPair.baseKey].parsed;
    const pB = state.traces[state.currentPair.optKey].parsed;
    const repA = pA.gpuSummary?.transStats[transKey]?.rep;
    const repB = pB.gpuSummary?.transStats[optTransKey || transKey]?.rep || pB.gpuSummary?.transStats[transKey]?.rep;
    const centerOn = (view, parsed, rep) => {
      const half = widthUs / 2;
      if (rep) {
        const midRel = (rep.s + rep.e) / 2 - parsed.minT;
        let s = Math.max(0, midRel - half);
        let e = Math.min(parsed.spanUs, s + widthUs);
        s = Math.max(0, e - widthUs);
        view.start = s;
        view.end = e;
      } else {
        view.start = 0;
        view.end = Math.min(parsed.spanUs, widthUs);
      }
    };
    centerOn(state.cmpViewA, pA, repA);
    centerOn(state.cmpViewB, pB, repB);
    // Auto-select the representative post-bubble event on Baseline so user immediately sees its cause!
    if (repA?.nextEventId) {
      state.selectedEvent = { pane: "a", traceKey: state.currentPair.baseKey, eventId: repA.nextEventId };
      renderEventInspector();
    }
    renderAll();
  }

  function selectPair(pairId, autoZoom = true) {
    const pair = state.pairs.find((p) => p.id === pairId);
    if (!pair) return;
    state.mode = "compare";
    state.currentPair = pair;
    state.selectedOp = "";
    state.selectedEvent = null;
    state.bubbleCursor = -1;
    browserPanel.hidden = true;
    inspectorPanel.hidden = true;
    isaSection.hidden = true;
    timelineSection.hidden = false;
    rebuildTabs();
    if (remote.manifest) updateShareUrl(pair.shareQuery || "");

    timelineWrap.hidden = true;
    singleGrid.hidden = true;
    statsBar.hidden = true;
    compareWrap.hidden = false;
    compareKpis.hidden = false;
    compareTableCard.hidden = false;
    btnZoomMtp.hidden = false;
    lblLockSync.hidden = false;

    const pA = state.traces[pair.baseKey].parsed;
    const pB = state.traces[pair.optKey].parsed;
    const commonSpan = Math.max(pA.spanUs, pB.spanUs);
    state.cmpViewA.start = 0;
    state.cmpViewA.end = commonSpan;
    state.cmpViewB.start = 0;
    state.cmpViewB.end = commonSpan;

    renderCompareDetails(pair);
    renderStory(false);
    const mtpKey = autoZoom ? findPrimaryMtpTrans(pA.gpuSummary, pB.gpuSummary) : null;
    if (mtpKey) {
      zoomCompareToTransition(mtpKey, 80000);
    } else {
      renderAll();
    }
  }

  // ---- Single-Trace Mode ----
  function renderStats(parsed) {
    if (!parsed.xs.length) {
      statsBar.innerHTML = "";
      return;
    }
    const pills = [
      `Span: <b>${(parsed.spanUs / 1000).toFixed(2)} ms</b>`,
      `Events: <b>${parsed.xs.length}</b>`,
      `Lanes: <b>${parsed.lanes.length}</b>`,
    ];
    if (parsed.gpuSummary) {
      const g = parsed.gpuSummary;
      pills.push(`GPU active: <b>${g.busyMs.toFixed(2)} ms (${g.busyPct.toFixed(2)}%)</b>`);
      pills.push(`GPU idle: <b>${g.idleMs.toFixed(2)} ms</b>`);
      pills.push(`Gaps ≥0.5ms: <b>${g.bigGapCount} (${g.bigGapMs.toFixed(1)} ms)</b>`);
    }
    if (parsed.hasExactDeps) {
      let edgeCount = 0;
      for (const arr of parsed.incoming.values()) edgeCount += arr.length;
      pills.push(`Causal edges: <b>${edgeCount}</b>`);
    }
    if (parsed.util) {
      const u = parsed.util;
      const s = u.busyUs * 1e-6;
      pills.push(`FLOPs: <b>${fmtSI(u.flops, "FLOP")}</b> → <b>${fmtSI(s > 0 ? u.flops / s : null, "FLOP/s", 1)}</b> avg while busy`);
      pills.push(`Memory traffic: <b>${fmtSI(u.bytes, "B")}</b> → <b>${fmtSI(s > 0 ? u.bytes / s : null, "B/s", 0)}</b>`);
      if (u.hw?.name) pills.push(`HW: <b>${escHtml(u.hw.name)}</b>`);
      const cm = state.traces[state.currentKey]?.data?.metadata?.cost_model;
      if (cm?.name) pills.push(`Cost model: <b>${escHtml(cm.name)}</b>`);
    }
    const meta = state.traces[state.currentKey]?.data?.metadata;
    if (meta?.ane_events > 0) {
      pills.push(`ANE ops: <b>${meta.ane_events} (${meta.ane_total_ms.toFixed(2)} ms)</b>`);
      pills.push(`ANE overlap: <b>${meta.ane_hidden_layers} hidden / ${meta.ane_exposed_layers} exposed</b>`);
      if (meta.gpu_wait_for_ane_ms > 0) {
        pills.push(`GPU wait on ANE: <b>${meta.gpu_wait_for_ane_ms.toFixed(2)} ms</b>`);
      }
    }
    statsBar.innerHTML = pills.map((p) => `<div class="stat-pill">${p}</div>`).join("");
  }

  function renderAgg(xs) {
    const byName = new Map();
    let totalUs = 0;
    const q = state.searchQuery.trim().toLowerCase();
    for (const e of xs) {
      if (q && !(e.name || "").toLowerCase().includes(q) && !(e.cat || "").toLowerCase().includes(q)) {
        continue;
      }
      const k = baseOpName(e.name);
      const cur = byName.get(k) || { n: 0, dur: 0, cat: e.cat, flops: 0, bytes: 0, costDur: 0, cost: null, hw: {}, hwDur: 0 };
      const hc = e.args?.hw_counters;
      if (hc) {
        cur.hwDur += e.dur || 0;
        for (const col of HW_COUNTER_COLUMNS) if (hc[col.name] != null) cur.hw[col.name] = (cur.hw[col.name] || 0) + hc[col.name] * (e.dur || 0);
      }
      cur.n += 1;
      cur.dur += e.dur || 0;
      if (e._cost) {
        cur.cost = cur.cost || e._cost;
        cur.flops += e._cost.flops || 0;
        cur.bytes += e._cost.bytes || 0;
        cur.costDur += e.dur || 0;
      }
      byName.set(k, cur);
      totalUs += e.dur || 0;
    }
    const hasCost = Array.from(byName.values()).some((st) => st.cost);
    const hw = state.traces[state.currentKey]?.parsed?.util?.hw || null;
    const hwInfo = hwCounterInfo(state.currentKey) || {};
    const hwCols = HW_COUNTER_COLUMNS.filter((c) => hwInfo[c.name]);
    const rows = Array.from(byName.entries())
      .sort((a, b) => b[1].dur - a[1].dur)
      .slice(0, 30);

    const file = state.traces[state.currentKey]?.file || "Trace";
    document.getElementById("agg-title").textContent = `${file} — Breakdown`;
    const tbl = document.getElementById("agg-table");
    tbl.innerHTML =
      `<thead><tr><th>Op / Span</th><th class="num">Count</th><th class="num">Total ms</th><th class="num">Avg µs</th><th class="num">%</th>` +
      (hasCost ? `<th class="num" title="Achieved FLOP/s over the op's own peak (metadata.hw.compute[args.peak])">Compute</th><th class="num" title="Modeled memory traffic as % of the DRAM peak. Orange = above 100%: the excess was served by on-chip caches (hover for the rate).">Traffic</th>` : "") +
      hwCols.map((c) => `<th class="num hwc-col" title="Sampled hardware counter: ${escHtml(c.name)}${c.dram ? " (GB/s as % of the DRAM peak)" : ""}. ${escHtml(hwInfo[c.name]?.description || "")}">${escHtml(c.short)}</th>`).join("") +
      `<th class="bar-cell">Share</th></tr></thead><tbody>` +
      rows
        .map(([name, st]) => {
          const pct = totalUs > 0 ? (100 * st.dur) / totalUs : 0;
          const col = opColor(name, st.cat);
          const selCls = state.selectedOp === name ? " selected" : "";
          const safe = escHtml(name);
          let costCells = "";
          let sub = "";
          if (hasCost) {
            const c = st.cost;
            const s = st.costDur * 1e-6;
            const cF = c && c.peakVal && s > 0 && c.flops != null ? st.flops / s / c.peakVal : null;
            costCells =
              `<td class="num" title="${escHtml(fmtSI(s > 0 ? st.flops / s : null, "FLOP/s"))}">${fmtPct(cF, 0)}</td>` +
              (() => { const tr = fmtTraffic(c && c.bytes != null && s > 0 ? st.bytes / s : null, hw?.dram_Bps, { short: true });
                return `<td class="num${tr.over ? " over-peak" : ""}" title="${escHtml(tr.title)}">${escHtml(tr.text)}</td>`; })();
            if (c) sub = `<div class="op-sub">${escHtml([c.intrinsic, c.dtype].filter(Boolean).join(" · "))}</div>`;
          }
          return `<tr class="clickable${selCls}" data-op="${safe}">
            <td>${safe}${sub}</td>
            <td class="num">${st.n}</td>
            <td class="num">${(st.dur / 1000).toFixed(3)}</td>
            <td class="num">${(st.dur / st.n).toFixed(1)}</td>
            <td class="num">${pct.toFixed(1)}%</td>${costCells}${hwCols
              .map((c) => {
                const v = st.hwDur > 0 && st.hw[c.name] != null ? st.hw[c.name] / st.hwDur : null;
                return `<td class="num hwc-col">${escHtml(fmtHwCounter(c.name, v, hwInfo, hw?.dram_Bps, { dram: c.dram }))}</td>`;
              })
              .join("")}
            <td class="bar-cell"><div class="bar" style="width:${Math.min(100, pct * 2.2)}%;background:${col}"></div></td>
          </tr>`;
        })
        .join("") +
      `</tbody>`;

    tbl.querySelectorAll("tbody tr").forEach((tr) => {
      tr.onclick = () => {
        const op = tr.dataset.op;
        state.selectedOp = state.selectedOp === op ? "" : op;
        renderAgg(state.traces[state.currentKey].parsed.xs);
        renderAll();
      };
    });
    renderIntrinsics(xs);
  }

  // ---- Intrinsic Mix: occurrences of each (intrinsic, dtype) across the trace ----
  function renderIntrinsics(xs) {
    const card = document.getElementById("intrinsic-card");
    const tr0 = state.traces[state.currentKey];
    if (!tr0?.parsed?.util) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const hw = tr0.parsed.util.hw;
    const q = state.searchQuery.trim().toLowerCase();
    const groups = new Map();
    let totalUs = 0;
    for (const e of xs) {
      if (q && !(e.name || "").toLowerCase().includes(q) && !(e.cat || "").toLowerCase().includes(q)) continue;
      const key = intrinsicKey(e);
      const g = groups.get(key) || { key, n: 0, dur: 0, ops: new Set(), kernels: new Set(), dtypes: new Map(), flops: 0, bytes: 0, peakSec: 0, peaked: false };
      g.n += 1;
      g.dur += e.dur || 0;
      g.ops.add(baseOpName(e.name));
      if (e._cost) {
        if (e._cost.kernel) g.kernels.add(e._cost.kernel);
        if (e._cost.dtype) g.dtypes.set(e._cost.dtype, (g.dtypes.get(e._cost.dtype) || 0) + 1);
        g.flops += e._cost.flops || 0;
        g.bytes += e._cost.bytes || 0;
        // seconds the work would take at its own unit's peak -> compute % stays defined for mixed units
        if (e._cost.peakVal && e._cost.flops) { g.peakSec += e._cost.flops / e._cost.peakVal; g.peaked = true; }
      }
      groups.set(key, g);
      totalUs += e.dur || 0;
    }
    const rows = Array.from(groups.values()).sort((a, b) => b.dur - a.dur);
    const tbl = document.getElementById("intrinsic-table");
    tbl.innerHTML =
      `<thead><tr><th>Intrinsic</th><th>dtype</th><th class="num" title="Number of dispatches / events">Count</th><th class="num" title="Distinct op names">Ops</th>` +
      `<th class="num">Total ms</th><th class="num">%</th><th class="num">FLOPs</th><th class="num">Achieved</th><th class="num" title="Achieved over the peak of these events' unit">Compute</th><th class="num" title="Modeled memory traffic as % of the DRAM peak. Orange = above 100%: the excess was served by on-chip caches (hover for the rate).">Traffic</th></tr></thead><tbody>` +
      rows
        .map((g) => {
          const s = g.dur * 1e-6;
          const intr = g.key === NOT_ANNOTATED ? NOT_ANNOTATED : g.key.split("|")[0];
          const dt = g.key === NOT_ANNOTATED ? "—"
            : state.intrinsicByDtype ? g.key.split("|")[1]
            : Array.from(g.dtypes.entries()).sort((a, b) => b[1] - a[1]).map(([d, c]) => `${d} ×${c}`).join(", ");
          const rate = s > 0 && g.flops ? g.flops / s : null;
          const bw = s > 0 && g.bytes ? g.bytes / s : null;
          const cF = g.peaked && s > 0 ? g.peakSec / s : null;
          const selCls = state.selectedIntrinsic === g.key ? " selected" : "";
          const opsList = Array.from(g.ops).slice(0, 30).join(", ");
          const kList = Array.from(g.kernels).slice(0, 12).join(", ");
          return `<tr class="clickable${selCls}" data-key="${escHtml(g.key)}" title="${escHtml((kList ? "kernels: " + kList + "\n" : "") + "ops: " + opsList)}">
            <td>${escHtml(intr)}</td>
            <td>${escHtml(dt)}</td>
            <td class="num">${g.n}</td>
            <td class="num">${g.ops.size}</td>
            <td class="num">${(g.dur / 1000).toFixed(2)}</td>
            <td class="num">${totalUs > 0 ? ((100 * g.dur) / totalUs).toFixed(1) : "0.0"}%</td>
            <td class="num">${g.flops ? fmtSI(g.flops, "", 2) : "—"}</td>
            <td class="num">${fmtSI(rate, "FLOP/s", 1)}</td>
            <td class="num">${fmtPct(cF, 0)}</td>
            ${(() => { const tr = fmtTraffic(bw, hw?.dram_Bps, { short: true }); return `<td class="num${tr.over ? " over-peak" : ""}" title="${escHtml(tr.title)}">${escHtml(tr.text)}</td>`; })()}
          </tr>`;
        })
        .join("") +
      `</tbody>`;
    const grp = document.getElementById("intrinsic-group");
    grp.value = state.intrinsicByDtype ? "dtype" : "intrinsic";
    grp.onchange = () => {
      state.intrinsicByDtype = grp.value === "dtype";
      state.selectedIntrinsic = "";
      renderIntrinsics(state.traces[state.currentKey].parsed.xs);
      renderAll();
    };
    tbl.querySelectorAll("tbody tr").forEach((tr) => {
      tr.onclick = () => {
        const k = tr.dataset.key;
        state.selectedIntrinsic = state.selectedIntrinsic === k ? "" : k;
        renderIntrinsics(state.traces[state.currentKey].parsed.xs);
        renderAll();
      };
    });
  }

  function renderProfiles() {
    const keys = Object.keys(state.profiles);
    const card = document.getElementById("profile-card");
    if (!keys.length) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const prof = state.profiles[keys[0]].data;
    document.getElementById("profile-title").textContent = `Profile Summary (${state.profiles[keys[0]].file})`;
    const body = document.getElementById("profile-body");
    const parts = [];
    if (prof.gpu_command_buffer_totals_ms) {
      const entries = Object.entries(prof.gpu_command_buffer_totals_ms);
      const tot = entries.reduce((a, [, v]) => a + v, 0);
      parts.push(
        `<table><thead><tr><th>Command Buffer</th><th class="num">Total ms</th><th class="num">% GPU</th><th class="bar-cell">Share</th></tr></thead><tbody>` +
          entries
            .map(([k, v]) => {
              const pct = tot > 0 ? (100 * v) / tot : 0;
              return `<tr><td>${escHtml(k)}</td><td class="num">${v.toFixed(2)}</td><td class="num">${pct.toFixed(1)}%</td><td class="bar-cell"><div class="bar" style="width:${pct}%;background:${opColor(k, "metal-gpu-intervals")}"></div></td></tr>`;
            })
            .join("") +
          `</tbody></table>`
      );
    }
    body.innerHTML = parts.join("");
  }

  function selectTrace(key) {
    state.mode = "single";
    state.currentKey = key;
    state.selectedOp = "";
    state.selectedIntrinsic = "";
    state.selectedEvent = null;
    state.bubbleCursor = -1;
    browserPanel.hidden = true;
    inspectorPanel.hidden = true;
    isaSection.hidden = true;
    timelineSection.hidden = false;
    rebuildTabs();
    if (remote.manifest) {
      const pid = state.traces[key]?.profileId;
      updateShareUrl(pid ? `trace=${encodeURIComponent(pid)}` : "");
    }

    compareWrap.hidden = true;
    compareKpis.hidden = true;
    compareTableCard.hidden = true;
    btnZoomMtp.hidden = true;
    lblLockSync.hidden = true;
    timelineWrap.hidden = false;
    singleGrid.hidden = false;
    statsBar.hidden = false;

    const p = state.traces[key].parsed;
    // Auto-enable Subsystem Pipeline Lanes when viewing a single-lane per-op GPU trace (e.g. FMK_BPROF)
    const isPerOpGpu = p.lanes.length === 1 && p.lanes[0].isGpu && p.lanes[0].cat === "TurboServe GPU op";
    state.splitSubsystems = isPerOpGpu;
    chkSubsystems.checked = state.splitSubsystems;

    emptyState.hidden = p.xs.length > 0;
    cv.hidden = p.xs.length === 0;
    state.singleView.start = 0;
    state.singleView.end = p.spanUs;
    renderStats(p);
    renderAgg(p.xs);
    renderStory(false);
    renderAll();
  }

  // ---- Kernel ISA Multi-Iteration & Multi-SIMDgroup Pipelining Scheduler ----
  const WARP_BADGE_COLORS = ["#dc322f", "#268bd2", "#859900", "#b58900", "#d33682", "#2aa198", "#cb4b16", "#6c71c4"];
  const PIPE_ISSUE_GAP = {
    "Device Mem": 2,
    "NAX / Matrix": 2,
    "SFU": 4,
    "TG Mem": 1,
    "Const Mem": 1,
    "FP/INT ALU": 1,
    "Sync / Barrier": 1,
    "Addr / Ctrl": 1,
  };

  function buildIsaSchedule(block, numIters, numWarps) {
    const baseInsts = block.instructions || [];
    const baseDeps = block.deps || [];

    // Fast path: 1 iter x 1 SG uses exact precomputed schedule
    if (numIters === 1 && numWarps === 1) {
      const insts = baseInsts.map((ins) => ({ ...ins, sg: 0, iter: 0, baseIdx: ins.idx, baseId: ins.id }));
      const totalCyc = Math.max(1, block.total_cycles || 1);
      const stallCyc = block.stall_cycles || 0;
      const pipeBusy = computePipeBusy(insts, totalCyc);
      return {
        instructions: insts,
        deps: baseDeps,
        total_cycles: totalCyc,
        stall_cycles: stallCyc,
        mem_stall_cycles: block.mem_stall_cycles || 0,
        iter_bounds: [{ iter: 0, start: 0, end: totalCyc }],
        stall_bands: [],
        ii: totalCyc,
        overlap_pct: 0,
        core_issue_busy_pct: Math.min(100, (100 * insts.length) / totalCyc),
        all_warps_stalled_pct: Math.min(100, (100 * stallCyc) / totalCyc),
        speedup_vs_1sg: 1.0,
        pipe_busy: pipeBusy,
        numIters: 1,
        numWarps: 1,
      };
    }

    // Identify in-block SSA def -> base index, plus loop-carried phi back-edges!
    const defToIdx = new Map();
    for (const ins of baseInsts) {
      if (ins.def) defToIdx.set(ins.def, ins.idx);
    }
    const baseUpByIdx = Array.from({ length: baseInsts.length }, () => []);
    const baseIdxById = new Map(baseInsts.map((ins) => [ins.id, ins.idx]));
    for (const d of baseDeps) {
      const fi = baseIdxById.get(d.from);
      const ti = baseIdxById.get(d.to);
      if (fi != null && ti != null) {
        baseUpByIdx[ti].push({ fromIdx: fi, reg: d.reg, kind: d.kind });
      }
    }
    const loopCarriedByIdx = Array.from({ length: baseInsts.length }, () => []);
    for (const ins of baseInsts) {
      if (ins.opcode === "phi") {
        for (const u of ins.uses || []) {
          if (defToIdx.has(u)) {
            loopCarriedByIdx[ins.idx].push({ fromIdx: defToIdx.get(u), reg: u, kind: "loop_phi" });
          }
        }
      }
    }

    // Per-warp state
    const warps = Array.from({ length: numWarps }, (_, sg) => ({
      sg,
      it: 0,
      idx: 0,
      done: baseInsts.length === 0,
      prevIssue: -1,
      lastBarrierEnd: 0,
      // Map `${it}:${baseIdx}` -> scheduled node
      nodes: new Map(),
      iterStart: new Array(numIters).fill(Infinity),
      iterEnd: new Array(numIters).fill(0),
    }));

    const pipeNextFree = {};
    const schedInsts = [];
    const schedDeps = [];
    const stallBands = [];
    let allWarpsStalled = 0;
    let t = 0;
    let rr = 0;
    const totalTarget = numWarps * numIters * baseInsts.length;
    let issuedCount = 0;

    function evalWarpReady(w) {
      if (w.done) return null;
      const ins = baseInsts[w.idx];
      let depReady = w.prevIssue + 1;
      let blockerNode = null;
      let blockerReg = null;
      const upList = [];

      // Intra-iteration deps
      for (const u of baseUpByIdx[w.idx]) {
        const prod = w.nodes.get(`${w.it}:${u.fromIdx}`);
        if (!prod) continue;
        upList.push({ prod, reg: u.reg, kind: u.kind });
        if (prod.end_cyc > depReady) {
          depReady = prod.end_cyc;
          blockerNode = prod;
          blockerReg = u.reg;
        }
      }
      // Cross-iteration loop-carried phi deps (from iter - 1)
      if (w.it > 0) {
        for (const lc of loopCarriedByIdx[w.idx]) {
          const prod = w.nodes.get(`${w.it - 1}:${lc.fromIdx}`);
          if (!prod) continue;
          upList.push({ prod, reg: lc.reg, kind: "loop_phi" });
          if (prod.end_cyc > depReady) {
            depReady = prod.end_cyc;
            blockerNode = prod;
            blockerReg = lc.reg;
          }
        }
        // Barrier synchronization across iterations
        if (ins.pipe === "Sync / Barrier" && w.lastBarrierEnd > depReady) {
          depReady = w.lastBarrierEnd;
        }
      }
      const pipeFree = numWarps > 1 ? (pipeNextFree[ins.pipe] || 0) : 0;
      const readyAt = Math.max(depReady, pipeFree);
      return { ins, depReady, readyAt, blockerNode, blockerReg, upList };
    }

    let guard = 0;
    while (issuedCount < totalTarget && guard < 200000) {
      guard++;
      let pickedW = null;
      let pickedInfo = null;
      let minNextReady = Infinity;

      for (let k = 0; k < numWarps; k++) {
        const w = warps[(rr + k) % numWarps];
        if (w.done) continue;
        const info = evalWarpReady(w);
        if (info.readyAt <= t) {
          pickedW = w;
          pickedInfo = info;
          break;
        }
        if (info.readyAt < minNextReady) minNextReady = info.readyAt;
      }

      if (!pickedW) {
        if (!isFinite(minNextReady) || minNextReady <= t) {
          t++;
          allWarpsStalled++;
          continue;
        }
        // Fast-forward entire core stall band [t .. minNextReady)
        const stallLen = minNextReady - t;
        allWarpsStalled += stallLen;
        if (stallLen >= 2) stallBands.push({ s: t, e: minNextReady });
        t = minNextReady;
        continue;
      }

      const w = pickedW;
      const { ins, depReady, blockerNode, blockerReg, upList } = pickedInfo;
      const nid = `sg${w.sg}_it${w.it}_i${ins.idx}`;
      const stallCyc = Math.max(0, t - (w.prevIssue + 1));
      const endCyc = t + ins.lat_cyc;
      const node = {
        ...ins,
        id: nid,
        baseId: ins.id,
        baseIdx: ins.idx,
        sg: w.sg,
        iter: w.it,
        issue_cyc: t,
        end_cyc: endCyc,
        stall_cyc: stallCyc,
        blocker_id: blockerNode ? blockerNode.id : null,
        blocker_reg: blockerReg,
      };
      schedInsts.push(node);
      w.nodes.set(`${w.it}:${w.idx}`, node);
      if (t < w.iterStart[w.it]) w.iterStart[w.it] = t;
      if (endCyc > w.iterEnd[w.it]) w.iterEnd[w.it] = endCyc;
      if (ins.pipe === "Sync / Barrier" && endCyc > w.lastBarrierEnd) w.lastBarrierEnd = endCyc;

      for (const u of upList) {
        schedDeps.push({
          from: u.prod.id,
          to: nid,
          reg: u.reg,
          kind: u.kind,
          is_blocker: Boolean(blockerNode && u.prod.id === blockerNode.id && stallCyc > 0),
          critical: Boolean(u.kind !== "loop_phi" && ins.critical_path && u.prod.critical_path),
        });
      }

      w.prevIssue = t;
      if (numWarps > 1) {
        pipeNextFree[ins.pipe] = t + (PIPE_ISSUE_GAP[ins.pipe] || 1);
      }
      w.idx++;
      if (w.idx >= baseInsts.length) {
        w.idx = 0;
        w.it++;
        if (w.it >= numIters) w.done = true;
      }
      issuedCount++;
      rr = (w.sg + 1) % numWarps;
      t++;
    }

    const totalCyc = Math.max(1, ...schedInsts.map((x) => x.end_cyc));
    // Compute SG0 iteration bounds & Initiation Interval (II)
    const sg0 = warps[0];
    const iterBounds = [];
    for (let it = 0; it < numIters; it++) {
      if (isFinite(sg0.iterStart[it])) {
        iterBounds.push({ iter: it, start: sg0.iterStart[it], end: sg0.iterEnd[it] });
      }
    }
    const singleIterCyc = Math.max(1, block.total_cycles || 1);
    const ii =
      numIters > 1 && iterBounds.length >= 2
        ? (iterBounds[iterBounds.length - 1].end - iterBounds[0].end) / (iterBounds.length - 1)
        : totalCyc;
    const overlapPct = numIters > 1 ? Math.max(0, (1 - ii / singleIterCyc) * 100) : 0;
    const baseline1SgTotal = singleIterCyc * numIters * numWarps;
    const speedupVs1Sg = baseline1SgTotal / totalCyc;
    const sg0Stalls = schedInsts.filter((x) => x.sg === 0).reduce((a, x) => a + x.stall_cyc, 0);
    const pipeBusy = computePipeBusy(schedInsts, totalCyc);

    return {
      instructions: schedInsts,
      deps: schedDeps,
      total_cycles: totalCyc,
      stall_cycles: sg0Stalls,
      mem_stall_cycles: block.mem_stall_cycles || 0,
      iter_bounds: iterBounds,
      stall_bands: stallBands,
      ii,
      overlap_pct: overlapPct,
      core_issue_busy_pct: Math.min(100, (100 * schedInsts.length) / totalCyc),
      all_warps_stalled_pct: Math.min(100, (100 * allWarpsStalled) / totalCyc),
      speedup_vs_1sg: speedupVs1Sg,
      pipe_busy: pipeBusy,
      numIters,
      numWarps,
    };
  }

  function computePipeBusy(insts, totalCyc) {
    const byPipe = new Map();
    for (const ins of insts) {
      if (!byPipe.has(ins.pipe)) byPipe.set(ins.pipe, []);
      byPipe.get(ins.pipe).push([ins.issue_cyc, ins.end_cyc]);
    }
    const out = {};
    for (const [pipe, ivs] of byPipe.entries()) {
      ivs.sort((a, b) => a[0] - b[0]);
      let busy = 0;
      let cs = -1;
      let ce = -1;
      for (const [s, e] of ivs) {
        if (s > ce) {
          if (ce > cs) busy += ce - cs;
          cs = s;
          ce = e;
        } else if (e > ce) {
          ce = e;
        }
      }
      if (ce > cs) busy += ce - cs;
      out[pipe] = Math.min(100, (100 * busy) / Math.max(1, totalCyc));
    }
    return out;
  }

  // ---- Kernel ISA Per-Instruction Latency & SSA Dependency View ----
  function getActiveIsaBlock() {
    const k = state.kernels[state.currentKernelKey]?.data;
    if (!k || !k.blocks?.length) return null;
    const idx = Math.max(0, Math.min(k.blocks.length - 1, state.isaBlockIdx));
    return { kernel: k, block: k.blocks[idx], idx };
  }

  function renderIsaArgs(kernel, block) {
    const args = kernel?.args || [];
    if (!args.length) {
      isaArgsDrawer.hidden = true;
      return;
    }
    isaArgsDrawer.hidden = false;

    // Cache total kernel-wide buffer reference counts once per kernel
    if (!kernel._argKernelUses) {
      const ku = {};
      for (const bl of kernel.blocks || []) {
        for (const ins of bl.instructions || []) {
          if (ins.buffer) ku[ins.buffer] = (ku[ins.buffer] || 0) + 1;
        }
      }
      kernel._argKernelUses = ku;
    }
    const kernelUses = kernel._argKernelUses;

    // Count buffer references in the currently selected basic block
    const blockUses = {};
    for (const ins of block?.instructions || []) {
      if (ins.buffer) blockUses[ins.buffer] = (blockUses[ins.buffer] || 0) + 1;
    }

    // Group space counts for the concise drawer summary
    let nDev = 0;
    let nConst = 0;
    let nTg = 0;
    let nBuiltin = 0;
    for (const a of args) {
      if (a.space === "device") nDev++;
      else if (a.space === "constant") nConst++;
      else if (a.space === "threadgroup") nTg++;
      else nBuiltin++;
    }
    const spaceParts = [];
    if (nDev) spaceParts.push(`${nDev} device`);
    if (nConst) spaceParts.push(`${nConst} constant`);
    if (nTg) spaceParts.push(`${nTg} threadgroup`);
    if (nBuiltin) spaceParts.push(`${nBuiltin} builtin${nBuiltin === 1 ? "" : "s"}`);

    const activeEntries = Object.entries(blockUses).sort((a, b) => b[1] - a[1]);
    const activeHtml = activeEntries.length
      ? `Active in Block ${escHtml(block?.name || "")}: ` +
        activeEntries.map(([nm, cnt]) => `<code>${escHtml(nm)}</code> (${cnt} op${cnt === 1 ? "" : "s"})`).join(", ")
      : `No named buffers referenced in Block ${escHtml(block?.name || "")}`;

    isaArgsSummary.innerHTML =
      `<span class="isa-args-summary-title">Kernel Parameters (${args.length})</span>` +
      `<span class="isa-args-summary-meta">${escHtml(spaceParts.join(" · "))}</span>` +
      `<span class="isa-args-summary-active">${activeHtml}</span>`;

    const rowsHtml = args
      .map((a) => {
        const bCnt = blockUses[a.name] || 0;
        const kCnt = kernelUses[a.name] || 0;
        const dotCls =
          a.space === "device"
            ? "space-dev"
            : a.space === "threadgroup"
              ? "space-tg"
              : a.space === "constant"
                ? "space-cst"
                : "space-sys";
        const rowCls = bCnt > 0 ? "arg-row-active" : a.unused ? "arg-row-unused" : "";
        const spaceLbl =
          a.space === "device" || a.space === "constant" || a.space === "threadgroup"
            ? a.space
            : "builtin";
        const typeText =
          spaceLbl === "builtin" && a.space && a.space !== a.type
            ? `${a.type} (${a.space})`
            : a.type || "—";
        return `<tr class="${rowCls}">
          <td class="arg-reg-cell">${escHtml(a.reg)}</td>
          <td class="arg-name-cell">${escHtml(a.name)}</td>
          <td style="white-space:nowrap"><span class="arg-space-dot ${dotCls}"></span>${escHtml(spaceLbl)}</td>
          <td class="arg-type-cell">${escHtml(typeText)}</td>
          <td style="color:var(--muted);white-space:nowrap">${escHtml(a.access || "—")}</td>
          <td class="num">${bCnt > 0 ? `<span class="arg-use-hi">${bCnt}</span>` : "—"}</td>
          <td class="num" style="color:var(--muted)">${kCnt > 0 ? kCnt : "—"}</td>
        </tr>`;
      })
      .join("");

    isaArgsEl.innerHTML =
      `<table class="isa-args-table">
        <thead>
          <tr>
            <th>Reg</th>
            <th>Parameter</th>
            <th>Space</th>
            <th>Type</th>
            <th>Access</th>
            <th class="num">Block Ops</th>
            <th class="num">Kernel Ops</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  function selectKernel(key) {
    const kObj = state.kernels[key];
    if (!kObj) return;
    state.mode = "isa";
    state.currentKernelKey = key;
    const k = kObj.data;
    state.isaBlockIdx = k.default_block || 0;
    state.isaSelectedInstId = null;

    browserPanel.hidden = true;
    timelineSection.hidden = true;
    storySection.hidden = true;
    evidenceBanner.hidden = true;
    isaSection.hidden = false;
    rebuildTabs();
    if (remote.manifest) {
      const pid = kObj.profileId;
      updateShareUrl(pid ? `trace=${encodeURIComponent(pid)}` : "");
    }

    document.getElementById("isa-kernel-name").textContent = k.kernel_name || key;
    const totalInsts = k.summary?.instructions ?? (k.blocks || []).reduce((acc, b) => acc + (b.inst_count || 0), 0);
    const metaEl = document.getElementById("isa-meta");
    metaEl.textContent =
      `Source: ${k.source || kObj.file}  ·  Target: ${k.target_triple || "air64"}  ·  ${(k.blocks || []).length} blocks  ·  ${totalInsts.toLocaleString()} insts`;
    metaEl.title = k.latency_model || "";

    // Populate Basic Block dropdown
    isaBlockSelect.innerHTML = "";
    (k.blocks || []).forEach((b, i) => {
      const opt = document.createElement("option");
      opt.value = String(i);
      const loopTag = b.is_loop ? " ↻ LOOP" : "";
      const locTag = b.src_loc ? ` [${b.src_loc}]` : "";
      const hintTag = b.src_hint ? ` · ${b.src_hint}` : "";
      opt.textContent = `Block ${b.name}${locTag}${loopTag} — ${b.inst_count} insts · ${b.total_cycles} cyc (${b.stall_cycles} stall)${hintTag}`;
      if (i === state.isaBlockIdx) opt.selected = true;
      isaBlockSelect.appendChild(opt);
    });

    // Collapse large parameter lists (> 6) by default so the cycle timeline is immediately above the fold
    isaArgsDrawer.open = (k.args || []).length <= 6;

    // Default to 2 iters on loop blocks so cross-iteration pipelining is visible immediately!
    const defBlk = k.blocks[state.isaBlockIdx];
    state.isaLoopIters = defBlk?.is_loop && defBlk.inst_count <= 140 ? 2 : 1;
    state.isaNumWarps = 1;
    isaItersSelect.value = String(state.isaLoopIters);
    isaWarpsSelect.value = String(state.isaNumWarps);

    selectIsaBlock(state.isaBlockIdx);
  }

  function rebuildIsaScheduleAndRender() {
    const cur = getActiveIsaBlock();
    if (!cur) return;
    const { kernel, block } = cur;
    const sched = buildIsaSchedule(block, state.isaLoopIters, state.isaNumWarps);
    state.isaSchedule = sched;
    state.isaView.start = 0;
    state.isaView.end = Math.max(20, sched.total_cycles + 6);

    // Pre-select the SG0 instruction with the biggest stall so user sees SSA dependency arrows immediately!
    let bestStall = null;
    for (const ins of sched.instructions) {
      if (ins.sg !== 0) continue;
      if (!bestStall || ins.stall_cyc > bestStall.stall_cyc) bestStall = ins;
    }
    state.isaSelectedInstId = bestStall && bestStall.stall_cyc > 0 ? bestStall.id : sched.instructions[0]?.id || null;

    // KPI pills
    const blkLocTag = block.src_loc ? ` (${block.src_loc})` : "";
    const pills = [
      `Block: <b>${escHtml(block.name)}${escHtml(blkLocTag)}${block.is_loop ? " ↻" : ""}</b>`,
      `Scheduled Insts: <b>${sched.instructions.length}</b> (${block.inst_count} × ${sched.numIters}it × ${sched.numWarps}SG)`,
      `Makespan: <b>${sched.total_cycles} cyc</b>`,
    ];
    if (sched.numIters > 1) {
      pills.push(`Loop II: <b>${sched.ii.toFixed(1)} cyc/iter</b> (${sched.overlap_pct.toFixed(0)}% iter overlap)`);
    }
    if (sched.numWarps > 1) {
      pills.push(`Core Issue Busy: <b>${sched.core_issue_busy_pct.toFixed(1)}%</b>`);
      pills.push(`All-Warps Stalled: <b>${sched.all_warps_stalled_pct.toFixed(1)}%</b>`);
      pills.push(`Warp Latency Hiding: <b>${sched.speedup_vs_1sg.toFixed(2)}×</b> vs 1 SG`);
    } else {
      const stallPct = sched.total_cycles > 0 ? ((100 * sched.stall_cycles) / sched.total_cycles).toFixed(1) : "0.0";
      pills.push(`SG0 Stalls: <b>${sched.stall_cycles} cyc (${stallPct}%)</b>`);
      pills.push(`SSA / Loop Deps: <b>${sched.deps.length}</b>`);
    }
    document.getElementById("isa-kpis").innerHTML = pills.map((p) => `<div class="stat-pill">${p}</div>`).join("");

    // Pipe Utilization Meter Strip
    const pColors = kernel.pipe_colors || {};
    const meters = [
      { label: "Core Issue", pct: sched.core_issue_busy_pct, color: "#268bd2" },
      { label: "All-Warps Stall", pct: sched.all_warps_stalled_pct, color: "#dc322f" },
    ];
    for (const p of ["Device Mem", "TG Mem", "NAX / Matrix", "FP/INT ALU", "SFU"]) {
      if (sched.pipe_busy[p] != null) {
        meters.push({ label: p, pct: sched.pipe_busy[p], color: pColors[p] || "#586e75" });
      }
    }
    isaPipeUtil.hidden = false;
    isaPipeUtil.innerHTML =
      `<b style="color:var(--muted);font-size:10px;letter-spacing:0.05em">PIPE ACTIVITY:</b>` +
      meters
        .map(
          (m) => `<span class="pu-item"><span>${escHtml(m.label)}</span>` +
            `<span class="pu-meter"><span class="pu-fill" style="width:${m.pct.toFixed(1)}%;background:${m.color}"></span></span>` +
            `<b>${m.pct.toFixed(0)}%</b></span>`
        )
        .join("");

    const titleLoc = block.src_loc ? ` [${block.src_loc}]` : "";
    const titleHint = block.src_hint ? ` — ${block.src_hint}` : "";
    document.getElementById("isa-block-title").textContent =
      `Block ${block.name}${titleLoc}${block.is_loop ? " (Loop)" : ""}${titleHint} · ${sched.numIters} iter${sched.numIters > 1 ? "s" : ""} × ${sched.numWarps} SIMDgroup${sched.numWarps > 1 ? "s" : ""}` +
      (sched.numWarps > 1 ? " · red vertical bands = all warps stalled" : " · purple arrows = loop-carried phi deps");

    renderIsaArgs(kernel, block);
    renderIsaTable();
    renderIsaInspector();
    renderIsaCanvas();
  }

  function selectIsaBlock(blockIdx) {
    const k = state.kernels[state.currentKernelKey]?.data;
    if (!k || !k.blocks?.[blockIdx]) return;
    state.isaBlockIdx = blockIdx;
    rebuildIsaScheduleAndRender();
  }

  function renderIsaCanvas() {
    const cur = getActiveIsaBlock();
    const sched = state.isaSchedule;
    if (!cur || !sched) return;
    const { kernel, block } = cur;
    const rects = state.isaView.rects;
    rects.length = 0;

    const ctx = cvIsa.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const W = cvIsa.parentElement.clientWidth;
    if (W <= 0) return;

    // Always display every engine lane in kernel.pipe_order (even with 0 instructions in this block)
    // so lanes stay vertically consistent across blocks and before/after comparisons.
    const pipeOrder = [...(kernel.pipe_order || [])];
    for (const ins of sched.instructions) {
      if (ins.pipe && !pipeOrder.includes(ins.pipe)) pipeOrder.push(ins.pipe);
    }
    const pipeColors = kernel.pipe_colors || {};
    const leftPad = 152;
    const rightPad = 16;
    const topPad = sched.numIters > 1 ? 38 : 26;
    const baseLaneH = 36;
    const subRowH = sched.numWarps > 1 ? 18 : 22;
    const gap = 7;

    // Group scheduled instructions by pipe & auto-stack overlapping in-flight instructions into sub-rows!
    const pipeInsts = new Map(pipeOrder.map((p) => [p, []]));
    for (const ins of sched.instructions) {
      if (pipeInsts.has(ins.pipe)) pipeInsts.get(ins.pipe).push(ins);
    }

    const instAnchorY = new Map();
    const laneLayout = [];
    let curY = topPad;
    for (const pipe of pipeOrder) {
      const list = pipeInsts.get(pipe) || [];
      const maxSub = sched.numWarps > 1 ? Math.min(8, sched.numWarps + 2) : 5;
      const packed = assignSubRows(list, (x) => x.issue_cyc, (x) => x.end_cyc, maxSub);
      const h = packed.numRows === 1 ? baseLaneH : Math.max(baseLaneH, packed.numRows * subRowH + 8);
      laneLayout.push({ pipe, y: curY, h, list, packed });
      const barH = packed.numRows === 1 ? h - 10 : subRowH - 3;
      for (const ins of list) {
        const r = packed.rowMap.get(ins) || 0;
        const barY = packed.numRows === 1 ? curY + 5 : curY + 4 + r * subRowH;
        instAnchorY.set(ins.id, barY + barH / 2);
      }
      curY += h + gap;
    }
    const H = Math.max(160, curY + 10);

    cvIsa.style.height = H + "px";
    cvIsa.width = W * dpr;
    cvIsa.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = cssVar("--canvas-bg");
    ctx.fillRect(0, 0, W, H);

    const plotW = Math.max(100, W - leftPad - rightPad);
    const cStart = state.isaView.start;
    const cEnd = state.isaView.end;
    const span = Math.max(1, cEnd - cStart);
    const toX = (c) => leftPad + ((c - cStart) / span) * plotW;

    const byId = new Map();
    for (const ins of sched.instructions) byId.set(ins.id, ins);
    const selId = state.isaSelectedInstId;
    const upDeps = selId ? sched.deps.filter((d) => d.to === selId) : [];
    const downDeps = selId ? sched.deps.filter((d) => d.from === selId) : [];
    const relIds = new Set(selId ? [selId] : []);
    for (const d of upDeps) relIds.add(d.from);
    for (const d of downDeps) relIds.add(d.to);

    // Cycle grid
    ctx.strokeStyle = cssVar("--grid-line");
    ctx.fillStyle = cssVar("--fg");
    ctx.font = "10.5px ui-monospace, monospace";
    const ticks = 10;
    for (let i = 0; i <= ticks; i++) {
      const x = leftPad + (plotW * i) / ticks;
      const cyc = cStart + (span * i) / ticks;
      ctx.beginPath();
      ctx.moveTo(x, 16);
      ctx.lineTo(x, H);
      ctx.stroke();
      if (i === ticks) {
        ctx.textAlign = "right";
        ctx.fillText(`${Math.round(cyc)}c`, x - 3, 13);
        ctx.textAlign = "left";
      } else {
        ctx.fillText(`${Math.round(cyc)}c`, x + 3, 13);
      }
    }

    // Lanes (always render all engine lanes; dim idle lanes with 0 instructions)
    laneLayout.forEach(({ pipe, y, h, list, packed }, li) => {
      const empty = list.length === 0;
      ctx.fillStyle = li % 2 === 0 ? cssVar("--lane-even") : cssVar("--lane-odd");
      ctx.fillRect(0, y, W, h);
      ctx.save();
      if (empty) ctx.globalAlpha = 0.45;
      ctx.fillStyle = pipeColors[pipe] || "#586e75";
      ctx.fillRect(4, y + 6, 4, h - 12);
      ctx.fillStyle = empty ? cssVar("--fg") : cssVar("--fg-strong");
      ctx.font = "11px ui-monospace, monospace";
      const lbl = empty ? `${pipe} (0)` : (packed.numRows > 1 ? `${pipe} (×${packed.numRows})` : pipe);
      ctx.fillText(lbl, 13, y + h / 2 + 4);
      ctx.restore();
    });

    // Multi-SIMDgroup "All Warps Stalled" vertical red bands!
    if (sched.numWarps > 1 && sched.stall_bands?.length) {
      for (const b of sched.stall_bands) {
        if (b.e < cStart || b.s > cEnd) continue;
        const x1 = toX(Math.max(b.s, cStart));
        const x2 = toX(Math.min(b.e, cEnd));
        ctx.fillStyle = "rgba(220, 50, 47, 0.13)";
        ctx.fillRect(x1, topPad, Math.max(1.5, x2 - x1), H - topPad - 8);
      }
    }

    // Loop iteration start markers (when Loop Iters > 1) drawn cleanly in their own sub-band below cycle ticks
    if (sched.numIters > 1 && sched.iter_bounds?.length) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "rgba(108, 113, 196, 0.65)";
      ctx.fillStyle = "#6c71c4";
      ctx.font = "bold 9.5px ui-monospace, monospace";
      for (const ib of sched.iter_bounds) {
        if (ib.start < cStart || ib.start > cEnd) continue;
        const x = toX(ib.start);
        ctx.beginPath();
        ctx.moveTo(x, topPad - 15);
        ctx.lineTo(x, H - 6);
        ctx.stroke();
        ctx.fillText(`iter ${ib.iter}`, x + 4, topPad - 5);
      }
      ctx.restore();
    }

    // Instructions + Stall Wait Regions (in-flight instructions stacked cleanly into sub-rows!)
    for (const { pipe, y, h, list, packed } of laneLayout) {
      const barH = packed.numRows === 1 ? h - 10 : subRowH - 3;
      for (const ins of list) {
        const r = packed.rowMap.get(ins) || 0;
        const barY = packed.numRows === 1 ? y + 5 : y + 4 + r * subRowH;

        // Draw single-warp stall-wait bubble right before SG0 stalled instructions
        if (ins.stall_cyc > 0 && (sched.numWarps === 1 || ins.id === selId)) {
          const st0 = ins.issue_cyc - ins.stall_cyc;
          const st1 = ins.issue_cyc;
          if (st1 >= cStart && st0 <= cEnd) {
            const sx1 = toX(Math.max(st0, cStart));
            const sx2 = toX(Math.min(st1, cEnd));
            const sw = Math.max(1.5, sx2 - sx1);
            const isSel = ins.id === selId;
            ctx.fillStyle = isSel ? "rgba(220, 50, 47, 0.36)" : "rgba(220, 50, 47, 0.16)";
            ctx.fillRect(sx1, barY + 2, sw, Math.max(6, barH - 4));
            ctx.strokeStyle = "rgba(220, 50, 47, 0.65)";
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 2]);
            ctx.strokeRect(sx1, barY + 2, sw, Math.max(6, barH - 4));
            ctx.setLineDash([]);
            if (sw >= 34 && barH >= 14) {
              ctx.fillStyle = "#dc322f";
              ctx.font = "bold 9px ui-monospace, monospace";
              ctx.fillText(`wait ${ins.stall_cyc}c`, sx1 + 3, barY + barH / 2 + 3);
            }
          }
        }

        if (ins.end_cyc < cStart || ins.issue_cyc > cEnd) continue;
        const x1 = toX(Math.max(ins.issue_cyc, cStart));
        const x2 = toX(Math.min(ins.end_cyc, cEnd));
        const w = Math.max(2.2, x2 - x1);
        const isSel = ins.id === selId;
        const isRel = relIds.has(ins.id);

        ctx.globalAlpha = selId && state.isaShowDeps && !isRel ? 0.34 : 1.0;
        // Color by pipe (single warp) or by SIMDgroup color with pipe-tinted lane (multi-warp)!
        ctx.fillStyle = sched.numWarps > 1 ? WARP_BADGE_COLORS[ins.sg % WARP_BADGE_COLORS.length] : (pipeColors[pipe] || "#586e75");
        ctx.fillRect(x1, barY, w, barH);

        if (state.isaShowCp && ins.critical_path && ins.sg === 0) {
          ctx.globalAlpha = 1.0;
          ctx.fillStyle = "#d33682";
          ctx.fillRect(x1, barY - 2, w, 2);
        }
        if (isSel) {
          ctx.globalAlpha = 1.0;
          ctx.strokeStyle = "#dc322f";
          ctx.lineWidth = 2.4;
          ctx.strokeRect(x1 - 0.5, barY - 1, w + 1, barH + 2);
          ctx.strokeStyle = "#fdf6e3";
          ctx.lineWidth = 1.0;
          ctx.strokeRect(x1 + 1, barY + 0.5, Math.max(0, w - 2), Math.max(0, barH - 1));
        } else if (isRel && state.isaShowDeps) {
          ctx.globalAlpha = 1.0;
          ctx.strokeStyle = "#073642";
          ctx.lineWidth = 1.3;
          ctx.strokeRect(x1, barY, w, barH);
        }

        if (w > 34 && barH >= 13) {
          ctx.globalAlpha = 1.0;
          ctx.fillStyle = "#fdf6e3";
          ctx.font = (isSel ? "bold " : "") + (barH < 17 ? "9px" : "10px") + " ui-monospace, monospace";
          const prefix = sched.numWarps > 1 ? `SG${ins.sg} ` : (sched.numIters > 1 ? `i${ins.iter} ` : "");
          const fullLbl = prefix + ins.short;
          const maxCh = Math.floor((w - 5) / 5.8);
          const nm = fullLbl.length > maxCh ? fullLbl.slice(0, Math.max(1, maxCh - 1)) + "…" : fullLbl;
          ctx.fillText(nm, x1 + 3, barY + barH / 2 + 3.2);
        }
        ctx.globalAlpha = 1.0;
        rects.push({ x: x1, y: barY, w: Math.max(w, 5), h: barH, ins });
      }
    }

    // Draw SSA, barrier & loop-carried phi dependency arrows for selected instruction!
    if (state.isaShowDeps && selId) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(leftPad, topPad - 6, plotW, H - topPad + 6);
      ctx.clip();

      for (const ed of downDeps) {
        const src = byId.get(ed.from);
        const dst = byId.get(ed.to);
        if (!src || !dst) continue;
        const sx = Math.max(leftPad + 1, Math.min(leftPad + plotW - 1, toX(src.end_cyc)));
        const dx = Math.max(leftPad + 1, Math.min(leftPad + plotW - 1, toX(dst.issue_cyc)));
        const col = ed.kind === "loop_phi" ? "#6c71c4" : "#2aa198";
        drawArrow(ctx, sx, instAnchorY.get(src.id) ?? topPad + 16, dx, instAnchorY.get(dst.id) ?? topPad + 16, col, 1.6, true);
      }
      for (const ed of upDeps) {
        const src = byId.get(ed.from);
        const dst = byId.get(ed.to);
        if (!src || !dst) continue;
        const sx = Math.max(leftPad + 1, Math.min(leftPad + plotW - 1, toX(src.end_cyc)));
        const dx = Math.max(leftPad + 1, Math.min(leftPad + plotW - 1, toX(dst.issue_cyc)));
        const col = ed.kind === "loop_phi" ? "#6c71c4" : (ed.is_blocker || ed.critical ? "#dc322f" : depEdgeColor(ed.kind, false));
        const lw = ed.is_blocker ? 2.5 : 1.7;
        drawArrow(ctx, sx, instAnchorY.get(src.id) ?? topPad + 16, dx, instAnchorY.get(dst.id) ?? topPad + 16, col, lw, false);
      }
      ctx.restore();
    }

    document.getElementById("isa-view-info").innerHTML =
      `<span>Cycles: <b>${Math.round(cStart)} – ${Math.round(cEnd)}</b> (${Math.round(span)}c window)</span>` +
      (sched.numWarps > 1 ? `<span>Bars colored by SIMDgroup (SG0..SG${sched.numWarps - 1})</span>` : `<span>Click any bar or row to inspect SSA &amp; loop blockers</span>`);
  }

  function selectIsaInst(instId, centerIfOffscreen = false) {
    const sched = state.isaSchedule;
    if (!sched) return;
    state.isaSelectedInstId = instId;
    const ins = sched.instructions.find((x) => x.id === instId);
    if (ins && centerIfOffscreen) {
      const span = state.isaView.end - state.isaView.start;
      if (ins.end_cyc < state.isaView.start || ins.issue_cyc > state.isaView.end) {
        const mid = (ins.issue_cyc + ins.end_cyc) / 2;
        state.isaView.start = Math.max(0, mid - span / 2);
        state.isaView.end = state.isaView.start + span;
      }
    }
    renderIsaInspector();
    renderIsaTable();
    renderIsaCanvas();
    const selRow = document.querySelector("#isa-table tbody tr.selected");
    if (selRow) selRow.scrollIntoView({ block: "nearest" });
  }

  function renderIsaInspector() {
    const sched = state.isaSchedule;
    if (!sched || !state.isaSelectedInstId) {
      isaInspector.hidden = true;
      return;
    }
    const byId = new Map(sched.instructions.map((i) => [i.id, i]));
    const ins = byId.get(state.isaSelectedInstId);
    if (!ins) {
      isaInspector.hidden = true;
      return;
    }
    isaInspector.hidden = false;
    const ctxTag = `${sched.numWarps > 1 ? `SG${ins.sg} · ` : ""}${sched.numIters > 1 ? `iter ${ins.iter} · ` : ""}`;
    document.getElementById("isa-insp-short").textContent = `${ctxTag}#${ins.baseIdx ?? ins.idx}  ${ins.short}`;
    const meta = [
      `Pipe: ${ins.pipe} (${ins.tag})`,
      ins.src_file && ins.src_line ? `Source: ${ins.src_file}:${ins.src_line}` : null,
      `Issue: cyc ${ins.issue_cyc} → ${ins.end_cyc} (lat ${ins.lat_cyc}c)`,
      ins.stall_cyc > 0 ? `STALLED ${ins.stall_cyc} cycles waiting on ${ins.blocker_reg || "producer"}` : "No stall",
      ins.buffer ? `Buffer: [${ins.buffer}]` : null,
      ins.critical_path ? "ON CRITICAL PATH" : null,
    ].filter(Boolean);
    document.getElementById("isa-insp-meta").textContent = meta.join("  ·  ");
    document.getElementById("isa-insp-asm").textContent = ins.asm;

    const btnBlk = document.getElementById("btn-isa-blocker");
    if (ins.blocker_id && byId.has(ins.blocker_id)) {
      btnBlk.hidden = false;
      btnBlk.onclick = () => selectIsaInst(ins.blocker_id, true);
    } else {
      btnBlk.hidden = true;
    }
    document.getElementById("btn-isa-close").onclick = () => {
      state.isaSelectedInstId = null;
      isaInspector.hidden = true;
      renderIsaTable();
      renderIsaCanvas();
    };

    const upDeps = sched.deps.filter((d) => d.to === ins.id);
    const downDeps = sched.deps.filter((d) => d.from === ins.id);

    const renderList = (el, list, isUp) => {
      el.innerHTML = "";
      if (!list.length) {
        const ext = isUp && ins.external_uses?.length ? ` (reads loop/arg regs: ${ins.external_uses.join(", ")})` : "";
        el.innerHTML = `<div class="dep-empty">No in-block ${isUp ? "producers" : "consumers"}${escHtml(ext)}</div>`;
        return;
      }
      for (const ed of list) {
        const peer = byId.get(isUp ? ed.from : ed.to);
        if (!peer) continue;
        const btn = document.createElement("button");
        btn.className = "dep-item" + (ed.is_blocker ? " dep-crit" : "");
        const badge = ed.kind === "loop_phi" ? `LOOP-PHI (${ed.reg})` : (ed.is_blocker ? `BLOCKER (${ed.reg})` : `${ed.kind} ${ed.reg}`);
        const peerTag = sched.numIters > 1 ? `i${peer.iter} ` : "";
        btn.innerHTML =
          `<span><b>${peerTag}#${peer.baseIdx ?? peer.idx} ${escHtml(peer.short)}</b> <span style="color:var(--muted)">[${escHtml(peer.pipe)}, c${peer.issue_cyc}..${peer.end_cyc}]</span></span>` +
          `<span class="dep-badge">${escHtml(badge)}</span>`;
        btn.onclick = () => selectIsaInst(peer.id, true);
        el.appendChild(btn);
      }
    };
    renderList(document.getElementById("isa-insp-up"), upDeps, true);
    renderList(document.getElementById("isa-insp-down"), downDeps, false);
  }

  function renderIsaTable() {
    const cur = getActiveIsaBlock();
    const sched = state.isaSchedule;
    if (!cur || !sched) return;
    const { kernel, block } = cur;
    const pipeColors = kernel.pipe_colors || {};
    const byId = new Map(sched.instructions.map((i) => [i.id, i]));
    // Show SG0 instructions in the listing table (all iterations of SG0 so it stays crisp and readable!)
    const sg0Insts = sched.instructions.filter((i) => i.sg === 0);
    document.getElementById("isa-table-title").textContent =
      `AIR64 Assembly Listing — Block ${block.name} (SG0: ${sg0Insts.length} scheduled instructions across ${sched.numIters} iter${sched.numIters > 1 ? "s" : ""})`;

    const tbl = document.getElementById("isa-table");
    tbl.innerHTML =
      `<thead><tr>
        <th class="num">#</th>${sched.numIters > 1 ? `<th class="num">Iter</th>` : ""}<th class="num">Cycle</th><th class="num">Lat</th><th class="num">Stall</th>
        <th>Pipe</th><th>Buffer</th><th>AIR64 Instruction</th><th>Waiting On</th>
      </tr></thead><tbody>` +
      sg0Insts
        .map((ins) => {
          const selCls = ins.id === state.isaSelectedInstId ? " selected" : "";
          const pcol = pipeColors[ins.pipe] || "#586e75";
          const stallCell = ins.stall_cyc > 0 ? `<span class="stall-pill">${ins.stall_cyc}c</span>` : "—";
          const blk = ins.blocker_id ? byId.get(ins.blocker_id) : null;
          const waitStr = blk
            ? `${sched.numIters > 1 ? `i${blk.iter} ` : ""}#${blk.baseIdx ?? blk.idx} ${blk.short} (${ins.blocker_reg || ""})`
            : (ins.external_uses?.slice(0, 3).join(", ") || "—");
          const cpBadge = ins.critical_path ? ` <span class="cp-pill">CP</span>` : "";
          return `<tr class="clickable${selCls}" data-inst="${escHtml(ins.id)}">
            <td class="num">${ins.baseIdx ?? ins.idx}</td>
            ${sched.numIters > 1 ? `<td class="num">i${ins.iter}</td>` : ""}
            <td class="num">${ins.issue_cyc}..${ins.end_cyc}</td>
            <td class="num">${ins.lat_cyc}c</td>
            <td class="num">${stallCell}</td>
            <td><span class="pipe-dot" style="background:${pcol}"></span>${escHtml(ins.pipe)}</td>
            <td>${ins.buffer ? `<b>${escHtml(ins.buffer)}</b>` : "—"}</td>
            <td><code>${escHtml(ins.short)}</code>${cpBadge}</td>
            <td style="color:var(--muted)">${escHtml(waitStr)}</td>
          </tr>`;
        })
        .join("") +
      `</tbody>`;

    tbl.querySelectorAll("tbody tr").forEach((tr) => {
      tr.onclick = () => selectIsaInst(tr.dataset.inst, true);
    });
  }

  // ---- Zoom & Pan Helpers (single, compare, or ISA!) ----
  function zoomView(view, maxSpan, factor, anchorFrac, minSpan = 10) {
    const span = view.end - view.start;
    const newSpan = Math.max(minSpan, Math.min(maxSpan, span * factor));
    const anchor = view.start + span * anchorFrac;
    view.start = Math.max(0, anchor - newSpan * anchorFrac);
    view.end = Math.min(maxSpan, view.start + newSpan);
    view.start = Math.max(0, view.end - newSpan);
  }

  function panView(view, maxSpan, frac) {
    const span = view.end - view.start;
    const shift = span * frac;
    view.start = Math.max(0, Math.min(Math.max(0, maxSpan - span), view.start + shift));
    view.end = view.start + span;
  }

  function doZoom(factor, anchorFrac = 0.5, which = "both") {
    if (state.mode === "profiles") return;
    if (state.mode === "isa") {
      if (!state.isaSchedule) return;
      zoomView(state.isaView, Math.max(20, state.isaSchedule.total_cycles + 6), factor, anchorFrac, 12);
      renderIsaCanvas();
      return;
    }
    if (state.mode === "compare" && state.currentPair) {
      const pA = state.traces[state.currentPair.baseKey].parsed;
      const pB = state.traces[state.currentPair.optKey].parsed;
      const maxS = Math.max(pA.spanUs, pB.spanUs);
      if (state.lockSync || which === "both") {
        zoomView(state.cmpViewA, maxS, factor, anchorFrac);
        zoomView(state.cmpViewB, maxS, factor, anchorFrac);
      } else if (which === "a") {
        zoomView(state.cmpViewA, maxS, factor, anchorFrac);
      } else {
        zoomView(state.cmpViewB, maxS, factor, anchorFrac);
      }
      renderAll();
    } else if (state.currentKey) {
      zoomView(state.singleView, state.traces[state.currentKey].parsed.spanUs, factor, anchorFrac);
      renderAll();
    }
  }

  function doPan(frac) {
    if (state.mode === "profiles") return;
    if (state.mode === "isa") {
      if (!state.isaSchedule) return;
      panView(state.isaView, Math.max(20, state.isaSchedule.total_cycles + 6), frac);
      renderIsaCanvas();
      return;
    }
    if (state.mode === "compare" && state.currentPair) {
      const pA = state.traces[state.currentPair.baseKey].parsed;
      const pB = state.traces[state.currentPair.optKey].parsed;
      const maxS = Math.max(pA.spanUs, pB.spanUs);
      panView(state.cmpViewA, maxS, frac);
      panView(state.cmpViewB, maxS, frac);
      renderAll();
    } else if (state.currentKey) {
      panView(state.singleView, state.traces[state.currentKey].parsed.spanUs, frac);
      renderAll();
    }
  }

  function doReset() {
    if (state.mode === "profiles") return;
    if (state.mode === "isa") {
      if (!state.isaSchedule) return;
      state.isaView.start = 0;
      state.isaView.end = Math.max(20, state.isaSchedule.total_cycles + 6);
      renderIsaCanvas();
      return;
    }
    if (state.mode === "compare" && state.currentPair) {
      const pA = state.traces[state.currentPair.baseKey].parsed;
      const pB = state.traces[state.currentPair.optKey].parsed;
      const maxS = Math.max(pA.spanUs, pB.spanUs);
      state.cmpViewA.start = 0;
      state.cmpViewA.end = maxS;
      state.cmpViewB.start = 0;
      state.cmpViewB.end = maxS;
      renderAll();
    } else if (state.currentKey) {
      state.singleView.start = 0;
      state.singleView.end = state.traces[state.currentKey].parsed.spanUs;
      renderAll();
    }
  }

  // ---- Pointer Interaction for Timeline + ISA Canvases (Click vs Drag!) ----
  let dragInfo = null;

  function findHitIn(canvas, rects, clientX, clientY) {
    const r = canvas.getBoundingClientRect();
    const mx = clientX - r.left;
    const my = clientY - r.top;
    if (mx < 0 || my < 0 || mx > r.width || my > r.height) return null;
    for (let i = rects.length - 1; i >= 0; i--) {
      const b = rects[i];
      if (mx >= b.x && mx <= b.x + b.w && my >= b.y && my <= b.y + b.h) return b.probe ? b.probe(mx) : b;
    }
    return null;
  }

  function bindTimelineCanvas(canvas, which) {
    canvas.addEventListener("mousedown", (ev) => {
      const view = which === "single" ? state.singleView : which === "a" ? state.cmpViewA : state.cmpViewB;
      dragInfo = {
        which,
        canvas,
        x0: ev.clientX,
        y0: ev.clientY,
        moved: false,
        startA: state.cmpViewA.start,
        endA: state.cmpViewA.end,
        startB: state.cmpViewB.start,
        endB: state.cmpViewB.end,
        startS: view.start,
        endS: view.end,
      };
    });
    canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const r = canvas.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (ev.clientX - r.left - 248) / Math.max(100, canvas.clientWidth - 262)));
        doZoom(ev.deltaY > 0 ? 1.25 : 0.8, frac, which);
      },
      { passive: false }
    );
    canvas.addEventListener("dblclick", (ev) => {
      const view = which === "single" ? state.singleView : which === "a" ? state.cmpViewA : state.cmpViewB;
      const hit = findHitIn(canvas, view.rects, ev.clientX, ev.clientY);
      if (!hit) return;
      if (hit.gap) {
        if (state.mode === "compare") {
          zoomCompareToTransition(hit.gap.trans, Math.max(40000, hit.gap.durUs * 40));
        } else {
          const pad = Math.max(hit.gap.durUs * 10, 10000);
          const sRel = hit.gap.s - hit.minT;
          view.start = Math.max(0, sRel - pad);
          view.end = Math.min(state.traces[state.currentKey].parsed.spanUs, sRel + hit.gap.durUs + pad);
          renderAll();
        }
        return;
      }
      if (hit.e) {
        const dur = Math.max(hit.e.dur || 0, 20);
        const pad = dur * 0.5;
        const sRel = hit.e.ts - hit.minT;
        view.start = Math.max(0, sRel - pad);
        view.end = sRel + dur + pad;
        renderAll();
      }
    });
  }

  bindTimelineCanvas(cv, "single");
  bindTimelineCanvas(cvA, "a");
  bindTimelineCanvas(cvB, "b");

  // Bind ISA canvas
  cvIsa.addEventListener("mousedown", (ev) => {
    dragInfo = {
      which: "isa",
      canvas: cvIsa,
      x0: ev.clientX,
      y0: ev.clientY,
      moved: false,
      startS: state.isaView.start,
      endS: state.isaView.end,
    };
  });
  cvIsa.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const r = cvIsa.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (ev.clientX - r.left - 148) / Math.max(100, cvIsa.clientWidth - 164)));
      doZoom(ev.deltaY > 0 ? 1.25 : 0.8, frac, "isa");
    },
    { passive: false }
  );

  window.addEventListener("mouseup", (ev) => {
    if (dragInfo && !dragInfo.moved) {
      // Handle pure click -> select event / red gap / ISA instruction!
      if (dragInfo.which === "isa") {
        const hit = findHitIn(cvIsa, state.isaView.rects, ev.clientX, ev.clientY);
        if (hit && hit.ins) selectIsaInst(hit.ins.id, false);
      } else {
        const which = dragInfo.which;
        const view = which === "single" ? state.singleView : which === "a" ? state.cmpViewA : state.cmpViewB;
        const traceKey =
          which === "single"
            ? state.currentKey
            : which === "a"
              ? state.currentPair?.baseKey
              : state.currentPair?.optKey;
        const hit = findHitIn(dragInfo.canvas, view.rects, ev.clientX, ev.clientY);
        if (hit && hit.gap && hit.gap.nextEventId && traceKey) {
          selectTimelineEvent(which, traceKey, hit.gap.nextEventId);
        } else if (hit && hit.e && traceKey) {
          selectTimelineEvent(which, traceKey, hit.e._id);
        }
      }
    }
    dragInfo = null;
  });

  window.addEventListener("mousemove", (ev) => {
    if (dragInfo) {
      const dx = ev.clientX - dragInfo.x0;
      if (Math.abs(dx) > 4 || Math.abs(ev.clientY - dragInfo.y0) > 4) dragInfo.moved = true;
      if (!dragInfo.moved) return;

      if (dragInfo.which === "isa") {
        if (!state.isaSchedule) return;
        const plotW = Math.max(100, cvIsa.clientWidth - 168);
        const maxS = Math.max(20, state.isaSchedule.total_cycles + 6);
        const span = dragInfo.endS - dragInfo.startS;
        const shift = -(dx / plotW) * span;
        state.isaView.start = Math.max(0, Math.min(Math.max(0, maxS - span), dragInfo.startS + shift));
        state.isaView.end = state.isaView.start + span;
        renderIsaCanvas();
        return;
      }

      const plotW = Math.max(100, dragInfo.canvas.clientWidth - 262);
      if (dragInfo.which === "single") {
        const maxS = state.traces[state.currentKey].parsed.spanUs;
        const span = dragInfo.endS - dragInfo.startS;
        const shift = -(dx / plotW) * span;
        state.singleView.start = Math.max(0, Math.min(Math.max(0, maxS - span), dragInfo.startS + shift));
        state.singleView.end = state.singleView.start + span;
      } else {
        const pA = state.traces[state.currentPair.baseKey].parsed;
        const pB = state.traces[state.currentPair.optKey].parsed;
        const maxS = Math.max(pA.spanUs, pB.spanUs);
        const apply = (view, s0, e0) => {
          const span = e0 - s0;
          const shift = -(dx / plotW) * span;
          view.start = Math.max(0, Math.min(Math.max(0, maxS - span), s0 + shift));
          view.end = view.start + span;
        };
        if (state.lockSync || dragInfo.which === "a") apply(state.cmpViewA, dragInfo.startA, dragInfo.endA);
        if (state.lockSync || dragInfo.which === "b") apply(state.cmpViewB, dragInfo.startB, dragInfo.endB);
      }
      renderAll();
      return;
    }

    // Hover tooltips
    if (state.mode === "profiles") {
      tip.style.display = "none";
      return;
    }
    if (state.mode === "isa") {
      const hit = findHitIn(cvIsa, state.isaView.rects, ev.clientX, ev.clientY);
      if (hit && hit.ins) {
        const i = hit.ins;
        const sched = state.isaSchedule;
        const hdr = `${sched?.numWarps > 1 ? `SG${i.sg} · ` : ""}${sched?.numIters > 1 ? `iter ${i.iter} · ` : ""}#${i.baseIdx ?? i.idx} ${i.short}`;
        tip.style.display = "block";
        tip.style.left = Math.min(window.innerWidth - 490, ev.clientX + 14) + "px";
        tip.style.top = ev.clientY + 14 + "px";
        tip.textContent =
          `${hdr}\n` +
          `pipe: ${i.pipe} (${i.tag})  |  cycle: ${i.issue_cyc}..${i.end_cyc} (lat ${i.lat_cyc}c)\n` +
          (i.stall_cyc > 0 ? `STALL: waited ${i.stall_cyc} cycles on ${i.blocker_reg || "producer"}\n` : "") +
          (i.buffer ? `buffer: [${i.buffer}]\n` : "") +
          `asm: ${i.asm.slice(0, 120)}${i.asm.length > 120 ? "…" : ""}\n` +
          `(click to draw SSA & loop-carried dependency arrows)`;
      } else {
        tip.style.display = "none";
      }
      return;
    }

    let hit = null;
    if (state.mode === "compare") {
      hit =
        findHitIn(cvA, state.cmpViewA.rects, ev.clientX, ev.clientY) ||
        findHitIn(cvB, state.cmpViewB.rects, ev.clientX, ev.clientY);
    } else {
      hit = findHitIn(cv, state.singleView.rects, ev.clientX, ev.clientY);
    }

    if (hit && hit.util) {
      tip.style.display = "block";
      tip.style.left = Math.min(window.innerWidth - 490, ev.clientX + 14) + "px";
      tip.style.top = ev.clientY + 14 + "px";
      const e = hit.e;
      const ec = e?._cost;
      tip.textContent =
        `${hit.row === "b" ? "MEMORY TRAFFIC" : "GPU COMPUTE"} @ ${((hit.t - hit.minT) / 1000).toFixed(3)} ms\n` +
        `compute: ${fmtPct(hit.c)} of peak\nmemory traffic: ${fmtTraffic(hit.b * hit.dram, hit.dram).text}` +
        `\npixel avg (${hit.pxUs.toFixed(1)} µs): compute ${fmtPct(hit.avgC)} · traffic ${fmtTraffic(hit.avgB * hit.dram, hit.dram, { short: true }).text}` +
        (e ? `\nrunning: ${e.name}` + (ec ? `\n  ${ec.intrinsic || "?"} · ${ec.dtype || "?"} · ${fmtSI(ec.rate, "FLOP/s")} · ${fmtSI(ec.bw, "B/s")}` : "") : "\n(GPU idle)") +
        (e ? `\n(click to inspect this op)` : "");
    } else if (hit && hit.gap) {
      const g = hit.gap;
      tip.style.display = "block";
      tip.style.left = Math.min(window.innerWidth - 490, ev.clientX + 14) + "px";
      tip.style.top = ev.clientY + 14 + "px";
      tip.textContent =
        `GPU IDLE GAP: ${(g.durUs / 1000).toFixed(3)} ms (${g.durUs.toFixed(1)} µs)\n` +
        `transition: ${g.trans}\n` +
        `start: ${((g.s - hit.minT) / 1000).toFixed(3)} ms\n` +
        `(click to inspect root cause & blockers · double-click to zoom)`;
    } else if (hit && hit.e) {
      const e = hit.e;
      const bub = e.args?.bubble_analysis || e._computed_bubble;
      tip.style.display = "block";
      tip.style.left = Math.min(window.innerWidth - 490, ev.clientX + 14) + "px";
      tip.style.top = ev.clientY + 14 + "px";
      const extra = [];
      if (e.args?.cmdbuffer_id) extra.push(`cb: ${e.args.cmdbuffer_id}`);
      if (e.args?.start_latency_us != null) extra.push(`gpu_sched_lat: ${e.args.start_latency_us} µs`);
      if (bub) extra.push(`preceding bubble: ${(bub.gap_us / 1000).toFixed(3)} ms → ${bub.root_cause}`);
      if (e.args?.pipeline) extra.push(`pipeline: ${e.args.pipeline}`);
      if (e._cost) {
        const c = e._cost;
        if (c.kernel) extra.push(`kernel: ${c.kernel}`);
        extra.push(`intrinsic: ${c.intrinsic || "—"}  ·  dtype: ${c.dtype || "—"}`);
        extra.push(
          `compute: ${fmtSI(c.flops, "FLOP")} → ${fmtSI(c.rate, "FLOP/s")} (${fmtPct(c.cFrac)} of ${c.peakKey || "peak"})`
        );
        extra.push(`memory traffic: ${fmtSI(c.bytes, "B")} → ${fmtTraffic(c.bw, c.dramBps).text}`);
      }
      tip.textContent =
        `${e.name}\ncat: ${e.cat || "—"}\nstart: ${((e.ts - hit.minT) / 1000).toFixed(3)} ms\n` +
        `dur: ${(e.dur / 1000).toFixed(3)} ms (${(e.dur || 0).toFixed(1)} µs)` +
        (extra.length ? "\n" + extra.join("\n") : "") +
        `\n(click to inspect dependencies & blockers)`;
    } else {
      tip.style.display = "none";
    }
  });

  // Story navigation controls
  document.getElementById("btn-story-prev").onclick = () => {
    if (!state.story || state.storyIdx <= 0) return;
    state.storyIdx--;
    state.storyCollapsed = false;
    renderStory(true);
  };
  document.getElementById("btn-story-next").onclick = () => {
    if (!state.story || state.storyIdx >= state.story.steps.length - 1) return;
    state.storyIdx++;
    state.storyCollapsed = false;
    renderStory(true);
  };
  document.getElementById("btn-story-toggle").onclick = () => {
    state.storyCollapsed = !state.storyCollapsed;
    renderStory(false);
  };

  // Controls & keyboard shortcuts
  document.getElementById("btn-reset").onclick = doReset;
  document.getElementById("btn-zoom-in").onclick = () => doZoom(0.65);
  document.getElementById("btn-zoom-out").onclick = () => doZoom(1.5);
  btnNextBubble.onclick = jumpToNextBubble;
  btnZoomMtp.onclick = () => {
    if (!state.currentPair) return;
    const gA = state.traces[state.currentPair.baseKey].parsed.gpuSummary;
    const gB = state.traces[state.currentPair.optKey].parsed.gpuSummary;
    const mtpKey = findPrimaryMtpTrans(gA, gB) || "mtp_draft → bstep";
    zoomCompareToTransition(mtpKey, 80000);
  };
  chkGaps.addEventListener("change", () => {
    state.showGaps = chkGaps.checked;
    renderAll();
  });
  chkDeps.addEventListener("change", () => {
    state.showDeps = chkDeps.checked;
    renderAll();
  });
  chkSubsystems.addEventListener("change", () => {
    state.splitSubsystems = chkSubsystems.checked;
    renderAll();
  });
  chkUtil.addEventListener("change", () => {
    state.showUtil = chkUtil.checked;
    renderAll();
  });
  chkLock.addEventListener("change", () => {
    state.lockSync = chkLock.checked;
  });
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    if (state.mode === "single" && state.currentKey) {
      renderAgg(state.traces[state.currentKey].parsed.xs);
    }
    renderAll();
  });  // renderAgg also refreshes the Intrinsic Mix table

  // ISA Controls
  isaBlockSelect.addEventListener("change", () => {
    selectIsaBlock(parseInt(isaBlockSelect.value, 10) || 0);
  });
  isaItersSelect.addEventListener("change", () => {
    state.isaLoopIters = Math.max(1, Math.min(4, parseInt(isaItersSelect.value, 10) || 1));
    rebuildIsaScheduleAndRender();
  });
  isaWarpsSelect.addEventListener("change", () => {
    state.isaNumWarps = Math.max(1, Math.min(8, parseInt(isaWarpsSelect.value, 10) || 1));
    rebuildIsaScheduleAndRender();
  });
  chkIsaDeps.addEventListener("change", () => {
    state.isaShowDeps = chkIsaDeps.checked;
    renderIsaCanvas();
  });
  chkIsaCp.addEventListener("change", () => {
    state.isaShowCp = chkIsaCp.checked;
    renderIsaCanvas();
  });
  document.getElementById("btn-isa-reset").onclick = doReset;

  const themeBtn = document.getElementById("btn-theme");
  themeBtn.onclick = () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    const next = cur === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    themeBtn.textContent = next === "light" ? "Dark" : "Light";
    renderAll();
  };

  window.addEventListener("keydown", (ev) => {
    const ae = document.activeElement;
    if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT")) {
      if (ev.key === "Escape") ae.blur();
      return;
    }
    if (ev.key === "/") {
      ev.preventDefault();
      if (state.mode === "profiles") browserSearch.focus();
      else searchInput.focus();
    } else if (state.mode === "profiles") {
      return;
    } else if (ev.key === "r" || ev.key === "R" || ev.key === "0") {
      doReset();
    } else if (ev.key === "+" || ev.key === "=" || ev.key === "w" || ev.key === "W") {
      doZoom(0.7);
    } else if (ev.key === "-" || ev.key === "s" || ev.key === "S") {
      doZoom(1.4);
    } else if (ev.key === "a" || ev.key === "A" || ev.key === "ArrowLeft") {
      doPan(-0.2);
    } else if (ev.key === "d" || ev.key === "D" || ev.key === "ArrowRight") {
      doPan(0.2);
    } else if (ev.key === "n" || ev.key === "N") {
      if (state.mode !== "isa") jumpToNextBubble();
    } else if (ev.key === "Escape") {
      if (state.mode === "isa") {
        state.isaSelectedInstId = null;
        isaInspector.hidden = true;
        renderIsaTable();
        renderIsaCanvas();
      } else if (state.selectedEvent) {
        state.selectedEvent = null;
        inspectorPanel.hidden = true;
        renderAll();
      }
    }
  });

  window.addEventListener("resize", renderAll);

  // File input & Drag-and-drop (supports both .json and .json.gz)
  async function gunzipBytes(bytes) {
    const ds = new DecompressionStream("gzip");
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function ingestFiles(fileList) {
    let lastTraceKey = null;
    let lastKernelKey = null;
    for (const file of fileList) {
      try {
        let text;
        let cleanName = file.name;
        if (file.name.toLowerCase().endsWith(".gz")) {
          const raw = new Uint8Array(await file.arrayBuffer());
          const unzipped = await gunzipBytes(raw);
          text = new TextDecoder("utf-8").decode(unzipped);
          cleanName = file.name.slice(0, -3);
        } else {
          text = await file.text();
        }
        const res = registerJson(cleanName, JSON.parse(text));
        if (res && res.kind === "trace") lastTraceKey = res.key;
        if (res && res.kind === "kernel") lastKernelKey = res.key;
      } catch (err) {
        console.error("Failed to parse", file.name, err);
      }
    }
    detectPairs();
    renderProfiles();
    rebuildTabs();
    if (state.pairs.length) selectPair(state.pairs[0].id);
    else if (lastTraceKey) selectTrace(lastTraceKey);
    else if (lastKernelKey) selectKernel(lastKernelKey);
    renderStory(Boolean(state.story));
  }

  document.getElementById("file-input").addEventListener("change", (ev) => {
    if (ev.target.files?.length) ingestFiles(ev.target.files);
    ev.target.value = "";
  });

  const dropOverlay = document.getElementById("drop-overlay");
  let dragDepth = 0;
  window.addEventListener("dragenter", (ev) => {
    ev.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  });
  window.addEventListener("dragover", (ev) => ev.preventDefault());
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener("drop", (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    if (ev.dataTransfer?.files?.length) ingestFiles(ev.dataTransfer.files);
  });

  // =========================================================================
  // Hosted GitHub Pages Profile Browser + Client-Side WebCrypto AES-256-GCM
  // =========================================================================
  const remote = {
    config: null,            // data/site_config.json
    manifest: null,          // decrypted/parsed manifest.json
    passphrase: null,
    keyCache: new Map(),     // `${iters}:${saltHex}` -> CryptoKey
    loadedIds: new Map(),    // profile.id -> { kind, key }
    selectedForCompare: [],  // up to 2 profile ids
    activeTag: "",
    search: "",
    activeShareQuery: "",
  };

  const btnShare = document.getElementById("btn-share");
  const btnLock = document.getElementById("btn-lock");
  const browserPanel = document.getElementById("browser-panel");
  const browserTitle = document.getElementById("browser-title");
  const browserSearch = document.getElementById("browser-search");
  const browserTags = document.getElementById("browser-tags");
  const browserTable = document.getElementById("browser-table");
  const btnBrowserCompare = document.getElementById("btn-browser-compare");
  const unlockBackdrop = document.getElementById("unlock-backdrop");
  const unlockTitle = document.getElementById("unlock-title");
  const unlockForm = document.getElementById("unlock-form");
  const unlockInput = document.getElementById("unlock-input");
  const unlockRemember = document.getElementById("unlock-remember");
  const unlockError = document.getElementById("unlock-error");
  const btnUnlockSubmit = document.getElementById("btn-unlock-submit");
  const btnUnlockCancel = document.getElementById("btn-unlock-cancel");

  function bytesToHex(u8) {
    return Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function decryptTve1(arrayBuffer, passphrase) {
    const u8 = new Uint8Array(arrayBuffer);
    if (u8.byteLength < 52) throw new Error("Encrypted payload too small");
    const magic = new TextDecoder().decode(u8.subarray(0, 4));
    if (magic !== "TVE1") throw new Error("Unsupported envelope magic: " + magic);
    const iters = new DataView(arrayBuffer, 4, 4).getUint32(0, false);
    const salt = u8.subarray(8, 24);
    const iv = u8.subarray(24, 36);
    const header = u8.subarray(0, 36);
    const ct = u8.subarray(36);

    const cacheKey = `${iters}:${bytesToHex(salt)}`;
    let aesKey = remote.keyCache.get(cacheKey);
    if (!aesKey) {
      const keyMat = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(passphrase),
        "PBKDF2",
        false,
        ["deriveKey"]
      );
      aesKey = await crypto.subtle.deriveKey(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations: iters },
        keyMat,
        { name: "AES-GCM", length: 256 },
        false,
        ["decrypt"]
      );
      remote.keyCache.set(cacheKey, aesKey);
    }
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: header },
      aesKey,
      ct
    );
    return new Uint8Array(plainBuf);
  }

  async function fetchDecodedJson(relUrl) {
    const resp = await fetch(relUrl, { cache: "no-cache" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${relUrl}`);
    const buf = await resp.arrayBuffer();
    let bytes;
    if (remote.config && remote.config.encrypted) {
      const gzBytes = await decryptTve1(buf, remote.passphrase);
      bytes = await gunzipBytes(gzBytes);
    } else if (relUrl.endsWith(".gz")) {
      bytes = await gunzipBytes(new Uint8Array(buf));
    } else {
      bytes = new Uint8Array(buf);
    }
    return JSON.parse(new TextDecoder("utf-8").decode(bytes));
  }

  function updateShareUrl(queryStr) {
    remote.activeShareQuery = queryStr || "";
    btnShare.hidden = !remote.activeShareQuery;
    if (location.protocol.startsWith("http")) {
      const url = new URL(location.href);
      url.search = queryStr ? `?${queryStr}` : "";
      history.replaceState(null, "", url.toString());
    }
  }

  function selectProfilesPage({ updateUrl = true } = {}) {
    state.mode = "profiles";
    tip.style.display = "none";
    timelineSection.hidden = true;
    isaSection.hidden = true;
    storySection.hidden = true;
    evidenceBanner.hidden = true;
    inspectorPanel.hidden = true;
    isaInspector.hidden = true;
    browserPanel.hidden = false;
    rebuildTabs();
    renderBrowserTags();
    renderBrowserTable();
    if (updateUrl) updateShareUrl("");
  }

  async function loadRemoteProfile(profileId, { focus = true, updateUrl = true } = {}) {
    if (!remote.manifest) return null;
    const entry = (remote.manifest.profiles || []).find((p) => p.id === profileId);
    if (!entry) return null;

    let reg = remote.loadedIds.get(profileId);
    if (!reg) {
      const data = await fetchDecodedJson(entry.blob);
      // Preserve clean human title inside metadata when absent
      if (data && Array.isArray(data.traceEvents)) {
        data.metadata = data.metadata || {};
        if (!data.metadata.operation && entry.title) data.metadata.operation = entry.title;
      }
      const fname = `${entry.id.replace(/\//g, "__")}.json`;
      reg = registerJson(fname, data);
      if (reg) {
        if (reg.kind === "trace" && state.traces[reg.key]) {
          state.traces[reg.key].title = entry.title || state.traces[reg.key].title;
          state.traces[reg.key].profileId = profileId;
        } else if (reg.kind === "kernel" && state.kernels[reg.key]) {
          state.kernels[reg.key].profileId = profileId;
        }
        remote.loadedIds.set(profileId, reg);
      }
    }
    if (!reg) return null;

    renderProfiles();
    rebuildTabs();
    renderBrowserTable();
    if (focus) {
      if (reg.kind === "trace") {
        emptyState.hidden = true;
        cv.hidden = false;
        selectTrace(reg.key);
        renderStory(false);
      } else if (reg.kind === "kernel") {
        selectKernel(reg.key);
      }
      if (updateUrl) updateShareUrl(`trace=${encodeURIComponent(profileId)}`);
    }
    return reg;
  }

  async function compareRemoteProfiles(idA, idB) {
    const regA = await loadRemoteProfile(idA, { focus: false, updateUrl: false });
    const regB = await loadRemoteProfile(idB, { focus: false, updateUrl: false });
    if (!regA || !regB || regA.kind !== "trace" || regB.kind !== "trace") return;
    const pairId = `cmp:${idA}::${idB}`;
    const entryA = remote.manifest.profiles.find((p) => p.id === idA);
    const entryB = remote.manifest.profiles.find((p) => p.id === idB);
    const name = `${(entryA?.title || idA).slice(0, 24)} vs ${(entryB?.title || idB).slice(0, 24)}`;
    const shareQuery = `compare=${encodeURIComponent(idA)},${encodeURIComponent(idB)}`;
    state.pairs = state.pairs.filter((p) => p.id !== pairId);
    state.pairs.unshift({ id: pairId, name, baseKey: regA.key, optKey: regB.key, shareQuery });
    rebuildTabs();
    selectPair(pairId);
    updateShareUrl(shareQuery);
  }

  function renderBrowserTags() {
    if (!remote.manifest) return;
    const counts = new Map();
    for (const p of remote.manifest.profiles || []) {
      for (const t of p.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    }
    browserTags.innerHTML = "";
    const addPill = (label, val) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tag-pill" + (remote.activeTag === val ? " active" : "");
      b.textContent = label;
      b.onclick = () => {
        remote.activeTag = val;
        renderBrowserTags();
        renderBrowserTable();
      };
      browserTags.appendChild(b);
    };
    addPill(`All (${(remote.manifest.profiles || []).length})`, "");
    for (const [tag, cnt] of Array.from(counts.entries()).sort((a, b) => b[1] - a[1])) {
      addPill(`${tag} (${cnt})`, tag);
    }
  }

  function renderBrowserTable() {
    if (!remote.manifest) return;
    const q = remote.search.trim().toLowerCase();
    const list = (remote.manifest.profiles || []).filter((p) => {
      if (remote.activeTag && !(p.tags || []).includes(remote.activeTag)) return false;
      if (!q) return true;
      const hay = `${p.title} ${p.author} ${p.date} ${p.hardware || ""} ${p.operation || ""} ${(p.tags || []).join(" ")} ${p.notes || ""}`.toLowerCase();
      return hay.includes(q);
    });

    btnBrowserCompare.hidden = remote.selectedForCompare.length !== 2;
    const totalCount = (remote.manifest.profiles || []).length;
    browserTitle.textContent =
      list.length === totalCount
        ? `Stored Profiles (${totalCount})`
        : `Stored Profiles (${list.length} of ${totalCount})`;

    const rowsHtml = list.map((p) => {
      const checked = remote.selectedForCompare.includes(p.id) ? "checked" : "";
      const isLoaded = remote.loadedIds.has(p.id);
      const loadedCls = isLoaded ? "loaded-row" : "";
      const isTrace = p.kind === "trace";
      const kindBadge =
        p.kind === "kernel_isa"
          ? `<span class="prof-kind prof-kind-isa">ISA</span>`
          : p.kind === "perf_story"
            ? `<span class="prof-kind prof-kind-story">STORY</span>`
            : p.ane_ops
              ? `<span class="prof-kind prof-kind-ane">ANE+GPU</span>`
              : `<span class="prof-kind prof-kind-trace">TRACE</span>`;
      const metrics = [];
      if (p.gpu_ms != null) metrics.push(`GPU ${p.gpu_ms} ms`);
      if (p.ane_ops) metrics.push(`<span class="prof-metric-ane">ANE ${p.ane_ops}L (${p.ane_ms} ms)</span>`);
      if (p.kind === "kernel_isa") metrics.push(`${p.events} insts${p.cycles ? ` · ${p.cycles} cyc` : ""}`);
      else if (p.events) metrics.push(`${p.events} ev`);
      const tagsHtml = (p.tags || []).map((t) => `<span class="prof-tag">${escHtml(t)}</span>`).join("");
      const notesHtml = p.notes ? `<div class="prof-notes">${escHtml(p.notes)}</div>` : "";
      const btnCls = isLoaded ? "btn prof-btn-sm btn-open-prof" : "btn btn-accent prof-btn-sm btn-open-prof";
      const btnLbl = isLoaded ? "View" : "Open";
      return `
        <tr class="${loadedCls}" data-pid="${escHtml(p.id)}">
          <td style="width:28px;text-align:center">${isTrace ? `<input type="checkbox" class="cmp-chk" data-pid="${escHtml(p.id)}" ${checked} title="Select 2 traces to Compare" />` : ""}</td>
          <td class="mono" style="white-space:nowrap;color:var(--muted);font-size:11.5px">${escHtml(p.date)}</td>
          <td>
            <div class="prof-title-row">${kindBadge}<span class="prof-title-main">${escHtml(p.title)}</span></div>
            ${notesHtml}
          </td>
          <td style="white-space:nowrap">${escHtml(p.author)}</td>
          <td>${tagsHtml}</td>
          <td class="prof-metrics">${metrics.join(" · ") || "—"}</td>
          <td class="mono" style="white-space:nowrap;color:var(--muted);font-size:11.5px">${p.stored_kb != null ? `${p.stored_kb} KB` : "—"}</td>
          <td style="white-space:nowrap">
            <button type="button" class="${btnCls}" data-pid="${escHtml(p.id)}">${btnLbl}</button>
          </td>
        </tr>`;
    }).join("");

    browserTable.innerHTML = `
      <thead>
        <tr>
          <th title="Select 2 traces to Compare">Cmp</th>
          <th>Date</th>
          <th>Profile</th>
          <th>Author</th>
          <th>Tags</th>
          <th>Metrics</th>
          <th>Size</th>
          <th></th>
        </tr>
      </thead>
      <tbody>${rowsHtml || '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:20px">No profiles match your filter.</td></tr>'}</tbody>`;

    const openProfileFromRow = async (pid, btn) => {
      const origLbl = btn ? btn.textContent : "Open";
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Loading…";
      }
      try {
        await loadRemoteProfile(pid, { focus: true, updateUrl: true });
      } catch (err) {
        alert("Failed to load profile: " + err.message);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = origLbl;
        }
      }
    };

    browserTable.querySelectorAll(".btn-open-prof").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        openProfileFromRow(btn.getAttribute("data-pid"), btn);
      };
    });

    browserTable.querySelectorAll("tbody tr[data-pid]").forEach((tr) => {
      tr.onclick = (ev) => {
        if (ev.target && (ev.target.tagName === "INPUT" || ev.target.closest("button"))) return;
        const pid = tr.getAttribute("data-pid");
        const btn = tr.querySelector(".btn-open-prof");
        openProfileFromRow(pid, btn);
      };
    });

    browserTable.querySelectorAll(".cmp-chk").forEach((chk) => {
      chk.onclick = (ev) => ev.stopPropagation();
      chk.onchange = () => {
        const pid = chk.getAttribute("data-pid");
        if (chk.checked) {
          if (remote.selectedForCompare.length >= 2) remote.selectedForCompare.shift();
          if (!remote.selectedForCompare.includes(pid)) remote.selectedForCompare.push(pid);
        } else {
          remote.selectedForCompare = remote.selectedForCompare.filter((x) => x !== pid);
        }
        renderBrowserTable();
      };
    });
  }

  async function onManifestUnlocked() {
    if (remote.config?.encrypted) btnLock.hidden = false;
    if (remote.manifest.site_title) {
      document.title = remote.manifest.site_title;
      const h1 = document.querySelector(".topbar h1");
      if (h1) h1.textContent = remote.manifest.site_title;
    }
    renderBrowserTags();
    renderBrowserTable();

    const params = new URLSearchParams(location.search);
    const cmpParam = params.get("compare");
    const traceParam = params.get("trace");
    if (cmpParam && cmpParam.includes(",")) {
      const [idA, idB] = cmpParam.split(",").map((s) => s.trim());
      await compareRemoteProfiles(idA, idB);
    } else if (traceParam) {
      const loaded = await loadRemoteProfile(traceParam.trim(), { focus: true, updateUrl: true });
      if (!loaded) selectProfilesPage({ updateUrl: false });
    } else {
      selectProfilesPage({ updateUrl: false });
    }
  }

  async function tryUnlockHosted(passphrase, remember) {
    remote.passphrase = passphrase;
    remote.keyCache.clear();
    const manifest = await fetchDecodedJson(remote.config.manifest);
    remote.manifest = manifest;
    if (remember) {
      try { localStorage.setItem("tv_passphrase", passphrase); } catch (_) {}
    } else {
      try { sessionStorage.setItem("tv_passphrase", passphrase); } catch (_) {}
    }
    unlockBackdrop.hidden = true;
    unlockError.hidden = true;
    await onManifestUnlocked();
  }

  browserSearch.addEventListener("input", () => {
    remote.search = browserSearch.value;
    renderBrowserTable();
  });
  btnBrowserCompare.onclick = async () => {
    if (remote.selectedForCompare.length !== 2) return;
    btnBrowserCompare.disabled = true;
    try {
      await compareRemoteProfiles(remote.selectedForCompare[0], remote.selectedForCompare[1]);
    } finally {
      btnBrowserCompare.disabled = false;
    }
  };
  btnShare.onclick = async () => {
    const shareUrl = location.href;
    try {
      await navigator.clipboard.writeText(shareUrl);
      const orig = btnShare.textContent;
      btnShare.textContent = "Copied!";
      setTimeout(() => { btnShare.textContent = orig; }, 1400);
    } catch (_) {
      window.prompt("Copy shareable link:", shareUrl);
    }
  };
  btnLock.onclick = () => {
    try { localStorage.removeItem("tv_passphrase"); sessionStorage.removeItem("tv_passphrase"); } catch (_) {}
    remote.passphrase = null;
    remote.keyCache.clear();
    remote.manifest = null;
    location.reload();
  };
  btnUnlockCancel.onclick = () => {
    unlockBackdrop.hidden = true;
    timelineSection.hidden = false;
    emptyState.hidden = false;
    cv.hidden = true;
  };
  unlockForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const pw = unlockInput.value;
    if (!pw) return;
    btnUnlockSubmit.disabled = true;
    btnUnlockSubmit.textContent = "Decrypting…";
    unlockError.hidden = true;
    try {
      await tryUnlockHosted(pw, unlockRemember.checked);
    } catch (err) {
      unlockError.textContent = "Incorrect passphrase or corrupted manifest (" + (err.message || "decrypt failed") + ")";
      unlockError.hidden = false;
      unlockInput.select();
    } finally {
      btnUnlockSubmit.disabled = false;
      btnUnlockSubmit.textContent = "Unlock";
    }
  });

  // Bootstrap from embedded bundle OR live HTTP server /api/data OR static hosted data/site_config.json
  async function init() {
    let payload = null;
    try {
      const el = document.getElementById("embedded-data");
      if (el && el.textContent.trim() && el.textContent.trim() !== "null") {
        payload = JSON.parse(el.textContent);
      }
    } catch (e) {
      console.error("Failed to parse embedded data", e);
    }

    if (!payload && location.protocol.startsWith("http")) {
      try {
        const resp = await fetch("/api/data");
        if (resp.ok) payload = await resp.json();
      } catch (_) {}
    }

    if (!payload && location.protocol.startsWith("http")) {
      try {
        const cfgResp = await fetch("data/site_config.json", { cache: "no-cache" });
        if (cfgResp.ok) {
          remote.config = await cfgResp.json();
          if (remote.config.encrypted) {
            unlockTitle.textContent = remote.config.title || "Unlock Team Profiles";
            let saved = null;
            try { saved = localStorage.getItem("tv_passphrase") || sessionStorage.getItem("tv_passphrase"); } catch (_) {}
            if (saved) {
              try {
                await tryUnlockHosted(saved, true);
                return;
              } catch (unlockErr) {
                console.warn("Saved passphrase failed:", unlockErr);
                try { localStorage.removeItem("tv_passphrase"); sessionStorage.removeItem("tv_passphrase"); } catch (_) {}
              }
            }
            timelineSection.hidden = true;
            unlockBackdrop.hidden = false;
            unlockInput.focus();
            return;
          } else {
            remote.manifest = await fetchDecodedJson(remote.config.manifest);
            await onManifestUnlocked();
            return;
          }
        }
      } catch (err) {
        console.error("Hosted profile archive init failed:", err);
      }
    }

    if (payload) {
      for (const item of payload.files || []) {
        registerJson(item.file, item.data);
      }
    }

    detectPairs();
    renderProfiles();
    if (state.pairs.length) {
      selectPair(state.pairs[0].id);
      if (state.story) {
        renderStory(true);
      }
    } else if (Object.keys(state.traces).length) {
      selectTrace(Object.keys(state.traces)[0]);
      renderStory(false);
    } else if (Object.keys(state.kernels).length) {
      selectKernel(Object.keys(state.kernels)[0]);
    } else {
      emptyState.hidden = false;
      cv.hidden = true;
      renderStory(false);
    }
  }

  init();
})();
