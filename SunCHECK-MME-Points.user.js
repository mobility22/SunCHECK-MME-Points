// ==UserScript==
// @name         SunCHECK MME Points
// @namespace    https://github.com/mobility22/SunCHECK-MME-Points
// @version      0.8.2
// @description  SunCHECK MME Beam Point Dose: for each beam whose planned point dose is <= 2 Gy, scan all points and pick the one with planned dose > 2 Gy and a passing status that has the smallest |Relative Diff %|; if none passes, pick the best > 2 Gy point or restore the isocenter, and flag the row yellow. Never saves or submits.
// @match        http://cnrrtrocperfx.rrt.ca.kp.org/*
// @match        https://cnrrtrocperfx.rrt.ca.kp.org/*
// @updateURL    https://raw.githubusercontent.com/mobility22/SunCHECK-MME-Points/main/SunCHECK-MME-Points.user.js
// @downloadURL  https://raw.githubusercontent.com/mobility22/SunCHECK-MME-Points/main/SunCHECK-MME-Points.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * v0.3.0 - matched to the real Points section:
 *   #section_points > #pointDoseSummary (table.compositePointDose) and #summaryPOIForm (table.beamPointDose)
 *   table.beamPointDose: EACH beam <tr> sits in its OWN <tbody> (table.beamPointDose > tbody > tr),
 *   so rows are queried with "table.beamPointDose tbody tr" and updates are observed on the table itself.
 *   The section also has button.apply and #summaryPOIFormHiddenSubmit: never clicked.
 *
 * Row DOM:
 *   tr > td.status-col | td.point-dose-fieldname (beam name) | td (spacer)
 *      | td > div.form-field > select.form-control.event-input.dicom-coordinates
 *             > optgroup[label="RT Plan"] > option...   (Default/Isocenter first, then p2, p3, ...)
 *             v0.8.1: some plans also have other optgroups (e.g. "Structure Centroids", manually created
 *             points), so ALL optgroups and top-level options of the select are scanned.
 *      | td (spacer) | td.text-center  Planned dose (Gy) | td.text-center Calculated | td spacer
 *      | td.text-center Rel diff % | td.text-center Abs diff | td spacer
 *      | td.text-center MU/Fx planned | calc | diff % | td canvas.toleranceGraph | ...
 *
 * Rule (v0.6.0: scan ALL RT Plan options of every beam and pick the best):
 *   - Qualifying: planned dose > 2 Gy AND td.status-col shows .status-icon.dc-passing.
 *   - Best = smallest |Relative Diff %| (3rd td.text-center after the select cell),
 *     tie-breaker higher planned dose, then earlier RT Plan order.
 *   - The initially selected point is scanned too: Kept if it is the best, Changed if another wins.
 *   - No qualifying option, but some option > 2 Gy: select the best > 2 Gy option, flag yellow (>2 Gy failed).
 *   - v0.8.2: No option > 2 Gy at all (Auto/Turbo): select the best passing option of any dose, flag yellow (<=2 Gy pass);
 *     if nothing passes, select the best option overall (Default/Isocenter if none readable), flag yellow (no >2 Gy).
 *   - Nothing is saved or submitted.
 *
 * Conventions from mobility22/SunCHECK-HDR-Daily v1.24: native prototype value setter plus
 * bubbling input/change events; SPA changes watched by MutationObserver + hashchange/popstate
 * + periodic check, debounced.
 */

(function () {
  'use strict';

  // ===================== CONFIG =====================
  const CONFIG = {
    SCRIPT_VERSION: '0.8.2',
    TAG: '[SunCHECK MME]',

    THRESHOLD_GY: 2.0,

    SECTION_SEL: '#section_points',
    BEAM_TABLE_SEL: 'table.beamPointDose',
    COMPOSITE_TABLE_SEL: 'table.compositePointDose',
    BEAM_ROW_SEL: 'table.beamPointDose tbody tr',
    ROW_SELECT_SEL: 'select.dicom-coordinates',
    BEAM_NAME_SEL: 'td.point-dose-fieldname span',
    BEAM_NAME_CELL_SEL: 'td.point-dose-fieldname',
    DOSE_CELL_SEL: 'td.text-center',
    STATUS_CELL_SEL: 'td.status-col',
    STATUS_ICON_SEL: 'td.status-col .status-icon',
    PASSING_SEL: 'td.status-col .status-icon.dc-passing',
    ISO_OPTION_RE: /\bdefault\b|\biso(center|centre)?\b/i,

    // Waiting for the row to update after changing the select
    UPDATE_WAIT_MS: 350,     // wait this long after each switch before reading dose + status
                             // (dose and status icon can change at different times, and two points can show the same dose)
    LATE_SETTLE_MS: 60,      // extra quiet time if something changed just before the wait ended
    MAX_WAIT_MS: 1500,       // hard cap for the extra quiet time

    GATE_DEBOUNCE_MS: 200,
    GATE_INTERVAL_MS: 2000,

    FLASH_CLASS: 'scmme-flash',
    POS_KEY: 'scmme-board-pos',
    COLLAPSED_KEY: 'scmme-board-collapsed',
    MODE_KEY: 'scmme-mode',
    FLAG_CLASS: 'scmme-flag',
    HIGHLIGHT: '#fff59d',
    DEBUG: false
  };
  // ===================== END CONFIG =====================

  const log = (...a) => console.log(CONFIG.TAG, ...a);
  const dbg = (...a) => { if (CONFIG.DEBUG) console.log(CONFIG.TAG, ...a); };
  const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const vis = el => !!el && el.offsetParent !== null;

  // ---------- rows ----------
  function beamTable() {
    const scope = document.querySelector(CONFIG.SECTION_SEL) || document;
    return scope.querySelector(CONFIG.BEAM_TABLE_SEL) || document.querySelector(CONFIG.BEAM_TABLE_SEL);
  }
  // Each beam row is in its own <tbody>: query all tbody rows of the beam table.
  function beamRows() {
    const table = beamTable();
    const trs = table ? [...table.querySelectorAll('tbody tr')] : [...document.querySelectorAll(CONFIG.BEAM_ROW_SEL)];
    return trs.filter(tr => tr.querySelector(CONFIG.ROW_SELECT_SEL) && tr.querySelector(CONFIG.BEAM_NAME_CELL_SEL));
  }
  const beamName = tr => norm((tr.querySelector(CONFIG.BEAM_NAME_SEL) || tr.querySelector(CONFIG.BEAM_NAME_CELL_SEL) || {}).textContent);
  const selectOf = tr => (tr ? tr.querySelector(CONFIG.ROW_SELECT_SEL) : null);

  // Identify a row by beam name + occurrence, so it can be found again if the framework replaces <tr>.
  function rowKey(tr, rows) {
    const name = beamName(tr);
    let occ = 0;
    for (const r of rows) { if (r === tr) break; if (beamName(r) === name) occ++; }
    return { name, occ, index: rows.indexOf(tr) };
  }
  function findRow(key) {
    const rows = beamRows();
    let occ = 0;
    for (const r of rows) {
      if (beamName(r) === key.name) { if (occ === key.occ) return r; occ++; }
    }
    return rows[key.index] || null;
  }

  // Planned dose cell: first td.text-center after the td that holds the select.
  function plannedCell(tr) {
    const sel = selectOf(tr);
    const td = sel && sel.closest('td');
    if (!td) return null;
    let n = td.nextElementSibling;
    while (n) {
      if (n.matches(CONFIG.DOSE_CELL_SEL)) return n;
      n = n.nextElementSibling;
    }
    return null;
  }
  function plannedText(tr) {
    const c = tr && plannedCell(tr);
    return c ? norm(c.textContent) : '';
  }
  // Status signature: classes of the status icon (and its cell), to detect status updates.
  function statusSig(tr) {
    if (!tr) return '';
    const cell = tr.querySelector(CONFIG.STATUS_CELL_SEL);
    const icon = tr.querySelector(CONFIG.STATUS_ICON_SEL);
    return (cell ? cell.className : '') + '#' + (icon ? icon.className : '') + '#' + (cell ? norm(cell.textContent) : '');
  }
  const isPassing = tr => !!(tr && tr.querySelector(CONFIG.PASSING_SEL));
  function meaningful(tr) {
    const d = plannedDose(tr);
    return d != null && d > CONFIG.THRESHOLD_GY && isPassing(tr);
  }

  function plannedDose(tr) {
    const t = plannedText(tr).replace(/,/g, '');
    const m = t.match(/^[-+]?\d*\.?\d+(?:e[-+]?\d+)?/i);
    if (!m) return null;
    const v = parseFloat(m[0]);
    return Number.isFinite(v) ? v : null;
  }

  // ---------- options ----------
  // All selectable options of the row's select, across ALL optgroups (RT Plan, Structure Centroids,
  // manually created / DICOM points, ...) and any top-level options, in document order.
  function candidateOptions(select) {
    return [...select.options].filter(o => !o.disabled && !(o.parentElement && o.parentElement.disabled) && String(o.value).trim() !== '');
  }
  function isoOption(select, fallbackValue) {
    const opts = candidateOptions(select);
    const inRtPlan = o => !!(o.parentElement && o.parentElement.tagName === 'OPTGROUP' && /rt\s*plan/i.test(o.parentElement.label || ''));
    const isIso = o => CONFIG.ISO_OPTION_RE.test(norm(o.textContent));
    return opts.find(o => inRtPlan(o) && isIso(o)) || opts.find(isIso) ||
      opts.find(o => o.value === fallbackValue) || null;
  }

  // Same pattern as SunCHECK-HDR-Daily setVal(), for <select>.
  function setNativeSelect(select, option) {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(select, option.value);
    option.selected = true;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ---------- waiting ----------
  // Select option 'value' in the row identified by key and wait for the update.
  // Always waits UPDATE_WAIT_MS (the planned dose and the status icon may update at different
  // moments, and the new point may show the same dose), then requires LATE_SETTLE_MS of quiet
  // in the dose text + status classes, up to MAX_WAIT_MS.
  function chooseAndWait(key, value) {
    return new Promise(resolve => {
      const tr = findRow(key);
      const select = selectOf(tr);
      if (!select) { resolve({ ok: false, reason: 'select not found' }); return; }
      const opt = [...select.options].find(o => o.value === value);
      if (!opt) { resolve({ ok: false, reason: 'option not found' }); return; }
      const before = plannedText(tr) + '|' + statusSig(tr);
      const sigOf = r => plannedText(r) + '|' + statusSig(r);

      const t0 = Date.now();
      let lastTxt = null, lastChange = t0, done = false;
      const targets = new Set();
      const obs = new MutationObserver(() => check());
      const watch = () => {
        const r = findRow(key);
        // Each row has its own tbody, so watch the whole beam table (subtree) as well as the row.
        for (const t of [r, beamTable(), r && r.closest('table')]) {
          if (t && !targets.has(t)) {
            targets.add(t);
            obs.observe(t, { childList: true, subtree: true, characterData: true, attributes: true });
          }
        }
      };
      const finish = res => { if (done) return; done = true; obs.disconnect(); clearInterval(iv); resolve(res); };
      function check() {
        watch();
        const now = Date.now();
        const r = findRow(key);
        if (!r) { if (now - t0 >= CONFIG.MAX_WAIT_MS) finish({ ok: false, reason: 'row not found' }); return; }
        const txt = sigOf(r);
        if (txt !== lastTxt) { lastTxt = txt; lastChange = now; }
        if (now - t0 < CONFIG.UPDATE_WAIT_MS) return;
        if (now - lastChange >= CONFIG.LATE_SETTLE_MS || now - t0 >= CONFIG.MAX_WAIT_MS) {
          const sel = selectOf(r);
          const selectedOk = !sel || sel.value === value;
          finish({ ok: selectedOk, reason: selectedOk ? '' : 'selection not applied' });
        }
      }
      const iv = setInterval(check, 20);
      watch();
      setNativeSelect(select, opt);
    });
  }


  const BOARD_CSS = [
    '#scmme-panel.scmme-board{position:fixed;right:12px;bottom:12px;z-index:99999;width:500px;max-width:calc(100vw - 16px);',
    'background:#fff;color:#222;font:12px/1.35 sans-serif;border:1px solid #2e7d32;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.35);overflow:hidden}',
    '#scmme-panel .scmme-header{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:#2e7d32;color:#fff;',
    'font-weight:bold;font-size:13px;cursor:move;user-select:none;touch-action:none}',
    '#scmme-panel .scmme-toggle{margin-left:8px;width:24px;height:22px;line-height:18px;border:1px solid #fff;border-radius:4px;background:transparent;color:#fff;font-weight:bold;cursor:pointer;padding:0}',
    '#scmme-panel .scmme-body{padding:8px}',
    '#scmme-panel .scmme-actions{display:flex;gap:6px;margin-bottom:6px}',
    '#scmme-panel .scmme-modes{display:flex;margin-bottom:6px;border:1px solid #2e7d32;border-radius:6px;overflow:hidden}',
    '#scmme-panel .scmme-mode{flex:1;padding:4px 6px;font-size:12px;font-weight:bold;background:#fff;color:#2e7d32;border:0;border-right:1px solid #2e7d32;cursor:pointer}',
    '#scmme-panel .scmme-mode:last-child{border-right:0}',
    '#scmme-panel .scmme-mode-active{background:#2e7d32;color:#fff}',
    '#scmme-panel .scmme-mode:disabled{opacity:.6;cursor:default}',
    '#scmme-panel #scmme-auto-btn{flex:1;padding:7px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px;font-weight:bold;background:#2e7d32;color:#fff;border:0;border-radius:6px;cursor:pointer}',
    '#scmme-panel #scmme-auto-btn:disabled{background:#78909c;cursor:default}',
    '#scmme-panel .scmme-pills{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:4px}',
    '#scmme-panel .scmme-pill{padding:1px 7px;border-radius:10px;background:#eceff1;border:1px solid #cfd8dc}',
    '#scmme-panel .scmme-pill-alert{background:#fff59d;border-color:#fbc02d;font-weight:bold}',
    '#scmme-panel .scmme-status{color:#555;font-size:11px;margin-bottom:4px}',
    '#scmme-panel .scmme-list{max-height:min(460px, calc(100vh - 220px));overflow:auto;border-top:1px solid #e0e0e0}',
    '#scmme-panel .scmme-item{display:grid;grid-template-columns:22px 56px minmax(150px, 1.4fr) minmax(130px, 1fr) minmax(120px, auto);gap:12px;align-items:center;padding:5px 8px;border-bottom:1px solid #f0f0f0;cursor:pointer}',
    '#scmme-panel .scmme-item:hover{background:#f5f5f5}',
    '#scmme-panel .scmme-lock{margin:0;cursor:pointer;width:15px;height:15px}',
    '#scmme-panel .scmme-lockall{display:inline-flex;align-items:center;gap:4px;margin-left:10px;font-size:12px;cursor:pointer;user-select:none;white-space:nowrap}',
    '#scmme-panel .scmme-lockall input{margin:0;cursor:pointer}',
    '#scmme-panel .scmme-item-locked{opacity:.75}',
    '#scmme-panel .scmme-b-locked{background:#eceff1;color:#546e7a;border-color:#b0bec5}',
    '#scmme-panel .scmme-item-flagged{background:#fffde7}',
    '#scmme-panel .scmme-beam{font-weight:bold}',
    '#scmme-panel .scmme-point{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '#scmme-panel .scmme-dose{text-align:right;font-variant-numeric:tabular-nums}',
    '#scmme-panel .scmme-badge{padding:0 6px;border-radius:8px;font-size:11px;white-space:nowrap;border:1px solid transparent}',
    '#scmme-panel .scmme-b-kept{background:#e0f2f1;color:#00695c;border-color:#80cbc4}',
    '#scmme-panel .scmme-b-changed{background:#e3f2fd;color:#0d47a1;border-color:#90caf9}',
    '#scmme-panel .scmme-b-flagged{background:#fff59d;color:#5d4037;border-color:#fbc02d;font-weight:bold}',
    '#scmme-panel .scmme-b-checking{background:#f3e5f5;color:#6a1b9a;border-color:#ce93d8}',
    '#scmme-panel .scmme-b-low{background:#fff3e0;color:#e65100;border-color:#ffcc80}',
    '#scmme-panel .scmme-b-fail{background:#ffebee;color:#b71c1c;border-color:#ef9a9a}',
    '#scmme-panel .scmme-b-error{background:#ffebee;color:#b71c1c;border-color:#ef9a9a}',
    'tr.scmme-flash > td{outline:3px solid #ff6f00 !important;outline-offset:-3px;transition:outline-color .3s}'
  ].join('');
  // ---------- highlight ----------
  function ensureStyle() {
    if (document.getElementById('scmme-style')) return;
    const st = document.createElement('style');
    st.id = 'scmme-style';
    const c = CONFIG.FLAG_CLASS;
    st.textContent = 'tr.' + c + ', tr.' + c + ' > td, tr.' + c + ' > th { background-color: ' + CONFIG.HIGHLIGHT + ' !important; }';
    st.textContent += BOARD_CSS;
    (document.head || document.documentElement).appendChild(st);
  }
  function setFlag(tr, on) { if (tr) tr.classList.toggle(CONFIG.FLAG_CLASS, !!on); }

  // ---------- main ----------
  let running = false;
  let runModeLabel = 'Auto';

  async function run() {
    if (running) return;
    running = true;
    ensureStyle();
    runModeLabel = MODES[mode].label;
    setStatus(runModeLabel + ' \u00b7 running\u2026');
    const summary = { changed: 0, flagged: 0, kept: 0, errors: 0, locked: 0 };
    const flaggedKeys = [];
    try {
      const keys = beamRows().map((tr, i, rows) => rowKey(tr, rows));
      if (!keys.length) { setStatus('no beam rows found'); return; }
      boardRunStart(keys);
      for (let i = 0; i < keys.length; i++) {
        if (isLocked(keys[i])) {
          summary.locked++;
          boardState.set(keyStr(keys[i]), { outcome: 'locked' });
          renderBoard();
          continue;
        }
        try {
          const r = await processRow(keys[i], i);
          summary[r]++;
          if (r === 'flagged') flaggedKeys.push(keys[i]);
        } catch (e) { summary.errors++; log('row', i + 1, 'error', e && e.message); }
      }
      // Re-apply flags in case later row updates re-rendered earlier rows.
      for (const k of flaggedKeys) if (!isLocked(k)) setFlag(findRow(k), true);
      setStatus(runModeLabel + ' \u00b7 changed ' + summary.changed + ', flagged ' + summary.flagged + ', kept ' + summary.kept +
        (summary.errors ? ', errors ' + summary.errors : '') + (summary.locked ? ', locked ' + summary.locked : '') + ' (not saved)');
      boardRunEnd(summary);
      log('done', JSON.stringify(summary));
    } finally {
      running = false;
      updateModeUi();
      syncPanelSoon();
    }
  }

  // Relative Diff % cell: the 3rd td.text-center after the <td> holding the select
  // (Planned, Calculated, [spacer], Relative Diff %).
  function relDiffCell(tr) {
    const sel = selectOf(tr);
    const td = sel && sel.closest('td');
    if (!td) return null;
    let n = td.nextElementSibling, seen = 0;
    while (n) {
      if (n.matches(CONFIG.DOSE_CELL_SEL)) { seen++; if (seen === 3) return n; }
      n = n.nextElementSibling;
    }
    return null;
  }
  function relDiff(tr) {
    const c = tr && relDiffCell(tr);
    if (!c) return null;
    const m = norm(c.textContent).replace(/,/g, '').match(/[-+]?\d*\.?\d+/);
    if (!m) return null;
    const v = parseFloat(m[0]);
    return Number.isFinite(v) ? v : null;
  }

  // Modes: auto = smallest |Relative Diff %|; max = highest Planned Dose; turbo = first qualifying.
  const MODES = {
    auto: { label: 'Auto', short: 'best pass >2 Gy', tip: 'Scan all points; among passing points > 2 Gy pick the smallest |Relative Diff %| (tie: higher dose, then earlier). If no point is > 2 Gy, pick the best passing point of any dose (or the best overall if none passes) and flag yellow.' },
    turbo: { label: 'Turbo', short: 'first pass >2 Gy', tip: 'Fast: keep the current point if it is passing and > 2 Gy, otherwise take the first passing point > 2 Gy in order. If no point is > 2 Gy, pick the best passing point of any dose (or the best overall if none passes) and flag yellow.' },
    pass: { label: 'Pass', short: 'Auto, then any pass', tip: 'Auto first: if any passing point is > 2 Gy, pick the best of those (smallest |Relative Diff %|, tie: higher dose, then earlier). Only if none is, drop the 2 Gy limit and pick the best passing point of any dose. If nothing passes at all, pick the best overall and flag yellow.' },
    max: { label: 'Max', short: 'highest dose', tip: 'Research: scan all points and pick the highest Planned Dose regardless of pass/fail (tie: passing first, then smaller |Relative Diff %|, then earlier). Flagged yellow if it did not pass.' },
    reset: { label: 'Reset', short: 'all to Isocenter', tip: 'Restore unlocked beams to Default/Isocenter and clear their yellow highlights. Locked beams are skipped. Other points are not scanned.' },
  };
  let mode = 'auto';
  function loadMode() {
    let m = null;
    try { m = localStorage.getItem(CONFIG.MODE_KEY); } catch (e) { m = null; }
    mode = MODES[m] ? m : 'auto';
  }

  // Is candidate a better than candidate b, according to the ranking of `rank` ('max' or 'auto')?
  function betterCandidate(a, b, rank) {
    if (!b) return true;
    const ar = a.rel == null ? Infinity : Math.abs(a.rel);
    const br = b.rel == null ? Infinity : Math.abs(b.rel);
    if (rank === 'max') {
      // highest Planned Dose, then passing before failing, then smallest |Relative Diff %|, then earlier order
      if (a.dose !== b.dose) return a.dose > b.dose;
      if (!!a.passing !== !!b.passing) return !!a.passing;
      if (ar !== br) return ar < br;
      return a.order < b.order;
    }
    if (ar !== br) return ar < br;
    if (a.dose !== b.dose) return a.dose > b.dose;
    return a.order < b.order;
  }

  // Returns 'changed' | 'flagged' | 'kept' | 'errors'.
  async function processRow(key, i) {
    let tr = findRow(key);
    let select = selectOf(tr);
    if (!tr || !select) { log('row', i + 1, ': row/select not found'); boardResult(key, 'errors', {}); return 'errors'; }
    setFlag(tr, false);
    boardChecking(key, i);

    const initialValue = select.value;
    const fromShort = shortPointName(select);
    const runMode = mode;
    if (runMode === 'reset') return await finishReset(key, i, select, initialValue, fromShort);
    const rank = runMode === 'max' ? 'max' : 'auto';   // turbo fallback ranks like auto

    // Turbo: if the current point already qualifies, keep it without scanning.
    if (runMode === 'turbo' && meaningful(tr)) {
      boardResult(key, 'kept', { from: fromShort });
      return 'kept';
    }

    // Scan RT Plan options (Turbo stops at the first qualifying one).
    const values = candidateOptions(select).map(o => o.value);
    let best = null;
    let bestHigh = null;   // best among options with planned dose > 2 Gy, passing or not
    let bestAny = null;    // Max mode: highest planned dose among all options, regardless of status
    let bestPass = null;   // best passing option regardless of dose (Pass; Auto/Turbo Case B)
    let bestAll = null;    // best option overall (Pass; Auto/Turbo Case B)
    let scanErrors = 0;
    for (let k = 0; k < values.length; k++) {
      const v = values[k];
      tr = findRow(key); select = selectOf(tr);
      if (!tr || !select) { log('row', i + 1, ': row lost'); boardResult(key, 'errors', {}); return 'errors'; }
      if (select.value !== v) {
        const res = await chooseAndWait(key, v);
        tr = findRow(key);
        if (!res.ok) { log('row', i + 1, ': could not select a candidate:', res.reason); scanErrors++; continue; }
      }
      const dose = plannedDose(tr);
      const passing = isPassing(tr);
      const rel = relDiff(tr);
      dbg('row', i + 1, 'candidate', k, 'dose', dose, 'passing', passing, 'rel', rel);
      if (runMode !== 'max') {
        const pc = { value: v, dose: dose == null ? -Infinity : dose, rel, order: k };
        if (betterCandidate(pc, bestAll, 'auto')) bestAll = pc;
        if (passing && betterCandidate(pc, bestPass, 'auto')) bestPass = pc;
      }
      if (runMode === 'max' && dose != null) {
        const anyCand = { value: v, dose, rel, order: k, passing };
        if (betterCandidate(anyCand, bestAny, 'max')) bestAny = anyCand;
      }
      if (dose != null && dose > CONFIG.THRESHOLD_GY) {
        const cand = { value: v, dose, rel, order: k };
        if (betterCandidate(cand, bestHigh, rank)) bestHigh = cand;
        if (passing && betterCandidate(cand, best, rank)) best = cand;
      }
      boardLive(key);
      if (runMode === 'turbo' && best != null) break;
    }

    tr = findRow(key); select = selectOf(tr);
    if (!tr || !select) { log('row', i + 1, ': row lost'); boardResult(key, 'errors', {}); return 'errors'; }

    if (runMode === 'pass') {
      return await finishPass(key, i, best, bestPass, bestAll, initialValue, fromShort);
    }

    if (runMode === 'max') {
      const r = await finishMax(key, i, bestAny, initialValue, fromShort);
      return r;
    }

    if (best != null) {
      if (select.value !== best.value) {
        const res = await chooseAndWait(key, best.value);
        if (!res.ok) { log('row', i + 1, ': could not set final point'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
      }
      tr = findRow(key);
      if (!meaningful(tr)) { log('row', i + 1, ': final check failed'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
      const res2 = selectOf(tr).value === initialValue ? 'kept' : 'changed';
      boardResult(key, res2, { from: fromShort });
      return res2;
    }

    // No option is both > 2 Gy and passing: flag yellow.
    if (bestHigh != null) {
      // Case A: some option is > 2 Gy but none passed: still select the best > 2 Gy option.
      if (select.value !== bestHigh.value) {
        const res = await chooseAndWait(key, bestHigh.value);
        if (!res.ok) log('row', i + 1, ': could not set the best > 2 Gy point');
      }
      setFlag(findRow(key), true);
      boardResult(key, 'flagged', { from: fromShort, reason: '>2 Gy failed' });
      return 'flagged';
    }
    // Case B (v0.8.2): no option is > 2 Gy. Pick the best available point instead of always restoring
    // Default/Isocenter, and keep the row flagged yellow for manual review.
    let target = null, reason = 'no >2 Gy';
    if (bestPass) {
      target = bestPass.value;          // best passing point (all <= 2 Gy)
      reason = '≤2 Gy pass';
    } else if (bestAll) {
      target = bestAll.value;           // nothing passes: best point overall
    } else {
      const iso = isoOption(select, initialValue);
      target = iso ? iso.value : null;
    }
    if (target != null && select.value !== target) {
      const res = await chooseAndWait(key, target);
      if (!res.ok) log('row', i + 1, ': could not set the best available point');
    }
    setFlag(findRow(key), true);
    boardResult(key, 'flagged', { from: fromShort, reason });
    return 'flagged';
  }

  // Reset mode: put every beam back on Default/Isocenter, clear yellow. No scanning.
  async function finishReset(key, i, select, initialValue, fromShort) {
    const iso = isoOption(select, null);
    if (!iso) { log('row', i + 1, ': no Default/Isocenter option'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
    if (select.value !== iso.value) {
      const res = await chooseAndWait(key, iso.value);
      if (!res.ok) { log('row', i + 1, ': could not set Default/Isocenter'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
    }
    const tr = findRow(key);
    const sel = selectOf(tr);
    if (!sel || sel.value !== iso.value) { log('row', i + 1, ': Default/Isocenter not selected'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
    setFlag(tr, false);
    const r = initialValue === iso.value ? 'kept' : 'changed';
    boardResult(key, r, { from: fromShort });
    return r;
  }

  // Pass mode (v0.7.1): Tier 1 = best passing > 2 Gy (Auto rule); Tier 2 = no such point: best passing of any dose;
  // Tier 3 = nothing passes: best overall and flag yellow.
  async function finishPass(key, i, bestQual, bestPass, bestAll, initialValue, fromShort) {
    let tr = findRow(key);
    let select = selectOf(tr);
    const target = bestQual || bestPass || bestAll;
    if (!target) { boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
    if (select.value !== target.value) {
      const res = await chooseAndWait(key, target.value);
      if (!res.ok) { log('row', i + 1, ': could not set the chosen point'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
    }
    tr = findRow(key);
    if (bestQual || bestPass) {
      setFlag(tr, false);
      if (!isPassing(tr)) { log('row', i + 1, ': final pass check failed'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
      const res2 = selectOf(tr).value === initialValue ? 'kept' : 'changed';
      boardResult(key, res2, { from: fromShort });
      return res2;
    }
    setFlag(tr, true);
    boardResult(key, 'flagged', { from: fromShort, reason: 'none passed' });
    return 'flagged';
  }

  // Max mode (research): keep the overall highest-dose option; flag yellow unless it is > 2 Gy and passing.
  async function finishMax(key, i, bestAny, initialValue, fromShort) {
    let tr = findRow(key);
    let select = selectOf(tr);
    if (bestAny == null) {
      // all doses unreadable: restore Default/Isocenter and flag
      const iso = select && isoOption(select, initialValue);
      if (iso && select.value !== iso.value) {
        const res = await chooseAndWait(key, iso.value);
        if (!res.ok) log('row', i + 1, ': could not restore the default point');
      }
      setFlag(findRow(key), true);
      boardResult(key, 'flagged', { from: fromShort, reason: 'dose unreadable' });
      return 'flagged';
    }
    if (select.value !== bestAny.value) {
      const res = await chooseAndWait(key, bestAny.value);
      if (!res.ok) { log('row', i + 1, ': could not set the max-dose point'); boardResult(key, 'errors', { from: fromShort }); return 'errors'; }
    }
    tr = findRow(key);
    const dose = plannedDose(tr);
    const passing = isPassing(tr);
    if (dose != null && dose > CONFIG.THRESHOLD_GY && passing) {
      setFlag(tr, false);
      const res2 = selectOf(tr).value === initialValue ? 'kept' : 'changed';
      boardResult(key, res2, { from: fromShort });
      return res2;
    }
    setFlag(tr, true);
    const reason = dose != null && dose > CONFIG.THRESHOLD_GY ? '>2 Gy failed' : '≤2 Gy';
    boardResult(key, 'flagged', { from: fromShort, reason });
    return 'flagged';
  }

  // ---------- UI: floating board ----------
  let statusEl = null;
  let boardEls = null;
  const lockedKeys = new Set();   // keyStr of locked beams (skipped on Run)
  let lockPlanSig = null;
  let lockPassedOn = false;
  function planSig() {
    const rows = beamRows();
    if (!rows.length) return null;
    return location.pathname + location.search + location.hash + '|' + rows.map(beamName).join('\u0001');
  }
  function checkLockPlan() {
    const sig = planSig();
    if (sig == null) return;
    if (lockPlanSig != null && sig !== lockPlanSig) { lockedKeys.clear(); lockPassedOn = false; boardState.clear(); }
    lockPlanSig = sig;
  }
  const isLocked = key => lockedKeys.has(keyStr(key));

  const boardState = new Map();   // key string -> { outcome, from, reason }
  let runKeys = [];
  let lastBoardSig = null;
  let collapsed = false;
  const keyStr = k => k.name + '#' + k.occ + '#' + k.index;

  function setStatus(t) { if (statusEl) statusEl.textContent = t; }

  // Short point name from the selected option text: drop coordinates "(x, y, z)", "Default" and a leading index.
  function shortPointName(select) {
    if (!select) return '';
    const o = select.options[select.selectedIndex];
    let t = norm(o ? o.textContent : '');
    t = t.replace(/\s*-?\s*\([^)]*\).*$/, '');
    t = t.replace(/\bdefault\b/i, '').trim();
    t = t.replace(/^\d+\s+(?=\D)/, '');
    return t || norm(o ? o.textContent : '');
  }

  function currentStatusLabel(tr) {
    const d = plannedDose(tr);
    if (d == null) return '?';
    if (d > CONFIG.THRESHOLD_GY) return isPassing(tr) ? 'OK' : 'Fail';
    return 'Low';
  }

  const fmtDose = d => (d == null ? '?' : d.toFixed(3) + ' Gy');

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  function clampPos(left, top, p) {
    const w = p.offsetWidth || 320, h = p.offsetHeight || 40;
    return {
      left: Math.max(0, Math.min(left, window.innerWidth - w)),
      top: Math.max(0, Math.min(top, window.innerHeight - h))
    };
  }
  function placeBoard(p, left, top) {
    const c = clampPos(left, top, p);
    p.style.left = c.left + 'px';
    p.style.top = c.top + 'px';
    p.style.right = 'auto';
    p.style.bottom = 'auto';
  }
  function restoreBoardPos(p) {
    let pos = null;
    try { pos = JSON.parse(lsGet(CONFIG.POS_KEY) || 'null'); } catch (e) { pos = null; }
    if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) placeBoard(p, pos.left, pos.top);
  }

  function setCollapsed(on) {
    collapsed = !!on;
    if (!boardEls) return;
    boardEls.body.style.display = collapsed ? 'none' : '';
    boardEls.toggle.textContent = collapsed ? '+' : '\u2212';
    boardEls.toggle.title = collapsed ? 'Expand' : 'Collapse';
    lsSet(CONFIG.COLLAPSED_KEY, collapsed ? '1' : '0');
    const p = boardEls.panel;
    if (p.style.left) placeBoard(p, parseFloat(p.style.left), parseFloat(p.style.top));
  }

  function makeDrag(handle, p) {
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    handle.addEventListener('pointerdown', e => {
      if (e.target.closest('button')) return;
      dragging = true;
      const r = p.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    });
    handle.addEventListener('pointermove', e => {
      if (!dragging) return;
      placeBoard(p, ox + e.clientX - sx, oy + e.clientY - sy);
    });
    const end = e => {
      if (!dragging) return;
      dragging = false;
      const r = p.getBoundingClientRect();
      lsSet(CONFIG.POS_KEY, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) }));
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  function addPanel() {
    if (document.getElementById('scmme-panel')) return;
    ensureStyle();
    loadMode();
    const p = document.createElement('div');
    p.id = 'scmme-panel';
    p.className = 'scmme-board';

    const header = document.createElement('div');
    header.className = 'scmme-header';
    const title = document.createElement('span');
    title.className = 'scmme-title';
    title.textContent = 'SunCHECK MME Points v' + CONFIG.SCRIPT_VERSION;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'scmme-toggle';
    toggle.textContent = '\u2212';
    toggle.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); setCollapsed(!collapsed); });
    header.appendChild(title);
    header.appendChild(toggle);

    const body = document.createElement('div');
    body.className = 'scmme-body';

    const actions = document.createElement('div');
    actions.className = 'scmme-actions';
    const b = document.createElement('button');
    b.id = 'scmme-auto-btn';
    b.type = 'button';
    b.textContent = 'Auto Points (>' + CONFIG.THRESHOLD_GY + ' Gy)';
    b.title = 'Pick the first point with planned dose > ' + CONFIG.THRESHOLD_GY + ' Gy and a passing status for each beam. Nothing is saved.';
    b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); run(); }, true);
    actions.appendChild(b);
    const lockAllLabel = document.createElement('label');
    lockAllLabel.className = 'scmme-lockall';
    lockAllLabel.title = 'Lock every beam that is currently passing, so Run only processes the failed ones. Uncheck to unlock all beams.';
    const lockAll = document.createElement('input');
    lockAll.type = 'checkbox';
    lockAll.className = 'scmme-lockpassed';
    lockAllLabel.appendChild(lockAll);
    lockAllLabel.appendChild(document.createTextNode('Lock passed'));
    lockAll.addEventListener('click', e => e.stopPropagation());
    lockAll.addEventListener('change', e => {
      e.stopPropagation();
      if (running) { lockAll.checked = lockPassedOn; return; }
      lockPassedOn = lockAll.checked;
      if (lockPassedOn) {
        const rows = beamRows();
        rows.forEach((tr, i) => { if (isPassing(tr)) lockedKeys.add(keyStr(rowKey(tr, rows))); });
      } else {
        lockedKeys.clear();
      }
      lastBoardSig = null;
      renderBoard();
    });
    actions.appendChild(lockAllLabel);

    const modes = document.createElement('div');
    modes.className = 'scmme-modes';
    modes.setAttribute('role', 'tablist');
    const modeBtns = {};
    for (const m of Object.keys(MODES)) {
      const mb = document.createElement('button');
      mb.type = 'button';
      mb.className = 'scmme-mode';
      mb.dataset.mode = m;
      mb.textContent = MODES[m].label;
      mb.title = MODES[m].tip;
      mb.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); setMode(m); });
      modes.appendChild(mb);
      modeBtns[m] = mb;
    }

    const pills = document.createElement('div');
    pills.className = 'scmme-pills';
    const mkPill = (label, cls) => {
      const s = document.createElement('span');
      s.className = 'scmme-pill ' + cls;
      s.innerHTML = label + ' <b>0</b>';
      pills.appendChild(s);
      return s.querySelector('b');
    };
    const pillTotal = mkPill('Total', 'scmme-pill-total');
    const pillChanged = mkPill('Changed', 'scmme-pill-changed');
    const pillKept = mkPill('Kept', 'scmme-pill-kept');
    const pillFlagged = mkPill('Flagged', 'scmme-pill-flagged');
    const pillLocked = mkPill('Locked', 'scmme-pill-locked');

    statusEl = document.createElement('div');
    statusEl.id = 'scmme-status';
    statusEl.className = 'scmme-status';
    statusEl.textContent = MODES[mode].label + ' \u00b7 Not saved';

    const list = document.createElement('div');
    list.className = 'scmme-list';

    body.appendChild(modes);
    body.appendChild(actions);
    body.appendChild(pills);
    body.appendChild(statusEl);
    body.appendChild(list);
    p.appendChild(header);
    p.appendChild(body);
    document.body.appendChild(p);

    boardEls = { panel: p, header, toggle, body, btn: b, modeBtns, pills, pillTotal, pillChanged, pillKept, pillFlagged, pillLocked, lockAll, list };
    makeDrag(header, p);
    restoreBoardPos(p);
    setCollapsed(lsGet(CONFIG.COLLAPSED_KEY) === '1');
    loadMode();
    updateModeUi();
    window.addEventListener('resize', () => { if (p.style.left) placeBoard(p, parseFloat(p.style.left), parseFloat(p.style.top)); });
    renderBoard();
  }

  function removePanel() {
    const p = document.getElementById('scmme-panel');
    if (p) p.remove();
    statusEl = null;
    boardEls = null;
    lastBoardSig = null;
  }

  function flashRow(tr) {
    if (!tr) return;
    try { tr.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { tr.scrollIntoView(); }
    tr.classList.remove(CONFIG.FLASH_CLASS);
    void tr.offsetWidth;
    tr.classList.add(CONFIG.FLASH_CLASS);
    setTimeout(() => tr.classList.remove(CONFIG.FLASH_CLASS), 1800);
  }

  // Build/refresh the per-beam list. Before a run it shows the current state; during/after a run it shows outcomes.
  function renderBoard() {
    if (!boardEls) return;
    checkLockPlan();
    const rows = beamRows();
    const list = boardEls.list;
    // Skip rebuilding when nothing changed (the board's own DOM updates would otherwise retrigger refreshes).
    const sig = rows.map((tr, i) => {
      const k = keyStr(rowKey(tr, rows));
      return [beamName(tr), shortPointName(selectOf(tr)), plannedText(tr), String(relDiff(tr)), statusSig(tr), JSON.stringify(boardState.get(k) || null), lockedKeys.has(k) ? 'L' : ''].join('|');
    }).join('\n') + '#' + running;
    if (sig === lastBoardSig && list.childElementCount === rows.length) return;
    lastBoardSig = sig;
    list.textContent = '';
    const counts = { changed: 0, kept: 0, flagged: 0, locked: 0 };
    let nLocked = 0;
    rows.forEach((tr, i) => {
      const key = rowKey(tr, rows);
      const st = boardState.get(keyStr(key));
      const sel = selectOf(tr);
      const item = document.createElement('div');
      item.className = 'scmme-item';
      item.dataset.key = keyStr(key);
      const locked = lockedKeys.has(keyStr(key));
      if (locked) { nLocked++; item.classList.add('scmme-item-locked'); }
      const lk = document.createElement('input');
      lk.type = 'checkbox';
      lk.className = 'scmme-lock';
      lk.title = 'Lock beam (skip on Run)';
      lk.checked = locked;
      lk.disabled = running;
      lk.addEventListener('click', e => e.stopPropagation());
      lk.addEventListener('change', e => {
        e.stopPropagation();
        if (running) { lk.checked = locked; return; }
        if (lk.checked) lockedKeys.add(keyStr(key)); else lockedKeys.delete(keyStr(key));
        lastBoardSig = null;
        renderBoard();
      });

      const beam = document.createElement('span');
      beam.className = 'scmme-beam';
      beam.textContent = beamName(tr);
      const pt = document.createElement('span');
      pt.className = 'scmme-point';
      const dose = document.createElement('span');
      dose.className = 'scmme-dose';
      const rd = relDiff(tr);
      dose.textContent = fmtDose(plannedDose(tr)) + (rd == null ? '' : ' · ' + rd.toFixed(1) + '%');
      const badge = document.createElement('span');
      badge.className = 'scmme-badge';

      const nowShort = shortPointName(sel);
      if (st && st.outcome === 'checking') {
        pt.textContent = nowShort;
        badge.textContent = 'Checking\u2026';
        badge.classList.add('scmme-b-checking');
      } else if (st && st.outcome === 'locked') {
        pt.textContent = nowShort;
        badge.textContent = 'Locked';
        badge.classList.add('scmme-b-locked');
      } else if (st && st.outcome) {
        counts[st.outcome] = (counts[st.outcome] || 0) + 1;
        if (st.outcome === 'changed') {
          pt.textContent = st.from && st.from !== nowShort ? st.from + ' \u2192 ' + nowShort : nowShort;
          badge.textContent = 'Changed';
          badge.classList.add('scmme-b-changed');
        } else if (st.outcome === 'kept') {
          pt.textContent = nowShort;
          badge.textContent = 'Kept';
          badge.classList.add('scmme-b-kept');
        } else if (st.outcome === 'flagged') {
          pt.textContent = nowShort;
          badge.textContent = 'Flagged: ' + (st.reason || '');
          badge.classList.add('scmme-b-flagged');
          item.classList.add('scmme-item-flagged');
        } else {
          pt.textContent = nowShort;
          badge.textContent = 'Error';
          badge.classList.add('scmme-b-error');
        }
      } else {
        pt.textContent = nowShort;
        const lab = currentStatusLabel(tr);
        badge.textContent = lab;
        badge.classList.add(lab === 'OK' ? 'scmme-b-kept' : lab === 'Low' ? 'scmme-b-low' : 'scmme-b-fail');
      }
      item.title = 'Click to show this beam in the table';
      item.addEventListener('click', () => flashRow(findRow(key)));
      item.appendChild(lk); item.appendChild(beam); item.appendChild(pt); item.appendChild(dose); item.appendChild(badge);
      list.appendChild(item);
    });
    boardEls.pillTotal.textContent = String(rows.length);
    boardEls.pillChanged.textContent = String(counts.changed);
    boardEls.pillKept.textContent = String(counts.kept);
    boardEls.pillFlagged.textContent = String(counts.flagged);
    boardEls.pillFlagged.parentElement.classList.toggle('scmme-pill-alert', counts.flagged > 0);
    boardEls.pillLocked.textContent = String(nLocked);
    boardEls.pillLocked.parentElement.style.display = nLocked ? '' : 'none';
    boardEls.lockAll.checked = lockPassedOn;
    boardEls.lockAll.disabled = running;
  }

  function setMode(m) {
    if (running || !MODES[m]) return;
    mode = m;
    try { localStorage.setItem(CONFIG.MODE_KEY, m); } catch (e) { /* ignore */ }
    updateModeUi();
  }
  const runLabel = () => 'Run ' + MODES[mode].label + ' (' + MODES[mode].short + ')';
  function updateModeUi() {
    if (!boardEls) return;
    for (const m of Object.keys(boardEls.modeBtns)) {
      const mb = boardEls.modeBtns[m];
      mb.classList.toggle('scmme-mode-active', m === mode);
      mb.setAttribute('aria-selected', m === mode ? 'true' : 'false');
      mb.disabled = running;
    }
    if (boardEls.lockAll) boardEls.lockAll.disabled = running;
    if (!running) boardEls.btn.textContent = runLabel();
    boardEls.btn.title = MODES[mode].tip + ' Nothing is saved.';
  }

  function boardRunStart(keys) {
    boardState.clear();
    runKeys = keys;
    if (boardEls) { boardEls.btn.disabled = true; boardEls.btn.textContent = MODES[mode].label + ': running 0/' + keys.length + '...'; updateModeUi(); }
    renderBoard();
  }
  function boardChecking(key, i) {
    boardState.set(keyStr(key), { outcome: 'checking' });
    if (boardEls) boardEls.btn.textContent = MODES[mode].label + ': running ' + (i + 1) + '/' + runKeys.length + '...';
    renderBoard();
  }
  function boardLive(key) { if (running) renderBoard(); }
  function boardResult(key, outcome, info) {
    boardState.set(keyStr(key), { outcome, from: info && info.from, reason: info && info.reason });
    renderBoard();
  }
  function boardRunEnd(summary) {
    if (boardEls) { boardEls.btn.disabled = false; updateModeUi(); }
    renderBoard();
  }

  // Show the button only when at least one beam-point select is visible.
  const onPointsPage = () => beamRows().some(tr => vis(selectOf(tr)));
  function syncPanel() {
    if (running) return;
    if (onPointsPage()) { addPanel(); renderBoard(); } else removePanel();
  }
  let gateDebounce = null;
  function syncPanelSoon() {
    if (gateDebounce) clearTimeout(gateDebounce);
    gateDebounce = setTimeout(syncPanel, CONFIG.GATE_DEBOUNCE_MS);
  }

  syncPanel();
  const root = document.documentElement || document.body;
  if (root && typeof MutationObserver === 'function') {
    new MutationObserver(syncPanelSoon).observe(root, { childList: true, subtree: true, characterData: true });
  }
  window.addEventListener('hashchange', syncPanelSoon);
  window.addEventListener('popstate', syncPanelSoon);
  setInterval(syncPanel, CONFIG.GATE_INTERVAL_MS);

  // Test hook (reads no PHI).
  window.__scmme = { run, beamRows, plannedDose, CONFIG };
})();
