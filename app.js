(function () {
  "use strict";

  const STORAGE_KEY = "lsd_quiz_state_v1";
  const CUSTOM_BANK_KEY = "lsd_custom_bank_v1";
  const LETTERS = ["A", "B", "C", "D"];
  const SIZE_ORDER = ["md", "lg", "xl"];
  const SIZE_LABELS = { md: "Vừa", lg: "Lớn", xl: "Rất lớn" };

  // ---------- Helpers ----------
  function normalizeVi(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase();
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function formatDate(ts) {
    const d = new Date(ts);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${dd}/${mm} ${hh}:${mi}`;
  }

  // ---------- Bank Loading ----------
  function loadBank() {
    try {
      const raw = localStorage.getItem(CUSTOM_BANK_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
          return hydrateBank(parsed);
        }
      }
    } catch (_) {}
    return hydrateBank(window.DEFAULT_QUESTION_BANK);
  }

  function hydrateBank(rawBank) {
    const questions = rawBank.questions.map((q, idx) => {
      const id = q.id != null ? Number(q.id) : idx + 1;
      const partIdx = Math.floor(idx / 50) + 1;
      const start = (partIdx - 1) * 50 + 1;
      const end = Math.min(partIdx * 50, rawBank.questions.length);
      return {
        id,
        chapter: q.chapter || `Phần ${partIdx} (Câu ${start}–${end})`,
        question: String(q.question || "").trim(),
        options: Array.isArray(q.options) ? q.options.map((o) => String(o).trim()) : [],
        answer: Number(q.answer) || 0,
        explanation: q.explanation ? String(q.explanation).trim() : ""
      };
    });
    return {
      title: rawBank.title || "Thi thử Trắc nghiệm",
      subtitle: rawBank.subtitle || `Ngân hàng ${questions.length} câu chuẩn · Đề 40 câu lộn xộn`,
      questions
    };
  }

  let BANK = loadBank();
  let Q_MAP = new Map();
  function rebuildQMap() {
    Q_MAP = new Map(BANK.questions.map((q) => [q.id, q]));
    document.title = BANK.title;
    document.getElementById("appTitle").textContent = BANK.title;
    document.getElementById("appSubtitle").textContent = BANK.subtitle;
    document.getElementById("navCount").textContent = BANK.questions.length;
  }

  // ---------- Persistent State ----------
  function defaultState() {
    return {
      theme: "light",
      size: "lg",
      autoAdvance: false,
      quickTimer: 30,
      quickPrioritize: true,
      quickShuffleOpt: true,
      homeTab: "decks",
      answered: {}, // { [id]: boolean (last correct) }
      wrongIds: [],
      bookmarks: [],
      decks: [], // array of { id, title, qIds: [] }
      deckStats: {}, // { [deckId]: { bestCorrect, total, attempts } }
      history: [] // { title, mode, correct, total, score10, elapsedSec, ts }
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return Object.assign(defaultState(), parsed);
      }
    } catch (_) {}
    return defaultState();
  }

  let state = loadState();

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
  }

  function buildDecks(forceNew) {
    const allIds = BANK.questions.map((q) => q.id);
    const valid =
      !forceNew &&
      Array.isArray(state.decks) &&
      state.decks.length > 0 &&
      state.decks.every((d) => d.qIds.every((id) => Q_MAP.has(id))) &&
      state.decks.reduce((acc, d) => acc + d.qIds.length, 0) === allIds.length;
    if (valid) return;

    const shuffled = shuffle(allIds);
    const decks = [];
    const deckSize = 40;
    let idx = 0;
    let num = 1;
    while (idx < shuffled.length) {
      const slice = shuffled.slice(idx, idx + deckSize);
      decks.push({
        id: `deck-${num}`,
        title: `Đề số ${num}`,
        qIds: slice
      });
      idx += deckSize;
      num++;
    }
    state.decks = decks;
    if (forceNew) state.deckStats = {};
    saveState();
  }

  // ---------- App Runtime State ----------
  let currentView = "home"; // home | custom | lookup | quiz | result
  let session = null; // active quiz session
  let lastResult = null;
  let timerHandle = null;
  let toastTimer = null;

  // Custom builder state
  const customCfg = {
    scope: "all",
    count: 40,
    minutes: 30,
    shuffleQ: true,
    shuffleOpt: true
  };

  // Lookup state
  const lookupCfg = {
    query: "",
    chapter: "all",
    filter: "all", // all | wrong | bookmark | unseen
    hideAnswers: false,
    limit: 40
  };

  // Result filter
  let resultFilter = "all";

  // Side-by-side reference bank panel state
  const refCfg = {
    open: false,
    focusId: null,
    query: "",
    filter: "all", // all | wrong | bookmark
    limit: 30
  };

  function setRefPanelOpen(open, focusId) {
    refCfg.open = open;
    if (focusId != null) {
      refCfg.focusId = Number(focusId);
    }
    const shell = document.getElementById("workspaceShell");
    const panel = document.getElementById("refPanel");
    const btn = document.getElementById("refToggleBtn");
    if (shell) shell.classList.toggle("ref-open", refCfg.open);
    if (panel) panel.classList.toggle("hidden", !refCfg.open);
    if (btn) btn.classList.toggle("active", refCfg.open);
    if (refCfg.open) renderRefPanel();
  }

  function renderRefCard(q, isFocus) {
    const isBm = state.bookmarks.includes(q.id);
    const opts = q.options
      .map((o, i) => {
        const isAns = i === q.answer;
        return `<div class="ref-opt ${isAns ? "is-correct" : ""}"><strong>${LETTERS[i]}.</strong> ${escapeHtml(o)}${isAns ? ' <span style="color:var(--ok);">✓ Đáp án gốc</span>' : ""}</div>`;
      })
      .join("");
    return `
      <div class="ref-q-card ${isFocus ? "is-focus" : ""}">
        <div class="ref-q-meta">
          <div style="display:flex;gap:0.3rem;flex-wrap:wrap;">
            <span class="badge badge-primary">Mã #${q.id}</span>
            <span class="badge">${escapeHtml(q.chapter)}</span>
          </div>
          <button class="btn btn-sm btn-soft" style="padding:0.18rem 0.5rem;font-size:0.74rem;" onclick="window._app.toggleBmAndRender(${q.id})">${isBm ? "★ Đã ghim" : "☆ Ghim"}</button>
        </div>
        <div class="ref-q-stem">${escapeHtml(q.question)}</div>
        ${opts}
      </div>
    `;
  }

  function renderRefPanel() {
    if (!refCfg.open) return;
    const sub = document.getElementById("refPanelSub");
    const body = document.getElementById("refPanelBody");
    if (!body) return;
    if (sub) sub.textContent = `${BANK.questions.length} câu gốc từ PDF · giữ nguyên đáp án`;

    document.querySelectorAll("#refPanel [data-reffilter]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.reffilter === refCfg.filter);
    });

    let html = "";
    const focusQ = refCfg.focusId != null ? Q_MAP.get(refCfg.focusId) : null;
    if (focusQ) {
      html += `<div class="ref-section-label">Câu đang đối chiếu</div>`;
      html += renderRefCard(focusQ, true);
    }

    const normQuery = normalizeVi(refCfg.query).trim();
    const tokens = normQuery ? normQuery.split(/\s+/) : [];
    const list = BANK.questions.filter((q) => {
      if (focusQ && q.id === focusQ.id && !normQuery && refCfg.filter === "all") return false;
      if (refCfg.filter === "wrong" && !state.wrongIds.includes(q.id)) return false;
      if (refCfg.filter === "bookmark" && !state.bookmarks.includes(q.id)) return false;
      if (tokens.length > 0) {
        const hay = normalizeVi(`#${q.id} ${q.question} ${q.options.join(" ")}`);
        return tokens.every((t) => hay.includes(t));
      }
      return true;
    });

    const shown = list.slice(0, refCfg.limit);
    html += `<div class="ref-section-label">${normQuery ? `Kết quả tìm kiếm (${list.length})` : `Toàn bộ ngân hàng (${list.length})`}</div>`;
    if (shown.length === 0) {
      html += `<div class="deck-meta">Không tìm thấy câu hỏi nào khớp từ khóa.</div>`;
    } else {
      html += shown.map((q) => renderRefCard(q, focusQ && q.id === focusQ.id)).join("");
      if (list.length > shown.length) {
        html += `<button class="btn btn-sm btn-soft" style="width:100%;" onclick="window._app.moreRef()">Xem thêm 30 câu (${list.length - shown.length} câu còn lại)</button>`;
      }
    }
    body.innerHTML = html;
  }

  // ---------- UI Helpers ----------
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2200);
  }

  function applyThemeAndSize() {
    document.documentElement.setAttribute("data-theme", state.theme);
    document.documentElement.setAttribute("data-size", state.size);
    document.getElementById("sizeLabel").textContent = SIZE_LABELS[state.size] || "Lớn";
    document.getElementById("themeBtn").textContent = state.theme === "dark" ? "☀" : "☾";
  }

  function openModal(html) {
    document.getElementById("modalCard").innerHTML = html;
    document.getElementById("modalBackdrop").classList.remove("hidden");
  }

  function closeModal() {
    document.getElementById("modalBackdrop").classList.add("hidden");
  }

  function setView(view) {
    if (currentView === "quiz" && view !== "quiz" && view !== "result") {
      stopTimer();
    }
    currentView = view;
    document.querySelectorAll("#mainNav .nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === view);
    });
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function getChapters() {
    const map = new Map();
    for (const q of BANK.questions) {
      if (!map.has(q.chapter)) map.set(q.chapter, []);
      map.get(q.chapter).push(q);
    }
    return Array.from(map.entries()).map(([name, list]) => ({ name, list }));
  }

  function toggleBookmark(qId) {
    const idx = state.bookmarks.indexOf(qId);
    if (idx >= 0) {
      state.bookmarks.splice(idx, 1);
      showToast("Đã bỏ đánh dấu câu này");
    } else {
      state.bookmarks.push(qId);
      showToast("Đã đánh dấu ★ câu này");
    }
    saveState();
  }

  function recordAnswerProgress(qId, isCorrect) {
    state.answered[qId] = isCorrect;
    const wIdx = state.wrongIds.indexOf(qId);
    if (isCorrect) {
      if (wIdx >= 0) state.wrongIds.splice(wIdx, 1);
    } else {
      if (wIdx < 0) state.wrongIds.push(qId);
    }
  }

  // ---------- Quiz Engine ----------
  function startSession({ title, mode, qIds, minutes, shuffleQ, shuffleOpt, deckId }) {
    stopTimer();
    let ids = qIds.filter((id) => Q_MAP.has(id));
    if (ids.length === 0) {
      showToast("Không có câu hỏi nào phù hợp!");
      return;
    }
    if (shuffleQ) ids = shuffle(ids);

    const items = ids.map((id) => {
      const q = Q_MAP.get(id);
      const perm = shuffleOpt ? shuffle([0, 1, 2, 3].slice(0, q.options.length)) : q.options.map((_, i) => i);
      return {
        qId: id,
        perm, // displayed index -> original option index
        correctDisplayIdx: perm.indexOf(q.answer),
        selected: null,
        flagged: false
      };
    });

    session = {
      title,
      mode, // "practice" | "exam"
      deckId: deckId || null,
      items,
      index: 0,
      minutes: mode === "exam" ? Number(minutes || 0) : 0,
      remainingSec: mode === "exam" && minutes > 0 ? minutes * 60 : 0,
      startedAt: Date.now(),
      mobilePaletteOpen: false
    };

    if (session.mode === "exam" && session.minutes > 0) {
      timerHandle = setInterval(() => {
        if (!session) return stopTimer();
        session.remainingSec--;
        const timerEl = document.getElementById("quizTimer");
        if (timerEl) {
          timerEl.textContent = `⏱ ${formatTime(session.remainingSec)}`;
          timerEl.classList.toggle("danger", session.remainingSec <= 120);
        }
        if (session.remainingSec <= 0) {
          stopTimer();
          showToast("Hết giờ! Hệ thống tự động nộp bài.");
          finishSession();
        }
      }, 1000);
    }

    setView("quiz");
  }

  function stopTimer() {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  function pickOption(displayIdx) {
    if (!session) return;
    const item = session.items[session.index];
    if (session.mode === "practice" && item.selected !== null) return;

    item.selected = displayIdx;
    if (session.mode === "practice") {
      const isCorrect = displayIdx === item.correctDisplayIdx;
      recordAnswerProgress(item.qId, isCorrect);
      saveState();
      render();
      // Auto-open side-by-side bank tab when checking right/wrong in Practice mode
      setRefPanelOpen(true, item.qId);
      if (isCorrect && state.autoAdvance && session.index < session.items.length - 1) {
        const curIdx = session.index;
        setTimeout(() => {
          if (currentView === "quiz" && session && session.index === curIdx) {
            session.index++;
            render();
          }
        }, 650);
      }
    } else {
      render();
    }
  }

  function confirmSubmit() {
    if (!session) return;
    if (session.mode === "practice") {
      finishSession();
      return;
    }
    const unanswered = session.items.filter((it) => it.selected === null).length;
    if (unanswered > 0) {
      openModal(`
        <div class="modal-head">
          <h3>Xác nhận nộp bài</h3>
          <button class="icon-btn" onclick="window._app.closeModal()">✕</button>
        </div>
        <p>Bạn còn <strong>${unanswered} câu</strong> chưa chọn đáp án. Bạn có chắc muốn nộp bài ngay không?</p>
        <div class="btn-row" style="justify-content:flex-end;margin-top:1rem;">
          <button class="btn" onclick="window._app.closeModal()">Hủy</button>
          <button class="btn btn-primary" onclick="window._app.forceSubmit()">Nộp bài</button>
        </div>
      `);
    } else {
      finishSession();
    }
  }

  function finishSession() {
    if (!session) return;
    closeModal();
    stopTimer();

    const elapsedSec = Math.max(1, Math.round((Date.now() - session.startedAt) / 1000));
    let correct = 0;
    const missedIds = [];

    for (const it of session.items) {
      const isCorrect = it.selected !== null && it.selected === it.correctDisplayIdx;
      if (isCorrect) {
        correct++;
      } else {
        missedIds.push(it.qId);
      }
      if (session.mode === "exam") {
        // In exam mode: answered questions update coverage; wrong/unanswered go to wrongIds
        if (it.selected !== null) {
          recordAnswerProgress(it.qId, isCorrect);
        } else {
          if (!state.wrongIds.includes(it.qId)) state.wrongIds.push(it.qId);
        }
      }
    }

    const total = session.items.length;
    const score10 = Number(((correct / total) * 10).toFixed(2));

    if (session.deckId) {
      const prev = state.deckStats[session.deckId] || { bestCorrect: 0, total, attempts: 0 };
      state.deckStats[session.deckId] = {
        bestCorrect: Math.max(prev.bestCorrect, correct),
        total,
        attempts: prev.attempts + 1
      };
    }

    if (session.mode === "exam") {
      state.history.unshift({
        title: session.title,
        mode: session.mode,
        correct,
        total,
        score10,
        elapsedSec,
        ts: Date.now()
      });
      if (state.history.length > 30) state.history.length = 30;
    }

    saveState();

    lastResult = {
      title: session.title,
      mode: session.mode,
      items: session.items,
      correct,
      total,
      score10,
      elapsedSec,
      missedIds
    };
    resultFilter = "all";
    session = null;
    setView("result");
  }

  function startRandom40(mode) {
    const count = Math.min(40, BANK.questions.length);
    let pool = BANK.questions.map((q) => q.id);
    if (state.quickPrioritize) {
      const priority = shuffle(pool.filter((id) => state.wrongIds.includes(id) || state.answered[id] === undefined));
      const rest = shuffle(pool.filter((id) => !priority.includes(id)));
      pool = priority.concat(rest).slice(0, count);
    } else {
      pool = shuffle(pool).slice(0, count);
    }
    startSession({
      title: mode === "exam" ? `Thi thử ${count} câu ngẫu nhiên` : `Luyện ${count} câu ngẫu nhiên`,
      mode,
      qIds: pool,
      minutes: state.quickTimer,
      shuffleQ: true,
      shuffleOpt: state.quickShuffleOpt
    });
  }

  // ---------- Renderers ----------
  function render() {
    const root = document.getElementById("appRoot");
    if (currentView === "home") root.innerHTML = renderHome();
    else if (currentView === "custom") root.innerHTML = renderCustom();
    else if (currentView === "lookup") root.innerHTML = renderLookup();
    else if (currentView === "quiz") root.innerHTML = renderQuiz();
    else if (currentView === "result") root.innerHTML = renderResult();
    if (refCfg.open) renderRefPanel();
  }

  function renderHome() {
    const totalQ = BANK.questions.length;
    const answeredKeys = Object.keys(state.answered).filter((k) => Q_MAP.has(Number(k)));
    const covered = answeredKeys.length;
    const coverPct = totalQ ? Math.round((covered / totalQ) * 100) : 0;
    const correctCount = answeredKeys.filter((k) => state.answered[k] === true).length;
    const accPct = covered ? Math.round((correctCount / covered) * 100) : 0;
    const wrongCount = state.wrongIds.filter((id) => Q_MAP.has(id)).length;
    const bmCount = state.bookmarks.filter((id) => Q_MAP.has(id)).length;
    const unseenCount = totalQ - covered;
    const doneDecks = state.decks.filter((d) => state.deckStats[d.id] && state.deckStats[d.id].attempts > 0).length;

    const timerPills = [20, 30, 40, 0]
      .map((m) => {
        const label = m === 0 ? "Không giờ" : `${m}p`;
        return `<button type="button" class="pill ${state.quickTimer === m ? "active" : ""}" onclick="window._app.setQuickTimer(${m})">${label}</button>`;
      })
      .join("");

    let gridHtml = "";
    if (state.homeTab === "decks") {
      gridHtml = state.decks
        .map((d) => {
          const st = state.deckStats[d.id];
          const pct = st ? Math.round((st.bestCorrect / st.total) * 100) : 0;
          const badge = st
            ? `<span class="badge badge-ok">Tốt nhất ${st.bestCorrect}/${st.total} (${pct}%)</span>`
            : `<span class="badge">Chưa thi</span>`;
          return `
            <div class="card deck-card">
              <div class="deck-top">
                <h3 class="deck-title">${escapeHtml(d.title)}</h3>
                ${badge}
              </div>
              <div class="deck-meta">${d.qIds.length} câu hỏi · 30 phút · Không trùng lặp</div>
              <div class="progress-bar"><div class="progress-fill ok" style="width:${pct}%"></div></div>
              <div class="deck-actions">
                <button class="btn btn-primary btn-sm" onclick="window._app.startDeck('${d.id}','exam')">Thi thử</button>
                <button class="btn btn-soft btn-sm" onclick="window._app.startDeck('${d.id}','practice')">Luyện tập</button>
              </div>
            </div>
          `;
        })
        .join("");
    } else {
      const chapters = getChapters();
      gridHtml = chapters
        .map((ch, i) => {
          const done = ch.list.filter((q) => state.answered[q.id] !== undefined).length;
          const ok = ch.list.filter((q) => state.answered[q.id] === true).length;
          const pct = ch.list.length ? Math.round((done / ch.list.length) * 100) : 0;
          return `
            <div class="card deck-card">
              <div class="deck-top">
                <h3 class="deck-title">${escapeHtml(ch.name)}</h3>
                <span class="badge badge-primary">${ch.list.length} câu</span>
              </div>
              <div class="deck-meta">Đã làm ${done}/${ch.list.length} (${pct}%) · Đúng ${ok} câu</div>
              <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
              <div class="deck-actions">
                <button class="btn btn-primary btn-sm" onclick="window._app.startChapter(${i},'practice')">Luyện tập</button>
                <button class="btn btn-soft btn-sm" onclick="window._app.startChapter(${i},'exam')">Trộn &amp; Thi</button>
              </div>
            </div>
          `;
        })
        .join("");
    }

    return `
      <section class="stats-grid">
        <div class="card stat-card">
          <span class="stat-label">Độ phủ ${totalQ} câu</span>
          <span class="stat-value">${covered} / ${totalQ}</span>
          <div class="progress-bar"><div class="progress-fill" style="width:${coverPct}%"></div></div>
          <span class="stat-sub">${coverPct}% ngân hàng · ${doneDecks}/${state.decks.length} đề đã thi</span>
        </div>
        <div class="card stat-card">
          <span class="stat-label">Tỷ lệ trả lời đúng</span>
          <span class="stat-value">${accPct}%</span>
          <div class="progress-bar"><div class="progress-fill ok" style="width:${accPct}%"></div></div>
          <span class="stat-sub">${correctCount} câu đúng gần nhất</span>
        </div>
        <div class="card stat-card">
          <span class="stat-label">Câu cần ôn lại (Sai)</span>
          <span class="stat-value" style="color:var(--bad)">${wrongCount}</span>
          <span class="stat-sub">Tự xóa khi trả lời đúng lại</span>
          <div style="margin-top:0.25rem">
            <button class="btn btn-soft btn-sm" ${wrongCount === 0 ? "disabled" : ""} onclick="window._app.startDrill('wrong')">Ôn ngay</button>
          </div>
        </div>
        <div class="card stat-card">
          <span class="stat-label">Câu đã đánh dấu ★</span>
          <span class="stat-value" style="color:var(--warn)">${bmCount}</span>
          <span class="stat-sub">Lưu các câu dễ nhầm để xem lại</span>
          <div style="margin-top:0.25rem">
            <button class="btn btn-soft btn-sm" ${bmCount === 0 ? "disabled" : ""} onclick="window._app.startDrill('bookmark')">Luyện ngay</button>
          </div>
        </div>
      </section>

      <section class="quick-grid">
        <div class="card">
          <span class="badge badge-accent" style="margin-bottom:0.45rem;">Chuẩn đề thi trường</span>
          <h2 class="section-title">Bốc đề 40 câu ngẫu nhiên</h2>
          <p class="section-desc">Trộn đề nhanh từ toàn bộ ngân hàng ${totalQ} câu với tùy chọn thời gian và ưu tiên câu chưa thuộc.</p>
          <div class="pills-row">${timerPills}</div>
          <div class="check-row">
            <label class="check-label">
              <input type="checkbox" ${state.quickPrioritize ? "checked" : ""} onchange="window._app.toggleSetting('quickPrioritize', this.checked)" />
              Ưu tiên câu chưa làm / hay sai
            </label>
            <label class="check-label">
              <input type="checkbox" ${state.quickShuffleOpt ? "checked" : ""} onchange="window._app.toggleSetting('quickShuffleOpt', this.checked)" />
              Trộn đáp án A–D
            </label>
          </div>
          <div class="btn-row">
            <button class="btn btn-primary" onclick="window._app.startRandom40('exam')">Thi thử 40 câu (Nộp bài chấm điểm)</button>
            <button class="btn btn-soft" onclick="window._app.startRandom40('practice')">Luyện 40 câu (Chấm ngay)</button>
          </div>
        </div>

        <div class="card">
          <span class="badge badge-primary" style="margin-bottom:0.45rem;">Ôn trọng tâm</span>
          <h2 class="section-title">Luyện nhanh theo nhóm câu</h2>
          <div class="drill-list">
            <div class="drill-item">
              <div>
                <strong>Ôn câu làm sai (${wrongCount})</strong>
                <span>Tập trung xử lý các câu hay mất điểm</span>
              </div>
              <button class="btn btn-sm btn-primary" ${wrongCount === 0 ? "disabled" : ""} onclick="window._app.startDrill('wrong')">Luyện</button>
            </div>
            <div class="drill-item">
              <div>
                <strong>Câu chưa làm (${unseenCount})</strong>
                <span>Phủ kín toàn bộ ngân hàng ${totalQ} câu</span>
              </div>
              <button class="btn btn-sm btn-soft" ${unseenCount === 0 ? "disabled" : ""} onclick="window._app.startDrill('unseen')">Luyện</button>
            </div>
            <div class="drill-item">
              <div>
                <strong>Câu đánh dấu ★ (${bmCount})</strong>
                <span>Các câu bạn đã ghim để ôn kỹ</span>
              </div>
              <button class="btn btn-sm btn-soft" ${bmCount === 0 ? "disabled" : ""} onclick="window._app.startDrill('bookmark')">Luyện</button>
            </div>
          </div>
        </div>
      </section>

      <section>
        <div class="deck-header">
          <div class="subtabs">
            <button class="subtab-btn ${state.homeTab === "decks" ? "active" : ""}" onclick="window._app.setHomeTab('decks')">${state.decks.length} Bộ đề 40 câu lộn xộn</button>
            <button class="subtab-btn ${state.homeTab === "chapters" ? "active" : ""}" onclick="window._app.setHomeTab('chapters')">Ôn theo từng phần</button>
          </div>
          <div class="btn-row" style="align-items:center;">
            <label class="check-label" style="font-size:0.84rem;">
              <input type="checkbox" ${state.autoAdvance ? "checked" : ""} onchange="window._app.toggleSetting('autoAdvance', this.checked)" />
              Tự sang câu khi đúng (Luyện tập)
            </label>
            ${
              state.homeTab === "decks"
                ? `<button class="btn btn-sm btn-soft" onclick="window._app.reshuffleDecks()">↻ Xáo trộn ${state.decks.length} đề mới</button>`
                : ""
            }
          </div>
        </div>
        <div class="decks-grid">${gridHtml}</div>
      </section>
    `;
  }

  function getCustomPoolIds() {
    if (customCfg.scope === "all") return BANK.questions.map((q) => q.id);
    if (customCfg.scope === "wrong") return state.wrongIds.filter((id) => Q_MAP.has(id));
    if (customCfg.scope === "bookmark") return state.bookmarks.filter((id) => Q_MAP.has(id));
    if (customCfg.scope === "unseen") return BANK.questions.filter((q) => state.answered[q.id] === undefined).map((q) => q.id);
    return BANK.questions.filter((q) => q.chapter === customCfg.scope).map((q) => q.id);
  }

  function renderCustom() {
    const chapters = getChapters();
    const poolIds = getCustomPoolIds();
    const actualCount = customCfg.count === 0 ? poolIds.length : Math.min(customCfg.count, poolIds.length);

    const scopeOptions = [
      `<option value="all" ${customCfg.scope === "all" ? "selected" : ""}>Toàn bộ ngân hàng (${BANK.questions.length} câu)</option>`,
      `<option value="unseen" ${customCfg.scope === "unseen" ? "selected" : ""}>Chỉ câu chưa làm</option>`,
      `<option value="wrong" ${customCfg.scope === "wrong" ? "selected" : ""}>Chỉ câu đang sai</option>`,
      `<option value="bookmark" ${customCfg.scope === "bookmark" ? "selected" : ""}>Chỉ câu đánh dấu ★</option>`,
      ...chapters.map(
        (c) =>
          `<option value="${escapeHtml(c.name)}" ${customCfg.scope === c.name ? "selected" : ""}>${escapeHtml(c.name)} (${c.list.length} câu)</option>`
      )
    ].join("");

    const countPills = [20, 30, 40, 50, 60, 0]
      .map(
        (n) =>
          `<button type="button" class="pill ${customCfg.count === n ? "active" : ""}" onclick="window._app.setCustom('count', ${n})">${n === 0 ? "Tất cả" : `${n} câu`}</button>`
      )
      .join("");

    const timePills = [15, 20, 25, 30, 40, 45, 0]
      .map(
        (m) =>
          `<button type="button" class="pill ${customCfg.minutes === m ? "active" : ""}" onclick="window._app.setCustom('minutes', ${m})">${m === 0 ? "Không giới hạn" : `${m} phút`}</button>`
      )
      .join("");

    const histHtml =
      state.history.length === 0
        ? `<p class="section-desc">Chưa có bài thi thử nào được nộp. Hãy làm một đề để lưu kết quả tại đây.</p>`
        : `<div class="history-list">${state.history
            .map(
              (h) => `
            <div class="history-item">
              <div>
                <strong>${escapeHtml(h.title)}</strong>
                <div class="deck-meta">${formatDate(h.ts)} · Đúng ${h.correct}/${h.total} · ${formatTime(h.elapsedSec)}</div>
              </div>
              <span class="badge ${h.score10 >= 5 ? "badge-ok" : "badge-bad"}" style="font-size:0.9rem;">${h.score10.toFixed(2)} đ</span>
            </div>
          `
            )
            .join("")}</div>`;

    return `
      <div class="custom-grid">
        <div class="card">
          <h2 class="section-title">Tạo đề thi / luyện tập tùy chỉnh</h2>
          <p class="section-desc">Chọn phạm vi, số lượng câu và thời gian theo ý muốn.</p>

          <div class="field-group">
            <label class="field-label">1. Chọn phạm vi câu hỏi</label>
            <select class="select" onchange="window._app.setCustom('scope', this.value)">${scopeOptions}</select>
          </div>

          <div class="field-group">
            <label class="field-label">2. Số lượng câu hỏi</label>
            <div class="pills-row">${countPills}</div>
          </div>

          <div class="field-group">
            <label class="field-label">3. Thời gian làm bài (Chế độ Thi thử)</label>
            <div class="pills-row">${timePills}</div>
          </div>

          <div class="field-group">
            <label class="field-label">4. Tùy chọn trộn đề</label>
            <div class="check-row">
              <label class="check-label">
                <input type="checkbox" ${customCfg.shuffleQ ? "checked" : ""} onchange="window._app.setCustom('shuffleQ', this.checked)" />
                Trộn lộn xộn câu hỏi
              </label>
              <label class="check-label">
                <input type="checkbox" ${customCfg.shuffleOpt ? "checked" : ""} onchange="window._app.setCustom('shuffleOpt', this.checked)" />
                Trộn thứ tự đáp án A–D
              </label>
            </div>
          </div>

          <p class="section-desc">Hiện có <strong>${poolIds.length}</strong> câu phù hợp · Sẽ tạo đề <strong>${actualCount} câu</strong>.</p>
          <div class="btn-row">
            <button class="btn btn-primary" ${actualCount === 0 ? "disabled" : ""} onclick="window._app.launchCustom('exam')">Bắt đầu Thi thử</button>
            <button class="btn btn-soft" ${actualCount === 0 ? "disabled" : ""} onclick="window._app.launchCustom('practice')">Luyện tập (Chấm ngay)</button>
          </div>
        </div>

        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.5rem;">
            <h2 class="section-title" style="margin:0;">Lịch sử thi thử gần đây</h2>
            ${
              state.history.length
                ? `<button class="btn btn-sm btn-soft" onclick="window._app.clearHistory()">Xóa lịch sử</button>`
                : ""
            }
          </div>
          ${histHtml}
        </div>
      </div>
    `;
  }

  function renderLookup() {
    const chapters = getChapters();
    const normQuery = normalizeVi(lookupCfg.query).trim();
    const tokens = normQuery ? normQuery.split(/\s+/) : [];

    const filtered = BANK.questions.filter((q) => {
      if (lookupCfg.chapter !== "all" && q.chapter !== lookupCfg.chapter) return false;
      if (lookupCfg.filter === "wrong" && !state.wrongIds.includes(q.id)) return false;
      if (lookupCfg.filter === "bookmark" && !state.bookmarks.includes(q.id)) return false;
      if (lookupCfg.filter === "unseen" && state.answered[q.id] !== undefined) return false;
      if (tokens.length > 0) {
        const hay = normalizeVi(`#${q.id} ${q.question} ${q.options.join(" ")} ${q.explanation}`);
        return tokens.every((t) => hay.includes(t));
      }
      return true;
    });

    const shown = filtered.slice(0, lookupCfg.limit);

    const chips = [
      ["all", `Tất cả (${BANK.questions.length})`],
      ["wrong", `Câu đang sai (${state.wrongIds.filter((id) => Q_MAP.has(id)).length})`],
      ["bookmark", `Đánh dấu ★ (${state.bookmarks.filter((id) => Q_MAP.has(id)).length})`],
      ["unseen", `Chưa làm`]
    ]
      .map(
        ([k, lbl]) =>
          `<button type="button" class="pill ${lookupCfg.filter === k ? "active" : ""}" onclick="window._app.setLookup('filter','${k}')">${lbl}</button>`
      )
      .join("");

    const cards = shown
      .map((q) => {
        const isBm = state.bookmarks.includes(q.id);
        const opts = q.options
          .map((o, i) => {
            const isAns = i === q.answer && !lookupCfg.hideAnswers;
            return `<div class="review-opt ${isAns ? "is-correct" : ""}"><strong>${LETTERS[i]}.</strong> ${escapeHtml(o)} ${isAns ? '<span style="color:var(--ok);margin-left:0.35rem;">✓ Đáp án đúng</span>' : ""}</div>`;
          })
          .join("");
        return `
          <div class="card lookup-card">
            <div class="q-meta" style="margin-bottom:0.45rem;">
              <div class="q-meta-left">
                <span class="badge badge-primary">Mã #${q.id}</span>
                <span class="badge">${escapeHtml(q.chapter)}</span>
              </div>
              <button class="btn btn-sm btn-soft" onclick="window._app.toggleBmAndRender(${q.id})">${isBm ? "★ Đã đánh dấu" : "☆ Đánh dấu"}</button>
            </div>
            <div style="font-weight:700;margin-bottom:0.4rem;">${escapeHtml(q.question)}</div>
            ${opts}
            ${q.explanation && !lookupCfg.hideAnswers ? `<div class="deck-meta" style="margin-top:0.5rem;">💡 ${escapeHtml(q.explanation)}</div>` : ""}
          </div>
        `;
      })
      .join("");

    return `
      <div class="card" style="margin-bottom:1rem;">
        <h2 class="section-title">Tra cứu ngân hàng ${BANK.questions.length} câu</h2>
        <div class="lookup-bar">
          <input class="input" id="lookupInput" type="search" placeholder="Tìm theo từ khóa (có dấu hoặc không dấu), mã câu #12..." value="${escapeHtml(lookupCfg.query)}" oninput="window._app.onSearchInput(this.value)" />
          <select class="select" onchange="window._app.setLookup('chapter', this.value)">
            <option value="all" ${lookupCfg.chapter === "all" ? "selected" : ""}>Tất cả các phần</option>
            ${chapters.map((c) => `<option value="${escapeHtml(c.name)}" ${lookupCfg.chapter === c.name ? "selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}
          </select>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.65rem;">
          <div class="pills-row" style="margin:0;">${chips}</div>
          <label class="check-label" style="font-size:0.85rem;">
            <input type="checkbox" ${lookupCfg.hideAnswers ? "checked" : ""} onchange="window._app.setLookup('hideAnswers', this.checked)" />
            Ẩn đáp án để tự dò
          </label>
        </div>
      </div>

      <p class="section-desc">Hiển thị ${shown.length} / ${filtered.length} câu phù hợp.</p>
      ${cards || `<div class="card">Không tìm thấy câu hỏi nào khớp với bộ lọc hiện tại.</div>`}
      ${
        filtered.length > shown.length
          ? `<div style="text-align:center;margin-top:1rem;"><button class="btn btn-primary" onclick="window._app.moreLookup()">Xem thêm 40 câu (${filtered.length - shown.length} câu còn lại)</button></div>`
          : ""
      }
    `;
  }

  function renderQuiz() {
    if (!session) return "";
    const item = session.items[session.index];
    const q = Q_MAP.get(item.qId);
    const total = session.items.length;
    const isBm = state.bookmarks.includes(q.id);
    const isPractice = session.mode === "practice";

    let statusRight = "";
    if (isPractice) {
      const done = session.items.filter((it) => it.selected !== null).length;
      const ok = session.items.filter((it) => it.selected !== null && it.selected === it.correctDisplayIdx).length;
      statusRight = `
        <span class="badge badge-ok">${ok}/${done} đúng</span>
        <button class="btn btn-sm btn-primary" onclick="window._app.confirmSubmit()">Tổng kết</button>
      `;
    } else {
      const answeredCount = session.items.filter((it) => it.selected !== null).length;
      statusRight = `
        ${session.minutes > 0 ? `<span class="timer-pill ${session.remainingSec <= 120 ? "danger" : ""}" id="quizTimer">⏱ ${formatTime(session.remainingSec)}</span>` : ""}
        <span class="badge badge-primary">Đã chọn ${answeredCount}/${total}</span>
        <button class="btn btn-sm btn-accent" onclick="window._app.confirmSubmit()">Nộp bài</button>
      `;
    }

    const optsHtml = item.perm
      .map((origIdx, dispIdx) => {
        const text = q.options[origIdx];
        let cls = "";
        let tag = "";
        if (isPractice && item.selected !== null) {
          if (dispIdx === item.correctDisplayIdx) {
            cls = "correct";
            tag = `<span class="opt-tag" style="color:var(--ok);">✓ Đáp án đúng</span>`;
          } else if (dispIdx === item.selected) {
            cls = "wrong";
            tag = `<span class="opt-tag" style="color:var(--bad);">✕ Bạn chọn</span>`;
          }
        } else if (!isPractice && item.selected === dispIdx) {
          cls = "selected";
        }
        return `
          <button type="button" class="option-btn ${cls}" ${isPractice && item.selected !== null ? "disabled" : ""} onclick="window._app.pickOption(${dispIdx})">
            <span class="opt-key">${LETTERS[dispIdx]}</span>
            <span class="opt-text">${escapeHtml(text)}</span>
            ${tag}
          </button>
        `;
      })
      .join("");

    const paletteBtns = session.items
      .map((it, idx) => {
        let cls = "";
        if (idx === session.index) cls += " current";
        if (isPractice) {
          if (it.selected !== null) cls += it.selected === it.correctDisplayIdx ? " ok" : " bad";
        } else {
          if (it.selected !== null) cls += " answered";
          if (it.flagged) cls += " flagged";
        }
        return `<button type="button" class="pal-btn ${cls}" onclick="window._app.jumpTo(${idx})">${idx + 1}</button>`;
      })
      .join("");

    const legend = isPractice
      ? `<span><i class="legend-dot" style="background:var(--ok)"></i>Đúng</span><span><i class="legend-dot" style="background:var(--bad)"></i>Sai</span>`
      : `<span><i class="legend-dot" style="background:var(--primary)"></i>Đã chọn</span><span>⚑ Phân vân</span>`;

    return `
      <div class="quiz-topbar">
        <div class="quiz-topbar-left">
          <button class="btn btn-sm btn-soft" onclick="window._app.exitQuiz()">← Thoát</button>
          <span class="badge ${isPractice ? "badge-primary" : "badge-accent"}">${isPractice ? "Luyện tập" : "Thi thử"}</span>
          <strong style="font-size:0.94rem;">${escapeHtml(session.title)}</strong>
        </div>
        <div class="quiz-topbar-right">
          <button class="btn btn-sm btn-soft mobile-palette-btn" onclick="window._app.toggleMobilePalette()">Bảng câu (${session.index + 1}/${total})</button>
          ${statusRight}
        </div>
      </div>

      <div class="quiz-layout">
        <div class="card q-card">
          <div class="q-meta">
            <div class="q-meta-left">
              <span class="badge badge-primary">Câu ${session.index + 1} / ${total}</span>
              <span class="badge">Mã #${q.id}</span>
              ${isPractice ? `<span class="badge">${escapeHtml(q.chapter)}</span>` : ""}
            </div>
            <div class="q-meta-right">
              ${
                isPractice && item.selected !== null
                  ? `<button class="btn btn-sm btn-primary" onclick="window._app.compareQ(${q.id})">◫ Đối chiếu ngân hàng</button>`
                  : isPractice
                  ? `<button class="btn btn-sm btn-soft" onclick="window._app.compareQ(${q.id})">◫ Đối chiếu</button>`
                  : ""
              }
              <button class="btn btn-sm btn-soft" onclick="window._app.toggleBmAndRender(${q.id})">${isBm ? "★ Đã đánh dấu" : "☆ Đánh dấu"}</button>
              ${
                !isPractice
                  ? `<button class="btn btn-sm ${item.flagged ? "btn-primary" : "btn-soft"}" onclick="window._app.toggleFlag()">⚑ Phân vân</button>`
                  : ""
              }
            </div>
          </div>

          <h2 class="q-stem">${escapeHtml(q.question)}</h2>

          <div class="options-list">${optsHtml}</div>

          ${
            isPractice && item.selected !== null && q.explanation
              ? `<div class="review-opt is-correct">💡 <strong>Ghi chú:</strong> ${escapeHtml(q.explanation)}</div>`
              : ""
          }

          <div class="q-footer">
            <span class="kbd-hint">Phím tắt: A–D hoặc 1–4 chọn · ← / → chuyển câu · S đánh dấu</span>
            <div class="btn-row">
              <button class="btn btn-soft" ${session.index === 0 ? "disabled" : ""} onclick="window._app.stepQ(-1)">← Câu trước</button>
              <button class="btn btn-primary" ${session.index === total - 1 ? "disabled" : ""} onclick="window._app.stepQ(1)">Câu tiếp →</button>
            </div>
          </div>
        </div>

        <aside class="card palette-card ${session.mobilePaletteOpen ? "" : "mobile-collapsed"}">
          <strong style="font-size:0.92rem;">Bảng câu hỏi</strong>
          <div class="palette-grid">${paletteBtns}</div>
          <div class="palette-legend">${legend}</div>
        </aside>
      </div>
    `;
  }

  function renderResult() {
    if (!lastResult) return "";
    const r = lastResult;
    const pct = Math.round((r.correct / r.total) * 100);
    const wrongCount = r.total - r.correct;
    let headline = "Cần luyện lại các câu sai ngay nhé!";
    if (r.score10 >= 9) headline = "Xuất sắc! Bạn đã nắm rất vững bộ câu hỏi!";
    else if (r.score10 >= 7.5) headline = "Làm rất tốt! Ôn thêm vài câu sai nữa là trọn vẹn.";
    else if (r.score10 >= 5) headline = "Đạt yêu cầu! Hãy xem lại các câu sai bên dưới.";

    const filterBtns = [
      ["all", `Tất cả (${r.total})`],
      ["wrong", `Chỉ câu sai (${wrongCount})`],
      ["ok", `Chỉ câu đúng (${r.correct})`]
    ]
      .map(
        ([k, lbl]) =>
          `<button class="pill ${resultFilter === k ? "active" : ""}" onclick="window._app.setResultFilter('${k}')">${lbl}</button>`
      )
      .join("");

    const reviewCards = r.items
      .map((it, idx) => {
        const isOk = it.selected !== null && it.selected === it.correctDisplayIdx;
        if (resultFilter === "wrong" && isOk) return "";
        if (resultFilter === "ok" && !isOk) return "";
        const q = Q_MAP.get(it.qId);
        const isBm = state.bookmarks.includes(q.id);
        const statusBadge =
          it.selected === null
            ? `<span class="badge badge-bad">✕ Bỏ trống</span>`
            : isOk
            ? `<span class="badge badge-ok">✓ Đúng</span>`
            : `<span class="badge badge-bad">✕ Sai</span>`;

        const opts = it.perm
          .map((origIdx, dispIdx) => {
            let cls = "";
            let tag = "";
            if (dispIdx === it.correctDisplayIdx) {
              cls = "is-correct";
              tag = ` <span style="color:var(--ok);">✓ Đáp án đúng</span>`;
            } else if (dispIdx === it.selected) {
              cls = "is-wrong";
              tag = ` <span style="color:var(--bad);">✕ Bạn chọn</span>`;
            }
            return `<div class="review-opt ${cls}"><strong>${LETTERS[dispIdx]}.</strong> ${escapeHtml(q.options[origIdx])}${tag}</div>`;
          })
          .join("");

        return `
          <div class="card review-card ${isOk ? "ok" : "bad"}">
            <div class="q-meta" style="margin-bottom:0.45rem;">
              <div class="q-meta-left">
                <span class="badge">Câu ${idx + 1}</span>
                <span class="badge badge-primary">Mã #${q.id}</span>
                ${statusBadge}
              </div>
              <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
                <button class="btn btn-sm btn-primary" onclick="window._app.compareQ(${q.id})">◫ Đối chiếu đáp án gốc</button>
                <button class="btn btn-sm btn-soft" onclick="window._app.toggleBmAndRender(${q.id})">${isBm ? "★ Đã đánh dấu" : "☆ Đánh dấu"}</button>
              </div>
            </div>
            <div style="font-weight:700;margin-bottom:0.35rem;">${escapeHtml(q.question)}</div>
            ${opts}
          </div>
        `;
      })
      .join("");

    return `
      <div class="card result-banner">
        <div class="score-ring">
          <strong>${r.score10.toFixed(2)}</strong>
          <span>Thang 10</span>
        </div>
        <div style="flex:1;min-width:240px;">
          <h2 class="section-title" style="font-size:1.2rem;">${headline}</h2>
          <p class="section-desc" style="margin-bottom:0.75rem;">
            ${escapeHtml(r.title)} · Đúng <strong>${r.correct}/${r.total}</strong> câu (${pct}%) · Sai/bỏ trống <strong>${wrongCount}</strong> câu · Thời gian: <strong>${formatTime(r.elapsedSec)}</strong>
          </p>
          <div class="btn-row">
            ${
              r.missedIds.length > 0
                ? `<button class="btn btn-accent" onclick="window._app.retryMissed()">Luyện lại ${r.missedIds.length} câu sai ngay</button>`
                : ""
            }
            <button class="btn btn-primary" onclick="window._app.startRandom40('exam')">Bốc đề 40 câu lộn xộn mới</button>
            <button class="btn btn-soft" onclick="window._app.goHome()">Về trang Đề 40 câu</button>
          </div>
        </div>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.65rem;margin-bottom:0.85rem;">
        <h3 class="section-title" style="margin:0;">Chi tiết bài làm</h3>
        <div class="pills-row" style="margin:0;">${filterBtns}</div>
      </div>

      ${reviewCards || `<div class="card">Không có câu nào trong mục lọc này.</div>`}
    `;
  }

  // ---------- Settings & Import Bank Modal ----------
  function openSettingsModal() {
    const isCustom = !!localStorage.getItem(CUSTOM_BANK_KEY);
    openModal(`
      <div class="modal-head">
        <h3>⚙ Quản lý tiến độ &amp; Bộ câu hỏi</h3>
        <button class="icon-btn" onclick="window._app.closeModal()">✕</button>
      </div>
      <p class="section-desc">Tiến độ tự động lưu trên trình duyệt của bạn. Bạn có thể xuất/nhập file JSON để sao lưu hoặc nhập bộ câu hỏi riêng.</p>

      <div class="field-group">
        <label class="field-label">Sao lưu / Khôi phục tiến độ</label>
        <div class="btn-row">
          <button class="btn btn-sm btn-soft" onclick="window._app.exportProgress()">⬇ Xuất tiến độ (.json)</button>
          <label class="btn btn-sm btn-soft" style="cursor:pointer;">
            ⬆ Nhập tiến độ (.json)
            <input type="file" accept=".json" style="display:none;" onchange="window._app.importProgress(event)" />
          </label>
          <button class="btn btn-sm btn-accent" onclick="window._app.resetProgress()">Xóa toàn bộ tiến độ</button>
        </div>
      </div>

      <hr style="border:none;border-top:1px solid var(--border);margin:1rem 0;" />

      <div class="field-group">
        <label class="field-label">Nhập bộ câu hỏi riêng (JSON)</label>
        <p class="deck-meta" style="margin:0 0 0.5rem;">Định dạng: <code>{"title":"Tên môn","questions":[{"question":"...","options":["A","B","C","D"],"answer":0}]}</code></p>
        <div class="btn-row">
          <label class="btn btn-sm btn-primary" style="cursor:pointer;">
            📂 Tải lên file bộ câu hỏi (.json)
            <input type="file" accept=".json" style="display:none;" onchange="window._app.importQuestionBank(event)" />
          </label>
          <button class="btn btn-sm btn-soft" onclick="window._app.exportCurrentBank()">⬇ Tải bộ câu hỏi hiện tại (.json)</button>
          ${isCustom ? `<button class="btn btn-sm btn-soft" onclick="window._app.resetDefaultBank()">Khôi phục bộ 300 câu mặc định</button>` : ""}
        </div>
      </div>
    `);
  }

  function downloadJson(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---------- Public Handlers ----------
  window._app = {
    closeModal,
    goHome: () => setView("home"),
    setQuickTimer(m) {
      state.quickTimer = m;
      saveState();
      render();
    },
    toggleSetting(key, val) {
      state[key] = val;
      saveState();
      render();
    },
    setHomeTab(tab) {
      state.homeTab = tab;
      saveState();
      render();
    },
    reshuffleDecks() {
      buildDecks(true);
      showToast(`Đã xáo trộn lại ${state.decks.length} bộ đề mới!`);
      render();
    },
    startRandom40,
    startDeck(deckId, mode) {
      const d = state.decks.find((x) => x.id === deckId);
      if (!d) return;
      startSession({
        title: `${d.title} (${d.qIds.length} câu)`,
        mode,
        qIds: d.qIds,
        minutes: 30,
        shuffleQ: false,
        shuffleOpt: state.quickShuffleOpt,
        deckId: d.id
      });
    },
    startChapter(chIdx, mode) {
      const ch = getChapters()[chIdx];
      if (!ch) return;
      startSession({
        title: ch.name,
        mode,
        qIds: ch.list.map((q) => q.id),
        minutes: Math.max(15, Math.round(ch.list.length * 0.75)),
        shuffleQ: mode === "exam",
        shuffleOpt: state.quickShuffleOpt
      });
    },
    startDrill(type) {
      let ids = [];
      let title = "";
      if (type === "wrong") {
        ids = state.wrongIds.filter((id) => Q_MAP.has(id));
        title = `Ôn câu làm sai (${ids.length} câu)`;
      } else if (type === "bookmark") {
        ids = state.bookmarks.filter((id) => Q_MAP.has(id));
        title = `Ôn câu đánh dấu ★ (${ids.length} câu)`;
      } else {
        ids = BANK.questions.filter((q) => state.answered[q.id] === undefined).map((q) => q.id);
        title = `Luyện câu chưa làm (${ids.length} câu)`;
      }
      startSession({ title, mode: "practice", qIds: ids, minutes: 0, shuffleQ: true, shuffleOpt: state.quickShuffleOpt });
    },
    setCustom(key, val) {
      customCfg[key] = val;
      render();
    },
    launchCustom(mode) {
      const pool = getCustomPoolIds();
      const count = customCfg.count === 0 ? pool.length : Math.min(customCfg.count, pool.length);
      const selected = (customCfg.shuffleQ ? shuffle(pool) : pool).slice(0, count);
      startSession({
        title: `Đề tùy chỉnh (${selected.length} câu)`,
        mode,
        qIds: selected,
        minutes: customCfg.minutes,
        shuffleQ: customCfg.shuffleQ,
        shuffleOpt: customCfg.shuffleOpt
      });
    },
    clearHistory() {
      state.history = [];
      saveState();
      render();
      showToast("Đã xóa lịch sử thi thử");
    },
    onSearchInput(val) {
      lookupCfg.query = val;
      lookupCfg.limit = 40;
      const root = document.getElementById("appRoot");
      const pos = document.getElementById("lookupInput")?.selectionStart || val.length;
      root.innerHTML = renderLookup();
      const inp = document.getElementById("lookupInput");
      if (inp) {
        inp.focus();
        inp.setSelectionRange(pos, pos);
      }
    },
    setLookup(key, val) {
      lookupCfg[key] = val;
      lookupCfg.limit = 40;
      render();
    },
    moreLookup() {
      lookupCfg.limit += 40;
      render();
    },
    toggleBmAndRender(qId) {
      toggleBookmark(qId);
      render();
    },
    compareQ(qId) {
      setRefPanelOpen(true, qId);
      const body = document.getElementById("refPanelBody");
      if (body) body.scrollTop = 0;
    },
    moreRef() {
      refCfg.limit += 30;
      renderRefPanel();
    },
    pickOption,
    stepQ(delta) {
      if (!session) return;
      const next = session.index + delta;
      if (next >= 0 && next < session.items.length) {
        session.index = next;
        render();
      }
    },
    jumpTo(idx) {
      if (!session) return;
      session.index = idx;
      session.mobilePaletteOpen = false;
      render();
    },
    toggleFlag() {
      if (!session) return;
      session.items[session.index].flagged = !session.items[session.index].flagged;
      render();
    },
    toggleMobilePalette() {
      if (!session) return;
      session.mobilePaletteOpen = !session.mobilePaletteOpen;
      render();
    },
    confirmSubmit,
    forceSubmit: finishSession,
    exitQuiz() {
      stopTimer();
      session = null;
      setView("home");
    },
    setResultFilter(f) {
      resultFilter = f;
      render();
    },
    retryMissed() {
      if (!lastResult || !lastResult.missedIds.length) return;
      startSession({
        title: `Luyện lại ${lastResult.missedIds.length} câu sai`,
        mode: "practice",
        qIds: lastResult.missedIds,
        minutes: 0,
        shuffleQ: true,
        shuffleOpt: state.quickShuffleOpt
      });
    },
    exportProgress() {
      downloadJson("tien-do-thi-thu.json", state);
      showToast("Đã tải file sao lưu tiến độ");
    },
    importProgress(ev) {
      const file = ev.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          state = Object.assign(defaultState(), parsed);
          buildDecks(false);
          saveState();
          applyThemeAndSize();
          closeModal();
          render();
          showToast("Đã khôi phục tiến độ thành công!");
        } catch (_) {
          showToast("File tiến độ không hợp lệ!");
        }
      };
      reader.readAsText(file);
    },
    resetProgress() {
      const keepTheme = state.theme;
      const keepSize = state.size;
      state = defaultState();
      state.theme = keepTheme;
      state.size = keepSize;
      buildDecks(true);
      saveState();
      closeModal();
      setView("home");
      showToast("Đã xóa toàn bộ tiến độ");
    },
    exportCurrentBank() {
      downloadJson("bo-cau-hoi-lich-su-dang.json", BANK);
      showToast("Đã xuất bộ câu hỏi hiện tại");
    },
    importQuestionBank(ev) {
      const file = ev.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          const list = Array.isArray(parsed) ? parsed : parsed.questions;
          if (!Array.isArray(list) || list.length === 0) throw new Error("Empty");
          const bankObj = Array.isArray(parsed)
            ? { title: file.name.replace(/\.json$/i, ""), questions: list }
            : parsed;
          localStorage.setItem(CUSTOM_BANK_KEY, JSON.stringify(bankObj));
          BANK = hydrateBank(bankObj);
          rebuildQMap();
          buildDecks(true);
          closeModal();
          setView("home");
          showToast(`Đã nhập thành công ${BANK.questions.length} câu hỏi!`);
        } catch (_) {
          showToast("File bộ câu hỏi JSON không đúng định dạng!");
        }
      };
      reader.readAsText(file);
    },
    resetDefaultBank() {
      localStorage.removeItem(CUSTOM_BANK_KEY);
      BANK = hydrateBank(window.DEFAULT_QUESTION_BANK);
      rebuildQMap();
      buildDecks(true);
      closeModal();
      setView("home");
      showToast("Đã khôi phục bộ 300 câu mặc định");
    }
  };

  // ---------- Event Wiring ----------
  document.getElementById("brandBtn").addEventListener("click", () => setView("home"));
  document.querySelectorAll("#mainNav .nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });
  document.getElementById("themeBtn").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    saveState();
    applyThemeAndSize();
  });
  document.getElementById("sizeDown").addEventListener("click", () => {
    const i = SIZE_ORDER.indexOf(state.size);
    if (i > 0) {
      state.size = SIZE_ORDER[i - 1];
      saveState();
      applyThemeAndSize();
    }
  });
  document.getElementById("sizeUp").addEventListener("click", () => {
    const i = SIZE_ORDER.indexOf(state.size);
    if (i < SIZE_ORDER.length - 1) {
      state.size = SIZE_ORDER[i + 1];
      saveState();
      applyThemeAndSize();
    }
  });
  document.getElementById("settingsBtn").addEventListener("click", openSettingsModal);
  document.getElementById("refToggleBtn").addEventListener("click", () => {
    const curQId = currentView === "quiz" && session ? session.items[session.index].qId : refCfg.focusId;
    setRefPanelOpen(!refCfg.open, curQId);
  });
  document.getElementById("refCloseBtn").addEventListener("click", () => setRefPanelOpen(false));
  document.getElementById("refSearchInput").addEventListener("input", (e) => {
    refCfg.query = e.target.value;
    refCfg.limit = 30;
    renderRefPanel();
  });
  document.querySelectorAll("#refPanel [data-reffilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      refCfg.filter = btn.dataset.reffilter;
      refCfg.limit = 30;
      renderRefPanel();
    });
  });
  document.getElementById("modalBackdrop").addEventListener("click", (e) => {
    if (e.target.id === "modalBackdrop") closeModal();
  });

  // Keyboard shortcuts during quiz
  document.addEventListener("keydown", (e) => {
    if (currentView !== "quiz" || !session) return;
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    const k = e.key.toLowerCase();
    if (k === "arrowright") window._app.stepQ(1);
    else if (k === "arrowleft") window._app.stepQ(-1);
    else if (k === "s") {
      const qId = session.items[session.index].qId;
      window._app.toggleBmAndRender(qId);
    } else if (["a", "b", "c", "d"].includes(k)) {
      window._app.pickOption(["a", "b", "c", "d"].indexOf(k));
    } else if (["1", "2", "3", "4"].includes(k)) {
      window._app.pickOption(Number(k) - 1);
    }
  });

  // ---------- Boot ----------
  rebuildQMap();
  buildDecks(false);
  applyThemeAndSize();
  render();
})();
