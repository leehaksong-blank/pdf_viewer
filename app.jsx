const { useState, useEffect, useMemo, useRef } = React;

const MODEL_CANDIDATES = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-flash-latest"
];

const BATCH_SIZE = 10;

const hasKorean = (str) => /[가-힣]/.test(str || "");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1단계: 좌표 기반 PDF 텍스트 추출 (단어 내부 공백 최소화 + 줄 끝 하이픈 복원)
const extractPageText = (content) => {
  let out = "";
  let prev = null;

  for (const item of content.items) {
    const str = item.str || "";
    if (!str) continue;

    const x = item.transform[4];
    const y = item.transform[5];
    const fontSize = Math.hypot(item.transform[0], item.transform[1]) || 10;
    const width = item.width || 0;

    if (prev) {
      const sameLine = Math.abs(y - prev.y) < fontSize * 0.5;
      if (!sameLine) {
        if (out.endsWith("-")) {
          out = out.slice(0, -1);
        } else if (!out.endsWith(" ")) {
          out += " ";
        }
      } else {
        const gap = x - (prev.x + prev.width);
        if (gap > fontSize * 0.35 && !out.endsWith(" ") && !str.startsWith(" ")) {
          out += " ";
        }
      }
    }

    out += str;
    prev = { x, y, width, fontSize };
  }
  return out;
};

const splitSentences = (text) =>
  (text || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);

const pairSentences = (raw) => {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    if (!hasKorean(cur)) {
      const next = raw[i + 1] || "";
      if (hasKorean(next)) {
        out.push({ en: cur, ko: next, commentary: null, fixed: false });
        i += 1;
      } else {
        out.push({ en: cur, ko: "", commentary: null, fixed: false });
      }
    } else {
      out.push({ en: "", ko: cur, commentary: null, fixed: false });
    }
  }
  return out;
};

const stripCodeFence = (raw) =>
  (raw || "").replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();

const FONT_PRESETS = [
  { label: "보통", en: "text-[16pt]", ko: "text-[15pt]", note: "text-[14.5px]" },
  { label: "크게", en: "text-[19pt]", ko: "text-[17pt]", note: "text-[16px]" },
  { label: "아주 크게", en: "text-[22pt]", ko: "text-[19.5pt]", note: "text-[17.5px]" }
];

function App() {
  const [docTitle, setDocTitle] = useState(() => localStorage.getItem("pv_doc") || "document");
  const [items, setItems] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("pv_items") || "[]");
    } catch {
      return [];
    }
  });
  const [bookmarks, setBookmarks] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("pv_bookmarks") || "{}");
    } catch {
      return {};
    }
  });

  const [idx, setIdx] = useState(() => {
    try {
      const doc = localStorage.getItem("pv_doc") || "document";
      const bms = JSON.parse(localStorage.getItem("pv_bookmarks") || "{}");
      return typeof bms[doc]?.idx === "number" ? bms[doc].idx : 0;
    } catch {
      return 0;
    }
  });
  const [jumpInput, setJumpInput] = useState("");
  const [mode, setMode] = useState("single"); // "single" | "list"
  const [hideKo, setHideKo] = useState(false);
  const [fontLevel, setFontLevel] = useState(() => {
    const saved = Number(localStorage.getItem("pv_font_level"));
    return saved >= 0 && saved <= 2 ? saved : 1;
  });

  const [apiKey, setApiKey] = useState(() => localStorage.getItem("pv_api_key") || "");
  const [modelName, setModelName] = useState(
    () => localStorage.getItem("pv_model") || MODEL_CANDIDATES[0]
  );

  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [fixingIdx, setFixingIdx] = useState(-1);
  const [loadingNoteIdx, setLoadingNoteIdx] = useState(-1);
  const stopRef = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem("pv_doc", docTitle);
      localStorage.setItem("pv_items", JSON.stringify(items));
    } catch {}
  }, [docTitle, items]);

  useEffect(() => {
    try {
      localStorage.setItem("pv_bookmarks", JSON.stringify(bookmarks));
    } catch {}
  }, [bookmarks]);

  useEffect(() => {
    localStorage.setItem("pv_api_key", apiKey);
  }, [apiKey]);

  useEffect(() => {
    localStorage.setItem("pv_model", modelName);
  }, [modelName]);

  useEffect(() => {
    localStorage.setItem("pv_font_level", String(fontLevel));
  }, [fontLevel]);

  // 현재 위치 자동 책갈피 저장
  useEffect(() => {
    if (!items.length) return;
    const safeIdx = Math.min(Math.max(0, idx), items.length - 1);
    setBookmarks((prev) => ({
      ...prev,
      [docTitle]: { idx: safeIdx, updatedAt: new Date().toISOString() }
    }));
  }, [docTitle, idx, items.length]);

  // 키보드 좌우 화살표로 문장 이동
  useEffect(() => {
    const onKeyDown = (e) => {
      if (mode !== "single" || !items.length) return;
      if (["INPUT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.key === "ArrowLeft") {
        setIdx((i) => Math.max(0, i - 1));
      } else if (e.key === "ArrowRight") {
        setIdx((i) => Math.min(items.length - 1, i + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, items.length]);

  const doneCount = useMemo(
    () => items.filter((r) => r && r.ko && r.ko.trim()).length,
    [items]
  );

  const fixedCount = useMemo(
    () => items.filter((r) => r && r.fixed).length,
    [items]
  );

  const font = FONT_PRESETS[fontLevel] || FONT_PRESETS[1];
  const savedBookmarkIdx = bookmarks[docTitle]?.idx ?? 0;

  // Gemini 호출 (모델 자동 우회 + 타임아웃 + 과부하 재시도)
  const callGemini = async (promptText, expectJson = false) => {
    const candidates = [modelName.trim(), ...MODEL_CANDIDATES].filter(
      (v, i, a) => v && a.indexOf(v) === i
    );
    let lastErr = null;

    for (const model of candidates) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (stopRef.current) throw new Error("사용자에 의해 중지되었습니다.");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45000);

        try {
          const generationConfig = { temperature: 0.2 };
          if (expectJson) generationConfig.responseMimeType = "application/json";

          const res = await fetch(
            `[https://generativelanguage.googleapis.com/v1beta/models/$](https://generativelanguage.googleapis.com/v1beta/models/$){encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              signal: controller.signal,
              body: JSON.stringify({
                contents: [{ parts: [{ text: promptText }] }],
                generationConfig
              })
            }
          );
          clearTimeout(timer);

          const data = await res.json();
          if (data.error) {
            const msg = data.error.message || "";
            const lower = msg.toLowerCase();
            lastErr = new Error(`[${model}] ${msg}`);

            if (
              res.status === 404 ||
              res.status === 400 ||
              lower.includes("no longer available") ||
              lower.includes("not found") ||
              lower.includes("per day") ||
              lower.includes("limit: 20")
            ) {
              break;
            }
            if (
              res.status === 429 ||
              res.status === 503 ||
              lower.includes("high demand") ||
              lower.includes("overloaded")
            ) {
              await sleep(6000);
              continue;
            }
            throw lastErr;
          }

          return (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
        } catch (err) {
          clearTimeout(timer);
          if (stopRef.current) throw err;
          lastErr = err.name === "AbortError" ? new Error(`[${model}] 응답 시간 초과`) : err;
          await sleep(2500);
        }
      }
    }
    throw lastErr || new Error("사용 가능한 Gemini 모델을 찾지 못했습니다.");
  };

  // 배치 단위 OCR 원문 복원 + 한국어 번역
  const fixAndTranslateBatch = async (enList) => {
    const prompt = [
      "아래 영어 문장 배열에는 스캔 PDF OCR로 인해 띄어쓰기·철자·날짜·하이픈이 깨진 부분이 있을 수 있습니다.",
      "각 문장의 영어 원문을 문맥에 맞게 자연스럽고 정확하게 복원(en)하고, 자연스러운 한국어로 번역(ko)하세요.",
      "반드시 입력 배열과 정확히 같은 길이의 JSON 배열로만 출력하세요.",
      '형식: [{"en":"복원된 영어 문장","ko":"한국어 번역"}]',
      "",
      JSON.stringify(enList)
    ].join("\n");

    const raw = await callGemini(prompt, true);
    const parsed = JSON.parse(stripCodeFence(raw));
    if (!Array.isArray(parsed) || parsed.length !== enList.length) {
      throw new Error("배치 응답 개수 불일치");
    }
    return parsed.map((row, i) => ({
      en: (row?.en || enList[i] || "").trim(),
      ko: (row?.ko || "").trim()
    }));
  };

  // 단건 안전 복원 + 번역 (배치 실패 시 폴백 또는 개별 교정용)
  const fixAndTranslateOne = async (enText) => {
    const prompt = [
      "다음 영어 문장은 PDF OCR 과정에서 띄어쓰기나 철자가 깨졌을 수 있습니다.",
      "문맥에 맞게 영어 원문을 정확히 복원(en)하고 자연스러운 한국어로 번역(ko)하여 JSON 객체로만 출력하세요.",
      '형식: {"en":"복원된 영어 문장","ko":"한국어 번역"}',
      "",
      enText
    ].join("\n");

    const raw = await callGemini(prompt, true);
    const parsed = JSON.parse(stripCodeFence(raw));
    return {
      en: (parsed?.en || enText).trim(),
      ko: (parsed?.ko || "").trim()
    };
  };

  // PDF 파일 업로드 및 텍스트 추출
  const handlePdfUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!window.pdfjsLib) {
      alert("index.html에 pdf.js 스크립트가 로드되지 않았습니다.");
      return;
    }

    setBusy(true);
    setStatus(`⏳ ${file.name} 좌표 기반 텍스트 추출 중...`);
    try {
      const buf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      let fullText = "";

      for (let p = 1; p <= pdf.numPages; p++) {
        setStatus(`⏳ 페이지 추출 중 (${p} / ${pdf.numPages})`);
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        fullText += extractPageText(content) + "\n";
      }

      const paired = pairSentences(splitSentences(fullText));
      const cleanTitle = file.name.replace(/\.pdf$/i, "");
      setDocTitle(cleanTitle);
      setItems(paired);
      const bm = bookmarks[cleanTitle]?.idx;
      setIdx(typeof bm === "number" && bm < paired.length ? bm : 0);
      setStatus(`✅ ${paired.length}문장 추출 완료`);
    } catch (err) {
      alert("PDF 로딩 오류: " + err.message);
      setStatus("");
    } finally {
      setBusy(false);
    }
  };

  // 미번역 문장 전체 일괄 교정+해석 (10문장 묶음 처리 + 이어하기)
  const handleTranslateAll = async () => {
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");
    if (!items.length) return alert("먼저 PDF 또는 JSON을 불러오세요.");

    const pendingIndices = [];
    items.forEach((row, i) => {
      if (row.en && !row.ko?.trim()) pendingIndices.push(i);
    });

    if (!pendingIndices.length) {
      setStatus("🎉 이미 모든 문장이 해석되어 있습니다.");
      return;
    }

    setBusy(true);
    stopRef.current = false;
    const next = items.map((r) => ({ ...r }));

    try {
      let processed = 0;
      for (let start = 0; start < pendingIndices.length; start += BATCH_SIZE) {
        if (stopRef.current) {
          setStatus(`⏸️ 중지됨 (${processed}/${pendingIndices.length} 처리, 자동 저장됨)`);
          break;
        }

        const batchIdx = pendingIndices.slice(start, start + BATCH_SIZE);
        const batchEn = batchIdx.map((i) => next[i].en);

        setStatus(
          `⚡ 미번역 원문 교정+해석 중 (${processed + 1}~${processed + batchIdx.length} / 남은 ${pendingIndices.length}문장)`
        );

        try {
          const results = await fixAndTranslateBatch(batchEn);
          results.forEach((res, offset) => {
            const targetIdx = batchIdx[offset];
            next[targetIdx] = { ...next[targetIdx], en: res.en, ko: res.ko, fixed: true };
          });
        } catch (batchErr) {
          if (stopRef.current) throw batchErr;
          for (const targetIdx of batchIdx) {
            if (stopRef.current) break;
            const single = await fixAndTranslateOne(next[targetIdx].en);
            next[targetIdx] = { ...next[targetIdx], en: single.en, ko: single.ko, fixed: true };
            await sleep(1200);
          }
        }

        processed += batchIdx.length;
        setItems([...next]);
        if (start + BATCH_SIZE < pendingIndices.length) await sleep(2000);
      }

      if (!stopRef.current) {
        const totalDone = next.filter((r) => r.ko?.trim()).length;
        setStatus(`🎉 전체 교정·해석 완료 (${totalDone}/${next.length}문장)`);
      }
    } catch (err) {
      setItems([...next]);
      setStatus(`⚠️ 중단됨: ${err.message} (다시 누르면 이어서 진행)`);
    } finally {
      setBusy(false);
      stopRef.current = false;
    }
  };

  // 이미 해석된 문장까지 포함해 OCR 깨진 원문(en) + 해석(ko) 전체 일괄 교정
  const handleFixAllSentences = async () => {
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");
    if (!items.length) return alert("먼저 PDF 또는 JSON을 불러오세요.");

    const targetIndices = [];
    items.forEach((row, i) => {
      if (row.en && !row.fixed) targetIndices.push(i);
    });

    if (!targetIndices.length) {
      setStatus("🎉 이미 모든 문장의 원문 교정이 완료되었습니다.");
      return;
    }

    setBusy(true);
    stopRef.current = false;
    const next = items.map((r) => ({ ...r }));

    try {
      let processed = 0;
      for (let start = 0; start < targetIndices.length; start += BATCH_SIZE) {
        if (stopRef.current) {
          setStatus(`⏸️ 교정 중지됨 (${processed}/${targetIndices.length} 완료, 다시 누르면 이어서 진행)`);
          break;
        }

        const batchIdx = targetIndices.slice(start, start + BATCH_SIZE);
        const batchEn = batchIdx.map((i) => next[i].en);

        setStatus(
          `🔧 전체 원문 교정+재해석 중 (${processed + 1}~${processed + batchIdx.length} / 남은 ${targetIndices.length}문장)`
        );

        try {
          const results = await fixAndTranslateBatch(batchEn);
          results.forEach((res, offset) => {
            const tIdx = batchIdx[offset];
            next[tIdx] = { ...next[tIdx], en: res.en, ko: res.ko, fixed: true };
          });
        } catch (batchErr) {
          if (stopRef.current) throw batchErr;
          for (const tIdx of batchIdx) {
            if (stopRef.current) break;
            const single = await fixAndTranslateOne(next[tIdx].en);
            next[tIdx] = { ...next[tIdx], en: single.en, ko: single.ko, fixed: true };
            await sleep(1200);
          }
        }

        processed += batchIdx.length;
        setItems([...next]);
        if (start + BATCH_SIZE < targetIndices.length) await sleep(2000);
      }

      if (!stopRef.current) {
        setStatus(`🎉 전체 ${next.length}문장 원문 교정 및 해석 완료!`);
      }
    } catch (err) {
      setItems([...next]);
      setStatus(`⚠️ 교정 중단됨: ${err.message} (다시 누르면 이어서 진행)`);
    } finally {
      setBusy(false);
      stopRef.current = false;
    }
  };

  // 현재 문장만 OCR 원문 복원 + 재해석
  const handleFixSentence = async (targetIdx) => {
    const row = items[targetIdx];
    if (!row?.en) return;
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");

    setFixingIdx(targetIdx);
    try {
      const fixed = await fixAndTranslateOne(row.en);
      setItems((prev) =>
        prev.map((item, i) =>
          i === targetIdx ? { ...item, en: fixed.en, ko: fixed.ko, fixed: true } : item
        )
      );
      setStatus(`✅ Sentence ${targetIdx + 1} 원문 교정 및 재해석 완료`);
    } catch (err) {
      alert("교정 오류: " + err.message);
    } finally {
      setFixingIdx(-1);
    }
  };

  // 해설 생성 (성경 · 철학 · Gann 메모)
  const handleGenerateCommentary = async (targetIdx) => {
    const row = items[targetIdx];
    if (!row?.en) return;
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");

    setLoadingNoteIdx(targetIdx);
    try {
      const prompt = [
        "다음 문장의 한국어 해석 아래에 붙일 핵심 해설을 JSON 객체로만 출력하세요.",
        "키: bible(연관 성경 구절·상징), philosophy(철학·의식 관점), gann(W.D. Gann 이론·주기·시간·각도·기하학 관점의 연구 메모, 관련 없으면 빈 문자열).",
        `원문: ${row.en}`,
        `해석: ${row.ko || ""}`
      ].join("\n");

      const raw = await callGemini(prompt, true);
      let parsed = {};
      try {
        parsed = JSON.parse(stripCodeFence(raw));
      } catch {
        parsed = { philosophy: raw };
      }

      setItems((prev) =>
        prev.map((item, i) =>
          i === targetIdx
            ? {
                ...item,
                commentary: {
                  bible: parsed.bible || "",
                  philosophy: parsed.philosophy || "",
                  gann: parsed.gann || ""
                }
              }
            : item
        )
      );
    } catch (err) {
      alert("해설 생성 오류: " + err.message);
    } finally {
      setLoadingNoteIdx(-1);
    }
  };

  // JSON 내보내기
  const handleExportJson = () => {
    const payload = {
      docTitle,
      bookmarkIdx: idx,
      savedAt: new Date().toISOString(),
      sentences: items
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${docTitle || "pdf_viewer"}_ko.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // JSON 불러오기
  const handleImportJson = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        const arr = Array.isArray(parsed) ? parsed : parsed?.sentences;
        if (!Array.isArray(arr) || !arr.length) return alert("문장 배열이 없습니다.");

        const loadedTitle = parsed?.docTitle || parsed?.title || file.name.replace(/\.json$/i, "");
        const normalized = arr.map((r) => ({
          en: r.en || "",
          ko: r.ko || "",
          commentary: r.commentary || null,
          fixed: Boolean(r.fixed)
        }));

        setDocTitle(loadedTitle);
        setItems(normalized);

        const bmIdx =
          typeof parsed?.bookmarkIdx === "number"
            ? parsed.bookmarkIdx
            : bookmarks[loadedTitle]?.idx ?? 0;
        setIdx(Math.min(Math.max(0, bmIdx), normalized.length - 1));
        setStatus(`📂 ${file.name} 불러오기 완료 (${normalized.length}문장)`);
      } catch (err) {
        alert("JSON 파싱 오류: " + err.message);
      }
    };
    reader.readAsText(file);
  };

  const handleJump = (e) => {
    e.preventDefault();
    const num = parseInt(jumpInput, 10);
    if (!isNaN(num) && num >= 1 && num <= items.length) {
      setIdx(num - 1);
      setJumpInput("");
    }
  };

  const speak = (text) => {
    if (!text) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.rate = 0.92;
    window.speechSynthesis.speak(u);
  };

  const cur = items[idx] || { en: "", ko: "", commentary: null, fixed: false };

  const renderCommentaryBox = (row, rowIdx) => (
    <div className={`pt-4 mt-4 border-t border-stone-200 ${font.note} leading-[1.65] space-y-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-stone-800 text-base">해설 (성경 · 철학 · Gann)</span>
        <button
          onClick={() => handleGenerateCommentary(rowIdx)}
          disabled={loadingNoteIdx !== -1 || !row.en}
          className="px-3.5 py-1.5 bg-stone-800 hover:bg-stone-700 text-white rounded text-sm font-bold disabled:opacity-50"
        >
          {loadingNoteIdx === rowIdx ? "⏳ 생성 중..." : "✨ 이 문장 해설"}
        </button>
      </div>
      {row.commentary ? (
        <div className="space-y-2 text-[#292929]">
          {row.commentary.bible && <div><b>성경:</b> {row.commentary.bible}</div>}
          {row.commentary.philosophy && <div><b>철학:</b> {row.commentary.philosophy}</div>}
          {row.commentary.gann && <div><b>Gann 메모:</b> {row.commentary.gann}</div>}
        </div>
      ) : (
        <div className="text-stone-400 text-sm">아직 생성된 해설이 없습니다.</div>
      )}
    </div>
  );

  const renderCard = (row, rowIdx) => (
    <div className="bg-white border rounded-2xl p-6 shadow-sm space-y-4">
      <div className="flex flex-wrap justify-between items-center gap-2 border-b pb-3">
        <div className="flex items-center gap-2">
          <span className="text-lg font-bold text-slate-900">
            Sentence {String(rowIdx + 1).padStart(2, "0")}
          </span>
          {row.fixed && (
            <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded text-xs font-bold">
              교정됨
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {row.en && (
            <button
              onClick={() => handleFixSentence(rowIdx)}
              disabled={fixingIdx !== -1 || busy}
              className="px-3 py-1.5 bg-sky-100 hover:bg-sky-200 text-sky-900 rounded text-sm font-bold disabled:opacity-50"
            >
              {fixingIdx === rowIdx ? "⏳ 교정 중..." : "🔧 이 문장 교정"}
            </button>
          )}
          {row.en && (
            <button
              onClick={() => speak(row.en)}
              className="px-3 py-1.5 bg-amber-100 hover:bg-amber-200 text-amber-900 rounded text-sm font-bold"
            >
              🔊 발음
            </button>
          )}
        </div>
      </div>

      <p className={`${font.en} leading-[1.6] text-[#292929]`}>{row.en}</p>

      <div className="p-5 bg-stone-50 border-l-4 border-stone-800 rounded">
        <p
          className={`${font.ko} leading-[1.65] text-[#292929] ${
            hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""
          }`}
        >
          {row.ko || "(해석 없음)"}
        </p>
        {renderCommentaryBox(row, rowIdx)}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen p-5 max-w-5xl mx-auto space-y-4">
      <header className="bg-slate-900 text-white p-5 rounded-2xl flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-xs text-amber-400 font-bold uppercase tracking-wider">pdf_viewer</div>
          <h1 className="text-xl font-bold">
            {docTitle} (해석 {doneCount}/{items.length} · 교정 {fixedCount})
          </h1>
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          <label className="px-3.5 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-lg cursor-pointer">
            📂 PDF 불러오기
            <input type="file" accept=".pdf" onChange={handlePdfUpload} className="hidden" />
          </label>
          <button
            onClick={handleTranslateAll}
            disabled={busy}
            className="px-3.5 py-2 bg-blue-600 hover:bg-blue-500 rounded-lg font-bold disabled:opacity-50"
          >
            ⚡ 전체 해석
          </button>
          <button
            onClick={handleFixAllSentences}
            disabled={busy}
            className="px-3.5 py-2 bg-sky-600 hover:bg-sky-500 rounded-lg font-bold disabled:opacity-50"
          >
            🔧 전체 원문교정
          </button>
          {busy && (
            <button
              onClick={() => {
                stopRef.current = true;
              }}
              className="px-3.5 py-2 bg-rose-600 hover:bg-rose-500 rounded-lg font-bold"
            >
              ⏹ 중지
            </button>
          )}
          <button
            onClick={handleExportJson}
            disabled={!items.length}
            className="px-3.5 py-2 bg-emerald-700 hover:bg-emerald-600 rounded-lg font-bold disabled:opacity-50"
          >
            💾 JSON 저장
          </button>
          <label className="px-3.5 py-2 bg-indigo-700 hover:bg-indigo-600 rounded-lg font-bold cursor-pointer">
            📥 JSON 불러오기
            <input type="file" accept=".json" onChange={handleImportJson} className="hidden" />
          </label>
        </div>
      </header>

      <div className="bg-amber-50 border border-amber-200 p-3.5 rounded-2xl flex flex-wrap items-center gap-2 text-sm">
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Gemini API Key"
          className="flex-1 min-w-[180px] px-3 py-1.5 rounded-lg border bg-white"
        />
        <input
          type="text"
          value={modelName}
          onChange={(e) => setModelName(e.target.value)}
          placeholder="모델명"
          className="w-52 px-3 py-1.5 rounded-lg border bg-white"
        />
        <button
          onClick={() => setFontLevel((f) => (f + 1) % FONT_PRESETS.length)}
          className="px-3 py-1.5 bg-white border border-amber-300 text-amber-950 rounded-lg font-bold"
        >
          🔤 글자: {font.label}
        </button>
        <button
          onClick={() => setMode(mode === "single" ? "list" : "single")}
          className="px-3 py-1.5 bg-slate-800 text-white rounded-lg font-bold"
        >
          {mode === "single" ? "📜 전체 리스트" : "🗂️ 한 문장 보기"}
        </button>
        <button
          onClick={() => setHideKo(!hideKo)}
          className="px-3 py-1.5 bg-stone-700 text-white rounded-lg font-bold"
        >
          {hideKo ? "👀 해석 보이기" : "🙈 해석 가리기"}
        </button>
      </div>

      {status && <div className="text-sm font-bold text-blue-800 px-1">{status}</div>}

      {!items.length ? (
        <div className="bg-white border rounded-2xl p-12 text-center text-base text-slate-500">
          상단에서 PDF를 불러오거나 이전에 저장한 JSON을 열어주세요.
        </div>
      ) : mode === "single" ? (
        <div className="space-y-4">
          <div className="flex flex-wrap justify-between items-center gap-3 text-sm font-bold">
            <div className="flex items-center gap-2">
              <span className="text-base text-slate-800">
                {idx + 1} / {items.length}
              </span>
              <form onSubmit={handleJump} className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={items.length}
                  value={jumpInput}
                  onChange={(e) => setJumpInput(e.target.value)}
                  placeholder="번호"
                  className="w-20 px-2.5 py-1 border rounded-lg bg-white text-sm font-normal"
                />
                <button
                  type="submit"
                  className="px-2.5 py-1 bg-slate-200 hover:bg-slate-300 text-slate-800 rounded-lg text-xs font-bold"
                >
                  이동
                </button>
              </form>
              <button
                onClick={() => setIdx(Math.min(savedBookmarkIdx, items.length - 1))}
                className="px-2.5 py-1 bg-amber-100 text-amber-900 rounded-lg text-xs font-bold"
              >
                📌 책갈피 ({savedBookmarkIdx + 1}번)
              </button>
            </div>

            <div className="flex gap-2">
              <button
                disabled={idx === 0}
                onClick={() => setIdx((i) => Math.max(0, i - 1))}
                className="px-4 py-2 bg-white border rounded-lg disabled:opacity-40"
              >
                ◀ 이전
              </button>
              <button
                disabled={idx >= items.length - 1}
                onClick={() => setIdx((i) => Math.min(items.length - 1, i + 1))}
                className="px-4 py-2 bg-slate-900 text-white rounded-lg disabled:opacity-40"
              >
                다음 ▶
              </button>
            </div>
          </div>

          {renderCard(cur, idx)}
        </div>
      ) : (
        <div className="space-y-5">
          {items.map((row, i) => (
            <div key={i}>{renderCard(row, i)}</div>
          ))}
        </div>
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
